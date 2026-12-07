import { z } from 'zod';
import { DEFAULT_TIMING } from '../domain/engine.js';
import { DIRECTIONS, MODES, PHASES, VEHICLE_TYPES } from '../domain/types.js';

// Must start with a letter or digit: ids made only of dots ("." / "..") would be rewritten by URL parsing.
const id = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/, 'start with a letter or digit; then only letters, digits and _ . : -');

export const telemetryEventSchema = z
  .object({
    event_id: id,
    junction_id: id,
    event_type: z.enum(['VEHICLE_ARRIVED', 'VEHICLE_CLEARED']),
    vehicle_id: id,
    vehicle_type: z.enum(VEHICLE_TYPES),
    direction: z.enum(DIRECTIONS),
    sequence_no: z.number().int().nonnegative(),
    timestamp: z.string().datetime({ offset: true }),
  })
  .strict();

export const operatorCommandSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('MANUAL_GREEN_REQUEST'),
      operator_id: id,
      phase: z.enum(PHASES).optional(),
      direction: z.enum(DIRECTIONS).optional(),
      duration_s: z.number().int().min(10).max(600).optional(),
    })
    .strict(),
  z.object({ type: z.literal('RETURN_TO_AUTOMATIC'), operator_id: id }).strict(),
]);

export const createJunctionSchema = z
  .object({
    id,
    name: z.string().trim().min(1).max(100),
    approaches: z
      .array(z.enum(DIRECTIONS))
      .min(2)
      .refine((a) => new Set(a).size === a.length, 'approaches must be unique')
      .optional(),
    timing: z
      .object({
        minGreenMs: z.number().int().min(1_000).max(120_000),
        maxGreenMs: z.number().int().min(5_000).max(300_000),
        ackTimeoutMs: z.number().int().min(500).max(30_000),
        starvationMs: z.number().int().min(5_000).max(600_000),
        emergencyMaxMs: z.number().int().min(10_000).max(1_800_000),
      })
      .partial()
      .strict()
      .refine((t) => (t.minGreenMs ?? DEFAULT_TIMING.minGreenMs) <= (t.maxGreenMs ?? DEFAULT_TIMING.maxGreenMs), {
        message: 'minGreenMs must not exceed maxGreenMs (defaults: 8000 / 45000)',
        path: ['minGreenMs'],
      })
      .optional(),
  })
  .strict();

export const controllerAckSchema = z
  .object({
    junction_id: id,
    status: z.enum(['ACK', 'NACK', 'OFFLINE', 'ONLINE']),
    command_id: z.string().optional(),
    delay_ms: z.number().int().min(0).max(60_000).optional(),
  })
  .strict();

export const controllerConfigSchema = z
  .object({
    junction_id: id,
    auto_ack: z.boolean().optional(),
    ack_delay_ms: z.number().int().min(0).max(60_000).optional(),
  })
  .strict();

const csv = z
  .string()
  .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean))
  .optional();

export const historyQuerySchema = z.object({
  type: csv,
  direction: z.enum(DIRECTIONS).optional(),
  phase: z.enum(PHASES).optional(),
  mode: z.enum(MODES).optional(),
  actor: z.string().optional(),
  since: z.coerce.number().int().optional(),
  until: z.coerce.number().int().optional(),
  before_id: z.coerce.number().int().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
