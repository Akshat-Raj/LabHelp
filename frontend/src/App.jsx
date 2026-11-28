import { useEffect, useRef, useState } from "react";
import Editor from "@monaco-editor/react";
import DeadlineTimers from "./components/DeadlineTimers.jsx";
import DashboardView from "./components/DashboardView.jsx";
import {
  describeIssue,
  formatBreakdown,
  formatClock,
  formatDuration,
  formatTimestamp,
  getLiveCooldown,
  getSubjectTimerState,
  parseCommand,
  programFileLabel,
} from "./utils/recallUtils.js";

const MONACO_LANG = { tcl: "tcl", python: "python", c: "c", cpp: "cpp", java: "java", awk: "plaintext" };
const LARGE_INSERT_LIMIT = 20;
const MAX_LIVES = 3;

function getOverrideMinsMap() {
  const params = new URLSearchParams(window.location.search);
  const parseNum = (v) => (v !== null && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : null);
  const globalMins = parseNum(params.get("mins"));
  return {
    global: globalMins,
    aiml: parseNum(params.get("mins_aiml")) ?? globalMins,
    cn: parseNum(params.get("mins_cn")) ?? globalMins,
  };
}

export default function App() {
  const [themePref, setThemePref] = useState(() => localStorage.getItem("recall_theme") || "auto");
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
  );

  const [authChecked, setAuthChecked] = useState(false);
  const [user, setUser] = useState(null);
  const [devDefaultAuth, setDevDefaultAuth] = useState(false);
  const [loginUser, setLoginUser] = useState("");
  const [loginPass, setLoginPass] = useState("");
  const [loginError, setLoginError] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);

  const [programs, setPrograms] = useState([]);
  const [progressData, setProgressData] = useState({
    completions: [],
    counts: {},
    capped_done: 0,
    total_goal: 0,
    target_rounds: 3,
    rounds_done: 0,
    round_bonuses: { "1": 500, "2": 750, "3": 1000 },
    total_points: 0,
    latest: {},
    best: {},
    rewards: { round_1: "", round_2: "", round_3: "" },
    deadline: "",
    deadlines: {},
    subjects: {},
    cooldowns: { cooldown_minutes: 60, suspended: {}, suspend_at: {}, next_unlock_at: {}, programs: {} },
    streak_days: 0,
    scoreboard: {},
  });
  const [rewardDrafts, setRewardDrafts] = useState({ round_1: "", round_2: "", round_3: "" });
  const [rewardSavedMsg, setRewardSavedMsg] = useState("");
  const [savingDeadlineSubj, setSavingDeadlineSubj] = useState("");
  const [importMsg, setImportMsg] = useState("");
  const importInputRef = useRef(null);

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [focusMode, setFocusMode] = useState(false);
  const [showDashboard, setShowDashboard] = useState(false);
  const [showOutput, setShowOutput] = useState(true);
  const [outputBlocks, setOutputBlocks] = useState([]);
  const [zoomedImg, setZoomedImg] = useState(null);

  const [active, setActive] = useState(null);
  const [mode, setMode] = useState("normal");
  const [lives, setLives] = useState(MAX_LIVES);
  const [allowRenames, setAllowRenames] = useState(true);
  const [attemptId, setAttemptId] = useState(null);
  const [startingAttempt, setStartingAttempt] = useState(false);
  const [typingActive, setTypingActive] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  const [command, setCommand] = useState("");
  const [commandError, setCommandError] = useState("");
  const [actionError, setActionError] = useState("");
  const [strictNotice, setStrictNotice] = useState("");
  const [blockedPastes, setBlockedPastes] = useState(0);
  const [code, setCode] = useState("");
  const [result, setResult] = useState(null);
  const [reference, setReference] = useState(null);
  const [busy, setBusy] = useState(false);

  const editorRef = useRef(null);
  const monacoRef = useRef(null);
  const editorBoxRef = useRef(null);
  const activeRef = useRef(null);
  const modeRef = useRef(mode);
  const attemptIdRef = useRef(attemptId);
  const typingStartedAtRef = useRef(null);
  const blockedPastesRef = useRef(0);
  const keystrokeCountRef = useRef(0);
  const attemptSeqRef = useRef(0);
  const isRevertingRef = useRef(false);
  const checkRef = useRef(null);
  const lastAutoRefreshRef = useRef(0);

  activeRef.current = active;
  modeRef.current = mode;
  attemptIdRef.current = attemptId;

  const isDark = themePref === "dark" || (themePref === "auto" && systemDark);

  useEffect(() => {
    const onFocus = focusMode && Boolean(user) && !showDashboard;
    document.body.classList.toggle("focus", onFocus);
    return () => document.body.classList.remove("focus");
  }, [focusMode, user, showDashboard]);

  useEffect(() => {
    const root = document.documentElement;
    if (themePref === "auto") {
      root.removeAttribute("data-theme");
      localStorage.removeItem("recall_theme");
    } else {
      root.setAttribute("data-theme", themePref);
      localStorage.setItem("recall_theme", themePref);
    }
  }, [themePref]);

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const onChange = (e) => setSystemDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  function handleUnauthorized() {
    setUser(null);
    setActive(null);
    setAttemptId(null);
    setPrograms([]);
  }

  async function refreshProgress() {
    try {
      const r = await fetch("/api/progress");
      if (r.status === 401) return handleUnauthorized();
      if (r.ok) {
        const data = await r.json();
        setProgressData(data);
        setRewardDrafts(data.rewards || { round_1: "", round_2: "", round_3: "" });
      }
    } catch {
      // Ignore transient network errors
    }
  }

  async function loadWorkspaceData() {
    try {
      const r = await fetch("/api/programs");
      if (r.status === 401) return handleUnauthorized();
      const list = await r.json();
      setPrograms(list);
      await refreshProgress();
      if (list.length > 0 && !activeRef.current) {
        await startAttempt(list[0], "normal", allowRenames);
      }
    } catch {
      setCommandError("Can't reach the backend. Is it running?");
    }
  }

  useEffect(() => {
    fetch("/api/me")
      .then((r) => r.json())
      .then((data) => {
        setDevDefaultAuth(Boolean(data.dev_default_auth));
        if (data.authenticated && data.user) {
          setUser(data.user);
          loadWorkspaceData();
        }
      })
      .catch(() => setLoginError("Can't reach the backend server."))
      .finally(() => setAuthChecked(true));
  }, []);

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 5000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (!user) return;
    const cd = progressData.cooldowns;
    const progsCd = cd?.programs || {};
    const anyExpired = Object.values(progsCd).some(
      (st) => st.locked && st.unlocks_at && nowMs >= new Date(st.unlocks_at).getTime()
    );
    const anySuspendCrossed = Object.entries(cd?.suspend_at || {}).some(
      ([subj, iso]) => iso && !cd?.suspended?.[subj] && nowMs >= new Date(iso).getTime()
    );
    if (anyExpired || anySuspendCrossed) {
      if (Date.now() - lastAutoRefreshRef.current >= 8000) {
        lastAutoRefreshRef.current = Date.now();
        refreshProgress();
      }
    }
  }, [nowMs, user, progressData.cooldowns]);

  useEffect(() => {
    if (!typingActive || !typingStartedAtRef.current) return;
    const id = setInterval(() => {
      if (typingStartedAtRef.current) {
        setElapsedSeconds((Date.now() - typingStartedAtRef.current) / 1000);
      }
    }, 500);
    return () => clearInterval(id);
  }, [typingActive]);

  useEffect(() => {
    if (!zoomedImg) return;
    const onKey = (e) => {
      if (e.key === "Escape") setZoomedImg(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoomedImg]);

  function flagBlockedPaste(message) {
    blockedPastesRef.current += 1;
    setBlockedPastes(blockedPastesRef.current);
    setStrictNotice(message);
  }

  const editorVisible = Boolean(user) && Boolean(active) && !showDashboard;

  useEffect(() => {
    const el = editorBoxRef.current;
    if (!el) return;

    const onCaptureEvent = (e) => {
      if (modeRef.current !== "strict") return;
      e.preventDefault();
      e.stopPropagation();
      if (e.type === "paste" || e.type === "drop") {
        flagBlockedPaste("Paste/drop blocked in strict mode. Start a new attempt to qualify.");
      }
    };

    const onBeforeInput = (e) => {
      if (modeRef.current !== "strict") return;
      if (e.inputType === "insertFromPaste" || e.inputType === "insertFromDrop") {
        e.preventDefault();
        e.stopPropagation();
        flagBlockedPaste("Paste blocked in strict mode. Start a new attempt to qualify.");
      }
    };

    const onFindHoverCapture = (e) => {
      if (!(e.target instanceof Element)) return;
      const btn = e.target.closest(".find-widget .button, .find-widget .monaco-custom-toggle, .find-widget .action-label");
      if (!btn) return;
      if (btn.hasAttribute("title")) btn.removeAttribute("title");
      if (e.target.hasAttribute("title")) e.target.removeAttribute("title");
      e.stopPropagation();
    };

    const blockedEvents = ["paste", "copy", "cut", "drop", "contextmenu"];
    blockedEvents.forEach((ev) => el.addEventListener(ev, onCaptureEvent, true));
    el.addEventListener("beforeinput", onBeforeInput, true);
    el.addEventListener("mouseover", onFindHoverCapture, true);
    return () => {
      blockedEvents.forEach((ev) => el.removeEventListener(ev, onCaptureEvent, true));
      el.removeEventListener("beforeinput", onBeforeInput, true);
      el.removeEventListener("mouseover", onFindHoverCapture, true);
    };
  }, [editorVisible]);

  async function onLogin(e) {
    e.preventDefault();
    setLoginBusy(true);
    setLoginError("");
    try {
      const r = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: loginUser, password: loginPass }),
      });
      const data = await r.json();
      if (!r.ok) {
        setLoginError(data.error || "Login failed");
        return;
      }
      setUser(data.user);
      setLoginPass("");
      await loadWorkspaceData();
    } catch {
      setLoginError("Can't reach the backend server.");
    } finally {
      setLoginBusy(false);
    }
  }

  async function onLogout() {
    await fetch("/api/logout", { method: "POST" }).catch(() => {});
    handleUnauthorized();
    setShowDashboard(false);
  }

  function clearMarkers() {
    const monaco = monacoRef.current;
    const editor = editorRef.current;
    if (monaco && editor) monaco.editor.setModelMarkers(editor.getModel(), "recall", []);
  }

  function resetEditorContent() {
    setCode("");
    const model = editorRef.current?.getModel();
    if (model) {
      isRevertingRef.current = true;
      try {
        model.setValue("");
      } finally {
        isRevertingRef.current = false;
      }
    }
    clearMarkers();
  }

  async function fetchNormalReference(pid, id, seq) {
    try {
      const r = await fetch(`/api/programs/${pid}/reference?attempt_id=${encodeURIComponent(id)}`);
      if (r.status === 401) return handleUnauthorized();
      if (!r.ok) return;
      const data = await r.json();
      if (seq === attemptSeqRef.current) {
        setReference(data.code);
      }
    } catch {
      // User can retry via Show ref
    }
  }

  async function startAttempt(program, nextMode, nextAllowRenames = allowRenames) {
    const seq = ++attemptSeqRef.current;
    setShowDashboard(false);
    setActive(program);
    setMode(nextMode);
    setLives(MAX_LIVES);
    setAllowRenames(nextAllowRenames);
    modeRef.current = nextMode;
    setAttemptId(null);
    attemptIdRef.current = null;
    setStartingAttempt(true);
    setTypingActive(false);
    setElapsedSeconds(0);
    typingStartedAtRef.current = null;
    keystrokeCountRef.current = 0;
    setResult(null);
    setReference(null);
    setOutputBlocks([]);
    setZoomedImg(null);
    setShowOutput(true);
    setCommandError("");
    setActionError("");
    setStrictNotice("");
    blockedPastesRef.current = 0;
    setBlockedPastes(0);
    resetEditorContent();

    try {
      const r = await fetch("/api/attempts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          program_id: program.id,
          mode: nextMode,
          allow_renames: nextAllowRenames,
        }),
      });
      if (r.status === 401) return handleUnauthorized();
      const data = await r.json();
      if (seq !== attemptSeqRef.current) return;
      if (!r.ok) {
        setActionError(data.error || "Could not start attempt.");
        return;
      }
      setAttemptId(data.attempt_id);
      attemptIdRef.current = data.attempt_id;
      if (nextMode === "normal") {
        setOutputBlocks(data.output || []);
        fetchNormalReference(program.id, data.attempt_id, seq);
      }
    } catch {
      if (seq === attemptSeqRef.current) {
        setActionError("Can't reach the backend server.");
      }
    } finally {
      if (seq === attemptSeqRef.current) setStartingAttempt(false);
    }
  }

  function resolveMode(pid, desiredMode) {
    if (desiredMode !== "strict") return desiredMode;
    const cd = getLiveCooldown(progressData.cooldowns?.programs?.[pid], nowMs);
    return cd.locked ? "normal" : "strict";
  }

  function select(p) {
    startAttempt(p, resolveMode(p.id, mode), allowRenames);
  }

  function switchMode(nextMode) {
    if (!active || nextMode === mode) return;
    if (nextMode === "strict" && getLiveCooldown(progressData.cooldowns?.programs?.[active.id], nowMs).locked) {
      return;
    }
    startAttempt(active, nextMode, allowRenames);
  }

  function toggleAllowRenames() {
    const next = !allowRenames;
    if (mode === "strict" && active) {
      startAttempt(active, resolveMode(active.id, "strict"), next);
    } else {
      setAllowRenames(next);
    }
  }

  function onCommand(e) {
    e.preventDefault();
    const p = parseCommand(command, programs);
    if (p) {
      select(p);
      setCommand("");
    } else {
      setCommandError(`No program matches "${command}". Try: cn 1, cn 1 udp, or aiml 3.`);
    }
  }

  function applyMarkers(issues) {
    const monaco = monacoRef.current;
    const editor = editorRef.current;
    if (!monaco || !editor) return;
    const model = editor.getModel();
    const markers = issues.map((i) => {
      const line = Math.min(Math.max(i.line, 1), model.getLineCount());
      return {
        startLineNumber: line,
        endLineNumber: line,
        startColumn: 1,
        endColumn: model.getLineMaxColumn(line),
        severity: i.kind === "missing" ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Error,
        message: describeIssue(i),
      };
    });
    monaco.editor.setModelMarkers(model, "recall", markers);
  }

  function handleEditorChange(value) {
    const next = value ?? "";
    setCode(next);
    clearMarkers();
    if (!typingStartedAtRef.current && next.length > 0 && !isRevertingRef.current && attemptIdRef.current) {
      typingStartedAtRef.current = Date.now();
      setTypingActive(true);
      setElapsedSeconds(0);
      fetch(`/api/attempts/${encodeURIComponent(attemptIdRef.current)}/start`, { method: "POST" }).catch(() => {});
    }
  }

  async function check() {
    if (!active || !attemptId) return;
    setBusy(true);
    setActionError("");
    try {
      const r = await fetch("/api/compare", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attempt_id: attemptId,
          attempt: code,
          blocked_pastes: blockedPastesRef.current,
          keystroke_count: keystrokeCountRef.current,
          allow_renames: allowRenames,
        }),
      });
      if (r.status === 401) return handleUnauthorized();
      const data = await r.json();
      if (!r.ok) {
        setActionError(data.error || "Comparison failed.");
        return;
      }
      setResult(data);
      applyMarkers(data.issues || []);
      if (data.completed && data.completion) {
        setTypingActive(false);
        setElapsedSeconds(data.completion.duration_seconds);
        if (data.output) {
          setOutputBlocks(data.output);
          setShowOutput(true);
        }
        refreshProgress();
      } else if (data.mode === "strict" && (!data.clean || data.disqualified_reason)) {
        setLives((v) => Math.max(0, v - 1));
      }
    } catch {
      setActionError("Can't reach the backend server.");
    } finally {
      setBusy(false);
    }
  }

  async function toggleReference() {
    if (mode === "strict" || !active || !attemptId) return;
    if (reference !== null) return setReference(null);
    setActionError("");
    try {
      const r = await fetch(`/api/programs/${active.id}/reference?attempt_id=${encodeURIComponent(attemptId)}`);
      if (r.status === 401) return handleUnauthorized();
      const data = await r.json();
      if (!r.ok) {
        setActionError(data.error || "Could not load reference.");
        return;
      }
      setReference(data.code);
    } catch {
      setActionError("Can't reach the backend server.");
    }
  }

  async function saveRewards(e) {
    e.preventDefault();
    setRewardSavedMsg("");
    try {
      const r = await fetch("/api/rewards", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rewards: rewardDrafts }),
      });
      if (r.status === 401) return handleUnauthorized();
      if (r.ok) {
        await refreshProgress();
        setRewardSavedMsg("Saved!");
        setTimeout(() => setRewardSavedMsg(""), 2500);
      }
    } catch {
      setRewardSavedMsg("Failed to save");
    }
  }

  async function updateSubjectDeadline(subjectKey, nextIso) {
    setSavingDeadlineSubj(subjectKey);
    try {
      const r = await fetch("/api/rewards", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deadlines: { [subjectKey]: nextIso } }),
      });
      if (r.status === 401) return handleUnauthorized();
      if (r.ok) {
        await refreshProgress();
      }
    } catch {
      setActionError("Could not update deadline.");
    } finally {
      setSavingDeadlineSubj("");
    }
  }

  async function handleImportBackup(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setImportMsg("");
    try {
      const parsed = JSON.parse(await file.text());
      const r = await fetch("/api/progress/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(parsed),
      });
      if (r.status === 401) return handleUnauthorized();
      const data = await r.json();
      if (!r.ok) {
        setImportMsg(data.error || "Import failed");
        return;
      }
      await refreshProgress();
      setImportMsg(`Imported ${data.imported} completion(s) (${data.total_completions} total).`);
    } catch {
      setImportMsg("Invalid backup JSON file.");
    }
  }

  function goTo(line) {
    const editor = editorRef.current;
    if (!editor) return;
    const n = Math.min(Math.max(line, 1), editor.getModel().getLineCount());
    editor.revealLineInCenter(n);
    editor.setPosition({ lineNumber: n, column: 1 });
    editor.focus();
  }

  function handleEditorMount(editor, monaco) {
    editorRef.current = editor;
    monacoRef.current = monaco;

    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
      checkRef.current?.();
    });

    editor.onKeyDown((e) => {
      const isModifierOnly =
        e.keyCode === monaco.KeyCode.Shift ||
        e.keyCode === monaco.KeyCode.Ctrl ||
        e.keyCode === monaco.KeyCode.Alt ||
        e.keyCode === monaco.KeyCode.Meta;

      if (modeRef.current === "strict") {
        const mod = e.ctrlKey || e.metaKey;
        const isPasteKey =
          (mod && e.keyCode === monaco.KeyCode.KeyV) ||
          (e.shiftKey && e.keyCode === monaco.KeyCode.Insert);
        const isCopyOrCutKey =
          mod && (e.keyCode === monaco.KeyCode.KeyC || e.keyCode === monaco.KeyCode.KeyX);
        if (isPasteKey || isCopyOrCutKey) {
          e.preventDefault();
          e.stopPropagation();
          if (isPasteKey) {
            flagBlockedPaste("Paste shortcut blocked in strict mode. Start a new attempt to qualify.");
          }
          return;
        }
      }

      if (!isModifierOnly && !e.ctrlKey && !e.metaKey && !e.altKey) {
        keystrokeCountRef.current += 1;
      }
    });

    editor.onDidChangeModelContent((e) => {
      if (
        modeRef.current !== "strict" ||
        e.isFlush ||
        e.isUndoing ||
        e.isRedoing ||
        isRevertingRef.current
      ) {
        return;
      }
      if (e.changes.some((c) => c.text.length > LARGE_INSERT_LIMIT)) {
        flagBlockedPaste("Large insert (>20 chars) undone in strict mode. Start a new attempt to qualify.");
        queueMicrotask(() => {
          isRevertingRef.current = true;
          try {
            editor.trigger("strict-guard", "undo", null);
          } finally {
            isRevertingRef.current = false;
          }
        });
      }
    });
  }

  if (!authChecked) {
    return (
      <div className="auth-shell">
        <div className="box pad px">LOADING RECALL.LAB...</div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="auth-shell">
        <div className="box auth-box">
          <div className="win-title">
            <i className="dot" />
            <i className="dot" />
            <span className="t px">RECALL.LAB · SIGN IN</span>
          </div>
          <div className="pad">
            <form onSubmit={onLogin} className="auth-form">
              <h1>RECALL.LAB</h1>
              <p>Sign in to practice lab programs and track your 3 strict rounds.</p>
              <label htmlFor="u">Username</label>
              <input
                id="u"
                value={loginUser}
                onChange={(e) => setLoginUser(e.target.value)}
                autoComplete="username"
                required
              />
              <label htmlFor="p">Password</label>
              <input
                id="p"
                type="password"
                value={loginPass}
                onChange={(e) => setLoginPass(e.target.value)}
                autoComplete="current-password"
                required
              />
              {loginError && <div className="msg lose">{loginError}</div>}
              {devDefaultAuth && (
                <p className="dev-hint">
                  Dev accounts: <code>user1</code> / <code>user2</code> · password <code>labrecall</code>
                </p>
              )}
              <div className="mt">
                <button type="submit" className="btn" disabled={loginBusy}>
                  {loginBusy ? "SIGNING IN..." : "SIGN IN"}
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    );
  }

  const subjects = [...new Set(programs.map((p) => p.subject))];
  const counts = progressData.counts || {};
  const latestProgress = progressData.latest || {};
  const bestProgress = progressData.best || {};
  const targetRounds = progressData.target_rounds || 3;
  const totalGoal = progressData.total_goal || programs.length * targetRounds;
  const cappedDone = progressData.capped_done || 0;
  const subjectsMap = progressData.subjects || {};
  const deadlinesMap = progressData.deadlines || {};
  const overrideMins = getOverrideMinsMap();

  const subjectTimers = subjects
    .map((s) => {
      const count = programs.filter((p) => p.subject === s).length;
      const info = subjectsMap[s] || {};
      const done = info.capped_done ?? 0;
      const goal = info.total_goal ?? count * targetRounds;
      const deadline = info.deadline || deadlinesMap[s] || progressData.deadline;
      const ov = s in overrideMins ? overrideMins[s] : overrideMins.global;
      return {
        subject: s,
        label: s.toUpperCase(),
        done,
        goal,
        roundsDone: info.rounds_done ?? 0,
        deadline,
        state: getSubjectTimerState({
          subject: s,
          label: s.toUpperCase(),
          done,
          goal,
          deadlineIso: deadline,
          nowMs,
          overrideMins: ov,
        }),
      };
    })
    .sort((a, b) => new Date(a.deadline || 0).getTime() - new Date(b.deadline || 0).getTime());

  const subjectTimerByKey = Object.fromEntries(subjectTimers.map((t) => [t.subject, t]));
  const lastDone = active ? latestProgress[active.id] : null;
  const bestDone = active ? bestProgress[active.id] : null;
  const cooldownMap = progressData.cooldowns?.programs || {};
  const cooldownSuspended = progressData.cooldowns?.suspended || {};
  const cooldownMinsConfigured = progressData.cooldowns?.cooldown_minutes ?? 60;
  const activeCd = active ? getLiveCooldown(cooldownMap[active.id], nowMs) : { locked: false, nextUp: false, minsLeft: 0 };
  const isStrict = mode === "strict";
  const hasOutput = outputBlocks.length > 0;
  const curBadge = active ? `${active.subject.toUpperCase()}-${active.number}` : "---";
  const goalPct = totalGoal ? Math.min(100, Math.round((100 * cappedDone) / totalGoal)) : 0;
  const themeBtnLabel = isDark ? "LIGHT MODE" : "NIGHT MODE";
  checkRef.current = () => {
    if (!busy && !startingAttempt && attemptId && code.trim() && !result?.completed) {
      check();
    }
  };

  return (
    <div className="wrap">
      <header className="box bar px">
        <div className="hearts-wrap">
          <div className="hearts" aria-label={`Lives: ${lives} of ${MAX_LIVES}`}>
            {[0, 1, 2].map((i) => (
              <span key={i} className={`heart${i < lives ? "" : " off"}`} />
            ))}
          </div>
          <span className="stat">
            {user.toUpperCase()} · R{progressData.rounds_done || 0}/3
          </span>
        </div>

        <div className="stat">PROGRAM {curBadge}</div>

        <div className="hud-actions">
          <span className="stat">SCORE: {String(progressData.total_points || 0).padStart(4, "0")}</span>
          <button
            type="button"
            className="btn alt sm"
            aria-pressed={showDashboard}
            onClick={() => setShowDashboard((v) => !v)}
          >
            {showDashboard ? "WORKSPACE" : "DASHBOARD"}
          </button>
          <button type="button" className="btn alt sm" onClick={onLogout}>
            LOGOUT
          </button>
        </div>
      </header>

      <section className="box hero">
        <div className="hero-copy">
          <h1>RECALL.LAB</h1>
          <p>Type it from memory. Find the first wrong line, fix it, and repeat until you can do it cold.</p>
        </div>
        <DeadlineTimers
          timers={subjectTimers}
          onUpdateDeadline={updateSubjectDeadline}
          savingSubject={savingDeadlineSubj}
        />
      </section>

      <div className="grid">
        <aside className="box side">
          <div className="win-title">
            <i className="dot" />
            <i className="dot" />
            <span className="t px">Programs</span>
          </div>
          <div className="pad">
            <div className="sub" style={{ marginTop: 0 }}>
              Goal: {targetRounds} clean runs each
            </div>
            <div className="meter" title={`${cappedDone} of ${totalGoal} runs done`}>
              <i style={{ width: `${goalPct}%` }} />
            </div>
            <div className="hint">
              {cappedDone} of {totalGoal} runs done
            </div>

            <form onSubmit={onCommand} className="command">
              <label htmlFor="cmd">Jump to program</label>
              <input
                id="cmd"
                value={command}
                onChange={(e) => {
                  setCommand(e.target.value);
                  setCommandError("");
                }}
                placeholder="cn program 1 / aiml 3"
              />
              {commandError && <div className="msg lose">{commandError}</div>}
            </form>

            {subjects.map((s) => {
              const subjProgs = programs.filter((p) => p.subject === s);
              const timer = subjectTimerByKey[s];
              const subHeading = s === "cn" ? "CN / NS2" : s === "aiml" ? "AIML / Python" : s.toUpperCase();
              const subjCdList = subjProgs.map((p) => ({
                p,
                cd: getLiveCooldown(cooldownMap[p.id], nowMs),
              }));
              const unlockedCount = subjCdList.filter((item) => !item.cd.locked).length;
              const nextUpItem = subjCdList.find((item) => item.cd.nextUp);
              return (
                <div key={s}>
                  <div className="sub">
                    <span>{subHeading}</span>
                    {timer && (
                      <span
                        className={`tag${
                          timer.state.complete
                            ? " done"
                            : timer.state.level === "hot" || timer.state.level === "crit" || timer.state.level === "over"
                              ? " warn"
                              : ""
                        }`}
                      >
                        {timer.state.paceText}
                      </span>
                    )}
                  </div>
                  {unlockedCount === 1 && nextUpItem && (
                    <div className="hint" style={{ marginBottom: 6 }}>
                      All others cooling down — {nextUpItem.p.number} opened early.
                    </div>
                  )}
                  <div className="list">
                    {subjCdList.map(({ p, cd }) => {
                      const cnt = counts[p.id] || 0;
                      const isOn = !showDashboard && active?.id === p.id;
                      const tagCls = cnt >= targetRounds ? "tag done" : cnt > 0 ? "tag mid" : "tag";
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className={`prog${cd.locked ? " is-locked" : ""}`}
                          aria-pressed={isOn}
                          title={cd.locked ? `Strict available in ${cd.minsLeft} min (normal mode open)` : undefined}
                          onClick={() => select(p)}
                        >
                          <span className="prog-info">
                            <span className="prog-name">
                              {p.number}. {p.title}
                            </span>
                            {cd.locked && <span className="prog-wait">available in {cd.minsLeft} min</span>}
                          </span>
                          <span className="prog-badges">
                            {cd.nextUp && <span className="tag next-up">next up</span>}
                            <span className={tagCls} title={`${cnt} of ${targetRounds} strict runs`}>
                              {cnt}/{targetRounds}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </aside>

        <main className="box">
          <div className="win-title">
            <i className="dot" />
            <i className="dot" />
            <span className="t px" id="wtitle">
              {showDashboard ? "dashboard.sys" : programFileLabel(active)}
            </span>
          </div>

          <div className="pad">
            {showDashboard ? (
              <DashboardView
                user={user}
                programs={programs}
                progressData={progressData}
                subjectTimers={subjectTimers}
                rewardDrafts={rewardDrafts}
                setRewardDrafts={setRewardDrafts}
                rewardSavedMsg={rewardSavedMsg}
                saveRewards={saveRewards}
                importMsg={importMsg}
                importInputRef={importInputRef}
                handleImportBackup={handleImportBackup}
                onSelectProgram={select}
                onBackToWorkspace={() => setShowDashboard(false)}
                themeBtnLabel={themeBtnLabel}
                onToggleTheme={() => setThemePref(isDark ? "light" : "dark")}
              />
            ) : !active ? (
              <div className="empty-box">
                <h2 className="px">READY WHEN YOU ARE</h2>
                <p>Select a program on the left or type a command like <code>cn program 1</code> or <code>aiml 3</code>.</p>
              </div>
            ) : (
              <>
                <div className="row">
                  <div className="seg" role="group" aria-label="Mode">
                    <button
                      type="button"
                      aria-pressed={!isStrict}
                      onClick={() => switchMode("normal")}
                    >
                      NORMAL
                    </button>
                    <button
                      type="button"
                      aria-pressed={isStrict}
                      disabled={activeCd.locked}
                      title={activeCd.locked ? `Available in ${activeCd.minsLeft} min` : undefined}
                      onClick={() => switchMode("strict")}
                    >
                      STRICT
                    </button>
                  </div>

                  <span className={`tag${activeCd.locked ? " next-up" : isStrict ? (blockedPastes > 0 ? " warn" : " mid") : ""}`}>
                    {activeCd.locked
                      ? `available in ${activeCd.minsLeft}m · normal open`
                      : isStrict
                        ? "reference hidden, paste off"
                        : "reference visible"}
                  </span>

                  <label
                    className="rename-check"
                    title={isStrict ? "Toggling restarts strict attempt" : "Allow consistent identifier renames"}
                  >
                    <input
                      type="checkbox"
                      checked={allowRenames}
                      onChange={toggleAllowRenames}
                      disabled={startingAttempt}
                    />
                    <span>Allow renames</span>
                  </label>

                  <button
                    type="button"
                    className="btn alt sm"
                    aria-pressed={focusMode}
                    onClick={() => setFocusMode((v) => !v)}
                  >
                    {focusMode ? "UNFOCUS" : "FOCUS"}
                  </button>

                  <button
                    type="button"
                    className="btn alt sm"
                    onClick={() => setThemePref(isDark ? "light" : "dark")}
                  >
                    {themeBtnLabel}
                  </button>

                  <span className="sp px" title="Typing stopwatch (starts at first keystroke)">
                    {typingActive || elapsedSeconds > 0 ? formatClock(elapsedSeconds) : "00:00"}
                    {active.par_seconds ? ` / PAR ${formatClock(active.par_seconds)}` : ""}
                  </span>
                </div>

                <div className="prog-head">
                  <h2>{active.title}</h2>
                  <div className="prog-meta">
                    {active.subject} program {active.number} in {active.language} · {counts[active.id] || 0}/{targetRounds} strict runs
                    {bestDone && <> · best {formatDuration(bestDone.duration_seconds)}</>}
                    {lastDone && <> · last {formatTimestamp(lastDone.completed_at)}</>}
                  </div>
                </div>

                {activeCd.locked && !result?.completed && (
                  <div className="say bad" style={{ marginBottom: 12 }}>
                    * Strict mode is on cooldown: available in {activeCd.minsLeft} min.
                    <small>
                      Normal mode stays open for review, or pick another program in the sidebar (each subject keeps at least one open).
                    </small>
                  </div>
                )}

                {actionError && (
                  <div className="say bad">
                    * Action could not complete.
                    <small>{actionError}</small>
                  </div>
                )}
                {strictNotice && (
                  <div className="say bad">
                    * Paste protection triggered.
                    <small>{strictNotice}</small>
                  </div>
                )}

                <div className="panes">
                  <div className="box pane-box">
                    <div className="win-title">
                      <span className="t px">Your code</span>
                    </div>
                    <div className="pane-editor" ref={editorBoxRef}>
                      <Editor
                        language={MONACO_LANG[active.language] || "plaintext"}
                        value={code}
                        onChange={handleEditorChange}
                        beforeMount={(monaco) => {
                          monaco.editor.defineTheme("recall-code-light", {
                            base: "vs-dark",
                            inherit: true,
                            rules: [],
                            colors: {
                              "editor.background": "#141c15",
                              "editor.foreground": "#e8f3e3",
                              "editor.lineHighlightBackground": "#1f2b20",
                              "editorCursor.foreground": "#dfe4b4",
                              "editorLineNumber.foreground": "#7d937e",
                            },
                          });
                          monaco.editor.defineTheme("recall-code-dark", {
                            base: "vs-dark",
                            inherit: true,
                            rules: [],
                            colors: {
                              "editor.background": "#05090a",
                              "editor.foreground": "#d6f2c4",
                              "editor.lineHighlightBackground": "#141a1b",
                              "editorCursor.foreground": "#6cc4f0",
                              "editorLineNumber.foreground": "#6c8772",
                            },
                          });
                        }}
                        onMount={handleEditorMount}
                        theme={isDark ? "recall-code-dark" : "recall-code-light"}
                        options={{
                          fontFamily: "'Space Mono', ui-monospace, Menlo, monospace",
                          fontSize: focusMode ? 15 : 13,
                          lineHeight: focusMode ? 23 : 20,
                          tabSize: 4,
                          insertSpaces: true,
                          detectIndentation: false,
                          minimap: { enabled: false },
                          quickSuggestions: false,
                          suggestOnTriggerCharacters: false,
                          wordBasedSuggestions: "off",
                          parameterHints: { enabled: false },
                          scrollBeyondLastLine: false,
                          padding: { top: 10, bottom: 10 },
                          contextmenu: !isStrict,
                          dragAndDrop: !isStrict,
                          dropIntoEditor: { enabled: !isStrict },
                        }}
                      />
                    </div>
                  </div>

                  {!(focusMode && isStrict) && (
                    <div className="box pane-box">
                      <div className="win-title">
                        <span className="t px">{isStrict ? "Locked" : "Reference"}</span>
                      </div>
                      {isStrict ? (
                        <div className="ref hidden">Reference hidden in strict mode</div>
                      ) : reference === null ? (
                        <div className="ref hidden">Reference hidden — click Show ref to view</div>
                      ) : (
                        <pre className="ref">{reference}</pre>
                      )}
                    </div>
                  )}
                </div>

                <div className="row mt">
                  <button
                    type="button"
                    className="btn"
                    onClick={check}
                    disabled={busy || startingAttempt || !attemptId || !code.trim() || Boolean(result?.completed)}
                  >
                    {busy ? "CHECKING..." : "CHECK"}
                  </button>
                  <span className="hint">Ctrl+Enter to check</span>
                  <button
                    type="button"
                    className="btn alt"
                    onClick={() => startAttempt(active, resolveMode(active.id, mode), allowRenames)}
                    disabled={startingAttempt}
                  >
                    RESET
                  </button>
                  {!isStrict && (
                    <button
                      type="button"
                      className="btn alt"
                      aria-pressed={reference !== null}
                      onClick={toggleReference}
                      disabled={!attemptId || startingAttempt}
                    >
                      {reference === null ? "SHOW REF" : "HIDE REF"}
                    </button>
                  )}
                  {hasOutput && (
                    <button
                      type="button"
                      className="btn alt"
                      aria-pressed={showOutput}
                      onClick={() => setShowOutput((v) => !v)}
                    >
                      {showOutput ? "HIDE OUTPUT" : "SHOW OUTPUT"}
                    </button>
                  )}
                </div>

                {result && (
                  <section aria-live="polite">
                    {result.clean ? (
                      result.completed && result.completion ? (
                        <>
                          <div className="say ok">
                            * Clean run. +{result.completion.points} pts in{" "}
                            {formatDuration(result.completion.duration_seconds)}.
                            <small>
                              Counted: run #{result.completion.breakdown?.completion_number || 1} ({counts[active.id] || 0} of{" "}
                              {targetRounds} for this program).
                              {cooldownSuspended[active.subject] || cooldownMinsConfigured <= 0
                                ? " Deadline sprint window active — no cooldown lock."
                                : activeCd.nextUp
                                  ? " All other programs in this subject are cooling down — this stays open (next up)."
                                  : activeCd.locked
                                    ? ` Strict cooldown: available in ${activeCd.minsLeft} min (Normal mode stays open; free sprint after 9 PM IST).`
                                    : ""}
                            </small>
                          </div>
                          <div className="breakdown">
                            {formatBreakdown(result.completion.breakdown).map((label, idx) => (
                              <span key={idx} className="tag">
                                {label}
                              </span>
                            ))}
                            {result.completion.unlocked_rounds?.map((ur) => (
                              <span key={ur.round} className="tag done">
                                Round {ur.round} bonus +{ur.bonus} · {progressData.rewards?.[`round_${ur.round}`]}
                              </span>
                            ))}
                          </div>
                        </>
                      ) : result.mode === "strict" ? (
                        <div className="say bad">
                          * Strict run not counted.
                          <small>{result.disqualified_reason}</small>
                        </div>
                      ) : (
                        <div className="say ok">
                          * Clean run. Every token matches.
                          <small>Practice run. Switch to STRICT to make it count toward {targetRounds} runs.</small>
                        </div>
                      )
                    ) : (
                      <>
                        <div className="say bad">
                          * {result.issues.length} {result.issues.length === 1 ? "line" : "lines"} to fix ({result.accuracy}% matched).
                          <small>
                            {result.mode === "strict"
                              ? "Review the red lines, then try again. A life was used."
                              : "Compare with the reference panel, fix the marked lines, and check again."}
                          </small>
                        </div>
                        <div className="diff-box">
                          {result.issues.map((i, k) => (
                            <button
                              key={k}
                              type="button"
                              className={`ln ln-btn ${i.kind === "missing" ? "miss" : "bad"}`}
                              onClick={() => goTo(i.line)}
                            >
                              <span>{describeIssue(i)}</span>
                              <span className="ln-where">
                                line {i.line}
                                {i.ref_text ? ` · expected line ${i.ref_line}: ${i.ref_text}` : ""}
                              </span>
                            </button>
                          ))}
                        </div>
                      </>
                    )}

                    {result.renames?.length > 0 && (
                      <div className="diff-box">
                        {result.renames.map((rn, idx) => (
                          <div key={idx} className="ln ok">
                            Renamed <code>{rn.from}</code> → <code>{rn.to}</code> (consistent rename accepted)
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                )}

                <div className="sub">Expected output</div>
                {hasOutput ? (
                  showOutput && (
                    <div className="out-wrap">
                      {outputBlocks.map((blk, idx) =>
                        blk.type === "image" ? (
                          <button
                            key={idx}
                            type="button"
                            className="out-img-btn"
                            onClick={() => setZoomedImg(blk.src)}
                            title="Click to zoom"
                          >
                            <img src={`/api/assets/${encodeURIComponent(blk.src)}`} alt={`${active.title} output`} />
                          </button>
                        ) : (
                          <pre key={idx} className="out-text">
                            {blk.content}
                          </pre>
                        )
                      )}
                    </div>
                  )
                ) : (
                  <pre className="out-wrap">
                    {isStrict
                      ? "Expected output unlocks after you pass in strict mode."
                      : "No expected output attached for this program."}
                  </pre>
                )}
              </>
            )}
          </div>
        </main>
      </div>

      {zoomedImg && (
        <div
          className="lightbox"
          onClick={() => setZoomedImg(null)}
          role="dialog"
          aria-modal="true"
          aria-label="Zoomed program output"
        >
          <button type="button" className="btn alt lightbox-close" onClick={() => setZoomedImg(null)}>
            CLOSE
          </button>
          <img
            src={`/api/assets/${encodeURIComponent(zoomedImg)}`}
            alt="Zoomed output"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  );
}
