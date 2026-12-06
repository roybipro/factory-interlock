import type { JunctionView } from '@/lib/api';

const secs = (ms: number) => `${Math.max(0, Math.round(ms / 1000))}s`;

export function StatusPanel({ view }: { view: JunctionView }) {
  const now = view.serverTime;
  const transitioning = view.stage === 'YELLOW' || (view.stage === 'ALL_RED' && view.targetPhase !== null) || view.controller.pendingCommand !== null;
  return (
    <section className="panel status">
      <div className="status-row">
        <span className={`mode mode-${view.mode.toLowerCase()}`}>{view.mode.replace('_', ' ')}</span>
        <span className={`pill ${view.controller.status === 'ONLINE' ? 'ok' : 'bad'}`}>PLC {view.controller.status}</span>
        {transitioning && <span className="pill warn">transitioning</span>}
        <span className="muted small">v{view.version}</span>
      </div>

      {view.degraded && (
        <p className="alert">
          <strong>{view.mode === 'FAIL_SAFE' ? 'Fail-safe' : 'Degraded'}:</strong> {view.degraded.reason.replaceAll('_', ' ').toLowerCase()} — all
          approaches held at red until the controller confirms.
        </p>
      )}
      {view.emergency && (
        <p className="alert emergency">
          🚨 Emergency <strong>{view.emergency.vehicleId}</strong> from {view.emergency.direction} — phase {view.emergency.phase} pre-empted
          for {secs(now - view.emergency.since)}
        </p>
      )}

      <dl className="facts">
        <dt>Stage</dt>
        <dd>
          {view.stage} {view.activePhase && `(${view.activePhase})`}
          {view.targetPhase && ` → ${view.targetPhase}`}
          {view.stageRemainingMs !== null && ` · ${(view.stageRemainingMs / 1000).toFixed(1)}s left`}
        </dd>
        <dt>Phase scores</dt>
        <dd>
          {Object.entries(view.scores).map(([p, s]) => (
            <span key={p} className={`score ${p === view.activePhase ? 'active' : ''}`}>
              {p}: {s}
            </span>
          ))}
        </dd>
        <dt>Manual</dt>
        <dd>
          {view.manual
            ? `${view.manual.phase} by ${view.manual.operatorId}, expires in ${secs(view.manual.expiresAt - now)}${view.mode !== 'MANUAL' ? ' (suspended)' : ''}`
            : '—'}
        </dd>
        <dt>Pending cmd</dt>
        <dd>
          {view.controller.pendingCommand
            ? `${view.controller.pendingCommand.commandId} · waiting ${(view.controller.pendingCommand.ageMs / 1000).toFixed(1)}s for ACK`
            : 'none (in sync)'}
        </dd>
        <dt>PLC sim</dt>
        <dd>
          {view.controllerSim.online ? 'online' : 'offline'} · auto-ACK {view.controllerSim.autoAck ? `on (${view.controllerSim.ackDelayMs} ms)` : 'off'}
        </dd>
      </dl>
    </section>
  );
}
