import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { ActualSignal, Direction, JunctionView, Signal, VehicleType } from '@/lib/api';
import { DIRECTION_LABEL, PHASE_LABEL, STAGE_LABEL, VEHICLE, driveOrder, nextChangeMs, seconds } from '@/lib/labels';
import styles from './Intersection.module.css';

/*
 * Top-down picture of the junction (viewBox 400×400).
 * Roads are 100 wide: vertical x 150–250, horizontal y 150–250, centre box 150–250.
 * Traffic drives on the right, so each approach queues on its own incoming lane.
 */

const ROAD_MIN = 150;
const ROAD_MAX = 250;
const ROAD_W = ROAD_MAX - ROAD_MIN;
const VEHICLE_STEP = 27;
const MAX_SHOWN = 5;

interface Geometry {
  /** Centre of the traffic-light housing. */
  light: [number, number];
  /** First (front-of-queue) vehicle position. */
  queue: [number, number];
  /** Offset between queued vehicles, pointing away from the junction. */
  step: [number, number];
  /** Centre of the road-name pill. */
  label: [number, number];
  /** Area of the road arm, used to fade closed approaches. */
  arm: [number, number, number, number];
}

const LAYOUT: Record<Direction, Geometry> = {
  NORTH: { light: [126, 112], queue: [175, 138], step: [0, -VEHICLE_STEP], label: [200, 14], arm: [ROAD_MIN, 0, ROAD_W, ROAD_MIN] },
  SOUTH: { light: [274, 288], queue: [225, 262], step: [0, VEHICLE_STEP], label: [200, 386], arm: [ROAD_MIN, ROAD_MAX, ROAD_W, 400 - ROAD_MAX] },
  EAST: { light: [274, 112], queue: [262, 175], step: [VEHICLE_STEP, 0], label: [345, 138], arm: [ROAD_MAX, ROAD_MIN, 400 - ROAD_MAX, ROAD_W] },
  WEST: { light: [126, 288], queue: [138, 225], step: [-VEHICLE_STEP, 0], label: [55, 262], arm: [0, ROAD_MIN, ROAD_MIN, ROAD_W] },
};

const DIRS: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];

/** Rotation for a car drawn facing +x so its nose points the way that approach travels. */
const HEADING: Record<Direction, number> = { NORTH: 90, SOUTH: -90, EAST: 180, WEST: 0 };

/** How long a vehicle takes to drive across and off the picture after it leaves the queue. */
const DRIVE_MS = 1900;
/** Distance a leaving vehicle travels: through the junction and off the far edge. */
const DRIVE_DIST = 460;

interface Spot {
  x: number;
  y: number;
  dir: Direction;
  type: VehicleType;
}
interface Leaving extends Spot {
  key: string;
}

const px = (n: number) => `${n}px`;

/** Where each shown vehicle sits in the picture, keyed by vehicle id. */
function spots(view: JunctionView): Map<string, Spot> {
  const out = new Map<string, Spot>();
  for (const d of view.config.approaches) {
    const L = LAYOUT[d];
    driveOrder(view.queues[d]?.vehicles ?? []).slice(0, MAX_SHOWN).forEach((v, i) => {
      out.set(v.vehicleId, { x: L.queue[0] + L.step[0] * i, y: L.queue[1] + L.step[1] * i, dir: d, type: v.type });
    });
  }
  return out;
}

/**
 * Vehicles that just left a queue keep being drawn for a moment, driving straight across the
 * junction, so the operator sees "Let one through" actually happen.
 */
function useLeavingVehicles(view: JunctionView): Leaving[] {
  const prev = useRef<{ junction: string; spots: Map<string, Spot> } | null>(null);
  const [leaving, setLeaving] = useState<Leaving[]>([]);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const now = spots(view);
    const before = prev.current;
    prev.current = { junction: view.junctionId, spots: now };
    if (!before || before.junction !== view.junctionId) {
      setLeaving([]);
      return;
    }
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const stillQueued = new Set(Object.values(view.queues).flatMap((q) => q?.vehicles.map((v) => v.vehicleId) ?? []));
    const gone: Leaving[] = [...before.spots].filter(([id]) => !stillQueued.has(id)).map(([id, spot]) => ({ ...spot, key: `${id}-${view.version}` }));
    if (!gone.length) return;
    setLeaving((l) => [...l, ...gone]);
    const t = setTimeout(() => {
      timers.current.delete(t);
      setLeaving((l) => l.filter((x) => !gone.includes(x)));
    }, DRIVE_MS + 100);
    timers.current.add(t);
  }, [view]);

  useEffect(() => {
    const all = timers.current;
    return () => all.forEach(clearTimeout);
  }, []);

  return leaving;
}

/**
 * One vehicle seen from above: a small car body pointing down its lane, with headlights at the
 * front and the vehicle's icon kept upright on the roof.
 */
function VehicleCar({ type, dir, title }: { type: VehicleType; dir: Direction; title?: string }) {
  const info = VEHICLE[type];
  return (
    <g className={type === 'EMERGENCY' ? styles.ambulance : undefined}>
      {title && <title>{title}</title>}
      <g transform={`rotate(${HEADING[dir]})`}>
        <rect x={-12} y={-9} width={24} height={18} rx={5} className={styles.carBody} style={{ stroke: info.color }} />
        <rect x={4} y={-7} width={4} height={14} rx={1.5} className={styles.windscreen} />
        <circle cx={11} cy={-5.5} r={1.6} className={styles.headlight} />
        <circle cx={11} cy={5.5} r={1.6} className={styles.headlight} />
        {type === 'EMERGENCY' && <rect x={-4} y={-8} width={3} height={16} rx={1} className={styles.siren} />}
      </g>
      <text x={0} y={0.5} className={styles.vehicleIcon}>
        {info.icon}
      </text>
    </g>
  );
}

const STAGE_CLASS = { GREEN: styles.stageGo, YELLOW: styles.stageSlow, ALL_RED: styles.stageStop } as const;

const SIGNAL_WORD: Record<Signal, string> = { GREEN: 'green', YELLOW: 'yellow', RED: 'red' };

/** A realistic three-lamp traffic light driven by what the floor really shows. */
function TrafficLight({ dir, x, y, actual, desired }: { dir: Direction; x: number; y: number; actual?: ActualSignal; desired?: Signal }) {
  const shown: ActualSignal = actual ?? 'UNKNOWN';
  const waiting = desired !== undefined && desired !== actual;
  const name = DIRECTION_LABEL[dir];
  const status = shown === 'UNKNOWN' ? 'unknown — the controller has not confirmed it' : SIGNAL_WORD[shown];
  const lamps: { signal: Signal; cy: number; on: string }[] = [
    { signal: 'RED', cy: -18, on: styles.lampRed },
    { signal: 'YELLOW', cy: 0, on: styles.lampYellow },
    { signal: 'GREEN', cy: 18, on: styles.lampGreen },
  ];
  return (
    <g transform={`translate(${x},${y})`}>
      <title>{`${name} light: ${status}`}</title>
      {/* pole */}
      <rect x={-2} y={29} width={4} height={10} rx={1} className={styles.pole} />
      <rect x={-13} y={-29} width={26} height={58} rx={7} className={styles.housing} />
      {lamps.map((l) => (
        <circle key={l.signal} cx={0} cy={l.cy} r={7.5} className={shown === l.signal ? `${styles.lamp} ${l.on}` : `${styles.lamp} ${styles.lampOff}`} />
      ))}
      {shown === 'UNKNOWN' && (
        <g>
          <circle cx={0} cy={0} r={10} className={styles.unknownBadge} />
          <text x={0} y={0.5} className={styles.unknownText}>
            ?
          </text>
        </g>
      )}
      {waiting && (
        <g transform="translate(16,-30)" className={styles.waitingBadge}>
          <title>{`Changing to ${desired} — waiting for the controller to confirm`}</title>
          <circle r={10} className={styles.waitingCircle} />
          <text y={0.5} className={styles.waitingIcon}>
            ⏳
          </text>
        </g>
      )}
    </g>
  );
}

function RoadLabel({ x, y, text }: { x: number; y: number; text: string }) {
  const w = text.length * 6.1 + 18;
  return (
    <g>
      <rect x={x - w / 2} y={y - 10} width={w} height={20} rx={10} className={styles.labelPill} />
      <text x={x} y={y + 0.5} className={styles.labelText}>
        {text}
      </text>
    </g>
  );
}

export function Intersection({ view }: { view: JunctionView }) {
  const open = new Set(view.config.approaches);
  const stageClass = STAGE_CLASS[view.stage];
  const phaseLine = view.activePhase ? PHASE_LABEL[view.activePhase] : view.targetPhase ? `→ ${PHASE_LABEL[view.targetPhase]}` : '';
  const next = nextChangeMs(view);
  const countdown = next !== null ? seconds(next) : null;
  const leaving = useLeavingVehicles(view);

  return (
    <div className={styles.wrap}>
      <svg viewBox="0 0 400 400" className={styles.svg} role="img" aria-label={`${view.name}: ${STAGE_LABEL[view.stage]}${phaseLine ? `, ${phaseLine}` : ''}`}>
        <defs>
          <pattern id="ix-hatch" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="10" height="10" className={styles.hatchBg} />
            <line x1="0" y1="0" x2="0" y2="10" className={styles.hatchLine} />
          </pattern>
        </defs>

        {/* grass */}
        <rect x="0" y="0" width="400" height="400" rx="18" className={styles.grass} />

        {/* roads */}
        <rect x={ROAD_MIN} y="0" width={ROAD_W} height="400" className={styles.road} />
        <rect x="0" y={ROAD_MIN} width="400" height={ROAD_W} className={styles.road} />

        {/* dashed centre lines + stop lines */}
        <line x1="200" y1="0" x2="200" y2={ROAD_MIN} className={styles.lane} />
        <line x1="200" y1={ROAD_MAX} x2="200" y2="400" className={styles.lane} />
        <line x1="0" y1="200" x2={ROAD_MIN} y2="200" className={styles.lane} />
        <line x1={ROAD_MAX} y1="200" x2="400" y2="200" className={styles.lane} />
        <line x1={ROAD_MIN + 2} y1={ROAD_MIN - 4} x2="198" y2={ROAD_MIN - 4} className={styles.stopLine} />
        <line x1="202" y1={ROAD_MAX + 4} x2={ROAD_MAX - 2} y2={ROAD_MAX + 4} className={styles.stopLine} />
        <line x1={ROAD_MAX + 4} y1={ROAD_MIN + 2} x2={ROAD_MAX + 4} y2="198" className={styles.stopLine} />
        <line x1={ROAD_MIN - 4} y1="202" x2={ROAD_MIN - 4} y2={ROAD_MAX - 2} className={styles.stopLine} />

        {/* closed approaches */}
        {DIRS.filter((d) => !open.has(d)).map((d) => {
          const [x, y, w, h] = LAYOUT[d].arm;
          return (
            <g key={d}>
              <title>{`No road to the ${DIRECTION_LABEL[d]}`}</title>
              <rect x={x} y={y} width={w} height={h} fill="url(#ix-hatch)" className={styles.closed} />
              <text x={x + w / 2} y={y + h / 2} className={styles.closedText}>
                No road
              </text>
            </g>
          );
        })}

        {/* centre box */}
        <rect x={ROAD_MIN + 4} y={ROAD_MIN + 4} width={ROAD_W - 8} height={ROAD_W - 8} rx={14} className={`${styles.centre} ${stageClass}`} />
        <text x="200" y={phaseLine || countdown ? 188 : 200} className={`${styles.stageWord} ${stageClass}`}>
          {STAGE_LABEL[view.stage]}
        </text>
        {phaseLine && (
          <text x="200" y="210" className={styles.phaseText}>
            {phaseLine}
          </text>
        )}
        {countdown && (
          <text x="200" y={phaseLine ? 228 : 212} className={styles.countText}>
            {countdown}
          </text>
        )}

        {/* approaches */}
        {view.config.approaches.map((d) => {
          const L = LAYOUT[d];
          const q = view.queues[d] ?? { count: 0, vehicles: [] };
          const shown = driveOrder(q.vehicles).slice(0, MAX_SHOWN);
          const extra = q.count - shown.length;
          const label = q.count > 0 ? `${DIRECTION_LABEL[d]} · ${q.count} waiting` : DIRECTION_LABEL[d];
          return (
            <g key={d}>
              {shown.map((v, i) => {
                const x = L.queue[0] + L.step[0] * i;
                const y = L.queue[1] + L.step[1] * i;
                // New arrivals roll in from further up the road.
                const enter = { '--ax': px(L.step[0] * 3), '--ay': px(L.step[1] * 3) } as CSSProperties;
                return (
                  <g key={v.vehicleId} className={styles.slot} style={{ transform: `translate(${px(x)}, ${px(y)})` }}>
                    <g className={styles.arrive} style={enter}>
                      <VehicleCar type={v.type} dir={d} title={`${VEHICLE[v.type].label} ${v.vehicleId} · waiting ${seconds(v.waitMs)}`} />
                    </g>
                  </g>
                );
              })}
              {extra > 0 && (
                <g>
                  <title>{`${extra} more waiting`}</title>
                  <rect
                    x={L.queue[0] + L.step[0] * MAX_SHOWN - 13}
                    y={L.queue[1] + L.step[1] * MAX_SHOWN - 9}
                    width={26}
                    height={18}
                    rx={9}
                    className={styles.morePill}
                  />
                  <text x={L.queue[0] + L.step[0] * MAX_SHOWN} y={L.queue[1] + L.step[1] * MAX_SHOWN + 0.5} className={styles.moreText}>
                    +{extra}
                  </text>
                </g>
              )}
              <TrafficLight dir={d} x={L.light[0]} y={L.light[1]} actual={view.actualSignals[d]} desired={view.desiredSignals[d]} />
              <RoadLabel x={L.label[0]} y={L.label[1]} text={label} />
            </g>
          );
        })}

        {/* vehicles that were just let through, driving across and away */}
        {leaving.map((v) => {
          const [sx, sy] = LAYOUT[v.dir].step;
          const len = Math.hypot(sx, sy) || 1;
          const drive = {
            '--sx': px(v.x),
            '--sy': px(v.y),
            '--ex': px(v.x - (sx / len) * DRIVE_DIST),
            '--ey': px(v.y - (sy / len) * DRIVE_DIST),
            animationDuration: `${DRIVE_MS}ms`,
          } as CSSProperties;
          return (
            <g key={v.key} className={styles.leaving} style={drive} aria-hidden>
              <VehicleCar type={v.type} dir={v.dir} />
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function Legend() {
  return (
    <div className={styles.legend}>
      <span className={styles.legendItem}>
        <i className={`${styles.legendLamp} ${styles.lampGreen}`} /> Go
      </span>
      <span className={styles.legendItem}>
        <i className={`${styles.legendLamp} ${styles.lampYellow}`} /> Slow down
      </span>
      <span className={styles.legendItem}>
        <i className={`${styles.legendLamp} ${styles.lampRed}`} /> Stop
      </span>
      <span className={styles.legendItem}>
        <span aria-hidden>⏳</span> Waiting for controller
      </span>
      <span className={styles.legendSep} aria-hidden />
      {Object.values(VEHICLE).map((v) => (
        <span key={v.label} className={styles.legendItem}>
          <i className={styles.legendVehicle} style={{ borderColor: v.color }} aria-hidden>
            {v.icon}
          </i>
          {v.label}
        </span>
      ))}
    </div>
  );
}
