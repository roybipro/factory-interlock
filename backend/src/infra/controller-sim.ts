import type { ControllerCommand, ControllerReport } from '../domain/types.js';

/** Port the application uses to talk to field hardware. A real PLC driver (Modbus/OPC-UA) would implement this. */
export interface ControllerPort {
  send(junctionId: string, command: ControllerCommand): void;
}

export interface SimSettings {
  online: boolean;
  /** When true the simulated PLC ACKs every command by itself after ackDelayMs. */
  autoAck: boolean;
  ackDelayMs: number;
}

export type ReportSink = (junctionId: string, report: ControllerReport) => void;

/**
 * Simulated PLC / signal controller. It does NOT share memory with the engine: it only receives
 * commands and later calls back with ACK / NACK / OFFLINE / ONLINE, exactly like hardware would.
 */
export class SimulatedController implements ControllerPort {
  private settings = new Map<string, SimSettings>();
  private lastCommand = new Map<string, ControllerCommand>();
  private timers = new Set<NodeJS.Timeout>();

  constructor(private readonly deliver: ReportSink) {}

  register(junctionId: string, online: boolean): void {
    if (!this.settings.has(junctionId)) this.settings.set(junctionId, { online, autoAck: true, ackDelayMs: 300 });
  }

  getSettings(junctionId: string): SimSettings & { lastCommandId: string | null } {
    const s = this.settings.get(junctionId) ?? { online: true, autoAck: true, ackDelayMs: 300 };
    return { ...s, lastCommandId: this.lastCommand.get(junctionId)?.commandId ?? null };
  }

  configure(junctionId: string, patch: Partial<Pick<SimSettings, 'autoAck' | 'ackDelayMs'>>): SimSettings {
    const next = { ...this.getSettings(junctionId), ...patch };
    const { lastCommandId: _ignored, ...settings } = next;
    this.settings.set(junctionId, settings);
    return settings;
  }

  send(junctionId: string, command: ControllerCommand): void {
    this.lastCommand.set(junctionId, command);
    const s = this.getSettings(junctionId);
    if (!s.online || !s.autoAck) return; // offline PLC drops it; manual mode waits for /api/controller/ack
    this.later(s.ackDelayMs, () => this.deliver(junctionId, { status: 'ACK', commandId: command.commandId }));
  }

  /**
   * Operator-driven simulation (POST /api/controller/ack).
   * Returns the report that will be delivered, and whether it is delayed.
   */
  simulate(junctionId: string, status: ControllerReport['status'], opts: { commandId?: string; delayMs?: number }) {
    const s = this.getSettings(junctionId);
    const report: ControllerReport = { status, commandId: opts.commandId ?? s.lastCommandId ?? undefined };
    const delayMs = opts.delayMs ?? 0;
    // Going OFFLINE/ONLINE takes effect when the report is delivered, so the PLC and the engine flip together.
    if (delayMs === 0) this.applyLink(junctionId, status);
    return { report, delayMs };
  }

  /** Called right before an OFFLINE/ONLINE report reaches the engine. */
  applyLink(junctionId: string, status: ControllerReport['status']): void {
    if (status !== 'OFFLINE' && status !== 'ONLINE') return;
    this.settings.set(junctionId, { ...this.strip(this.getSettings(junctionId)), online: status === 'ONLINE' });
  }

  later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    t.unref?.();
    this.timers.add(t);
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  private strip(s: SimSettings & { lastCommandId: string | null }): SimSettings {
    const { lastCommandId: _ignored, ...rest } = s;
    return rest;
  }
}
