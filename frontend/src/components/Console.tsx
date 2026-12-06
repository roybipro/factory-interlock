'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, type JunctionView } from '@/lib/api';
import { AuditLog } from '@/components/AuditLog';
import { ControlPanel, type Notify } from '@/components/ControlPanel';
import { Intersection, Legend } from '@/components/Intersection';
import { JunctionBar } from '@/components/JunctionBar';
import { StatusPanel } from '@/components/StatusPanel';
import { useJunctionStream } from '@/hooks/useJunctionStream';

interface Toast {
  id: number;
  kind: 'ok' | 'warn' | 'error';
  text: string;
}

/** The whole operator console. Client-only: it holds live state, SSE and localStorage. */
export default function Console() {
  const [junctions, setJunctions] = useState<JunctionView[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [backendDown, setBackendDown] = useState(false);
  const [initialLoad, setInitialLoad] = useState(true);
  const [operatorId, setOperatorId] = useState('operator-1');
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const { view, link } = useJunctionStream(selected);

  const notify: Notify = useCallback((kind, text) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-4), { id, kind, text }]);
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
    setPrefsLoaded(true);
  }, []);

  useEffect(() => {
    refreshList();
    const t = setInterval(refreshList, 5000); // keeps tab mode-dots fresh and detects backend recovery
    return () => clearInterval(t);
  }, [refreshList]);

  useEffect(() => {
    if (selected) localStorage.setItem('junction', selected);
  }, [selected]);
  useEffect(() => {
    if (prefsLoaded) localStorage.setItem('operator', operatorId);
  }, [operatorId, prefsLoaded]);

  const offline = backendDown || link === 'offline';

  return (
    <div className="app">
      <header className="top">
        <div>
          <h1>Bay Interlock · Operator Console</h1>
          <p className="muted small">Factory floor traffic control. Operators send intents; the engine owns the signals.</p>
        </div>
        <div className="header-right">
          <span className={`pill ${offline ? 'bad' : link === 'live' ? 'ok' : 'warn'}`}>{offline ? 'backend offline' : link === 'live' ? 'live' : 'connecting'}</span>
          <label className="operator">
            Operator ID
            <input value={operatorId} onChange={(e) => setOperatorId(e.target.value.replace(/[^A-Za-z0-9_.:-]/g, ''))} />
          </label>
        </div>
      </header>

      {offline && (
        <div className="banner" role="alert">
          Cannot reach the interlock backend. The view below is the last known state and may be stale; commands are disabled until the connection
          returns. Retrying automatically.
        </div>
      )}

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

      {initialLoad ? (
        <div className="panel skeleton">Loading junctions…</div>
      ) : !selected ? (
        <div className="panel skeleton">{backendDown ? 'Waiting for the backend…' : 'No junctions yet. Create one above.'}</div>
      ) : !view ? (
        <div className="panel skeleton">Connecting to {selected}…</div>
      ) : (
        <>
          <main className="grid">
            <section className="panel view">
              <h2>
                {view.name} <span className="muted small">({view.junctionId})</span>
              </h2>
              <Intersection view={view} />
              <Legend />
            </section>
            <div className="side">
              <StatusPanel view={view} />
              <fieldset className="plain" disabled={offline}>
                <ControlPanel key={view.junctionId} view={view} operatorId={operatorId || 'operator-1'} notify={notify} />
              </fieldset>
            </div>
          </main>
          <AuditLog junctionId={view.junctionId} version={view.version} />
        </>
      )}

      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}
