import { formatDuration, formatShortDate } from "../utils/recallUtils.js";

/** Dashboard panel inside the main neo-brutalist window: subject timers, rewards, backup, scoreboard & table. */
export default function DashboardView({
  user,
  programs,
  progressData,
  subjectTimers,
  rewardDrafts,
  setRewardDrafts,
  rewardSavedMsg,
  saveRewards,
  importMsg,
  importInputRef,
  handleImportBackup,
  onSelectProgram,
  onBackToWorkspace,
  themeBtnLabel,
  onToggleTheme,
}) {
  const counts = progressData.counts || {};
  const bestProgress = progressData.best || {};
  const latestProgress = progressData.latest || {};
  const scoreboard = progressData.scoreboard || {};
  const targetRounds = progressData.target_rounds || 3;
  const totalGoal = progressData.total_goal || programs.length * targetRounds;
  const cappedDone = progressData.capped_done || 0;
  const scoreboardRows = Object.values(scoreboard).sort((a, b) => b.total_points - a.total_points);

  return (
    <section className="dashboard">
      <div className="row" style={{ marginBottom: 4 }}>
        <div>
          <h2>Scoreboard &amp; 3-round challenge</h2>
          <p className="dash-meta">
            Signed in as <strong>{user}</strong> · {cappedDone} of {totalGoal} strict completions
            {progressData.storage && (
              <>
                {" "}
                · stored in <code>{progressData.storage.progress_file}</code> (
                {progressData.storage.mounted ? "mounted volume" : "local disk"})
              </>
            )}
          </p>
        </div>
        <div className="row sp" style={{ marginBottom: 0 }}>
          <button type="button" className="btn alt sm" onClick={onToggleTheme}>
            {themeBtnLabel}
          </button>
          <a href="/api/progress/export" className="btn alt sm export-link" download>
            Export JSON
          </a>
          <button type="button" className="btn alt sm" onClick={() => importInputRef.current?.click()}>
            Import backup
          </button>
          <button type="button" className="btn sm" onClick={onBackToWorkspace}>
            Back to code
          </button>
          <input
            ref={importInputRef}
            type="file"
            accept="application/json,.json"
            style={{ display: "none" }}
            onChange={handleImportBackup}
          />
        </div>
      </div>

      {importMsg && (
        <div className="say ok">
          * Backup imported.
          <small>{importMsg}</small>
        </div>
      )}

      <div className="stat-cards">
        <div className="stat-card">
          <span className="stat-label px">TOTAL SCORE</span>
          <strong className="stat-val px">{progressData.total_points || 0} pts</strong>
        </div>
        <div className="stat-card">
          <span className="stat-label px">3-ROUND GOAL</span>
          <strong className="stat-val px">
            {cappedDone} / {totalGoal}
          </strong>
        </div>
        <div className="stat-card">
          <span className="stat-label px">ROUNDS</span>
          <strong className="stat-val px">{progressData.rounds_done || 0} / 3</strong>
        </div>
        <div className="stat-card">
          <span className="stat-label px">STREAK</span>
          <strong className="stat-val px">
            {progressData.streak_days || 0} day{progressData.streak_days === 1 ? "" : "s"}
          </strong>
        </div>
      </div>

      <div className="subject-cards">
        {subjectTimers.map((t) => {
          const pct = t.goal ? Math.round((100 * t.done) / t.goal) : 0;
          return (
            <div key={t.subject} className={`subject-card${t.state.complete ? " done" : ""}`}>
              <div className="subject-card-top">
                <strong className="px">{t.label} Timer</strong>
                <span className={`tag${t.state.complete ? " done" : ""}`}>
                  {formatShortDate(t.deadline)} · {t.state.mins} MIN
                </span>
              </div>
              <div className="subject-card-stats">
                <span>
                  <strong>
                    {t.done} / {t.goal}
                  </strong>{" "}
                  completions
                </span>
                <span>
                  Round {t.roundsDone} / {targetRounds}
                </span>
              </div>
              <div className="goal-bar" title={`${t.label}: ${t.done} of ${t.goal} completions`}>
                <div className="goal-fill" style={{ width: `${pct}%` }} />
              </div>
              <div className="dash-meta">{t.state.statusText}</div>
            </div>
          );
        })}
      </div>

      <div className="dash-section">
        <div className="sub">Round milestones &amp; rewards</div>
        <form onSubmit={saveRewards} className="rewards-grid">
          {[1, 2, 3].map((rNum) => {
            const key = `round_${rNum}`;
            const unlocked = (progressData.rounds_done || 0) >= rNum;
            const bonus = progressData.round_bonuses?.[String(rNum)] || 0;
            return (
              <div key={rNum} className={`reward-card${unlocked ? " unlocked" : ""}`}>
                <div className="reward-top">
                  <strong className="px">
                    Round {rNum} (+{bonus})
                  </strong>
                  <span className={`tag${unlocked ? " done" : ""}`}>{unlocked ? "OPEN" : "LOCK"}</span>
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
            <button type="submit" className="btn alt">
              Save rewards
            </button>
            {rewardSavedMsg && <span className="tag done">{rewardSavedMsg}</span>}
          </div>
        </form>
      </div>

      <div className="dash-section">
        <div className="sub">Scoreboard</div>
        <div className="table-wrap">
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
                  <td>
                    <strong>{row.user}</strong>
                  </td>
                  <td>{row.total_points} pts</td>
                  <td>
                    {row.capped_done} / {row.total_goal}
                  </td>
                  <td>{row.rounds_done} / 3</td>
                  <td>{row.streak_days}d</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="dash-section">
        <div className="sub">Programs &amp; best times ({user})</div>
        <div className="table-wrap">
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
                      <button type="button" className="link-btn" onClick={() => onSelectProgram(p)}>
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
      </div>
    </section>
  );
}
