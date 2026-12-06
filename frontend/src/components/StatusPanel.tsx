import type { Direction, JunctionView } from '@/lib/api';
import { DIRECTIONS } from '@/lib/api';
import { DIRECTION_LABEL, PHASE_LABEL, headline, reasonText, seconds } from '@/lib/labels';
import styles from './StatusPanel.module.css';

const TONE_CLASS = {
  good: styles.good,
  info: styles.info,
  warn: styles.warn,
  danger: styles.danger,
  neutral: styles.neutral,
} as const;

/** Big, calm banner that says in one glance what the junction is doing. */
export function StatusHero({ view }: { view: JunctionView }) {
  const h = headline(view);
  const pending = view.controller.pendingCommand;
  const urgent = view.mode === 'EMERGENCY' || view.mode === 'FAIL_SAFE';
  return (
    <section className={`${styles.hero} ${TONE_CLASS[h.tone]} ${urgent ? styles.urgent : ''}`} aria-live="polite">
      <div className={styles.icon} aria-hidden>
        {h.icon}
      </div>
      <div className={styles.text}>
        <h2 className={styles.title}>{h.title}</h2>
        <p className={styles.detail}>{h.detail}</p>
      </div>
      {(view.stageRemainingMs !== null || pending) && (
        <div className={styles.side}>
          {view.stageRemainingMs !== null && (
            <div className={styles.countdown}>
              <span className={styles.countNum}>{seconds(view.stageRemainingMs)}</span>
              <span className={styles.countCaption}>until next change</span>
            </div>
          )}
          {pending && (
            <span className="chip chip-warn" title="The lights were asked to change; waiting for the controller to confirm">
              <span className={styles.spin} aria-hidden>
                ⏳
              </span>
              Waiting for controller…
            </span>
          )}
        </div>
      )}
    </section>
  );
}

const fmt = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

/** Collapsible engineering view: raw state, desired vs actual lights, scores, controller. */
export function TechDetails({ view }: { view: JunctionView }) {
  const now = view.serverTime;
  const pending = view.controller.pendingCommand;
  const approaches = DIRECTIONS.filter((d) => view.config.approaches.includes(d));
  const mismatches = approaches.filter((d: Direction) => view.desiredSignals[d] !== view.actualSignals[d]).length;

  return (
    <details className="disclosure">
      <summary>
        🔧 Technical details <span className="muted">for engineers</span>
      </summary>
      <div className="disclosure-body">
        <dl className={styles.facts}>
          <dt>Mode</dt>
          <dd className="mono">{view.mode}</dd>

          <dt>Stage</dt>
          <dd>
            <span className="mono">{view.stage}</span>
            {view.activePhase && <span className="muted"> · active {view.activePhase} ({PHASE_LABEL[view.activePhase]})</span>}
            {view.targetPhase && <span className="muted"> · target {view.targetPhase} ({PHASE_LABEL[view.targetPhase]})</span>}
            {view.stageRemainingMs !== null && <span className="muted"> · {fmt(view.stageRemainingMs)} left</span>}
          </dd>

          <dt>Lights</dt>
          <dd>
            <table className={styles.signals}>
              <thead>
                <tr>
                  <th>Road</th>
                  <th>Requested</th>
                  <th>Confirmed</th>
                </tr>
              </thead>
              <tbody>
                {approaches.map((d) => {
                  const desired = view.desiredSignals[d];
                  const actual = view.actualSignals[d];
                  const diff = desired !== actual;
                  return (
                    <tr key={d} className={diff ? styles.mismatch : undefined}>
                      <td>{DIRECTION_LABEL[d]}</td>
                      <td className="mono">{desired ?? '—'}</td>
                      <td className="mono">
                        {actual ?? '—'}
                        {diff && <span className={styles.diffTag}>differs</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="muted small">{mismatches === 0 ? 'Requested and confirmed lights match.' : `${mismatches} light(s) not yet confirmed by the controller.`}</p>
          </dd>

          <dt>Phase scores</dt>
          <dd className={styles.scores}>
            {Object.entries(view.scores).length === 0
              ? '—'
              : Object.entries(view.scores).map(([p, s]) => (
                  <span key={p} className={`chip ${p === view.activePhase ? 'chip-info' : ''}`}>
                    <span className="mono">{p}</span> {s}
                  </span>
                ))}
          </dd>

          <dt>Manual hold</dt>
          <dd>
            {view.manual ? (
              <>
                {view.manual.operatorId} · <span className="mono">{view.manual.phase}</span> · expires in {seconds(view.manual.expiresAt - now)}
                {view.mode !== 'MANUAL' && <span className="muted"> (suspended)</span>}
              </>
            ) : (
              '—'
            )}
          </dd>

          <dt>Pending command</dt>
          <dd>
            {pending ? (
              <>
                <span className="mono">{pending.commandId}</span> · waiting {fmt(pending.ageMs)} for ACK
              </>
            ) : (
              <span className="muted">none (in sync)</span>
            )}
          </dd>

          <dt>Controller</dt>
          <dd>
            <span className={`chip ${view.controller.status === 'ONLINE' ? 'chip-good' : 'chip-danger'}`}>
              <i className="dot" /> {view.controller.status}
            </span>
            <span className="muted small">
              {' '}
              · sim {view.controllerSim.online ? 'online' : 'offline'} · auto-ACK{' '}
              {view.controllerSim.autoAck ? `on (${view.controllerSim.ackDelayMs} ms)` : 'off'}
              {view.controller.lastAckAt !== null && ` · last ACK ${seconds(now - view.controller.lastAckAt)} ago`}
            </span>
          </dd>

          <dt>Degraded reason</dt>
          <dd>
            {view.degraded ? (
              <>
                <span className="mono">{view.degraded.reason}</span> <span className="muted">— {reasonText(view.degraded.reason)} ({seconds(now - view.degraded.since)} ago)</span>
              </>
            ) : (
              '—'
            )}
          </dd>

          <dt>State version</dt>
          <dd className="mono">
            v{view.version} <span className="muted">· {view.junctionId}</span>
          </dd>
        </dl>
      </div>
    </details>
  );
}
