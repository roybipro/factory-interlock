import { step } from '../domain/engine.js';
import type { AuditEntry, EngineInput, JunctionState, Outcome, TelemetryEvent } from '../domain/types.js';
import { toView, type JunctionView } from '../domain/view.js';
import { EventIdConflictError, type Repository } from '../infra/db.js';
import type { ControllerPort } from '../infra/controller-sim.js';

export interface ActorDeps {
  repo: Repository;
  controller: ControllerPort;
  clock: () => number;
  onChange: (view: JunctionView) => void;
}

export interface ActorResult {
  outcome: Outcome;
  duplicate: boolean;
  view: JunctionView;
}

/**
 * Concurrency strategy: one actor (single-writer mailbox) per junction.
 *
 * Every input for a junction (HTTP telemetry, operator commands, controller reports, timer ticks)
 * is appended to this actor's promise chain and processed strictly one at a time:
 *
 *   read in-memory state -> pure step() -> persist (one SQLite tx, optimistic version check)
 *   -> swap in-memory state -> send controller commands -> notify SSE subscribers
 *
 * Inputs for different junctions run independently. Two events arriving 1 ms apart can never
 * interleave inside a step, and a step that throws leaves both memory and the DB untouched.
 */
export class JunctionActor {
  private mailbox: Promise<unknown> = Promise.resolve();
  private ticker: NodeJS.Timeout | null = null;

  constructor(
    private state: JunctionState,
    private readonly deps: ActorDeps,
  ) {}

  get id(): string {
    return this.state.junctionId;
  }

  view(): JunctionView {
    return toView(this.state, this.deps.clock());
  }

  /** Non-blocking timers: a periodic TICK message; never sleep() in a request handler. */
  start(tickMs = 250): void {
    this.ticker = setInterval(() => {
      this.submit({ kind: 'TICK' }).catch((err) => console.error(`[${this.id}] tick failed`, err));
    }, tickMs);
    this.ticker.unref?.();
  }

  stop(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  submit(input: EngineInput, actor = 'system'): Promise<ActorResult> {
    return this.enqueue(() => this.process(input, actor));
  }

  submitTelemetry(event: TelemetryEvent): Promise<ActorResult> {
    return this.enqueue(() => {
      // Dedupe inside the mailbox, so two copies of one event racing each other are still serialized.
      const seen = this.deps.repo.findTelemetry(event.event_id);
      if (seen && seen.junctionId !== this.id) throw new EventIdConflictError(event.event_id);
      if (seen) return { outcome: seen.outcome as Outcome, duplicate: true, view: this.view() };
      return this.process({ kind: 'TELEMETRY', event }, `sensor:${event.vehicle_id}`, event);
    });
  }

  private enqueue<T>(job: () => T | Promise<T>): Promise<T> {
    const run = this.mailbox.then(job, job);
    this.mailbox = run.catch(() => undefined);
    return run;
  }

  private process(input: EngineInput, actor: string, telemetry?: TelemetryEvent): ActorResult {
    const now = this.deps.clock();
    const prev = this.state;
    const result = step(prev, input, now, actor);

    if (result.changed || telemetry) {
      const audits = result.effects.flatMap((e) => (e.type === 'AUDIT' ? [e.entry as AuditEntry] : []));
      this.deps.repo.commitStep(
        prev.version,
        result.state,
        audits,
        telemetry ? { eventId: telemetry.event_id, payload: telemetry, outcome: result.outcome, receivedAt: now } : undefined,
      );
    }
    this.state = result.state;

    // Side effects only after the state is durable (if we crash before this, recovery re-sends).
    for (const e of result.effects) {
      if (e.type === 'SEND_TO_CONTROLLER') this.deps.controller.send(this.id, e.command);
    }
    const view = toView(this.state, now);
    if (result.changed) this.deps.onChange(view);
    return { outcome: result.outcome, duplicate: false, view };
  }
}
