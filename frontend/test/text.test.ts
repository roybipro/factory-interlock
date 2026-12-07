import { describe, expect, it } from 'vitest';
import type { AuditRow } from '@/lib/api';
import { sentence } from '@/components/AuditLog';
import { slugify } from '@/components/JunctionBar';

const row = (type: string, details: Record<string, unknown>): AuditRow => ({
  id: 1,
  at: 0,
  type,
  direction: 'EAST',
  phase: null,
  mode: 'AUTOMATIC',
  actor: 'system',
  details,
  stateVersion: 1,
});

// Regression: accents became separators ("Naïve" -> "nai-ve").
describe('slugify', () => {
  it('drops accents instead of splitting words', () => {
    expect(slugify('Naïve Gate')).toBe('naive-gate');
    expect(slugify('  Café — Bay 2 ')).toBe('cafe-bay-2');
  });
});

// Regression: every non-out-of-order ignore was called "a duplicate message".
describe('ignored-message wording', () => {
  it('names each reason correctly', () => {
    expect(sentence(row('EVENT_IGNORED', { reason: 'NOT_IN_QUEUE', vehicleId: 'v1' })).text).toMatch(/^Ignored a "vehicle left" message for v1/);
    expect(sentence(row('EVENT_IGNORED', { reason: 'ALREADY_QUEUED', vehicleId: 'v1' })).text).toMatch(/^Ignored a repeated arrival message/);
    expect(sentence(row('EVENT_IGNORED', { reason: 'STALE_SEQUENCE', vehicleId: 'v1' })).text).toMatch(/^Ignored an out-of-order message/);
    for (const reason of ['NOT_IN_QUEUE', 'ALREADY_QUEUED']) {
      expect(sentence(row('EVENT_IGNORED', { reason })).text).not.toMatch(/duplicate/);
    }
  });

  it('describes an emergency time-out', () => {
    expect(sentence(row('EMERGENCY_TIMEOUT', { vehicleId: 'amb-1' })).text).toContain('amb-1 never reported leaving');
  });
});
