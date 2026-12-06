import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AuditEntry, JunctionState } from '../domain/types.js';

/** An event_id was already used by another junction (ids are globally unique). */
export class EventIdConflictError extends Error {
  constructor(eventId: string) {
    super(`event_id ${eventId} was already used for another junction`);
    this.name = 'EventIdConflictError';
  }
}

export class ConcurrencyError extends Error {
  constructor(junctionId: string, expected: number) {
    super(`Optimistic lock failed for ${junctionId} (expected version ${expected})`);
    this.name = 'ConcurrencyError';
  }
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS junctions (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  state_json  TEXT NOT NULL,
  version     INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  junction_id   TEXT NOT NULL REFERENCES junctions(id),
  at            INTEGER NOT NULL,
  type          TEXT NOT NULL,
  direction     TEXT,
  phase         TEXT,
  mode          TEXT NOT NULL,
  actor         TEXT NOT NULL,
  details_json  TEXT NOT NULL,
  state_version INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_by_junction ON audit_log (junction_id, id);

-- The audit log is immutable: the database itself refuses UPDATE and DELETE.
CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

-- Idempotency ledger for telemetry: event_id is the primary key.
CREATE TABLE IF NOT EXISTS telemetry_events (
  event_id      TEXT PRIMARY KEY,
  junction_id   TEXT NOT NULL,
  received_at   INTEGER NOT NULL,
  payload_json  TEXT NOT NULL,
  outcome_json  TEXT NOT NULL
);
`;

export interface HistoryFilter {
  type?: string[];
  direction?: string;
  phase?: string;
  mode?: string;
  actor?: string;
  since?: number;
  until?: number;
  beforeId?: number;
  limit: number;
}

export interface AuditRow {
  id: number;
  junctionId: string;
  at: number;
  type: string;
  direction: string | null;
  phase: string | null;
  mode: string;
  actor: string;
  details: Record<string, unknown>;
  stateVersion: number;
}

export class Repository {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  /** Runs fn inside one SQLite transaction; any throw rolls everything back. */
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  junctionExists(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM junctions WHERE id = ?').get(id) !== undefined;
  }

  insertJunction(state: JunctionState, audits: AuditEntry[]): void {
    this.tx(() => {
      this.db
        .prepare('INSERT INTO junctions (id, name, state_json, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(state.junctionId, state.name, JSON.stringify(state), state.version, state.updatedAt, state.updatedAt);
      this.insertAudits(state, audits);
    });
  }

  /**
   * Persist one engine step atomically: new state (optimistic-locked on the previous version),
   * its audit entries, and (for telemetry) the idempotency record.
   */
  commitStep(
    prevVersion: number,
    state: JunctionState,
    audits: AuditEntry[],
    telemetry?: { eventId: string; payload: unknown; outcome: unknown; receivedAt: number },
  ): void {
    this.tx(() => {
      if (state.version !== prevVersion) {
        const res = this.db
          .prepare('UPDATE junctions SET state_json = ?, version = ?, updated_at = ? WHERE id = ? AND version = ?')
          .run(JSON.stringify(state), state.version, state.updatedAt, state.junctionId, prevVersion);
        if (res.changes !== 1) throw new ConcurrencyError(state.junctionId, prevVersion);
        this.insertAudits(state, audits);
      }
      if (telemetry) {
        const res = this.db
          .prepare('INSERT OR IGNORE INTO telemetry_events (event_id, junction_id, received_at, payload_json, outcome_json) VALUES (?, ?, ?, ?, ?)')
          .run(telemetry.eventId, state.junctionId, telemetry.receivedAt, JSON.stringify(telemetry.payload), JSON.stringify(telemetry.outcome));
        // Another junction's actor stored the same event_id first: roll back this whole step.
        if (res.changes !== 1) throw new EventIdConflictError(telemetry.eventId);
      }
    });
  }

  private insertAudits(state: JunctionState, audits: AuditEntry[]): void {
    const stmt = this.db.prepare(
      'INSERT INTO audit_log (junction_id, at, type, direction, phase, mode, actor, details_json, state_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const a of audits) {
      stmt.run(state.junctionId, a.at, a.type, a.direction, a.phase, a.mode, a.actor, JSON.stringify(a.details), state.version);
    }
  }

  findTelemetry(eventId: string): { junctionId: string; outcome: unknown } | null {
    const row = this.db.prepare('SELECT junction_id, outcome_json FROM telemetry_events WHERE event_id = ?').get(eventId) as
      | { junction_id: string; outcome_json: string }
      | undefined;
    return row ? { junctionId: row.junction_id, outcome: JSON.parse(row.outcome_json) } : null;
  }

  loadAllJunctions(): JunctionState[] {
    const rows = this.db.prepare('SELECT state_json FROM junctions ORDER BY created_at').all() as { state_json: string }[];
    return rows.map((r) => JSON.parse(r.state_json) as JunctionState);
  }

  history(junctionId: string, f: HistoryFilter): AuditRow[] {
    const where = ['junction_id = ?'];
    const args: (string | number)[] = [junctionId];
    if (f.type?.length) {
      where.push(`type IN (${f.type.map(() => '?').join(',')})`);
      args.push(...f.type);
    }
    if (f.direction) {
      // A direction matches entries about that direction OR about the phase that contains it.
      // Rows with their own direction must match it exactly; phase-only rows (e.g. stage changes) match via the phase.
      where.push('(direction = ? OR (direction IS NULL AND phase = ?))');
      args.push(f.direction, f.direction === 'NORTH' || f.direction === 'SOUTH' ? 'NS' : 'EW');
    }
    if (f.phase) {
      where.push('phase = ?');
      args.push(f.phase);
    }
    if (f.mode) {
      where.push('mode = ?');
      args.push(f.mode);
    }
    if (f.actor) {
      where.push('actor = ?');
      args.push(f.actor);
    }
    if (f.since !== undefined) {
      where.push('at >= ?');
      args.push(f.since);
    }
    if (f.until !== undefined) {
      where.push('at <= ?');
      args.push(f.until);
    }
    if (f.beforeId !== undefined) {
      where.push('id < ?');
      args.push(f.beforeId);
    }
    const rows = this.db
      .prepare(`SELECT * FROM audit_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`)
      .all(...args, f.limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      junctionId: String(r.junction_id),
      at: Number(r.at),
      type: String(r.type),
      direction: (r.direction as string | null) ?? null,
      phase: (r.phase as string | null) ?? null,
      mode: String(r.mode),
      actor: String(r.actor),
      details: JSON.parse(String(r.details_json)) as Record<string, unknown>,
      stateVersion: Number(r.state_version),
    }));
  }
}
