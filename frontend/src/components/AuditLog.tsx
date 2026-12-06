import { useCallback, useEffect, useRef, useState } from 'react';
import { api, DIRECTIONS, MODES, NetworkError, type AuditRow } from '@/lib/api';

const TYPES = [
  'VEHICLE_ARRIVED',
  'VEHICLE_CLEARED',
  'EVENT_IGNORED',
  'SIGNAL_STAGE_CHANGED',
  'MODE_CHANGED',
  'EMERGENCY_PREEMPTION',
  'EMERGENCY_CLEARED',
  'EMERGENCY_DEFERRED',
  'EMERGENCY_QUEUED',
  'MANUAL_OVERRIDE_GRANTED',
  'MANUAL_OVERRIDE_REJECTED',
  'MANUAL_EXPIRED',
  'RETURN_TO_AUTOMATIC',
  'CONTROLLER_ACK',
  'CONTROLLER_NACK',
  'CONTROLLER_STALE_REPORT',
  'CONTROLLER_OFFLINE',
  'CONTROLLER_ONLINE',
  'ACK_TIMEOUT',
  'DEGRADED_RETRY',
  'DEGRADED_RECOVERED',
  'RESTART_RECOVERY',
  'JUNCTION_CREATED',
];

function summary(r: AuditRow): string {
  const d = r.details;
  switch (r.type) {
    case 'SIGNAL_STAGE_CHANGED':
      return `${d.from} → ${d.to}${r.phase ? ` (${r.phase})` : ''} · ${d.reason}`;
    case 'MODE_CHANGED':
      return `${d.from} → ${d.to} · ${d.reason}`;
    case 'VEHICLE_ARRIVED':
    case 'VEHICLE_CLEARED':
      return `${d.vehicleId} (${d.vehicleType}) · queue ${d.queueLength}`;
    case 'EVENT_IGNORED':
      return `${d.reason} · ${d.vehicleId ?? ''} ${d.sequenceNo !== undefined ? `seq ${d.sequenceNo}` : ''}`;
    case 'CONTROLLER_ACK':
      return `${d.commandId} · ${d.latencyMs} ms`;
    case 'MANUAL_OVERRIDE_REJECTED':
      return `${d.code}`;
    default:
      return Object.entries(d)
        .filter(([, v]) => typeof v !== 'object')
        .map(([k, v]) => `${k}: ${v}`)
        .join(' · ');
  }
}

/** Server-side filtered audit log; refreshes when the junction version changes. */
export function AuditLog({ junctionId, version }: { junctionId: string; version: number }) {
  const [type, setType] = useState('');
  const [direction, setDirection] = useState('');
  const [mode, setMode] = useState('');
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);
  const inflight = useRef(false);

  const load = useCallback(
    async (beforeId?: number) => {
      if (inflight.current && !beforeId) return;
      inflight.current = true;
      setLoading(true);
      try {
        const r = await api.history(junctionId, { type, direction, mode, limit: '50', before_id: beforeId?.toString() });
        if (!r.ok) throw new Error(r.body.error?.message ?? `HTTP ${r.status}`);
        setRows((prev) => (beforeId ? [...prev, ...r.body.data] : r.body.data));
        setNextBefore(r.body.nextBeforeId);
        setError(null);
      } catch (err) {
        setError(err instanceof NetworkError ? 'Backend unreachable — showing last loaded entries' : String(err));
      } finally {
        inflight.current = false;
        setLoading(false);
      }
    },
    [junctionId, type, direction, mode],
  );

  // Reload on filter change and whenever the junction state advances (throttled by the version stream).
  useEffect(() => {
    const t = setTimeout(() => load(), 150);
    return () => clearTimeout(t);
  }, [load, version]);

  return (
    <section className="panel audit">
      <div className="audit-head">
        <h2>Audit log</h2>
        <div className="row">
          <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Filter by event type">
            <option value="">All event types</option>
            {TYPES.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
          <select value={direction} onChange={(e) => setDirection(e.target.value)} aria-label="Filter by direction">
            <option value="">All directions</option>
            {DIRECTIONS.map((d) => (
              <option key={d}>{d}</option>
            ))}
          </select>
          <select value={mode} onChange={(e) => setMode(e.target.value)} aria-label="Filter by mode">
            <option value="">All modes</option>
            {MODES.map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
          {loading && <span className="muted small">loading…</span>}
        </div>
      </div>
      {error && <p className="alert">{error}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Time</th>
              <th>Event</th>
              <th>Dir / phase</th>
              <th>Mode</th>
              <th>Actor</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className={`t-${r.type.toLowerCase()}`} onClick={() => setExpanded(expanded === r.id ? null : r.id)}>
                <td className="muted">{r.id}</td>
                <td className="mono">{new Date(r.at).toLocaleTimeString([], { hour12: false })}.{String(r.at % 1000).padStart(3, '0')}</td>
                <td>
                  <span className="tag">{r.type}</span>
                </td>
                <td>{r.direction ?? r.phase ?? '—'}</td>
                <td>{r.mode}</td>
                <td className="muted">{r.actor}</td>
                <td className="details">{expanded === r.id ? <pre>{JSON.stringify(r.details, null, 2)}</pre> : summary(r)}</td>
              </tr>
            ))}
            {rows.length === 0 && !loading && (
              <tr>
                <td colSpan={7} className="muted center">No entries match these filters.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {nextBefore !== null && (
        <button onClick={() => load(nextBefore)} disabled={loading}>
          Load older
        </button>
      )}
    </section>
  );
}
