from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
import hmac
import json
import math
import os
from pathlib import Path
import re
import secrets
import threading
import time
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from flask import Flask, jsonify, make_response, request, send_from_directory, session
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.security import check_password_hash

from compare import compare, tokenize

BASE_DIR = Path(__file__).parent
DATA_DIR = Path(os.environ.get("LAB_RECALL_DATA_DIR", BASE_DIR / "data"))
PROGRESS_DIR = Path(os.environ.get("LAB_RECALL_PROGRESS_DIR", DATA_DIR))
PROGRAMS_FILE = DATA_DIR / "programs.json"
ASSETS_DIR = DATA_DIR / "assets"
FRONTEND_DIST = Path(os.environ.get("LAB_RECALL_FRONTEND_DIR", BASE_DIR.parent / "frontend" / "dist"))

VALID_MODES = ("normal", "strict")
IS_PROD = (
    os.environ.get("LAB_RECALL_ENV", "").lower() == "production"
    or os.environ.get("FLASK_ENV", "").lower() == "production"
)

# Tunable reward, pacing, and validation settings (server-side source of truth)
POINTS_CONFIG = {
    "target_rounds": 3,
    "base": 100,
    "speed_bonus_max": 100,
    "seconds_per_token": 0.45,
    "min_par_seconds": 20.0,
    "max_par_seconds": 300.0,
    "speed_cutoff_multiplier": 3.0,
    "first_try_bonus": 25,
    "failed_check_penalty": 10,
    "max_failed_penalty": 60,
    "full_points_completions": 3,
    "repeat_base_fraction": 0.25,
    "new_best_bonus": 50,
    "round_bonuses": {1: 500, 2: 750, 3: 1000},
    "min_completion_points": 10,
    "min_repeat_points": 5,
    "default_deadline": os.environ.get("LAB_RECALL_DEADLINE", "2026-11-30T23:59:00+05:30"),
    "default_deadlines": {
        "aiml": os.environ.get("LAB_RECALL_DEADLINE_AIML", "2026-11-29T23:59:00+05:30"),
        "cn": os.environ.get("LAB_RECALL_DEADLINE_CN", "2026-11-30T23:59:00+05:30"),
    },
    "cooldown_minutes": int(os.environ.get("LAB_RECALL_COOLDOWN_MINUTES", 60)),
    "cooldown_suspend_hour": int(os.environ.get("LAB_RECALL_COOLDOWN_SUSPEND_HOUR", 21)),
    "cooldown_timezone": os.environ.get("LAB_RECALL_TIMEZONE", "Asia/Kolkata"),
    "max_chars_per_second": 25.0,
    "min_human_seconds": 1.5,
    "min_keystroke_ratio": 0.40,
    "max_attempt_chars": 50000,
    "login_window_seconds": 60,
    "login_max_failures": 5,
}

DEFAULT_REWARDS = {
    "round_1": "Short break / treat",
    "round_2": "Snack & rest",
    "round_3": "Big reward — all 3 rounds done!",
}


def _load_users():
    users = {}
    raw = os.environ.get("LAB_RECALL_USERS", "").strip()
    if raw:
        if raw.startswith("{"):
            parsed = json.loads(raw)
            users.update({str(k).strip().lower(): str(v) for k, v in parsed.items() if str(k).strip()})
        else:
            for pair in raw.split(","):
                if ":" in pair:
                    u, p = pair.split(":", 1)
                    if u.strip():
                        users[u.strip().lower()] = p
    for idx in ("1", "2"):
        u = os.environ.get(f"LAB_RECALL_USER{idx}", "").strip().lower()
        p = os.environ.get(f"LAB_RECALL_PASS{idx}", "")
        if u and p:
            users[u] = p
    if users:
        return users, False
    if IS_PROD:
        raise RuntimeError("LAB_RECALL_USERS (or LAB_RECALL_USER1/PASS1) must be set in production")
    return {"user1": "labrecall", "user2": "labrecall"}, True


USERS, USING_DEV_DEFAULT_USERS = _load_users()

app = Flask(__name__, static_folder=None)
app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)

secret_key = os.environ.get("LAB_RECALL_SECRET_KEY", "")
if not secret_key:
    if IS_PROD:
        raise RuntimeError("LAB_RECALL_SECRET_KEY must be set in production")
    secret_key = "lab-recall-dev-secret-change-in-prod"

app.secret_key = secret_key
app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=os.environ.get("LAB_RECALL_HTTPS", "0") == "1",
    PERMANENT_SESSION_LIFETIME=timedelta(days=7),
    MAX_CONTENT_LENGTH=256 * 1024,
)

attempts_lock = threading.Lock()
login_lock = threading.Lock()
user_locks_guard = threading.Lock()
USER_LOCKS = {}
ATTEMPTS = {}
LOGIN_FAILURES = defaultdict(list)
_PAR_CACHE = {}


def _verify_storage():
    PROGRESS_DIR.mkdir(parents=True, exist_ok=True)
    probe = PROGRESS_DIR / f".write-probe-{os.getpid()}"
    try:
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
    except OSError as exc:
        raise RuntimeError(f"PROGRESS_DIR {PROGRESS_DIR} is not writable: {exc}") from exc
    if os.environ.get("LAB_RECALL_REQUIRE_MOUNT", "0") == "1" and not os.path.ismount(PROGRESS_DIR):
        raise RuntimeError(
            f"LAB_RECALL_REQUIRE_MOUNT=1 but {PROGRESS_DIR} is not a mounted persistent volume"
        )


_verify_storage()


def _get_user_lock(username):
    with user_locks_guard:
        if username not in USER_LOCKS:
            USER_LOCKS[username] = threading.Lock()
        return USER_LOCKS[username]


def _safe_username(username):
    return re.sub(r"[^a-z0-9_-]", "_", str(username).strip().lower()) or "user"


def _progress_path(username):
    return PROGRESS_DIR / f"progress-{_safe_username(username)}.json"


def _verify_password(stored, candidate):
    if not isinstance(candidate, str) or not stored:
        return False
    if stored.startswith(("pbkdf2:", "scrypt:")):
        return check_password_hash(stored, candidate)
    return hmac.compare_digest(stored, candidate)


def load_programs():
    return json.loads(PROGRAMS_FILE.read_text(encoding="utf-8"))


def find_program(pid):
    return next((p for p in load_programs() if p["id"] == pid), None)


def par_seconds_for(program):
    key = (program["id"], program["language"], program["code"])
    if key not in _PAR_CACHE:
        cfg = POINTS_CONFIG
        tok_count = len(tokenize(program["code"], program["language"]))
        par = min(cfg["max_par_seconds"], max(cfg["min_par_seconds"], tok_count * cfg["seconds_per_token"]))
        _PAR_CACHE[key] = round(par, 1)
    return _PAR_CACHE[key]


def _empty_user_data():
    return {
        "completions": [],
        "rewards": dict(DEFAULT_REWARDS),
        "deadline": POINTS_CONFIG["default_deadline"],
        "deadlines": dict(POINTS_CONFIG["default_deadlines"]),
    }


def load_user_data(username):
    path = _progress_path(username)
    if not path.exists():
        return _empty_user_data()
    raw = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(raw, list):
        data = _empty_user_data()
        data["completions"] = raw
        return data
    rewards = dict(DEFAULT_REWARDS)
    if isinstance(raw.get("rewards"), dict):
        for k in DEFAULT_REWARDS:
            if isinstance(raw["rewards"].get(k), str):
                rewards[k] = raw["rewards"][k][:120]
    deadline = raw.get("deadline") if isinstance(raw.get("deadline"), str) and raw.get("deadline") else POINTS_CONFIG["default_deadline"]
    deadlines = dict(POINTS_CONFIG["default_deadlines"])
    if isinstance(raw.get("deadlines"), dict):
        for subj, val in raw["deadlines"].items():
            if isinstance(val, str) and val.strip():
                deadlines[str(subj).strip().lower()] = val.strip()
    return {
        "completions": raw.get("completions", []) if isinstance(raw.get("completions"), list) else [],
        "rewards": rewards,
        "deadline": deadline,
        "deadlines": deadlines,
    }


def write_user_data(username, data):
    PROGRESS_DIR.mkdir(parents=True, exist_ok=True)
    path = _progress_path(username)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def calculate_points(program, duration_seconds, checks, prev_records):
    cfg = POINTS_CONFIG
    par = par_seconds_for(program)
    failed_checks = max(0, checks - 1)
    penalty = min(cfg["max_failed_penalty"], failed_checks * cfg["failed_check_penalty"])
    first_try = cfg["first_try_bonus"] if failed_checks == 0 else 0

    if duration_seconds <= par:
        speed = cfg["speed_bonus_max"]
    elif duration_seconds >= par * cfg["speed_cutoff_multiplier"]:
        speed = 0
    else:
        span = par * (cfg["speed_cutoff_multiplier"] - 1.0)
        speed = round(cfg["speed_bonus_max"] * (1.0 - (duration_seconds - par) / span))

    prev_count = len(prev_records)
    is_repeat_after_target = prev_count >= cfg["full_points_completions"]
    prev_best = min((r["duration_seconds"] for r in prev_records), default=None)
    is_new_best = prev_best is None or duration_seconds < prev_best

    if not is_repeat_after_target:
        base = cfg["base"]
        pb_bonus = 0
        total = max(cfg["min_completion_points"], base + speed + first_try - penalty)
    else:
        base = round(cfg["base"] * cfg["repeat_base_fraction"])
        if is_new_best:
            pb_bonus = cfg["new_best_bonus"]
            total = max(cfg["min_completion_points"], base + speed + first_try + pb_bonus - penalty)
        else:
            speed = 0
            first_try = 0
            pb_bonus = 0
            penalty = min(penalty // 2, max(0, base - cfg["min_repeat_points"]))
            total = max(cfg["min_repeat_points"], base - penalty)

    return total, {
        "base": base,
        "speed": speed,
        "first_try": first_try,
        "penalty": penalty,
        "pb_bonus": pb_bonus,
        "completion_number": prev_count + 1,
        "discounted_repeat": is_repeat_after_target,
        "new_best": is_new_best,
        "par_seconds": par,
    }


def _rounds_summary(completions, program_ids):
    counts = Counter(r["program_id"] for r in completions)
    target = POINTS_CONFIG["target_rounds"]
    capped_done = sum(min(counts.get(pid, 0), target) for pid in program_ids)
    rounds_done = 0
    for r in range(1, target + 1):
        if program_ids and all(counts.get(pid, 0) >= r for pid in program_ids):
            rounds_done = r
        else:
            break
    round_bonus_total = sum(POINTS_CONFIG["round_bonuses"].get(r, 0) for r in range(1, rounds_done + 1))
    return counts, capped_done, len(program_ids) * target, rounds_done, round_bonus_total


def _cooldown_tz():
    try:
        return ZoneInfo(POINTS_CONFIG["cooldown_timezone"])
    except ZoneInfoNotFoundError:
        return timezone(timedelta(hours=5, minutes=30))


def _parse_iso_utc(raw_ts, default_tz=None):
    if not isinstance(raw_ts, str) or not raw_ts.strip():
        return None
    try:
        dt = datetime.fromisoformat(raw_ts.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=default_tz or _cooldown_tz())
    return dt.astimezone(timezone.utc)


def _cooldown_suspend_cutoff(user_data, subject, tz):
    raw_dl = user_data.get("deadlines", {}).get(subject) or user_data.get("deadline") or POINTS_CONFIG["default_deadline"]
    dl_utc = _parse_iso_utc(raw_dl, tz)
    if dl_utc is None:
        return None
    dl_local = dl_utc.astimezone(tz)
    suspend_hour = POINTS_CONFIG["cooldown_suspend_hour"]
    if dl_local.hour >= suspend_hour:
        cutoff_local = dl_local.replace(hour=suspend_hour, minute=0, second=0, microsecond=0)
    else:
        cutoff_local = dl_local - timedelta(hours=3)
    return cutoff_local.astimezone(timezone.utc)


def compute_cooldown_state(user_data, all_programs, now_utc=None):
    """Calculate per-program strict cooldowns with 9 PM IST suspension and per-subject safety unlock."""
    tz = _cooldown_tz()
    now_utc = now_utc.astimezone(timezone.utc) if now_utc else datetime.now(timezone.utc)
    cooldown_mins = max(0, int(POINTS_CONFIG.get("cooldown_minutes", 60)))
    cooldown_secs = cooldown_mins * 60

    last_done_by_pid = {}
    for rec in user_data.get("completions", []):
        pid = rec.get("program_id")
        ts = _parse_iso_utc(rec.get("completed_at") or rec.get("timestamp"), tz)
        if not pid or ts is None:
            continue
        if pid not in last_done_by_pid or ts > last_done_by_pid[pid]:
            last_done_by_pid[pid] = ts

    by_subject = {}
    for p in all_programs:
        by_subject.setdefault(p["subject"], []).append(p)

    program_states = {}
    suspended_by_subj = {}
    suspend_at_by_subj = {}
    next_unlock_by_subj = {}

    for subj, subj_progs in by_subject.items():
        cutoff_utc = _cooldown_suspend_cutoff(user_data, subj, tz)
        suspend_at_by_subj[subj] = cutoff_utc.astimezone(tz).isoformat(timespec="seconds") if cutoff_utc else None
        is_suspended = cooldown_secs == 0 or (cutoff_utc is not None and now_utc >= cutoff_utc)
        suspended_by_subj[subj] = is_suspended

        for p in subj_progs:
            pid = p["id"]
            last_ts = last_done_by_pid.get(pid)
            last_iso = last_ts.astimezone(tz).isoformat(timespec="seconds") if last_ts else None
            if is_suspended or last_ts is None:
                program_states[pid] = {
                    "locked": False,
                    "next_up": False,
                    "remaining_seconds": 0,
                    "remaining_minutes": 0,
                    "unlocks_at": None,
                    "last_completed_at": last_iso,
                }
                continue

            raw_unlocks = last_ts + timedelta(seconds=cooldown_secs)
            unlocks_dt = min(raw_unlocks, cutoff_utc) if cutoff_utc is not None else raw_unlocks
            rem_secs = math.ceil((unlocks_dt - now_utc).total_seconds())
            if rem_secs <= 0:
                program_states[pid] = {
                    "locked": False,
                    "next_up": False,
                    "remaining_seconds": 0,
                    "remaining_minutes": 0,
                    "unlocks_at": None,
                    "last_completed_at": last_iso,
                }
            else:
                program_states[pid] = {
                    "locked": True,
                    "next_up": False,
                    "remaining_seconds": rem_secs,
                    "remaining_minutes": max(1, math.ceil(rem_secs / 60)),
                    "unlocks_at": unlocks_dt.astimezone(tz).isoformat(timespec="seconds"),
                    "last_completed_at": last_iso,
                }

        # Per-subject safety valve: keep at least one program open in each subject
        if subj_progs and all(program_states[p["id"]]["locked"] for p in subj_progs):
            oldest_p = min(
                subj_progs,
                key=lambda p: (last_done_by_pid[p["id"]], p["number"], p["id"]),
            )
            oldest_ts = last_done_by_pid[oldest_p["id"]]
            program_states[oldest_p["id"]] = {
                "locked": False,
                "next_up": True,
                "remaining_seconds": 0,
                "remaining_minutes": 0,
                "unlocks_at": None,
                "last_completed_at": oldest_ts.astimezone(tz).isoformat(timespec="seconds"),
            }

        locked_entries = [program_states[p["id"]] for p in subj_progs if program_states[p["id"]]["locked"]]
        next_unlock_by_subj[subj] = (
            min(locked_entries, key=lambda st: st["remaining_seconds"])["unlocks_at"]
            if locked_entries
            else None
        )

    return {
        "cooldown_minutes": cooldown_mins,
        "suspended": suspended_by_subj,
        "suspend_at": suspend_at_by_subj,
        "next_unlock_at": next_unlock_by_subj,
        "programs": program_states,
    }


def record_strict_completion(username, program, checks, duration_seconds):
    all_programs = load_programs()
    all_pids = [p["id"] for p in all_programs]
    lock = _get_user_lock(username)
    with lock:
        user_data = load_user_data(username)
        cooldowns = compute_cooldown_state(user_data, all_programs)
        st = cooldowns["programs"].get(program["id"], {})
        if st.get("locked"):
            mins = st.get("remaining_minutes", 1)
            return None, f"Strict cooldown active: available in {mins} min."

        records = user_data["completions"]
        _, _, _, prev_rounds, _ = _rounds_summary(records, all_pids)
        prev = [r for r in records if r["program_id"] == program["id"]]
        points, breakdown = calculate_points(program, duration_seconds, checks, prev)

        completion = {
            "program_id": program["id"],
            "completed_at": datetime.now(timezone.utc)
            .isoformat(timespec="seconds")
            .replace("+00:00", "Z"),
            "checks": checks,
            "duration_seconds": duration_seconds,
            "points": points,
            "breakdown": breakdown,
        }
        records.append(completion)
        _, _, _, new_rounds, _ = _rounds_summary(records, all_pids)
        unlocked_rounds = [
            {"round": r, "bonus": POINTS_CONFIG["round_bonuses"].get(r, 0)}
            for r in range(prev_rounds + 1, new_rounds + 1)
        ]
        if unlocked_rounds:
            completion["unlocked_rounds"] = unlocked_rounds
        write_user_data(username, user_data)
        return completion, None


def latest_progress(records):
    latest = {}
    for rec in records:
        pid = rec["program_id"]
        if pid not in latest or rec["completed_at"] >= latest[pid]["completed_at"]:
            latest[pid] = rec
    return latest


def best_progress(records):
    best = {}
    for rec in records:
        pid = rec["program_id"]
        if pid not in best or rec["duration_seconds"] < best[pid]["duration_seconds"]:
            best[pid] = rec
    return best


def compute_streak(records):
    dates = set()
    for rec in records:
        ts = rec.get("completed_at", "")
        try:
            dt = datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone().date()
            dates.add(dt)
        except ValueError:
            continue
    if not dates:
        return 0
    today = datetime.now().astimezone().date()
    cursor = today if today in dates else (today - timedelta(days=1) if (today - timedelta(days=1)) in dates else None)
    if cursor is None:
        return 0
    streak = 0
    while cursor in dates:
        streak += 1
        cursor -= timedelta(days=1)
    return streak


def build_user_progress_payload(username, all_programs):
    all_pids = [p["id"] for p in all_programs]
    with _get_user_lock(username):
        user_data = load_user_data(username)
    records = user_data["completions"]
    counts, capped_done, total_goal, rounds_done, round_bonus_total = _rounds_summary(records, all_pids)
    item_points = sum(r.get("points", 0) for r in records)

    by_subject = {}
    for p in all_programs:
        by_subject.setdefault(p["subject"], []).append(p["id"])
    subjects_summary = {}
    for subj, pids in by_subject.items():
        _, s_done, s_goal, s_rounds, _ = _rounds_summary(records, pids)
        subjects_summary[subj] = {
            "subject": subj,
            "capped_done": s_done,
            "total_goal": s_goal,
            "rounds_done": s_rounds,
            "program_count": len(pids),
            "deadline": user_data["deadlines"].get(subj, user_data["deadline"]),
        }

    return {
        "user": username,
        "completions": records,
        "counts": {pid: counts.get(pid, 0) for pid in all_pids},
        "capped_done": capped_done,
        "total_goal": total_goal,
        "target_rounds": POINTS_CONFIG["target_rounds"],
        "rounds_done": rounds_done,
        "round_bonus_total": round_bonus_total,
        "round_bonuses": {str(k): v for k, v in POINTS_CONFIG["round_bonuses"].items()},
        "total_points": item_points + round_bonus_total,
        "latest": latest_progress(records),
        "best": best_progress(records),
        "rewards": user_data["rewards"],
        "deadline": user_data["deadline"],
        "deadlines": user_data["deadlines"],
        "subjects": subjects_summary,
        "cooldowns": compute_cooldown_state(user_data, all_programs),
        "streak_days": compute_streak(records),
    }


def build_scoreboard(all_pids):
    board = {}
    for uname in sorted(USERS):
        with _get_user_lock(uname):
            records = load_user_data(uname)["completions"]
        counts, capped_done, total_goal, rounds_done, round_bonus_total = _rounds_summary(records, all_pids)
        board[uname] = {
            "user": uname,
            "total_points": sum(r.get("points", 0) for r in records) + round_bonus_total,
            "capped_done": capped_done,
            "total_goal": total_goal,
            "rounds_done": rounds_done,
            "solved_unique": sum(1 for pid in all_pids if counts.get(pid, 0) >= 1),
            "completions_count": len(records),
            "streak_days": compute_streak(records),
        }
    return board


@app.before_request
def require_auth():
    if not request.path.startswith("/api/"):
        return None
    if request.path in ("/api/login", "/api/logout", "/api/me", "/api/health"):
        return None
    user = session.get("user")
    if not user or user not in USERS:
        return jsonify({"error": "authentication required"}), 401
    return None


@app.get("/api/health")
def health():
    return jsonify({
        "ok": True,
        "progress_dir": str(PROGRESS_DIR),
        "mounted": os.path.ismount(PROGRESS_DIR),
    })


@app.get("/api/me")
def me():
    user = session.get("user")
    if user and user in USERS:
        return jsonify({"authenticated": True, "user": user, "dev_default_auth": USING_DEV_DEFAULT_USERS})
    return jsonify({"authenticated": False, "user": None, "dev_default_auth": USING_DEV_DEFAULT_USERS})


@app.post("/api/login")
def login():
    ip = request.remote_addr or "unknown"
    now = time.time()
    window = POINTS_CONFIG["login_window_seconds"]
    max_fail = POINTS_CONFIG["login_max_failures"]

    with login_lock:
        recent = [ts for ts in LOGIN_FAILURES[ip] if now - ts < window]
        LOGIN_FAILURES[ip] = recent
        if len(recent) >= max_fail:
            resp = make_response(jsonify({"error": "Too many failed login attempts. Try again in a minute."}), 429)
            resp.headers["Retry-After"] = str(window)
            return resp

    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({"error": "invalid json"}), 400
    username = str(body.get("username", "")).strip().lower()
    password = body.get("password", "")

    if not username or username not in USERS or not _verify_password(USERS[username], password):
        with login_lock:
            LOGIN_FAILURES[ip].append(time.time())
        return jsonify({"error": "Invalid username or password"}), 401

    with login_lock:
        LOGIN_FAILURES.pop(ip, None)

    session.clear()
    session["user"] = username
    session.permanent = True
    return jsonify({"authenticated": True, "user": username})


@app.post("/api/logout")
def logout():
    session.clear()
    return jsonify({"ok": True})


@app.get("/api/programs")
def programs():
    user = session["user"]
    all_programs = load_programs()
    with _get_user_lock(user):
        user_data = load_user_data(user)
        cooldowns = compute_cooldown_state(user_data, all_programs)
    keys = ("id", "subject", "number", "title", "language")
    items = sorted(all_programs, key=lambda p: (p["subject"], p["number"]))
    out = []
    for p in items:
        row = {k: p[k] for k in keys}
        row["has_output"] = bool(p.get("output"))
        row["par_seconds"] = par_seconds_for(p)
        row["cooldown"] = cooldowns["programs"].get(p["id"], {"locked": False, "next_up": False})
        out.append(row)
    return jsonify(out)


@app.get("/api/assets/<path:filename>")
def asset(filename):
    return send_from_directory(ASSETS_DIR, filename)


@app.post("/api/attempts")
def create_attempt():
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({"error": "invalid json"}), 400
    pid = body.get("program_id", "")
    mode = body.get("mode", "")
    allow_renames = body.get("allow_renames", True)
    if mode not in VALID_MODES:
        return jsonify({"error": "invalid mode"}), 400
    if not isinstance(allow_renames, bool):
        return jsonify({"error": "invalid allow_renames"}), 400
    p = find_program(pid)
    if not p:
        return jsonify({"error": "not found"}), 404

    user = session["user"]
    if mode == "strict":
        all_programs = load_programs()
        with _get_user_lock(user):
            user_data = load_user_data(user)
            cooldowns = compute_cooldown_state(user_data, all_programs)
        st = cooldowns["programs"].get(pid, {})
        if st.get("locked"):
            mins = st.get("remaining_minutes", 1)
            return jsonify({
                "error": f"Cooldown active: available in {mins} min",
                "cooldown": st,
            }), 423
    attempt_id = secrets.token_urlsafe(16)
    with attempts_lock:
        ATTEMPTS[attempt_id] = {
            "user": user,
            "program_id": pid,
            "mode": mode,
            "allow_renames": allow_renames,
            "created_at": time.time(),
            "typing_started_at": None,
            "revealed": False,
            "checks": 0,
            "blocked_pastes": 0,
            "keystroke_count": 0,
            "completed": False,
        }
    resp = {
        "attempt_id": attempt_id,
        "program_id": pid,
        "mode": mode,
        "allow_renames": allow_renames,
        "par_seconds": par_seconds_for(p),
    }
    if mode == "normal":
        resp["output"] = p.get("output", [])
    return jsonify(resp), 201


@app.post("/api/attempts/<attempt_id>/start")
def start_attempt_timer(attempt_id):
    user = session["user"]
    with attempts_lock:
        att = ATTEMPTS.get(attempt_id)
        if not att or att["user"] != user:
            return jsonify({"error": "attempt not found"}), 404
        if att["typing_started_at"] is None:
            att["typing_started_at"] = time.time()
        started_at = att["typing_started_at"]
    return jsonify({"started": True, "typing_started_at": started_at}), 200


def _get_program_for_attempt(pid, *, block_strict_always=False, mark_revealed=False):
    p = find_program(pid)
    if not p:
        return None, (jsonify({"error": "not found"}), 404)

    attempt_id = request.args.get("attempt_id") or request.headers.get("X-Attempt-Id")
    if not attempt_id:
        return None, (jsonify({"error": "attempt_id required"}), 403)

    user = session["user"]
    with attempts_lock:
        att = ATTEMPTS.get(attempt_id)
        if not att or att["user"] != user:
            return None, (jsonify({"error": "attempt not found"}), 404)
        strict_blocked = att["mode"] == "strict" and (block_strict_always or not att["completed"])
        if att["program_id"] != pid or strict_blocked:
            msg = "reference hidden in strict mode" if mark_revealed else "output hidden until accepted in strict mode"
            return None, (jsonify({"error": msg}), 403)
        if mark_revealed:
            att["revealed"] = True

    return p, None


@app.get("/api/programs/<pid>/output")
def program_output(pid):
    p, err = _get_program_for_attempt(pid, block_strict_always=False, mark_revealed=False)
    if err:
        return err
    return jsonify({"output": p.get("output", [])}), 200


@app.get("/api/programs/<pid>/reference")
def reference(pid):
    p, err = _get_program_for_attempt(pid, block_strict_always=True, mark_revealed=True)
    if err:
        return err
    return jsonify({"code": p["code"]}), 200


def _plausibility_error(attempt_code, att, duration):
    cfg = POINTS_CONFIG
    if att["typing_started_at"] is None:
        return "Timer was never started with a keystroke."
    non_ws = sum(1 for ch in attempt_code if not ch.isspace())
    min_duration = max(cfg["min_human_seconds"], non_ws / cfg["max_chars_per_second"])
    if duration < min_duration:
        return "Completion time was faster than plausible typing speed."
    min_keys = max(1, int(non_ws * cfg["min_keystroke_ratio"]))
    if att["keystroke_count"] < min_keys:
        return "Insufficient keystroke activity recorded for this submission."
    return None


@app.post("/api/compare")
def check():
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({"error": "invalid json"}), 400

    attempt_id = body.get("attempt_id", "")
    blocked_pastes = body.get("blocked_pastes", 0)
    keystroke_count = body.get("keystroke_count", 0)
    if isinstance(blocked_pastes, bool) or not isinstance(blocked_pastes, int) or blocked_pastes < 0:
        return jsonify({"error": "invalid blocked_pastes"}), 400
    if isinstance(keystroke_count, bool) or not isinstance(keystroke_count, int) or keystroke_count < 0:
        return jsonify({"error": "invalid keystroke_count"}), 400

    attempt_code = body.get("attempt", "")
    if not isinstance(attempt_code, str) or len(attempt_code) > POINTS_CONFIG["max_attempt_chars"]:
        return jsonify({"error": "invalid or oversized attempt"}), 400

    user = session["user"]
    with attempts_lock:
        att = ATTEMPTS.get(attempt_id)
        if not att or att["user"] != user:
            return jsonify({"error": "attempt not found"}), 404
        if att["completed"]:
            return jsonify({"error": "This attempt has already been completed. Start a new attempt."}), 409
        pid = att["program_id"]
        att_mode = att["mode"]
        att_allow_renames = att["allow_renames"]

    p = find_program(pid)
    if not p:
        return jsonify({"error": "not found"}), 404

    allow_renames = att_allow_renames
    if att_mode == "normal" and "allow_renames" in body:
        if not isinstance(body["allow_renames"], bool):
            return jsonify({"error": "invalid allow_renames"}), 400
        allow_renames = body["allow_renames"]

    result = compare(
        p["code"],
        attempt_code,
        p["language"],
        allow_renames=allow_renames,
        fixed_names=p.get("fixed_names"),
        renamable=p.get("renamable") or p.get("renameable"),
    )

    with attempts_lock:
        att = ATTEMPTS[attempt_id]
        if att["completed"]:
            return jsonify({"error": "This attempt has already been completed. Start a new attempt."}), 409
        att["checks"] += 1
        att["blocked_pastes"] = max(att["blocked_pastes"], blocked_pastes)
        att["keystroke_count"] = max(att["keystroke_count"], keystroke_count)
        mode = att["mode"]
        revealed = att["revealed"]
        total_blocked = att["blocked_pastes"]

        completion = None
        disqualified_reason = None
        if result["clean"] and mode == "strict":
            if total_blocked > 0:
                disqualified_reason = "Paste or large-insert activity was flagged on this attempt."
            elif revealed:
                disqualified_reason = "Reference was revealed on this attempt."
            else:
                duration = round(
                    max(0.1, time.time() - (att["typing_started_at"] or att["created_at"])),
                    1,
                )
                plaus_err = _plausibility_error(attempt_code, att, duration)
                if plaus_err:
                    disqualified_reason = plaus_err
                else:
                    completion, lock_err = record_strict_completion(user, p, att["checks"], duration)
                    if lock_err:
                        disqualified_reason = lock_err
                    else:
                        att["completed"] = True

    result["mode"] = mode
    result["allow_renames"] = allow_renames
    result["completed"] = completion is not None
    if completion is not None:
        result["completion"] = completion
        result["output"] = p.get("output", [])
    if disqualified_reason is not None:
        result["disqualified_reason"] = disqualified_reason
    return jsonify(result)


@app.get("/api/progress")
def progress():
    user = session["user"]
    all_programs = load_programs()
    all_pids = [p["id"] for p in all_programs]
    payload = build_user_progress_payload(user, all_programs)
    payload["scoreboard"] = build_scoreboard(all_pids)
    payload["storage"] = {
        "progress_file": _progress_path(user).name,
        "progress_dir": str(PROGRESS_DIR),
        "mounted": os.path.ismount(PROGRESS_DIR),
    }
    return jsonify(payload)


@app.put("/api/rewards")
def update_rewards():
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({"error": "invalid json"}), 400

    user = session["user"]
    with _get_user_lock(user):
        user_data = load_user_data(user)
        if isinstance(body.get("rewards"), dict):
            for key in DEFAULT_REWARDS:
                if key in body["rewards"]:
                    val = str(body["rewards"][key]).strip()[:120]
                    user_data["rewards"][key] = val or DEFAULT_REWARDS[key]
        if "deadline" in body and isinstance(body["deadline"], str):
            raw_dl = body["deadline"].strip()
            try:
                datetime.fromisoformat(raw_dl.replace("Z", "+00:00"))
            except ValueError:
                return jsonify({"error": "invalid deadline ISO timestamp"}), 400
            user_data["deadline"] = raw_dl
        if isinstance(body.get("deadlines"), dict):
            for subj, raw_dl in body["deadlines"].items():
                if not isinstance(raw_dl, str):
                    return jsonify({"error": f"invalid deadline for '{subj}'"}), 400
                dl = raw_dl.strip()
                try:
                    datetime.fromisoformat(dl.replace("Z", "+00:00"))
                except ValueError:
                    return jsonify({"error": f"invalid deadline ISO timestamp for '{subj}'"}), 400
                user_data["deadlines"][str(subj).strip().lower()] = dl
        write_user_data(user, user_data)
    return jsonify({
        "rewards": user_data["rewards"],
        "deadline": user_data["deadline"],
        "deadlines": user_data["deadlines"],
    })


@app.get("/api/progress/export")
def export_progress():
    user = session["user"]
    safe_name = _safe_username(user)
    with _get_user_lock(user):
        data = load_user_data(user)
    resp = make_response(json.dumps(data, indent=2) + "\n")
    resp.headers["Content-Type"] = "application/json; charset=utf-8"
    resp.headers["Content-Disposition"] = f'attachment; filename="progress-{safe_name}.json"'
    return resp


@app.post("/api/progress/import")
def import_progress():
    body = request.get_json(silent=True)
    if not isinstance(body, dict) or not isinstance(body.get("completions"), list):
        return jsonify({"error": "invalid backup format (expected completions list)"}), 400

    valid_pids = {p["id"] for p in load_programs()}
    cleaned = []
    for rec in body["completions"]:
        if not isinstance(rec, dict):
            return jsonify({"error": "invalid completion entry"}), 400
        pid = rec.get("program_id")
        ts = rec.get("completed_at")
        checks = rec.get("checks")
        dur = rec.get("duration_seconds")
        pts = rec.get("points")
        if pid not in valid_pids or not isinstance(ts, str):
            return jsonify({"error": f"invalid completion record for '{pid}'"}), 400
        try:
            datetime.fromisoformat(ts.replace("Z", "+00:00"))
        except ValueError:
            return jsonify({"error": f"invalid timestamp '{ts}'"}), 400
        if (
            isinstance(checks, bool) or not isinstance(checks, int) or checks < 1
            or isinstance(dur, bool) or not isinstance(dur, (int, float)) or dur <= 0
            or isinstance(pts, bool) or not isinstance(pts, int) or pts < 0
        ):
            return jsonify({"error": f"invalid numeric fields in record for '{pid}'"}), 400
        cleaned.append({
            "program_id": pid,
            "completed_at": ts,
            "checks": checks,
            "duration_seconds": round(float(dur), 1),
            "points": pts,
            "breakdown": rec.get("breakdown") if isinstance(rec.get("breakdown"), dict) else {},
            **({"unlocked_rounds": rec["unlocked_rounds"]} if isinstance(rec.get("unlocked_rounds"), list) else {}),
        })

    user = session["user"]
    with _get_user_lock(user):
        user_data = load_user_data(user)
        seen = {(r["program_id"], r["completed_at"]) for r in user_data["completions"]}
        added = 0
        for rec in cleaned:
            key = (rec["program_id"], rec["completed_at"])
            if key not in seen:
                user_data["completions"].append(rec)
                seen.add(key)
                added += 1
        user_data["completions"].sort(key=lambda r: r["completed_at"])
        if isinstance(body.get("rewards"), dict):
            for key in DEFAULT_REWARDS:
                if isinstance(body["rewards"].get(key), str) and body["rewards"][key].strip():
                    user_data["rewards"][key] = body["rewards"][key].strip()[:120]
        if isinstance(body.get("deadline"), str) and body["deadline"].strip():
            try:
                datetime.fromisoformat(body["deadline"].strip().replace("Z", "+00:00"))
                user_data["deadline"] = body["deadline"].strip()
            except ValueError:
                pass
        if isinstance(body.get("deadlines"), dict):
            for subj, raw_dl in body["deadlines"].items():
                if isinstance(raw_dl, str) and raw_dl.strip():
                    try:
                        datetime.fromisoformat(raw_dl.strip().replace("Z", "+00:00"))
                        user_data["deadlines"][str(subj).strip().lower()] = raw_dl.strip()
                    except ValueError:
                        pass
        write_user_data(user, user_data)
        total = len(user_data["completions"])

    return jsonify({"imported": added, "total_completions": total}), 200


@app.get("/")
@app.get("/<path:path>")
def serve_spa(path=""):
    if path.startswith("api/"):
        return jsonify({"error": "not found"}), 404
    if not FRONTEND_DIST.exists():
        return jsonify({"message": "Frontend not built yet. Run Vite dev server or npm run build."}), 200
    target = FRONTEND_DIST / path
    if path and target.is_file():
        return send_from_directory(FRONTEND_DIST, path)
    return send_from_directory(FRONTEND_DIST, "index.html")


if __name__ == "__main__":
    app.run(port=5001, debug=True)