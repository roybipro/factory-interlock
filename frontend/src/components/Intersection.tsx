import type { ActualSignal, Direction, JunctionView, VehicleType } from '@/lib/api';

const COLORS: Record<ActualSignal, string> = { GREEN: '#22c55e', YELLOW: '#facc15', RED: '#ef4444', UNKNOWN: '#64748b' };
const TYPE_STYLE: Record<VehicleType, { label: string; color: string }> = {
  EMERGENCY: { label: 'E', color: '#f43f5e' },
  TRUCK: { label: 'T', color: '#38bdf8' },
  FORKLIFT: { label: 'F', color: '#fb923c' },
  EMPLOYEE_VEHICLE: { label: 'V', color: '#a3e635' },
};

/** Geometry per approach: where its signal head sits and which way its queue grows. */
const LAYOUT: Record<Direction, { light: [number, number]; queue: [number, number]; step: [number, number]; label: [number, number] }> = {
  NORTH: { light: [118, 112], queue: [180, 146], step: [0, -24], label: [200, 18] },
  SOUTH: { light: [282, 288], queue: [220, 254], step: [0, 24], label: [200, 392] },
  EAST: { light: [288, 118], queue: [254, 180], step: [24, 0], label: [360, 150] },
  WEST: { light: [112, 282], queue: [146, 220], step: [-24, 0], label: [40, 256] },
};

const CLOSED_BLOCK: Record<Direction, [number, number, number, number]> = {
  NORTH: [160, 0, 80, 160],
  SOUTH: [160, 240, 80, 160],
  EAST: [240, 160, 160, 80],
  WEST: [0, 160, 160, 80],
};

function SignalHead({ x, y, desired, actual, dir }: { x: number; y: number; desired?: ActualSignal; actual?: ActualSignal; dir: Direction }) {
  const mismatch = desired !== actual;
  return (
    <g transform={`translate(${x - 17},${y - 30})`}>
      <title>{`${dir}: desired ${desired ?? '?'}, actual ${actual ?? '?'}`}</title>
      <rect width="34" height="60" rx="6" fill="#0b1220" stroke={mismatch ? '#f97316' : '#334155'} strokeWidth={mismatch ? 2 : 1} strokeDasharray={mismatch ? '4 3' : undefined} />
      <circle cx="17" cy="16" r="10" fill="none" stroke={COLORS[desired ?? 'UNKNOWN']} strokeWidth="3.5" />
      <text x="17" y="20" textAnchor="middle" className="svg-tiny">D</text>
      <circle cx="17" cy="44" r="10" fill={COLORS[actual ?? 'UNKNOWN']} />
      <text x="17" y="48" textAnchor="middle" className="svg-tiny dark">{actual === 'UNKNOWN' ? '?' : 'A'}</text>
    </g>
  );
}

export function Intersection({ view }: { view: JunctionView }) {
  const approaches = new Set(view.config.approaches);
  return (
    <svg viewBox="0 0 400 400" className="intersection" role="img" aria-label={`${view.name}: ${view.stage} ${view.activePhase ?? ''}`}>
      <rect x="160" y="0" width="80" height="400" className="road" />
      <rect x="0" y="160" width="400" height="80" className="road" />
      {(Object.keys(CLOSED_BLOCK) as Direction[])
        .filter((d) => !approaches.has(d))
        .map((d) => {
          const [x, y, w, h] = CLOSED_BLOCK[d];
          return <rect key={d} x={x} y={y} width={w} height={h} className="road-closed" />;
        })}
      <line x1="200" y1="0" x2="200" y2="160" className="lane" />
      <line x1="200" y1="240" x2="200" y2="400" className="lane" />
      <line x1="0" y1="200" x2="160" y2="200" className="lane" />
      <line x1="240" y1="200" x2="400" y2="200" className="lane" />
      <rect x="160" y="160" width="80" height="80" className={`box stage-${view.stage.toLowerCase()}`} />
      <text x="200" y="196" textAnchor="middle" className="svg-stage">{view.stage.replace('_', ' ')}</text>
      <text x="200" y="214" textAnchor="middle" className="svg-small">
        {view.activePhase ?? (view.targetPhase ? `→ ${view.targetPhase}` : '—')}
        {view.stageRemainingMs !== null ? ` · ${(view.stageRemainingMs / 1000).toFixed(1)}s` : ''}
      </text>

      {view.config.approaches.map((d) => {
        const L = LAYOUT[d];
        const q = view.queues[d] ?? { count: 0, vehicles: [] };
        return (
          <g key={d}>
            <text x={L.label[0]} y={L.label[1]} textAnchor="middle" className="svg-dir">
              {d} · {q.count}
            </text>
            {q.vehicles.slice(0, 5).map((v, i) => {
              const x = L.queue[0] + L.step[0] * i;
              const y = L.queue[1] + L.step[1] * i;
              const s = TYPE_STYLE[v.type];
              return (
                <g key={v.vehicleId}>
                  <title>{`${v.vehicleId} (${v.type}) waiting ${(v.waitMs / 1000).toFixed(0)}s`}</title>
                  <rect x={x - 9} y={y - 9} width="18" height="18" rx="4" fill={s.color} className={v.type === 'EMERGENCY' ? 'pulse' : ''} />
                  <text x={x} y={y + 4} textAnchor="middle" className="svg-tiny dark">{s.label}</text>
                </g>
              );
            })}
            {q.count > 5 && (
              <text x={L.queue[0] + L.step[0] * 5} y={L.queue[1] + L.step[1] * 5 + 4} textAnchor="middle" className="svg-small">
                +{q.count - 5}
              </text>
            )}
            <SignalHead x={L.light[0]} y={L.light[1]} dir={d} desired={view.desiredSignals[d]} actual={view.actualSignals[d]} />
          </g>
        );
      })}
    </svg>
  );
}

export function Legend() {
  return (
    <div className="legend">
      <span><i className="ring" /> D = desired (commanded)</span>
      <span><i className="dot" /> A = actual (PLC-confirmed)</span>
      <span><i className="dash" /> dashed = awaiting ACK / diverged</span>
      {Object.entries(TYPE_STYLE).map(([t, s]) => (
        <span key={t}>
          <i className="chip" style={{ background: s.color }}>{s.label}</i> {t.replace('_', ' ').toLowerCase()}
        </span>
      ))}
    </div>
  );
}
