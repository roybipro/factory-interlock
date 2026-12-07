'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, type JunctionView } from '@/lib/api';
import { AuditLog } from '@/components/AuditLog';
import { HowToUse } from '@/components/HowToUse';
import { ControlPanel, type Notify } from '@/components/ControlPanel';
import { Intersection, Legend } from '@/components/Intersection';
import { JunctionBar } from '@/components/JunctionBar';
import { SignalStrip, StatusHero, TechDetails } from '@/components/StatusPanel';
import { useJunctionStream } from '@/hooks/useJunctionStream';
import s from './Console.module.css';

interface Toast {
  id: number;
  kind: 'ok' | 'warn' | 'error';
  text: string;
}

const TOAST_ICON = { ok: '✅', warn: '⚠️', error: '⛔' } as const;

/** The whole operator console. Client-only: it holds live state, SSE and localStorage. */
export default function Console() {
  const [junctions, setJunctions] = useState<JunctionView[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [backendDown, setBackendDown] = useState(false);
  const [initialLoad, setInitialLoad] = useState(true);
  const [operatorId, setOperatorId] = useState('operator-1');
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [showHelp, setShowHelp] = useState(true);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const { view, link } = useJunctionStream(selected);

  const notify: Notify = useCallback((kind, text) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 8000 : 4500);
  }, []);

  const refreshList = useCallback(async () => {
    try {
      const r = await api.listJunctions();
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setJunctions(r.body.data);
      setBackendDown(false);
      setSelected((cur) => (cur && r.body.data.some((j) => j.junctionId === cur) ? cur : (r.body.data[0]?.junctionId ?? null)));
    } catch {
      setBackendDown(true);
    } finally {
      setInitialLoad(false);
    }
  }, []);

  // localStorage only exists in the browser: read saved preferences after mount (keeps SSR output stable).
  useEffect(() => {
    const savedJunction = localStorage.getItem('junction');
    const savedOperator = localStorage.getItem('operator');
    if (savedJunction) setSelected((cur) => cur ?? savedJunction);
    if (savedOperator) setOperatorId(savedOperator);
    setAdvanced(localStorage.getItem('advanced') === '1');
    setShowHelp(localStorage.getItem('helpHidden') !== '1');
    setPrefsLoaded(true);
  }, []);

  useEffect(() => {
    refreshList();
    const t = setInterval(refreshList, 5000); // keeps tab status dots fresh and detects backend recovery
    return () => clearInterval(t);
  }, [refreshList]);

  useEffect(() => {
    if (selected) localStorage.setItem('junction', selected);
  }, [selected]);
  useEffect(() => {
    if (prefsLoaded) localStorage.setItem('operator', operatorId);
  }, [operatorId, prefsLoaded]);
  useEffect(() => {
    if (!prefsLoaded) return;
    localStorage.setItem('advanced', advanced ? '1' : '0');
    localStorage.setItem('helpHidden', showHelp ? '0' : '1');
  }, [advanced, showHelp, prefsLoaded]);

  const offline = backendDown || link === 'offline';
  const linkChip = offline
    ? { cls: 'chip chip-danger', text: 'Offline' }
    : link === 'live'
      ? { cls: `chip chip-good ${s.live}`, text: 'Live' }
      : { cls: 'chip chip-warn', text: 'Connecting…' };

  return (
    <div className={s.app}>
      <header className={s.header}>
        <div className={s.brand}>
          <div className={s.logo} aria-hidden>
            🚦
          </div>
          <div>
            <h1>Factory Traffic Control</h1>
            <p>See and control the traffic lights on the factory floor.</p>
          </div>
        </div>
        <div className={s.headerRight}>
          <span className={linkChip.cls} title="Connection to the control server">
            <span className="dot" /> {linkChip.text}
          </span>
          {!showHelp && (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowHelp(true)}>
              ❓ How to use
            </button>
          )}
          <label className={s.switch} title="Show engineer details, your operator name, hold duration and delayed-confirm settings">
            <input type="checkbox" role="switch" checked={advanced} onChange={(e) => setAdvanced(e.target.checked)} />
            <span className={s.track} aria-hidden />
            Advanced
          </label>
          {advanced && (
          <label className={s.operator}>
            Your name
            <input
              value={operatorId}
              onChange={(e) => setOperatorId(e.target.value.replace(/[^A-Za-z0-9_.:-]/g, '').replace(/^[^A-Za-z0-9]+/, ''))}
              aria-label="Your operator name"
              maxLength={64}
              placeholder="operator-1"
            />
          </label>
          )}
        </div>
      </header>

      <JunctionBar
        junctions={junctions}
        selected={selected}
        onSelect={setSelected}
        onCreated={async (id) => {
          await refreshList();
          setSelected(id);
        }}
        notify={notify}
      />

      <div className={s.stack}>
        {offline && (
          <div className={s.banner} role="alert">
            <span aria-hidden>📡</span>
            <div>
              <strong>Can’t reach the control server</strong>
              What you see may be out of date and buttons are paused. We’ll reconnect automatically.
            </div>
          </div>
        )}

        {showHelp && <HowToUse onClose={() => setShowHelp(false)} />}

        {initialLoad ? (
          <div className={`card ${s.placeholder}`}>
            <span className={s.big}>🚦</span>Loading junctions…
          </div>
        ) : !selected ? (
          <div className={`card ${s.placeholder}`}>
            <span className={s.big}>{backendDown ? '📡' : '➕'}</span>
            {backendDown ? 'Waiting for the control server…' : 'No junctions yet. Use “+ Add junction” above to create one.'}
          </div>
        ) : !view ? (
          <div className={`card ${s.placeholder}`}>
            <span className={s.big}>🔌</span>Connecting to {selected}…
          </div>
        ) : (
          <>
            <StatusHero view={view} />
            <main className={s.grid}>
              <section className={`card ${s.viewCard}`}>
                <div className="card-title">
                  <div>
                    <h2>{view.name}</h2>
                    <p>Live view — updates every second</p>
                  </div>
                </div>
                <Intersection view={view} />
                <SignalStrip view={view} />
                <Legend />
              </section>
              <div className={s.side}>
                <fieldset disabled={offline}>
                  <ControlPanel key={view.junctionId} view={view} operatorId={operatorId || 'operator-1'} notify={notify} advanced={advanced} />
                </fieldset>
              </div>
            </main>
            {advanced && <TechDetails view={view} />}
            <AuditLog junctionId={view.junctionId} version={view.version} />
          </>
        )}
      </div>

      <div className={s.toasts} aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`${s.toast} ${t.kind === 'ok' ? '' : s[t.kind]}`}>
            <span aria-hidden>{TOAST_ICON[t.kind]}</span>
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
