import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { ZodError, type ZodType } from 'zod';
import { ConflictError, JunctionService, NotFoundError } from '../app/junction-service.js';
import { InvariantViolation } from '../domain/signals.js';
import type { Outcome } from '../domain/types.js';
import type { JunctionView } from '../domain/view.js';
import { ConcurrencyError, EventIdConflictError } from '../infra/db.js';
import {
  controllerAckSchema,
  controllerConfigSchema,
  createJunctionSchema,
  historyQuerySchema,
  operatorCommandSchema,
  telemetryEventSchema,
} from './schemas.js';

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

const parse = <T>(schema: ZodType<T>, value: unknown): T => {
  const r = schema.safeParse(value);
  if (!r.success) {
    throw new HttpError(400, 'VALIDATION_FAILED', 'Malformed request', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  return r.data;
};

/** Domain rejections map to 409 (state conflict) or 422 (request is valid JSON but makes no sense here). */
function statusFor(outcome: Outcome): number {
  if (outcome.accepted) return 200;
  return ['UNKNOWN_APPROACH', 'UNKNOWN_PHASE', 'INVALID_COMMAND'].includes(outcome.code) ? 422 : 409;
}

const withController = (svc: JunctionService, view: JunctionView) => ({
  ...view,
  controllerSim: svc.controller.getSettings(view.junctionId),
});

export function buildApp(svc: JunctionService) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '100kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, data: { status: 'up', junctions: svc.list().length, time: Date.now() } });
  });

  // ---- Junctions ---------------------------------------------------------
  app.get('/api/junctions', (_req, res) => {
    res.json({ ok: true, data: svc.list().map((v) => withController(svc, v)) });
  });

  app.post('/api/junctions', (req, res) => {
    const body = parse(createJunctionSchema, req.body);
    const view = svc.create(body);
    res.status(201).json({ ok: true, data: withController(svc, view) });
  });

  app.get('/api/junctions/:id', (req, res) => {
    res.json({ ok: true, data: withController(svc, svc.get(req.params.id).view()) });
  });

  app.post('/api/junctions/:id/commands', async (req, res) => {
    const command = parse(operatorCommandSchema, req.body);
    const r = await svc.command(req.params.id, command);
    res.status(statusFor(r.outcome)).json({ ok: r.outcome.accepted, outcome: r.outcome, data: withController(svc, r.view) });
  });

  app.get('/api/junctions/:id/history', (req, res) => {
    const q = parse(historyQuerySchema, req.query);
    const rows = svc.history(req.params.id, {
      type: q.type,
      direction: q.direction,
      phase: q.phase,
      mode: q.mode,
      actor: q.actor,
      since: q.since,
      until: q.until,
      beforeId: q.before_id,
      limit: q.limit,
    });
    res.json({ ok: true, data: rows, nextBeforeId: rows.length === q.limit ? rows[rows.length - 1]!.id : null });
  });

  /** Server-Sent Events: pushes a fresh snapshot whenever the junction changes (+1s heartbeat for countdowns). */
  app.get('/api/junctions/:id/stream', (req, res) => {
    const actor = svc.get(req.params.id);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const send = (view: JunctionView) => res.write(`event: snapshot\ndata: ${JSON.stringify(withController(svc, view))}\n\n`);
    send(actor.view());
    const onChange = (view: JunctionView) => {
      if (view.junctionId === actor.id) send(view);
    };
    svc.events.on('change', onChange);
    const heartbeat = setInterval(() => send(actor.view()), 1_000);
    req.on('close', () => {
      clearInterval(heartbeat);
      svc.events.off('change', onChange);
    });
  });

  // ---- Telemetry ---------------------------------------------------------
  app.post('/api/telemetry/events', async (req, res) => {
    const event = parse(telemetryEventSchema, req.body);
    const r = await svc.ingest(event);
    // A retried event gets the same status as the original answer; `duplicate` tells them apart.
    const status = statusFor(r.outcome);
    res.status(status).json({ ok: r.outcome.accepted, duplicate: r.duplicate, outcome: r.outcome, data: { queues: r.view.queues, mode: r.view.mode, version: r.view.version } });
  });

  // ---- Controller simulation --------------------------------------------
  app.post('/api/controller/ack', async (req, res) => {
    const body = parse(controllerAckSchema, req.body);
    svc.get(body.junction_id);
    const { report, delayMs } = svc.controller.simulate(body.junction_id, body.status, { commandId: body.command_id, delayMs: body.delay_ms });
    if (delayMs > 0) {
      svc.controller.later(delayMs, () => {
        svc.controller.applyLink(body.junction_id, report.status);
        svc.reportFromController(body.junction_id, report).catch((err) => console.error('delayed report failed', err));
      });
      res.status(202).json({ ok: true, scheduled: true, delayMs, report });
      return;
    }
    const r = await svc.reportFromController(body.junction_id, report);
    res.json({ ok: true, outcome: r.outcome, report, data: withController(svc, r.view) });
  });

  app.post('/api/controller/config', (req, res) => {
    const body = parse(controllerConfigSchema, req.body);
    svc.get(body.junction_id);
    const settings = svc.controller.configure(body.junction_id, { autoAck: body.auto_ack, ackDelayMs: body.ack_delay_ms });
    res.json({ ok: true, data: settings });
  });

  // ---- Errors ------------------------------------------------------------
  app.use((_req, res) => {
    res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Route not found' } });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ ok: false, error: { code: err.code, message: err.message, details: err.details } });
    } else if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ ok: false, error: { code: 'INVALID_JSON', message: 'Body is not valid JSON' } });
    } else if (err instanceof ZodError) {
      res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: err.message } });
    } else if (err instanceof NotFoundError) {
      res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: err.message } });
    } else if (err instanceof EventIdConflictError) {
      res.status(409).json({ ok: false, error: { code: 'EVENT_ID_CONFLICT', message: err.message } });
    } else if (err instanceof ConflictError || err instanceof ConcurrencyError) {
      res.status(409).json({ ok: false, error: { code: 'CONFLICT', message: err.message } });
    } else if (err instanceof InvariantViolation) {
      // The step was rejected before anything was persisted or sent to the controller.
      console.error(err);
      res.status(500).json({ ok: false, error: { code: 'SAFETY_INVARIANT_BLOCKED', message: err.message } });
    } else {
      console.error(err);
      res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Internal server error' } });
    }
  });

  return app;
}
