/**
 * L-74 (2026-11-24) — DB 기록이 낡았는지 카드에 적는다.
 *
 * 관찰: compact 재개 카드의 「Last recorded state」·Recent Sessions 가 5 일 묵은 다른 작업 블록이었는데 경고가
 *   없었다(rebirth-life · 평가지 V2). 시각은 `recorded 2026-11-19 08:54 (DB time)` 로만 찍혀, 읽는 쪽이 지금과 비교해야 했다.
 *
 * 계약:
 *   - DB 시각은 SQLite `datetime('now')`(UTC · `YYYY-MM-DD HH:MM:SS`)다. 그 모양이 아니면 판정하지 않는다(null) —
 *     시간대를 지어내지 않는다.
 *   - 카드 시각보다 24 시간 넘게 앞서면 경고 글을 돌려준다. 미래 시각(시계 역행)은 경고하지 않는다(낡음이 아니다).
 *   - 경고는 「낡았다」 만 말한다 — 「틀렸다」·「다른 작업이다」 를 단정하지 않는다.
 */

export const STALE_HOURS = 24;

const DB_TIME = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/;

/** DB 시각(UTC) → ms. 모양이 다르면 undefined. */
export function dbTimeMs(t: string | null | undefined): number | undefined {
  const m = t ? DB_TIME.exec(t.trim()) : null;
  if (!m) return undefined;
  const ms = Date.parse(`${m[1]}T${m[2]}Z`);
  return Number.isFinite(ms) ? ms : undefined;
}

/** 낡았으면 `N.N days old` 꼴의 나이 글, 아니면 null. */
export function staleAge(t: string | null | undefined, nowMs: number, hours = STALE_HOURS): string | null {
  const ms = dbTimeMs(t);
  if (ms === undefined) return null;
  const ageH = (nowMs - ms) / 3_600_000;
  if (!(ageH > hours)) return null;
  return ageH >= 48 ? `${(ageH / 24).toFixed(1)} days old` : `${Math.round(ageH)} hours old`;
}

/**
 * T261222-3a76bc: 낡지 않은(hours 이내) 기록의 경과 글 — `N hours ago` / `under 1 hour ago`.
 *   낡은 기록은 staleAge 가 나이를 적으므로 null. 모양이 다르거나 미래 시각이면 null(지어내지 않는다).
 */
export function freshAgo(t: string | null | undefined, nowMs: number, hours = STALE_HOURS): string | null {
  const ms = dbTimeMs(t);
  if (ms === undefined) return null;
  const ageH = (nowMs - ms) / 3_600_000;
  if (ageH < 0 || ageH > hours) return null;
  const h = Math.floor(ageH);
  return h < 1 ? 'under 1 hour ago' : `${h} hour${h === 1 ? '' : 's'} ago`;
}

/**
 * T261222-c71c9f (pbaudit #92): State meta time. DB time is UTC (L-74), but the card printed only
 *   `recorded 2026-12-22 06:58 (DB time)` and readers compared it with their local clock (KST, +9h).
 *   Now: `recorded 2026-12-22 06:58 UTC · 9h ago` — elapsed in whole minutes (<1h), hours (<24h) or days.
 *   Not the DB time shape → keep the old `(DB time)` text (do not invent a time zone). Future time → no elapsed part.
 */
export function recordedAt(t: string | null | undefined, nowMs: number): string {
  if (!t) return 'recorded ?';
  const ms = dbTimeMs(t);
  if (ms === undefined) return `recorded ${t.slice(0, 16)} (DB time)`;
  const ageMin = Math.floor((nowMs - ms) / 60_000);
  const ago = ageMin < 0 ? null
    : ageMin < 60 ? `${ageMin}m ago`
    : ageMin < 24 * 60 ? `${Math.floor(ageMin / 60)}h ago`
    : `${Math.floor(ageMin / (24 * 60))}d ago`;
  return `recorded ${t.trim().slice(0, 16)} UTC${ago ? ` · ${ago}` : ''}`;
}

/**
 * T261222-a70939: Directive 카드용 낡음 글. staleAge 와 같되 기록일이 없거나 DB 시각 모양이 아니면
 *   「record date unknown」 을 돌려준다 — 날짜 없는 high 가 「recorded ? 」 와 함께 🔴 새 지시처럼 남았다.
 *   날짜를 모르면 새롭다고 단정하지 않는다(🔴 를 뗀다). 시간대는 지어내지 않는다.
 */
export function directiveAge(t: string | null | undefined, nowMs: number, hours = STALE_HOURS): string | null {
  if (dbTimeMs(t) === undefined) return 'record date unknown';
  return staleAge(t, nowMs, hours);
}
