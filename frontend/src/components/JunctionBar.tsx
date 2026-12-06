import { useState } from 'react';
import { api, DIRECTIONS, NetworkError, type Direction, type JunctionView } from '@/lib/api';
import type { Notify } from './ControlPanel';

interface Props {
  junctions: JunctionView[];
  selected: string | null;
  onSelect: (id: string) => void;
  onCreated: (id: string) => void;
  notify: Notify;
}

export function JunctionBar({ junctions, selected, onSelect, onCreated, notify }: Props) {
  const [open, setOpen] = useState(false);
  const [id, setId] = useState('junction-b');
  const [name, setName] = useState('Junction B');
  const [approaches, setApproaches] = useState<Direction[]>([...DIRECTIONS]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const r = await api.createJunction({ id: id.trim(), name: name.trim(), approaches });
      if (!r.ok) {
        const details = Array.isArray(r.body.error?.details)
          ? ' — ' + (r.body.error!.details as { path: string; message: string }[]).map((d) => `${d.path}: ${d.message}`).join(', ')
          : '';
        setError(`${r.body.error?.message ?? `HTTP ${r.status}`}${details}`);
        return;
      }
      notify('ok', `Created ${name}`);
      setOpen(false);
      onCreated(id.trim());
    } catch (err) {
      setError(err instanceof NetworkError ? 'Backend unreachable' : String(err));
    } finally {
      setSaving(false);
    }
  }

  const toggle = (d: Direction) => setApproaches((a) => (a.includes(d) ? a.filter((x) => x !== d) : DIRECTIONS.filter((x) => x === d || a.includes(x))));

  return (
    <nav className="junction-bar">
      <div className="tabs" role="tablist">
        {junctions.map((j) => (
          <button key={j.junctionId} role="tab" aria-selected={j.junctionId === selected} className={j.junctionId === selected ? 'tab active' : 'tab'} onClick={() => onSelect(j.junctionId)}>
            <span className={`dot-mode mode-${j.mode.toLowerCase()}`} /> {j.name}
          </button>
        ))}
        <button className="tab add" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          + New junction
        </button>
      </div>
      {open && (
        <form className="panel create" onSubmit={submit}>
          <label>
            ID
            <input value={id} onChange={(e) => setId(e.target.value)} required pattern="[A-Za-z0-9_.:\-]+" />
          </label>
          <label>
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} required />
          </label>
          <fieldset>
            <legend>Approaches</legend>
            {DIRECTIONS.map((d) => (
              <label key={d} className="check">
                <input type="checkbox" checked={approaches.includes(d)} onChange={() => toggle(d)} /> {d}
              </label>
            ))}
          </fieldset>
          <button className="primary" disabled={saving || approaches.length < 2}>
            {saving ? 'Creating…' : 'Create junction'}
          </button>
          {error && <p className="alert">{error}</p>}
        </form>
      )}
    </nav>
  );
}
