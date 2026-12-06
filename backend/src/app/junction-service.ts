import { EventEmitter } from 'node:events';
import { createJunction, type CreateJunctionInput } from '../domain/engine.js';
import type { ControllerReport, JunctionState, OperatorCommand, TelemetryEvent } from '../domain/types.js';
import type { JunctionView } from '../domain/view.js';
import { type HistoryFilter, Repository } from '../infra/db.js';
import { SimulatedController } from '../infra/controller-sim.js';
import { JunctionActor, type ActorResult } from './junction-actor.js';

export class NotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found`);
    this.name = 'NotFoundError';
  }
}
export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

export interface ServiceOptions {
  dbPath: string;
  clock?: () => number;
  tickMs?: number;
}

/** Application layer: owns one actor per junction and routes every input to the right mailbox. */
export class JunctionService {
  readonly repo: Repository;
  readonly controller: SimulatedController;
  readonly events = new EventEmitter();
  private readonly actors = new Map<string, JunctionActor>();
  private readonly clock: () => number;
  private readonly tickMs: number;

  constructor(opts: ServiceOptions) {
    this.repo = new Repository(opts.dbPath);
    this.clock = opts.clock ?? Date.now;
    this.tickMs = opts.tickMs ?? 250;
    this.events.setMaxListeners(0);
    // The simulated PLC reports back through the same mailbox as everything else.
    this.controller = new SimulatedController((junctionId, report) => {
      this.reportFromController(junctionId, report).catch((err) => console.error('controller report failed', err));
    });
  }

  /** Boot: load persisted junctions and run crash recovery for each before serving traffic. */
  async start(): Promise<void> {
    for (const state of this.repo.loadAllJunctions()) {
      const actor = this.spawn(state);
      this.controller.register(state.junctionId, state.controller.status === 'ONLINE');
      await actor.submit({ kind: 'RECOVER_AFTER_RESTART' }, 'system:boot');
    }
  }

  stop(): void {
    for (const a of this.actors.values()) a.stop();
    this.controller.stop();
    this.repo.close();
  }

  list(): JunctionView[] {
    return [...this.actors.values()].map((a) => a.view());
  }

  get(id: string): JunctionActor {
    const actor = this.actors.get(id);
    if (!actor) throw new NotFoundError(`Junction ${id}`);
    return actor;
  }

  create(input: CreateJunctionInput): JunctionView {
    if (this.actors.has(input.id) || this.repo.junctionExists(input.id)) throw new ConflictError(`Junction ${input.id} already exists`);
    const result = createJunction(input, this.clock());
    const audits = result.effects.flatMap((e) => (e.type === 'AUDIT' ? [e.entry] : []));
    this.repo.insertJunction(result.state, audits);
    const actor = this.spawn(result.state);
    this.controller.register(input.id, true);
    for (const e of result.effects) if (e.type === 'SEND_TO_CONTROLLER') this.controller.send(input.id, e.command);
    const view = actor.view();
    this.events.emit('change', view);
    return view;
  }

  ingest(event: TelemetryEvent): Promise<ActorResult> {
    return this.get(event.junction_id).submitTelemetry(event);
  }

  command(junctionId: string, command: OperatorCommand): Promise<ActorResult> {
    return this.get(junctionId).submit({ kind: 'OPERATOR', command }, `operator:${command.operator_id}`);
  }

  reportFromController(junctionId: string, report: ControllerReport): Promise<ActorResult> {
    return this.get(junctionId).submit({ kind: 'CONTROLLER', report }, 'controller');
  }

  history(junctionId: string, filter: HistoryFilter) {
    this.get(junctionId);
    return this.repo.history(junctionId, filter);
  }

  private spawn(state: JunctionState): JunctionActor {
    const actor = new JunctionActor(state, {
      repo: this.repo,
      controller: this.controller,
      clock: this.clock,
      onChange: (view) => this.events.emit('change', view),
    });
    this.actors.set(state.junctionId, actor);
    if (this.tickMs > 0) actor.start(this.tickMs);
    return actor;
  }
}
