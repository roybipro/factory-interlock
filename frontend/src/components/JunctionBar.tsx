import { useState } from 'react';
import { api, DIRECTIONS, NetworkError, type Direction, type JunctionView } from '@/lib/api';
import { DIRECTION_LABEL, friendly, MODE_INFO, type Tone } from '@/lib/labels';
import type { Notify } from './ControlPanel';
import styles from './JunctionBar.module.css';

interface Props {
  junctions: JunctionView[];
  selected: string | null;
  onSelect: (id: string) => void;
  onCreated: (id: string) => void;
  notify: Notify;
}

/** Same rule as the API: must start with a letter or digit (ids like ".." break URLs). */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;

const DOT_CLASS: Record<Tone, string> = {
  good: styles.dotGood,
  info: styles.dotInfo,
  warn: styles.dotWarn,
  danger: styles.dotDanger,
  neutral: styles.dotNeutral,
};

export const slugify = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '') // drop accents left over by NFKD, so "Naïve" -> "naive"
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

export function JunctionBar({ junctions, selected, onSelect, onCreated, notify }: Props) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [id, setId] = useState('');
  const [idEdited, setIdEdited] = useState(false);
  const [approaches, setApproaches] = useState<Direction[]>([...DIRECTIONS]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function reset() {
    setName('');
    setId('');
    setIdEdited(false);
    setApproaches([...DIRECTIONS]);
    setError(null);
  }

  function close() {
    setOpen(false);
    reset();
  }

  function onNameChange(value: string) {
    setName(value);
    if (!idEdited) setId(slugify(value));
  }

  const toggle = (d: Direction) => setApproaches((a) => (a.includes(d) ? a.filter((x) => x !== d) : DIRECTIONS.filter((x) => x === d || a.includes(x))));

  const trimmedName = name.trim();
  const trimmedId = id.trim();
  const idValid = trimmedId === '' || ID_PATTERN.test(trimmedId);
  const canSubmit = !saving && trimmedName !== '' && trimmedId !== '' && idValid && approaches.length >= 2;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setSaving(true);
    setError(null);
    try {
      const r = await api.createJunction({ id: trimmedId, name: trimmedName, approaches });
      if (!r.ok) {
        const details = Array.isArray(r.body.error?.details)
          ? (r.body.error!.details as { path?: string; message?: string }[])
              .map((d) => [d.path, d.message].filter(Boolean).join(': '))
              .filter(Boolean)
              .join(' · ')
          : '';
        setError(`${friendly(r).text}${details ? ` — ${details}` : ''}`);
        return;
      }
      notify('ok', `Junction "${trimmedName}" created`);
      setOpen(false);
      reset();
      onCreated(trimmedId);
    } catch (err) {
      setError(err instanceof NetworkError ? "Couldn't reach the server — please try again" : err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <nav className={styles.root} aria-label="Junctions">
      <div className={styles.bar}>
        <div className={styles.tabs} role="tablist">
          {junctions.map((j) => {
            const m = MODE_INFO[j.mode];
            const active = j.junctionId === selected;
            return (
              <button
                key={j.junctionId}
                type="button"
                role="tab"
                aria-selected={active}
                className={`${styles.tab} ${active ? styles.active : ''}`}
                onClick={() => onSelect(j.junctionId)}
                title={`${j.name}: ${m?.label ?? j.mode}`}
              >
                <span className={`${styles.dot} ${DOT_CLASS[m?.tone ?? 'neutral']}`} aria-hidden />
                <span className={styles.name}>{j.name}</span>
                <span className={styles.srOnly}>({m?.label ?? j.mode})</span>
              </button>
            );
          })}
        </div>
        <button type="button" className={`btn btn-sm ${open ? 'btn-ghost' : 'btn-soft'}`} onClick={() => (open ? close() : setOpen(true))} aria-expanded={open}>
          {open ? 'Close' : '+ Add junction'}
        </button>
      </div>

      {open && (
        <form className={`card ${styles.form}`} onSubmit={submit} noValidate>
          <div className="card-title">
            <div>
              <h3>New junction</h3>
              <p>Give it a name and choose which roads meet there.</p>
            </div>
          </div>

          <div className={styles.fields}>
            <label className="field">
              Name
              <input value={name} onChange={(e) => onNameChange(e.target.value)} placeholder="e.g. Loading Bay Gate" required autoFocus />
            </label>
            <label className="field">
              Short ID
              <input
                className="mono"
                value={id}
                onChange={(e) => {
                  setId(e.target.value);
                  setIdEdited(true);
                }}
                placeholder="loading-bay-gate"
                required
                pattern="[A-Za-z0-9][A-Za-z0-9_.:\-]*"
                aria-invalid={!idValid}
              />
              <span className={`small ${idValid ? 'muted' : styles.invalid}`}>
                {idValid ? 'Used in links and by the sensors. Letters, numbers and - _ . : only.' : 'Start with a letter or number; then only letters, numbers and - _ . :'}
              </span>
            </label>
          </div>

          <fieldset className={styles.roads}>
            <legend className="field">Roads</legend>
            <div className={styles.roadButtons}>
              {DIRECTIONS.map((d) => {
                const on = approaches.includes(d);
                return (
                  <button key={d} type="button" className={`btn btn-sm ${on ? 'is-selected' : ''}`} aria-pressed={on} onClick={() => toggle(d)}>
                    {on ? '✓ ' : ''}
                    {DIRECTION_LABEL[d]}
                  </button>
                );
              })}
            </div>
            <span className={`small ${approaches.length < 2 ? styles.invalid : 'muted'}`}>Pick at least 2 roads</span>
          </fieldset>

          {error && (
            <p className={styles.error} role="alert">
              ⚠️ {error}
            </p>
          )}

          <div className={styles.actions}>
            <button type="button" className="btn btn-ghost" onClick={close} disabled={saving}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
              {saving ? 'Creating…' : 'Create'}
            </button>
          </div>
        </form>
      )}
    </nav>
  );
}
