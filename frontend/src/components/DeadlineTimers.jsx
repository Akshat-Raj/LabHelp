import { extractTimeInput, formatShortDate, replaceDeadlineTime } from "../utils/recallUtils.js";

/** Retro per-subject minute timers (AIML & CN); collapse cleanly to slim chips in Focus mode. */
export default function DeadlineTimers({ timers, onUpdateDeadline, savingSubject }) {
  return (
    <div className="timers-row">
      {timers.map((t) => {
        const shortDate = formatShortDate(t.deadline);
        const timeVal = extractTimeInput(t.deadline);
        return (
          <div
            key={t.subject}
            className={`timer${t.state.complete ? " done" : ""}`}
            data-level={t.state.level}
            role="timer"
            aria-live="off"
          >
            <div className="l px">
              {t.label} · {t.done}/{t.goal}
            </div>
            <div>
              <span className="focus-subj px">{t.label}</span>
              <span className="n">{t.state.mins}</span> <span className="u">MIN</span>
            </div>
            <div className="l">{t.state.statusText}</div>
            <div className="setdl">
              <span>{shortDate ? `${shortDate} ` : ""}ends at </span>
              <input
                type="time"
                value={timeVal}
                disabled={savingSubject === t.subject}
                aria-label={`${t.label} deadline time`}
                onChange={(e) => {
                  const val = e.target.value;
                  if (!val) return;
                  const nextIso = replaceDeadlineTime(t.deadline, val);
                  onUpdateDeadline(t.subject, nextIso);
                }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}
