import { useEffect, useRef, useState } from "react";
import Editor from "@monaco-editor/react";

const MONACO_LANG = { tcl: "tcl", python: "python", c: "c", cpp: "cpp", java: "java", awk: "plaintext" };
const LARGE_INSERT_LIMIT = 20;

function parseCommand(text, programs) {
  const m = text.trim().match(/^([a-z]+)\s*(?:program|prog|p|#)?\s*(\d+)(?:\s+([a-z0-9\s-]+))?$/i);
  if (!m) return null;
  const subject = m[1].toLowerCase();
  const number = Number(m[2]);
  const qualifier = m[3]?.trim().toLowerCase();
  const candidates = programs.filter((p) => p.subject.toLowerCase() === subject && p.number === number);
  if (!candidates.length) return null;
  if (!qualifier) return candidates[0];
  const parts = qualifier.split(/\s+/);
  return (
    candidates.find((p) => {
      const hay = `${p.id} ${p.title} ${p.language}`.toLowerCase();
      return parts.every((w) => hay.includes(w));
    }) || null
  );
}

function describe(i) {
  if (i.kind === "missing") return `Missing: ${i.expected}`;
  if (i.kind === "extra") return `Extra: ${i.got}`;
  if (i.kind === "moved") return `Out of order: ${i.got}`;
  return i.note ? `Wrote ${i.got}, expected ${i.expected} (${i.note.replace(/`/g, "")})` : `Wrote ${i.got}, expected ${i.expected}`;
}

function formatDuration(seconds) {
  if (typeof seconds !== "number" || Number.isNaN(seconds)) return "";
  if (seconds < 60) return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `${mins}m ${secs}s`;
}

function formatClock(seconds) {
  if (typeof seconds !== "number" || Number.isNaN(seconds)) return "0:00";
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

function formatTimestamp(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function formatBreakdown(b) {
  if (!b) return [];
  const parts = [];
  parts.push(`+${b.base} ${b.discounted_repeat ? "repeat" : "base"}`);
  if (b.speed > 0) parts.push(`+${b.speed} speed`);
  if (b.first_try > 0) parts.push(`+${b.first_try} first try`);
  if (b.pb_bonus > 0) parts.push(`+${b.pb_bonus} new best time`);
  if (b.penalty > 0) parts.push(`-${b.penalty} failed checks`);
  return parts;
}

function formatCountdownAndPace(deadlineIso, cappedDone, totalGoal, nowMs) {
  const remaining = Math.max(0, totalGoal - cappedDone);
  if (remaining === 0) return "All 3 rounds complete!";
  if (!deadlineIso) return `${remaining} left`;
  const targetMs = new Date(deadlineIso).getTime();
  if (Number.isNaN(targetMs)) return `${remaining} left`;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return `Deadline passed · ${remaining} left`;
  const totalHours = diffMs / 3600000;
  const hrs = Math.floor(totalHours);
  const mins = Math.floor((diffMs % 3600000) / 60000);
  const pace = remaining / Math.max(totalHours, 0.1);
  const paceText = pace >= 10 ? Math.ceil(pace) : pace.toFixed(1);
  return `${hrs}h ${mins}m left · ${paceText}/hr needed`;
}

export default function App() {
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
    streak_days: 0,
    scoreboard: {},
  });
  const [rewardDrafts, setRewardDrafts] = useState({ round_1: "", round_2: "", round_3: "" });
  const [rewardSavedMsg, setRewardSavedMsg] = useState("");
  const [importMsg, setImportMsg] = useState("");
  const importInputRef = useRef(null);

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [showDashboard, setShowDashboard] = useState(false);
  const [showOutput, setShowOutput] = useState(true);
  const [outputBlocks, setOutputBlocks] = useState([]);
  const [zoomedImg, setZoomedImg] = useState(null);

  const [active, setActive] = useState(null);
  const [mode, setMode] = useState("normal");
  const [allowRenames, setAllowRenames] = useState(true);
  const [attemptId, setAttemptId] = useState(null);
  const [startingAttempt, setStartingAttempt] = useState(false);
  const [typingActive, setTypingActive] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(null);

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
  const modeRef = useRef(mode);
  const attemptIdRef = useRef(attemptId);
  const typingStartedAtRef = useRef(null);
  const blockedPastesRef = useRef(0);
  const keystrokeCountRef = useRef(0);
  const attemptSeqRef = useRef(0);
  const isRevertingRef = useRef(false);

  modeRef.current = mode;
  attemptIdRef.current = attemptId;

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
      setPrograms(await r.json());
      await refreshProgress();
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
    const id = setInterval(() => setNowMs(Date.now()), 15000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (!typingActive || !typingStartedAtRef.current) return;
    const id = setInterval(() => {
      if (typingStartedAtRef.current) {
        setElapsedSeconds((Date.now() - typingStartedAtRef.current) / 1000);
      }
    }, 250);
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
        flagBlockedPaste("Paste/drop blocked in strict mode. Start a new attempt to qualify for completion.");
      }
    };

    const onBeforeInput = (e) => {
      if (modeRef.current !== "strict") return;
      if (e.inputType === "insertFromPaste" || e.inputType === "insertFromDrop") {
        e.preventDefault();
        e.stopPropagation();
        flagBlockedPaste("Paste blocked in strict mode. Start a new attempt to qualify for completion.");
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

  async function startAttempt(program, nextMode, nextAllowRenames = allowRenames) {
    const seq = ++attemptSeqRef.current;
    setShowDashboard(false);
    setActive(program);
    setMode(nextMode);
    setAllowRenames(nextAllowRenames);
    modeRef.current = nextMode;
    setAttemptId(null);
    attemptIdRef.current = null;
    setStartingAttempt(true);
    setTypingActive(false);
    setElapsedSeconds(null);
    typingStartedAtRef.current = null;
    keystrokeCountRef.current = 0;
    setResult(null);
    setReference(null);
    setOutputBlocks([]);
    setZoomedImg(null);
    setShowOutput(nextMode === "normal");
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
      setOutputBlocks(nextMode === "normal" ? (data.output || []) : []);
    } catch {
      if (seq === attemptSeqRef.current) {
        setActionError("Can't reach the backend server.");
      }
    } finally {
      if (seq === attemptSeqRef.current) setStartingAttempt(false);
    }
  }

  function select(p) {
    startAttempt(p, mode, allowRenames);
  }

  function switchMode(nextMode) {
    if (!active || nextMode === mode) return;
    startAttempt(active, nextMode, allowRenames);
  }

  function toggleAllowRenames() {
    const next = !allowRenames;
    if (mode === "strict" && active) {
      startAttempt(active, "strict", next);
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
      setCommandError(`No program matches "${command}". Try e.g. cn 1, cn 1 udp, cn 10 client, or aiml 3.`);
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
        message: describe(i),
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
            flagBlockedPaste("Paste shortcut blocked in strict mode. Start a new attempt to qualify for completion.");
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
        flagBlockedPaste("Large text insert (>20 chars) undone in strict mode. Start a new attempt to qualify for completion.");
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
    return <div className="auth-shell"><p className="empty">Loading...</p></div>;
  }

  if (!user) {
    return (
      <div className="auth-shell">
        <form onSubmit={onLogin} className="auth-card">
          <h1>Lab Recall</h1>
          <p className="meta">Sign in to track your strict-mode rounds and rewards.</p>
          <label htmlFor="u">Username</label>
          <input id="u" value={loginUser} onChange={(e) => setLoginUser(e.target.value)} autoComplete="username" required />
          <label htmlFor="p">Password</label>
          <input id="p" type="password" value={loginPass} onChange={(e) => setLoginPass(e.target.value)} autoComplete="current-password" required />
          {loginError && <p className="err">{loginError}</p>}
          {devDefaultAuth && (
            <p className="dev-hint">Dev defaults: <code>user1</code> or <code>user2</code> / password: <code>labrecall</code></p>
          )}
          <button type="submit" className="primary" disabled={loginBusy}>
            {loginBusy ? "Signing in..." : "Sign in"}
          </button>
        </form>
      </div>
    );
  }

  const subjects = [...new Set(programs.map((p) => p.subject))];
  const counts = progressData.counts || {};
  const latestProgress = progressData.latest || {};
  const bestProgress = progressData.best || {};
  const scoreboard = progressData.scoreboard || {};
  const totalGoal = progressData.total_goal || programs.length * 3;
  const cappedDone = progressData.capped_done || 0;
  const paceLine = formatCountdownAndPace(progressData.deadline, cappedDone, totalGoal, nowMs);
  const lastDone = active ? latestProgress[active.id] : null;
  const bestDone = active ? bestProgress[active.id] : null;
  const isStrict = mode === "strict";
  const hasOutput = outputBlocks.length > 0;
  const scoreboardRows = Object.values(scoreboard).sort((a, b) => b.total_points - a.total_points);

  return (
    <div className="app">
      <aside className="side">
        <div className="brand-row">
          <h1>Lab Recall</h1>
          <div className="brand-actions">
            <button
              type="button"
              className={showDashboard ? "dash-btn on" : "dash-btn"}
              onClick={() => setShowDashboard((v) => !v)}
            >
              Dashboard
            </button>
            <button type="button" className="dash-btn" onClick={onLogout} title={`Signed in as ${user}`}>
              Logout
            </button>
          </div>
        </div>

        <div className="profile-box">
          <div className="user-line">
            <strong>{user}</strong>
            <span>Round {progressData.rounds_done || 0}/3</span>
          </div>
          <div className="goal-bar" title={`${cappedDone} of ${totalGoal} completions`}>
            <div className="goal-fill" style={{ width: `${totalGoal ? Math.round((100 * cappedDone) / totalGoal) : 0}%` }} />
          </div>
          <div className="pace-line">{cappedDone} of {totalGoal} done · {paceLine}</div>
          <div className="mini-stats">
            <span><strong>{progressData.total_points || 0}</strong> pts</span>
            <span><strong>{progressData.streak_days || 0}d</strong> streak</span>
          </div>
        </div>

        <form onSubmit={onCommand} className="command">
          <label htmlFor="cmd">Which program?</label>
          <input id="cmd" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="cn 1  or  aiml 3" autoComplete="off" />
          {commandError && <p className="err">{commandError}</p>}
        </form>

        <nav>
          {subjects.map((s) => (
            <div key={s} className="group">
              <h2>{s}</h2>
              {programs.filter((p) => p.subject === s).map((p) => {
                const count = counts[p.id] || 0;
                const isOn = !showDashboard && active?.id === p.id;
                return (
                  <button key={p.id} className={isOn ? "item on" : "item"} onClick={() => select(p)}>
                    <span className="num">{p.number}</span>
                    <span className="title">{p.title}</span>
                    <span className="pips" title={`${count}/3 strict completions`}>
                      {[1, 2, 3].map((pip) => (
                        <span key={pip} className={count >= pip ? "pip on" : "pip"} />
                      ))}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
      </aside>

      <main className="main">
        {showDashboard ? (
          <section className="dashboard">
            <header className="bar">
              <div>
                <h2>Scoreboard &amp; 3-Round Challenge</h2>
                <p className="meta">
                  Signed in as <strong>{user}</strong> · {cappedDone} of {totalGoal} done · {paceLine}
                  {progressData.storage && (
                    <> · Stored in <code>{progressData.storage.progress_file}</code> ({progressData.storage.mounted ? "mounted volume" : "local disk"})</>
                  )}
                </p>
              </div>
              <div className="actions">
                <a className="ghost export-link" href="/api/progress/export" download>Export progress</a>
                <button type="button" className="ghost" onClick={() => importInputRef.current?.click()}>Import backup</button>
                <input
                  ref={importInputRef}
                  type="file"
                  accept="application/json,.json"
                  style={{ display: "none" }}
                  onChange={handleImportBackup}
                />
                {active && (
                  <button className="ghost" onClick={() => setShowDashboard(false)}>Back to editor</button>
                )}
              </div>
            </header>
            {importMsg && <p className="notice">{importMsg}</p>}

            <div className="stat-cards">
              <div className="stat-card">
                <span className="stat-label">Total Score</span>
                <strong className="stat-val">{progressData.total_points || 0} pts</strong>
              </div>
              <div className="stat-card">
                <span className="stat-label">3-Round Goal</span>
                <strong className="stat-val">{cappedDone} / {totalGoal}</strong>
              </div>
              <div className="stat-card">
                <span className="stat-label">Rounds Completed</span>
                <strong className="stat-val">{progressData.rounds_done || 0} / 3</strong>
              </div>
              <div className="stat-card">
                <span className="stat-label">Daily Streak</span>
                <strong className="stat-val">{progressData.streak_days || 0} day{progressData.streak_days === 1 ? "" : "s"}</strong>
              </div>
            </div>

            <div className="dash-section">
              <h3>Round Milestones &amp; Custom Rewards</h3>
              <form onSubmit={saveRewards} className="rewards-grid">
                {[1, 2, 3].map((rNum) => {
                  const key = `round_${rNum}`;
                  const unlocked = (progressData.rounds_done || 0) >= rNum;
                  const bonus = progressData.round_bonuses?.[String(rNum)] || 0;
                  return (
                    <div key={rNum} className={unlocked ? "reward-card unlocked" : "reward-card"}>
                      <div className="reward-top">
                        <strong>Round {rNum} (+{bonus} pts)</strong>
                        <span className={unlocked ? "status-pill open" : "status-pill"}>
                          {unlocked ? "Unlocked" : "Locked"}
                        </span>
                      </div>
                      <input
                        value={rewardDrafts[key] || ""}
                        onChange={(e) => setRewardDrafts((prev) => ({ ...prev, [key]: e.target.value }))}
                        placeholder={`Your Round ${rNum} reward`}
                      />
                    </div>
                  );
                })}
                <div className="rewards-save-row">
                  <button type="submit" className="ghost">Save rewards</button>
                  {rewardSavedMsg && <span className="good">{rewardSavedMsg}</span>}
                </div>
              </form>
            </div>

            <div className="dash-section">
              <h3>Scoreboard</h3>
              <table className="dash-table">
                <thead>
                  <tr>
                    <th>User</th>
                    <th>Score</th>
                    <th>3-Round Progress</th>
                    <th>Rounds</th>
                    <th>Streak</th>
                  </tr>
                </thead>
                <tbody>
                  {scoreboardRows.map((row) => (
                    <tr key={row.user} className={row.user === user ? "active-row" : ""}>
                      <td><strong>{row.user}</strong></td>
                      <td>{row.total_points} pts</td>
                      <td>{row.capped_done} / {row.total_goal}</td>
                      <td>{row.rounds_done} / 3</td>
                      <td>{row.streak_days}d</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="dash-section">
              <h3>Programs &amp; Best Times ({user})</h3>
              <table className="dash-table">
                <thead>
                  <tr>
                    <th>Program</th>
                    <th>Completions</th>
                    <th>Best Time</th>
                    <th>Par</th>
                    <th>Last Points</th>
                  </tr>
                </thead>
                <tbody>
                  {programs.map((p) => {
                    const cnt = counts[p.id] || 0;
                    const b = bestProgress[p.id];
                    const l = latestProgress[p.id];
                    return (
                      <tr key={p.id}>
                        <td>
                          <button type="button" className="link-btn" onClick={() => select(p)}>
                            {p.subject.toUpperCase()} {p.number} · {p.title}
                          </button>
                        </td>
                        <td>{cnt} / 3</td>
                        <td>{b ? formatDuration(b.duration_seconds) : "—"}</td>
                        <td>{formatDuration(p.par_seconds)}</td>
                        <td>{l ? `+${l.points} pts` : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        ) : !active ? (
          <p className="empty">Pick a program on the left, or type its name above, then write it out from memory.</p>
        ) : (
          <>
            <header className="bar">
              <div>
                <div className="title-row">
                  <h2>{active.title}</h2>
                  {isStrict && <span className="badge-strict">strict</span>}
                  <span className={typingActive ? "timer-pill running" : "timer-pill"} title="Timer starts at your first keystroke">
                    {elapsedSeconds === null ? "Ready" : formatClock(elapsedSeconds)}
                    {active.par_seconds ? ` / Par ${formatClock(active.par_seconds)}` : ""}
                  </span>
                </div>
                <p className="meta">
                  {active.subject} program {active.number} in {active.language} · {counts[active.id] || 0}/3 strict runs
                  {bestDone && <> · Best {formatDuration(bestDone.duration_seconds)}</>}
                  {lastDone && <> · Last {formatTimestamp(lastDone.completed_at)}</>}
                </p>
              </div>
              <div className="actions">
                <div className="mode-toggle" role="group" aria-label="Attempt mode">
                  <button
                    type="button"
                    className={mode === "normal" ? "mode-btn on" : "mode-btn"}
                    onClick={() => switchMode("normal")}
                  >
                    Normal
                  </button>
                  <button
                    type="button"
                    className={mode === "strict" ? "mode-btn on" : "mode-btn"}
                    onClick={() => switchMode("strict")}
                  >
                    Strict
                  </button>
                </div>
                <label className="rename-toggle" title={isStrict ? "Changing this in strict mode starts a fresh attempt" : "Allow consistent variable/function renames"}>
                  <input type="checkbox" checked={allowRenames} onChange={toggleAllowRenames} disabled={startingAttempt} />
                  <span>Allow renames</span>
                </label>
                {hasOutput && (
                  <button className="ghost" onClick={() => setShowOutput((v) => !v)}>
                    {showOutput ? "Hide output" : "Show output"}
                  </button>
                )}
                {!isStrict ? (
                  <button className="ghost" onClick={toggleReference} disabled={!attemptId || startingAttempt}>
                    {reference === null ? "Show reference" : "Hide reference"}
                  </button>
                ) : (
                  (blockedPastes > 0 || result?.completed) && (
                    <button className="ghost" onClick={() => startAttempt(active, "strict", allowRenames)} disabled={startingAttempt}>
                      New attempt
                    </button>
                  )
                )}
                <button
                  className="primary"
                  onClick={check}
                  disabled={busy || startingAttempt || !attemptId || !code.trim() || Boolean(result?.completed)}
                >
                  {busy ? "Checking" : "Check my program"}
                </button>
              </div>
            </header>

            {actionError && <p className="err">{actionError}</p>}
            {strictNotice && <p className="notice">{strictNotice}</p>}

            <div className={hasOutput && showOutput ? "workspace split" : "workspace"}>
              <div className="editor" ref={editorBoxRef}>
                <Editor
                  language={MONACO_LANG[active.language] || "plaintext"}
                  value={code}
                  onChange={handleEditorChange}
                  beforeMount={(monaco) =>
                    monaco.editor.defineTheme("recall", {
                      base: "vs-dark",
                      inherit: true,
                      rules: [],
                      colors: { "editor.background": "#172338" },
                    })
                  }
                  onMount={handleEditorMount}
                  theme="recall"
                  options={{
                    fontFamily: "JetBrains Mono, monospace",
                    fontSize: 15,
                    minimap: { enabled: false },
                    quickSuggestions: false,
                    suggestOnTriggerCharacters: false,
                    wordBasedSuggestions: "off",
                    parameterHints: { enabled: false },
                    scrollBeyondLastLine: false,
                    padding: { top: 12 },
                    contextmenu: !isStrict,
                    dragAndDrop: !isStrict,
                    dropIntoEditor: { enabled: !isStrict },
                  }}
                />
              </div>

              {hasOutput && showOutput && (
                <aside className="output-panel">
                  <div className="output-head">Expected Output</div>
                  <div className="output-body">
                    {outputBlocks.map((blk, idx) =>
                      blk.type === "image" ? (
                        <button
                          key={idx}
                          type="button"
                          className="output-img-btn"
                          onClick={() => setZoomedImg(blk.src)}
                          title="Click to zoom"
                        >
                          <img src={`/api/assets/${encodeURIComponent(blk.src)}`} alt={`${active.title} output`} />
                        </button>
                      ) : (
                        <pre key={idx} className="output-text">{blk.content}</pre>
                      )
                    )}
                  </div>
                </aside>
              )}
            </div>

            {reference !== null && !isStrict && <pre className="reference">{reference}</pre>}

            {result && (
              <section className="result" aria-live="polite">
                {result.clean ? (
                  result.completed && result.completion ? (
                    <div className="complete-box">
                      <p className="good">
                        Completed (#{result.completion.breakdown?.completion_number || 1}) in {formatDuration(result.completion.duration_seconds)} ({result.completion.checks} check{result.completion.checks === 1 ? "" : "s"}) — +{result.completion.points} pts
                      </p>
                      <div className="breakdown">
                        {formatBreakdown(result.completion.breakdown).map((label, idx) => (
                          <span key={idx} className="chip">{label}</span>
                        ))}
                        {result.completion.unlocked_rounds?.map((ur) => (
                          <span key={ur.round} className="chip bonus">
                            Round {ur.round} complete! +{ur.bonus} pts · Unlocked: {progressData.rewards?.[`round_${ur.round}`]}
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : result.mode === "strict" ? (
                    <p className="warn">
                      Every token matches, but this attempt was not marked complete: {result.disqualified_reason}
                    </p>
                  ) : (
                    <p className="good">Every token matches. Nice.</p>
                  )
                ) : (
                  <>
                    <p className="score">{result.accuracy}% of the reference matched. {result.issues.length} thing{result.issues.length === 1 ? "" : "s"} to fix.</p>
                    <ul>
                      {result.issues.map((i, k) => (
                        <li key={k} className={`issue ${i.kind}`}>
                          <button onClick={() => goTo(i.line)}>
                            <span className="what">
                              {i.kind === "missing" && <>Missing <code>{i.expected}</code></>}
                              {i.kind === "extra" && <>Extra <code>{i.got}</code></>}
                              {i.kind === "moved" && <>Out of order: <code>{i.got}</code></>}
                              {i.kind === "wrong" && <>Wrote <code>{i.got}</code>, expected <code>{i.expected}</code></>}
                            </span>
                            {i.note && <span className="issue-note">{i.note}</span>}
                            <span className="where">
                              near your line {i.line}
                              {i.ref_text && <> · reference line {i.ref_line}: <code>{i.ref_text}</code></>}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {result.renames?.length > 0 && (
                  <ul className="renames">
                    {result.renames.map((rn, idx) => (
                      <li key={idx} className="rename-note">
                        You used <code>{rn.to}</code> where the reference has <code>{rn.from}</code>. Fine, just stay consistent.
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}
          </>
        )}
      </main>

      {zoomedImg && (
        <div className="lightbox" onClick={() => setZoomedImg(null)} role="dialog" aria-modal="true" aria-label="Zoomed program output">
          <button type="button" className="lightbox-close" onClick={() => setZoomedImg(null)}>Close</button>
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
