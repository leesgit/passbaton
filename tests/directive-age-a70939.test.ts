// T261222-a70939 — 기록일 없는 🔴 Directive 회귀 시험
//
// 관찰: created_at 이 NULL·DB 시각 모양이 아니면 staleAge 가 null 이라, high 지시가 「recorded ? (DB time)」 과 함께
//   🔴 새 지시처럼 실렸다. directiveAge 는 그 경우 「record date unknown」 을 돌려 카드가 🔴 를 떼게 한다.

import { describe, it, expect } from 'vitest';
import { directiveAge, staleAge, freshAgo } from '../src/utils/db-age.js';

const NOW = Date.parse('2026-12-22T06:00:00Z');

describe('directiveAge', () => {
  it('기록일이 없거나 모양이 다르면 「record date unknown」', () => {
    expect(directiveAge(null, NOW)).toBe('record date unknown');
    expect(directiveAge(undefined, NOW)).toBe('record date unknown');
    expect(directiveAge('', NOW)).toBe('record date unknown');
    expect(directiveAge('2026-12-22T05:00:00Z', NOW)).toBe('record date unknown');
  });

  it('DB 시각이면 staleAge 와 같다(24 시간 안은 null · 넘으면 경과 글)', () => {
    expect(directiveAge('2026-12-22 05:00:00', NOW)).toBeNull();
    expect(directiveAge('2026-12-19 06:00:00', NOW)).toBe(staleAge('2026-12-19 06:00:00', NOW));
    expect(directiveAge('2026-12-19 06:00:00', NOW)).toBe('3.0 days old');
  });

  it('미래 시각은 낡음이 아니다', () => {
    expect(directiveAge('2026-12-23 06:00:00', NOW)).toBeNull();
  });
});

// T261222-3a76bc (pbaudit #90 V4): 24 시간 안 지시에도 경과를 적는다 · 낡음·모양 다름·미래는 null
describe('freshAgo', () => {
  it('24 시간 안이면 경과 글', () => {
    expect(freshAgo('2026-12-22 05:30:00', NOW)).toBe('under 1 hour ago');
    expect(freshAgo('2026-12-22 05:00:00', NOW)).toBe('1 hour ago');
    expect(freshAgo('2026-12-21 08:00:00', NOW)).toBe('22 hours ago');
  });

  it('낡음(staleAge 가 적음)·모양 다름·미래는 null', () => {
    expect(freshAgo('2026-12-19 06:00:00', NOW)).toBeNull();
    expect(freshAgo(null, NOW)).toBeNull();
    expect(freshAgo('2026-12-22T05:00:00Z', NOW)).toBeNull();
    expect(freshAgo('2026-12-23 06:00:00', NOW)).toBeNull();
  });
});
