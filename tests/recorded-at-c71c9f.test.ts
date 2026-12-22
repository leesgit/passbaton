// T261222-c71c9f — State meta time says UTC and how long ago (pbaudit #92)
//
// Observation: the card printed `recorded 2026-12-22 06:58 (DB time)` while the session's local clock was KST (16:07),
//   so readers misread a 9h-old record. DB time is UTC (L-74), so the card now says so and adds the elapsed time.

import { describe, it, expect } from 'vitest';
import { recordedAt } from '../src/utils/db-age.js';

const NOW = Date.parse('2026-12-22T06:58:00Z');

describe('recordedAt', () => {
  it('same minute → UTC · 0m ago', () => {
    expect(recordedAt('2026-12-22 06:58:00', NOW)).toBe('recorded 2026-12-22 06:58 UTC · 0m ago');
  });

  it('minutes under an hour', () => {
    expect(recordedAt('2026-12-22 06:13:30', NOW)).toBe('recorded 2026-12-22 06:13 UTC · 44m ago');
  });

  it('9 hours → 9h ago (the KST offset case)', () => {
    expect(recordedAt('2026-12-22 06:58:00', NOW + 9 * 3_600_000)).toBe('recorded 2026-12-22 06:58 UTC · 9h ago');
  });

  it('3 days → 3d ago', () => {
    expect(recordedAt('2026-12-19 06:58:00', NOW)).toBe('recorded 2026-12-19 06:58 UTC · 3d ago');
  });

  it('future time (clock skew) → UTC without elapsed part', () => {
    expect(recordedAt('2026-12-22 07:30:00', NOW)).toBe('recorded 2026-12-22 07:30 UTC');
  });

  it('missing or not the DB time shape → old text, no time zone invented', () => {
    expect(recordedAt(null, NOW)).toBe('recorded ?');
    expect(recordedAt(undefined, NOW)).toBe('recorded ?');
    expect(recordedAt('', NOW)).toBe('recorded ?');
    expect(recordedAt('2026-12-22T06:58:00Z', NOW)).toBe('recorded 2026-12-22T06:58 (DB time)');
  });
});
