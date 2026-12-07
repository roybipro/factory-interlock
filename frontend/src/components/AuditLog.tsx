import { useCallback, useEffect, useRef, useState } from 'react';
import { api, DIRECTIONS, MODES, NetworkError, type AuditRow, type Direction, type Mode, type PhaseId, type VehicleType } from '@/lib/api';
import { DIRECTION_LABEL, MODE_INFO, outcomeText, PHASE_LABEL, reasonText, STAGE_LABEL, VEHICLE, type Tone } from '@/lib/labels';
import styles from './AuditLog.module.css';

type Category = 'all' | 'vehicles' | 'lights' | 'emergencies' | 'operator' | 'controller' | 'ignored';

const CATEGORIES: { key: Category; label: string; types: string[] }[] = [
  { key: 'all', label: 'All', types: [] },
  { key: 'vehicles', label: '🚚 Vehicles', types: ['VEHICLE_ARRIVED', 'VEHICLE_CLEARED'] },
  { key: 'lights', label: '🚦 Lights', types: ['SIGNAL_STAGE_CHANGED', 'MODE_CHANGED'] },
  { key: 'emergencies', label: '🚑 Emergencies', types: ['EMERGENCY_PREEMPTION', 'EMERGENCY_CLEARED', 'EMERGENCY_DEFERRED', 'EMERGENCY_QUEUED', 'EMERGENCY_TIMEOUT'] },
  { key: 'operator', label: '👷 Operator', types: ['MANUAL_OVERRIDE_GRANTED', 'MANUAL_OVERRIDE_REJECTED', 'MANUAL_EXPIRED', 'RETURN_TO_AUTOMATIC'] },
  {
    key: 'controller',
    label: '🔌 Controller',
    types: [
      'CONTROLLER_ACK',
      'CONTROLLER_NACK',
      'CONTROLLER_STALE_REPORT',
      'CONTROLLER_OFFLINE',
      'CONTROLLER_ONLINE',
      'ACK_TIMEOUT',
      'DEGRADED_RETRY',
      'DEGRADED_RECOVERED',
      'RESTART_RECOVERY',
    ],
  },
  { key: 'ignored', label: '🙈 Ignored', types: ['EVENT_IGNORED'] },
];

const CATEGORY_OF: Record<string, Category> = Object.fromEntries(CATEGORIES.flatMap((c) => c.types.map((t) => [t, c.key])));

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const dirText = (d: Direction | null | undefined) => (d ? DIRECTION_LABEL[d] ?? d : undefined);
const phaseText = (p: unknown) => (typeof p === 'string' && p in PHASE_LABEL ? PHASE_LABEL[p as PhaseId] : undefined);
const stageText = (s: unknown) => (typeof s === 'string' && s in STAGE_LABEL ? STAGE_LABEL[s as keyof typeof STAGE_LABEL] : str(s) ?? '?');
const modeText = (m: unknown) => (typeof m === 'string' && m in MODE_INFO ? MODE_INFO[m as Mode].label : str(m) ?? '?');
const humanise = (t: string) => {
  const s = t.replaceAll('_', ' ').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
};

const IGNORED_REASON: Record<string, string> = {
  STALE_SEQUENCE: 'an older or repeated message arrived after a newer one',
  ALREADY_QUEUED: 'that vehicle was already waiting',
  NOT_IN_QUEUE: 'that vehicle was not waiting',
};

const IGNORED_KIND: Record<string, string> = {
  STALE_SEQUENCE: 'an out-of-order',
  ALREADY_QUEUED: 'a repeated arrival',
  NOT_IN_QUEUE: 'a "vehicle left"',
};

/** Plain-language description of one activity row, plus an icon and colour tone. */
export function sentence(r: AuditRow): { icon: string; tone: Tone; text: string } {
  const d = r.details ?? {};
  const from = dirText(r.direction);
  const fromThe = from ? ` from the ${from}` : '';
  const vehicleType = str(d.vehicleType) as VehicleType | undefined;
  const v = vehicleType && VEHICLE[vehicleType] ? VEHICLE[vehicleType] : undefined;
  const vehicleId = str(d.vehicleId) ?? 'a vehicle';
  const waiting = num(d.queueLength);

  switch (r.type) {
    case 'VEHICLE_ARRIVED':
      return {
        icon: v?.icon ?? '🚗',
        tone: 'info',
        text: `${v?.label ?? 'Vehicle'} ${vehicleId} arrived${fromThe}${waiting !== undefined ? ` (${waiting} waiting)` : ''}`,
      };
    case 'VEHICLE_CLEARED': {
      const waited = num(d.waitedMs);
      return {
        icon: v?.icon ?? '🚗',
        tone: 'good',
        text: `${v?.label ?? 'Vehicle'} ${vehicleId} drove through${from ? ` (${from} road)` : ''}${waited !== undefined ? ` after waiting ${Math.round(waited / 1000)}s` : ''}${waiting !== undefined ? ` — ${waiting} still waiting` : ''}`,
      };
    }
    case 'EVENT_IGNORED': {
      const reason = str(d.reason) ?? '';
      const why = IGNORED_REASON[reason] ?? reasonText(reason);
      const kind = IGNORED_KIND[reason] ?? 'a';
      return { icon: '🙈', tone: 'neutral', text: `Ignored ${kind} message${str(d.vehicleId) ? ` for ${d.vehicleId}` : ''} — ${why}` };
    }
    case 'SIGNAL_STAGE_CHANGED': {
      const to = d.to;
      const ph = phaseText(r.phase);
      if (to === 'ALL_RED') return { icon: '🚦', tone: 'warn', text: `Lights changed: all roads → All stop${ph ? ` (${ph} goes next)` : ''}` };
      return { icon: '🚦', tone: to === 'GREEN' ? 'good' : 'warn', text: `Lights changed: ${ph ?? 'lights'} → ${stageText(to)}` };
    }
    case 'MODE_CHANGED': {
      const to = d.to;
      const tone = typeof to === 'string' && to in MODE_INFO ? MODE_INFO[to as Mode].tone : 'info';
      const icon = typeof to === 'string' && to in MODE_INFO ? MODE_INFO[to as Mode].icon : '🔁';
      const reason = str(d.reason);
      return { icon, tone, text: `Now in ${modeText(to)} (was ${modeText(d.from)})${reason ? ` — ${reasonText(reason)}` : ''}` };
    }
    case 'EMERGENCY_PREEMPTION':
      return { icon: '🚑', tone: 'danger', text: `Ambulance${fromThe} — clearing the way` };
    case 'EMERGENCY_CLEARED':
      return { icon: '🚑', tone: 'good', text: `Ambulance ${vehicleId} has passed — back to normal` };
    case 'EMERGENCY_TIMEOUT':
      return { icon: '⏱️', tone: 'warn', text: `Ambulance ${vehicleId} never reported leaving — assumed gone, back to normal` };
    case 'EMERGENCY_DEFERRED':
      return { icon: '🚑', tone: 'warn', text: `Ambulance${fromThe} has to wait — the lights are in a safety hold` };
    case 'EMERGENCY_QUEUED':
      return { icon: '🚑', tone: 'warn', text: `Another ambulance${fromThe} is waiting behind ${str(d.behind) ?? 'the current one'}` };
    case 'MANUAL_OVERRIDE_GRANTED': {
      const ph = phaseText(r.phase) ?? 'a road';
      const dur = num(d.durationMs);
      return { icon: '👷', tone: 'info', text: `${r.actor} is holding ${ph} green${dur !== undefined ? ` for ${Math.round(dur / 1000)}s` : ''}` };
    }
    case 'MANUAL_OVERRIDE_REJECTED':
      return { icon: '✋', tone: 'warn', text: `${r.actor}'s request was refused — ${outcomeText(str(d.code) ?? 'unknown')}` };
    case 'MANUAL_EXPIRED':
      return { icon: '⏱️', tone: 'neutral', text: `${str(d.operatorId) ?? 'The operator'}'s control time ran out` };
    case 'RETURN_TO_AUTOMATIC':
      return { icon: '✅', tone: 'good', text: `${r.actor} handed the lights back to automatic` };
    case 'CONTROLLER_ACK': {
      const ms = num(d.latencyMs);
      return { icon: '✔', tone: 'good', text: `Controller confirmed the change${ms !== undefined ? ` (${ms} ms)` : ''}` };
    }
    case 'CONTROLLER_NACK':
      return { icon: '✖', tone: 'danger', text: 'Controller rejected the change' };
    case 'CONTROLLER_STALE_REPORT':
      return { icon: '🕰️', tone: 'neutral', text: 'Ignored an old reply from the controller' };
    case 'CONTROLLER_OFFLINE':
      return { icon: '⛔', tone: 'danger', text: 'Controller went offline — all lights red' };
    case 'CONTROLLER_ONLINE':
      return { icon: '🔌', tone: 'good', text: 'Controller is back online — checking the lights' };
    case 'ACK_TIMEOUT':
      return { icon: '⌛', tone: 'warn', text: "Controller didn't confirm in time — holding all lights red" };
    case 'DEGRADED_RETRY':
      return { icon: '🔁', tone: 'warn', text: `Trying again to reach a safe state${str(d.reason) ? ` — ${reasonText(str(d.reason)!)}` : ''}` };
    case 'DEGRADED_RECOVERED':
      return { icon: '💚', tone: 'good', text: 'Safety hold cleared — lights confirmed' };
    case 'RESTART_RECOVERY':
      return { icon: '🔄', tone: 'warn', text: 'System restarted — re-checking the lights before resuming' };
    case 'JUNCTION_CREATED':
      return { icon: '🆕', tone: 'info', text: `Junction${str(d.name) ? ` "${d.name}"` : ''} was created` };
    default:
      return { icon: '•', tone: 'neutral', text: humanise(r.type) };
  }
}

const TONE_CLASS: Record<Tone, string> = {
  good: styles.toneGood,
  info: styles.toneInfo,
  warn: styles.toneWarn,
  danger: styles.toneDanger,
  neutral: styles.toneNeutral,
};

const time = (at: number) => new Date(at).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });

const PAGE = 50;

/** Server-side filtered activity feed; refreshes when the junction version changes. */
export function AuditLog({ junctionId, version }: { junctionId: string; version: number }) {
  const [category, setCategory] = useState<Category>('all');
  const [direction, setDirection] = useState('');
  const [mode, setMode] = useState('');
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  const type = CATEGORIES.find((c) => c.key === category)!.types.join(',');
  const queryKey = `${junctionId}|${type}|${direction}|${mode}`;

  // Which query the rows on screen belong to, and the newest request issued: late answers for an
  // older query or an older refresh are thrown away instead of overwriting newer results.
  const shownKey = useRef<string | null>(null);
  const latestRefresh = useRef(0);
  const pending = useRef(0);

  const load = useCallback(
    async (beforeId?: number) => {
      const reqId = beforeId ? 0 : ++latestRefresh.current;
      pending.current += 1;
      setLoading(true);
      if (beforeId) setLoadingOlder(true);
      try {
        const r = await api.history(junctionId, { type, direction, mode, limit: String(PAGE), before_id: beforeId?.toString() });
        if (!r.ok) throw new Error(r.body.error ? outcomeText(r.body.error.code) : `Request failed (HTTP ${r.status})`);
        const page = r.body.data;

        if (beforeId) {
          // "Load older": append, but only onto the list it was requested for, and only if that list
          // still ends at beforeId. A refresh that replaced the list meanwhile would otherwise leave a gap.
          if (shownKey.current !== queryKey) return;
          if (rowsRef.current[rowsRef.current.length - 1]?.id !== beforeId) return;
          setRows((prev) => [...prev, ...page.filter((x) => !prev.some((p) => p.id === x.id))]);
          setNextBefore(r.body.nextBeforeId);
        } else {
          if (reqId !== latestRefresh.current) return; // a newer refresh was issued meanwhile
          const sameQuery = shownKey.current === queryKey;
          shownKey.current = queryKey;
          const prev = rowsRef.current;
          const oldest = page.length ? page[page.length - 1]!.id : Infinity;
          // Keep older pages the user already loaded when the new first page overlaps them.
          const overlaps = page.length < PAGE || prev.some((p) => p.id >= oldest);
          if (!sameQuery || !overlaps || prev.length <= PAGE) {
            setRows(page);
            setNextBefore(r.body.nextBeforeId);
          } else {
            setRows([...page, ...prev.filter((p) => p.id < oldest)]);
          }
        }
        setError(null);
      } catch (err) {
        setError(err instanceof NetworkError ? "Couldn't reach the server — showing the last loaded activity" : err instanceof Error ? err.message : String(err));
      } finally {
        pending.current -= 1;
        if (pending.current === 0) setLoading(false);
        if (beforeId) setLoadingOlder(false);
      }
    },
    [junctionId, type, direction, mode, queryKey],
  );

  // Reload on filter change and whenever the junction state advances.
  useEffect(() => {
    const t = setTimeout(() => load(), 150);
    return () => clearTimeout(t);
  }, [load, version]);

  const filtered = category !== 'all' || direction !== '' || mode !== '';

  return (
    <section className={`card ${styles.root}`}>
      <div className="card-title">
        <div>
          <h2>📋 Activity</h2>
          <p>Everything that happened, newest first</p>
        </div>
        {loading && <span className={`muted small ${styles.loading}`}>Updating…</span>}
      </div>

      <div className={styles.filters}>
        <div className={styles.chips} role="group" aria-label="Show only">
          {CATEGORIES.map((c) => (
            <button
              key={c.key}
              type="button"
              className={`btn btn-sm ${category === c.key ? 'is-selected' : ''}`}
              aria-pressed={category === c.key}
              onClick={() => setCategory(c.key)}
            >
              {c.label}
            </button>
          ))}
        </div>
        <div className={styles.selects}>
          <select value={direction} onChange={(e) => setDirection(e.target.value)} aria-label="Filter by road">
            <option value="">Any road</option>
            {DIRECTIONS.map((d) => (
              <option key={d} value={d}>
                {DIRECTION_LABEL[d]}
              </option>
            ))}
          </select>
          <select value={mode} onChange={(e) => setMode(e.target.value)} aria-label="Filter by mode">
            <option value="">Any mode</option>
            {MODES.map((m) => (
              <option key={m} value={m}>
                {MODE_INFO[m].label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {error && (
        <p className={styles.error} role="alert">
          ⚠️ {error}
        </p>
      )}

      <ol className={styles.list}>
        {rows.map((r) => {
          const s = sentence(r);
          const open = expanded === r.id;
          const m = MODE_INFO[r.mode];
          return (
            <li key={r.id} className={`${styles.item} ${open ? styles.open : ''}`} data-category={CATEGORY_OF[r.type] ?? 'other'}>
              <button type="button" className={styles.row} onClick={() => setExpanded(open ? null : r.id)} aria-expanded={open} title="Show technical details">
                <time className={`muted ${styles.time}`} dateTime={new Date(r.at).toISOString()}>
                  {time(r.at)}
                </time>
                <span className={`${styles.icon} ${TONE_CLASS[s.tone]}`} aria-hidden>
                  {s.icon}
                </span>
                <span className={styles.text}>{s.text}</span>
                <span className={styles.meta}>
                  {r.actor && <span className="muted small">by {r.actor}</span>}
                  {m && <span className={`chip ${m.tone === 'neutral' ? '' : `chip-${m.tone}`} ${styles.modeChip}`}>{m.label}</span>}
                </span>
              </button>
              {open && (
                <pre className={`mono ${styles.raw}`}>
                  {JSON.stringify({ id: r.id, type: r.type, stateVersion: r.stateVersion, direction: r.direction, phase: r.phase, details: r.details }, null, 2)}
                </pre>
              )}
            </li>
          );
        })}
        {rows.length === 0 && !loading && (
          <li className={styles.empty}>
            <span aria-hidden>🗒️</span>
            <p>{filtered ? 'Nothing matches these filters yet.' : 'No activity yet.'}</p>
          </li>
        )}
        {rows.length === 0 && loading && <li className={styles.empty}>Loading activity…</li>}
      </ol>

      {nextBefore !== null && (
        <div className={styles.more}>
          <button type="button" className="btn btn-soft btn-sm" onClick={() => load(nextBefore)} disabled={loadingOlder}>
            {loadingOlder ? 'Loading…' : 'Load older'}
          </button>
        </div>
      )}
    </section>
  );
}
