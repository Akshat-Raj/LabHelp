const EXT_MAP = { tcl: "tcl", python: "py", c: "c", cpp: "cpp", java: "java", awk: "awk" };

export function parseCommand(text, programs) {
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

export function programFileLabel(program) {
  if (!program) return "welcome.txt";
  const match = program.title?.match(/\(([^)]+\.[a-z0-9]+)\)$/i);
  if (match) return match[1];
  const ext = EXT_MAP[program.language] || "txt";
  return `${program.subject}-program-${program.number}.${ext}`;
}

export function describeIssue(i) {
  if (i.kind === "missing") return `Missing: ${i.expected}`;
  if (i.kind === "extra") return `Extra: ${i.got}`;
  if (i.kind === "moved") return `Out of order: ${i.got}`;
  return i.note
    ? `Wrote ${i.got}, expected ${i.expected} (${i.note.replace(/`/g, "")})`
    : `Wrote ${i.got}, expected ${i.expected}`;
}

export function formatDuration(seconds) {
  if (typeof seconds !== "number" || Number.isNaN(seconds)) return "";
  if (seconds < 60) return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `${mins}m ${secs}s`;
}

export function formatClock(seconds) {
  if (typeof seconds !== "number" || Number.isNaN(seconds)) return "00:00";
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins < 10 ? "0" : ""}${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

export function formatTimestamp(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function formatShortDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, { month: "short", day: "numeric" });
}

export function extractTimeInput(iso) {
  if (!iso) return "23:59";
  const direct = iso.match(/T(\d{2}:\d{2})/);
  if (direct) return direct[1];
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "23:59";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function replaceDeadlineTime(iso, hhmm) {
  if (!/^\d{2}:\d{2}$/.test(hhmm)) return iso;
  if (iso && /T\d{2}:\d{2}/.test(iso)) {
    return iso.replace(/T\d{2}:\d{2}(:\d{2})?/, `T${hhmm}:00`);
  }
  const d = iso ? new Date(iso) : new Date();
  const [hh, mm] = hhmm.split(":").map(Number);
  d.setHours(hh, mm, 0, 0);
  const tzOffsetMin = -d.getTimezoneOffset();
  const sign = tzOffsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(tzOffsetMin);
  const offH = String(Math.floor(absMin / 60)).padStart(2, "0");
  const offM = String(absMin % 60).padStart(2, "0");
  const yyyy = d.getFullYear();
  const mon = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mon}-${day}T${hhmm}:00${sign}${offH}:${offM}`;
}

export function formatBreakdown(b) {
  if (!b) return [];
  const parts = [];
  parts.push(`+${b.base} ${b.discounted_repeat ? "repeat" : "base"}`);
  if (b.speed > 0) parts.push(`+${b.speed} speed`);
  if (b.first_try > 0) parts.push(`+${b.first_try} first try`);
  if (b.pb_bonus > 0) parts.push(`+${b.pb_bonus} new best time`);
  if (b.penalty > 0) parts.push(`-${b.penalty} failed checks`);
  return parts;
}

/** Compute whole-minute escalation state per DESIGN_CONTEXT.md, with optional ?mins override. */
export function getSubjectTimerState({ subject, label, done, goal, deadlineIso, nowMs, overrideMins }) {
  const remaining = Math.max(0, goal - done);
  let mins = 0;

  if (typeof overrideMins === "number" && !Number.isNaN(overrideMins)) {
    mins = Math.max(0, Math.ceil(overrideMins));
  } else if (deadlineIso) {
    const targetMs = new Date(deadlineIso).getTime();
    if (!Number.isNaN(targetMs)) {
      mins = Math.ceil((targetMs - nowMs) / 60000);
    }
  }

  let level = "calm";
  let statusText = "left to finish rounds";

  if (remaining === 0 && overrideMins === null) {
    return {
      mins: Math.max(0, mins),
      level: "calm",
      statusText: `all ${goal} rounds done!`,
      paceText: "Done",
      complete: true,
    };
  }

  if (mins <= 0) {
    mins = 0;
    level = "over";
    statusText = `deadline passed · ${remaining} left`;
  } else if (mins <= 15) {
    level = "crit";
    statusText = "HURRY - submit what you have";
  } else if (mins <= 60) {
    level = "hot";
    statusText = `final hour · ${remaining} left`;
  } else if (mins <= 180) {
    level = "soon";
    statusText = `under 3 hours · ${remaining} left`;
  } else {
    const hours = Math.max(mins / 60, 0.1);
    const pace = remaining / hours;
    const paceStr = pace >= 10 ? Math.ceil(pace) : pace.toFixed(1);
    level = "calm";
    statusText = `${paceStr}/hr needed (${remaining} left)`;
  }

  return {
    mins,
    level,
    statusText,
    paceText: `${mins}m`,
    complete: false,
  };
}

/** Live remaining cooldown minutes calculated cleanly from backend unlocks_at ISO timestamp. */
export function getLiveCooldown(entry, nowMs) {
  if (!entry) return { locked: false, nextUp: false, minsLeft: 0, justExpired: false };
  if (entry.locked && entry.unlocks_at) {
    const remMs = new Date(entry.unlocks_at).getTime() - nowMs;
    if (Number.isNaN(remMs) || remMs <= 0) {
      return { locked: false, nextUp: false, minsLeft: 0, justExpired: true };
    }
    return {
      locked: true,
      nextUp: false,
      minsLeft: Math.max(1, Math.ceil(remMs / 60000)),
      unlocksAt: entry.unlocks_at,
      justExpired: false,
    };
  }
  return {
    locked: false,
    nextUp: Boolean(entry.next_up),
    minsLeft: 0,
    justExpired: false,
  };
}
