#!/usr/bin/env node
/**
 * SessionStart Hook - 세션 시작 시 컨텍스트 자동 주입
 */

import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';
import { logHookError, emitContext, isCodexHost, isGeminiHost } from '../utils/logger.js';
import { isEnabled } from '../utils/config.js';
import { trace, tpathOf } from '../utils/hook-trace.js';
import { resolveWorkspaceRoot, checkoutId } from '../utils/workspace.js';
import { ensureSessionsDb } from '../db/bootstrap.js';
import { revalidateDirective } from '../utils/directive.js';
import { buildResumeCard, clampCardChars, type ResumeCard } from '../utils/resume-card.js';
import { InjectLedger, sha12 } from '../utils/inject-ledger.js';
import { traceResumeEvent, packageVersion } from '../utils/resume-event.js';
import { fileURLToPath } from 'url';
import { readTailLines, matchCompaction } from '../utils/compact-id.js';
import { humanTurn } from '../utils/human-turn.js';
import { handoverBeforeBoundary } from '../utils/handover.js';
import { readRunOrigin, readTaskKey, readTaskId, readOpsTaskId, readTaskRole, readScope, isHeadless, isAutomatedRun, type RunOrigin } from '../utils/run-origin.js';
import { viaWithBasis } from '../utils/summary-source.js';
import { readRoutingDeclaration, releaseCommand, routedBlock, currentRoute, routeClearedBlock, isWorkspaceRootCwd, routeRowId, recordAttribution } from '../utils/routing.js';
import { staleAge, directiveAge, freshAgo, recordedAt } from '../utils/db-age.js';
import { hotFileLabels, mergeHotPaths } from '../utils/hot-files.js';

/**
 * Version + build stamp for the card footer, so an audit sample can tell which build produced the card.
 * Build stamp = mtime of this compiled hook file (UTC, minute precision); omitted if unreadable.
 */
function buildLabel(): string {
  let stamp = '';
  try {
    stamp = fs.statSync(fileURLToPath(import.meta.url)).mtime.toISOString().slice(0, 16).replace('T', ' ') + 'Z';
  } catch { /* build stamp is best-effort */ }
  return `passbaton ${packageVersion()}${stamp ? ` · build ${stamp}` : ''}`;
}

interface SessionInput {
  cwd?: string;
  // 실제 훅 페이로드는 snake_case 다. camelCase `sessionId` 는 항상 undefined 였다
  // (PreCompact 이 같은 실수로 핸드오버가 死코드였다 — audit-7 2026-08-10).
  session_id?: string;
  transcript_path?: string;
  // P0-1 (2026-08-10): PreCompact의 systemMessage는 사용자 표시용이라 모델에 도달하지
  //   않는다(공식 hook 문서 확인). 컴팩션 직후 재시작은 source='compact'로 오므로,
  //   이때는 PreCompact가 저장해 둔 복구 상태임을 명시해 주입한다.
  source?: string;
}

// 2.6.0: 프로젝트 이름과 **그 폴더**를 같이 돌려준다 — 재개 카드 선언은 그 폴더에서 읽는다.
//   (전에는 apps/ 밖 하위 프로젝트에 워크스페이스 루트의 카드가 붙을 수 있었다)
function getProject(cwd: string, workspaceRoot: string): { name: string; dir: string } | null {
  const appsDir = path.join(workspaceRoot, 'apps');

  // apps/ 하위인지 확인
  if (cwd.startsWith(appsDir + path.sep)) {
    const relative = path.relative(appsDir, cwd);
    const name = relative.split(path.sep)[0];
    return { name, dir: path.join(appsDir, name) };
  }

  // apps/ 외부 하위 프로젝트 (hackathons/ 등) - package.json에서 이름 추출
  if (cwd !== workspaceRoot) {
    let current = cwd;
    while (current !== workspaceRoot && current !== path.parse(current).root) {
      const pkgPath = path.join(current, 'package.json');
      if (fs.existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
          return { name: pkg.name || path.basename(current), dir: current };
        } catch {
          return { name: path.basename(current), dir: current };
        }
      }
      current = path.dirname(current);
    }
  }

  // 워크스페이스 루트 (모노레포 포함) → 폴더명 반환
  return { name: path.basename(workspaceRoot), dir: workspaceRoot };
}

function cleanupNoiseMemories(db: InstanceType<typeof Database>): void {
  try {
    // 3일+ auto-tracked 관찰 메모리 삭제
    db.prepare(`
      DELETE FROM memories
      WHERE memory_type = 'observation'
        AND tags LIKE '%auto-tracked%'
        AND created_at < datetime('now', '-3 days')
    `).run();

    // 2.6.0: 그 이전 판이 decision/7 로 넣은 정규식 조각을 격리한다(지우지 않는다).
    //   memory_search 로는 계속 보이고, 태그로 이유를 남긴다. 한 번 바뀌면 다시 안 걸린다.
    //   ★ 원래 태그·종류·중요도는 지우지 않는다 — 태그는 덧붙이고, 원래 값은 metadata.quarantine 에.
    //   사람이 승격하려면: `unverified` 태그를 떼고 metadata.quarantine 의 from_type·from_importance 로
    //   되돌린다. quarantined-2.6 태그는 남긴다 — 그래야 다시 격리되지 않고 주입 필터를 통과한다.
    db.prepare(`
      UPDATE memories
      SET metadata = json_set(
            CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
            '$.quarantine', json_object('reason', 'regex-extracted (2.6.0)', 'from_type', memory_type, 'from_importance', importance)),
          tags = CASE WHEN json_valid(tags) AND json_type(tags) = 'array'
                      THEN json_insert(json_insert(tags, '$[#]', 'unverified'), '$[#]', 'quarantined-2.6')
                      ELSE '["auto-extracted","unverified","quarantined-2.6"]' END,
          memory_type = 'observation',
          importance = MIN(importance, 2)
      WHERE memory_type = 'decision'
        AND COALESCE(tags, '') LIKE '%auto-extracted%'
        AND COALESCE(tags, '') NOT LIKE '%"commit"%'
        AND COALESCE(tags, '') NOT LIKE '%quarantined-2.6%'
    `).run();

    // 14일+ auto-compact 패턴 메모리 삭제
    db.prepare(`
      DELETE FROM memories
      WHERE tags LIKE '%auto-compact%'
        AND created_at < datetime('now', '-14 days')
    `).run();
  } catch { /* ignore */ }
}

// 토큰 예산 시스템 (컨텍스트 무한 증가 방지)
const MAX_CONTEXT_TOKENS = parseInt(process.env.MCP_CONTEXT_BUDGET || '2000', 10);
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4); // 대략적 추정 (한글은 1.5~2배)
}

// 재개 카드에 쓸 최대 글자 수. 토큰 예산(2000)과 같은 예산에서 나간다.
const CARD_CHARS = clampCardChars(process.env.PASSBATON_CARD_CHARS, 3200);

/**
 * State 줄에 쓸 기록을 고른다 (2.7.3 · Astra reply-156 PB156-100).
 *
 * 저장 구조: State 의 원천은 `active_context`(프로젝트당 한 행 · **출처 칸 없음**)다. Stop 훅·MCP session_end 는
 * 같은 요약을 `sessions.last_work` 에도 적으므로, 연결은 「같은 프로젝트·같은 글」 의 sessions 행으로만 한다.
 *
 * ⛔ 계약:
 *   - 현재 출처가 loop 면 기록은 기존 그대로(active_context) · 시각·출처(loop/unknown)·「이전 실행의 기록」 표시를 붙인다.
 *   - 대화 카드: active_context 가 확인된 loop 행과 연결되면 쓰지 않는다. 그 대신 **loop 를 뺀 최신 적격 sessions 행
 *     하나**에서 글·시각·출처를 모두 가져온다(행을 섞지 않는다 · 다른 행의 Blocker 도 붙이지 않는다).
 *     적격 = Recent 와 같은 글 거름 + Stop 이 State 를 덮는 규칙(이번 턴에 일한 증거)과 같은 기준.
 *   - 적격 기록이 없으면 「none」 — loop 상태로 대체하지 않는다.
 *   - 연결할 수 없는 active_context(다른 도구가 적은 것·옛 DB)는 대화 출처로 추정하지 않는다 → origin unknown 으로 표시.
 *   - unknown 도 적격이다 — 그래서 「마지막 대화 상태」 라고 부르지 않는다.
 *   - 2.7.3 (reply-165 PB165-200): 요약의 생성 출처(via)는 **고른 기록 그 행의 칸**에서만 — active_context 면 state_source,
 *     대체 sessions 행이면 그 행의 summary_source. 칸이 없거나 NULL 이면 via unknown(글 모양으로 추정하지 않는다).
 */
// src: 2.8 (PB170-100 N3) 주입 원장의 원천 식별 — active_context · sessions:<id> · none (출력에는 쓰지 않는다)
// at: L-74 — 고른 기록의 DB 시각(낡음 경고용 · 출력 글은 meta 가 따로 낸다)
// T261222-79e07a: own = 이 실행(같은 세션 ID)이 앞서 적은 기록 — 「다른 실행의 기록」 라벨을 달지 않는다
// T261222-83e2af: keyed = 같은 작업 키(PASSBATON_TASK_KEY)로 적힌 기록
// T261222-a68c50: sameRole = 이번 작업 역할(PASSBATON_TASK_ROLE)과 같은 역할로 적힌 기록
// T261222-a9c15a: scoped = 같은 실행 범위(PASSBATON_SCOPE)로 적힌 기록
// T261222-f85207: newerIdle = 키·범위·역할로 고른 State 보다 새 **같은 그룹** 행 중 파일 변경 없는 것의 수(그 행들은 State 를 덮지 않았다)
type PickedState = { text: string; blockers: string | null; meta: string | null; via: string | null; src?: string; at?: string | null; own?: boolean; keyed?: boolean; sameRole?: boolean; scoped?: boolean; newerIdle?: number; groupNewestAt?: string | null; wtFallback?: string };
// T261222-8e80f6: wtFallback = 작업트리 cwd 인데 같은 작업트리 기록이 없어 프로젝트 최근 기록으로 낮춰 실었을 때 그 기록 위치(라벨용)
// T261222-d8e130: groupNewestAt = 키·범위·역할로 고른 State 의 **같은 그룹** 중 가장 새 행 시각 — State 줄의 낡음 꼬리표(olderThanLatest) 비교용

/**
 * T261222-f85207 (pbaudit #74 · V2 10/10): 같은 그룹 행(최신순)에서 고른 행보다 앞(더 새)에 있는 행 수 —
 *   find(worked) 로 골랐으니 앞 행은 모두 파일 변경 없는 행이다. State 와 같은 글의 행(같은 Stop 의 중복)은 세지 않는다.
 */
function countNewerIdle(mine: ReadonlyArray<{ last_work: string }>, row: { last_work: string }): number {
  const at = mine.indexOf(row);
  return at <= 0 ? 0 : mine.slice(0, at).filter(r => r.last_work !== row.last_work).length;
}
function selectState(db: Database.Database, project: string, thisOrigin: RunOrigin): PickedState | null {
  const activeCols = new Set((db.prepare('PRAGMA table_info(active_context)').all() as Array<{ name: string }>).map(c => c.name));
  const active = db.prepare(`SELECT current_state, blockers, updated_at${activeCols.has('state_source') ? ', state_source' : ''}${activeCols.has('state_basis') ? ', state_basis' : ''} FROM active_context WHERE project = ?`).get(project) as
    { current_state: string | null; blockers: string | null; updated_at: string | null; state_source?: string | null; state_basis?: string | null } | undefined;
  if (!active?.current_state) return null;
  const via = viaWithBasis(active.state_source, active.state_basis);
  const cols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(c => c.name));
  const when = (t: string | null | undefined) => recordedAt(t, Date.now());
  // T261222-eeadc7 (#86 · 루트 manager 카드 State 가 다른 작업 결론 · 경고는 origin unknown 뿐): active_context 와 같은 글의
  //   sessions 행 중 요청(user_intent)이 자동 작업 프롬프트(`역할: X`)인 가장 새 행의 요청 이름을 meta 에 덧붙인다 —
  //   가장 새 행 하나만 보면 그 행이 요청 칸 없는 행(MCP session_end 등)일 때 빠진다. 역할 없는 요청·칸 없는 옛 DB 는 그대로. 표시만.
  const stateText = active.current_state;
  const withIntent = (meta: string): string => {
    if (!cols.has('user_intent')) return meta;
    const intents = db.prepare('SELECT user_intent FROM sessions WHERE project = ? AND last_work = ? AND user_intent IS NOT NULL ORDER BY timestamp DESC, id DESC LIMIT 50')
      .all(project, stateText) as Array<{ user_intent: string | null }>;
    const label = intents.map(r => intentLabel(r.user_intent)).find((l): l is string => l !== null);
    return label ? `${meta} · linked session request: ${label}` : meta;
  };
  if (thisOrigin === 'loop') {
    // 원인 B: 자동 세션끼리 서로의 State 를 자기 「마지막 상태」 로 읽지 않게 — 고르는 기록은 그대로, 시각·출처만 붙인다.
    const fromLoop = cols.has('run_origin') && (db.prepare('SELECT run_origin FROM sessions WHERE project = ? AND last_work = ?')
      .all(project, active.current_state) as Array<{ run_origin: string | null }>).some(r => r.run_origin === 'loop');
    // T261222-150ea1: loop 세션은 이번 작업을 모르므로 「다른 작업일 수 있음」 을 시각 바로 뒤에 밝힌다.
    const meta = withIntent(`${when(active.updated_at)} · loop run · may belong to a different task · ${fromLoop ? 'origin loop' : 'origin unknown'} · written by an earlier run, not this run's own last state`);
    return { text: active.current_state, blockers: active.blockers, meta, via, src: 'active_context', at: active.updated_at };
  }
  if (!cols.has('run_origin')) {
    // 2.7.2 까지의 DB — 출처를 확인할 수 없다(loop 로 확인된 행이 없다)
    return { text: active.current_state, blockers: active.blockers, meta: withIntent(`${when(active.updated_at)} · origin unknown`), via, src: 'active_context', at: active.updated_at };
  }
  const linked = db.prepare('SELECT run_origin FROM sessions WHERE project = ? AND last_work = ?')
    .all(project, active.current_state) as Array<{ run_origin: string | null }>;
  if (!linked.some(r => r.run_origin === 'loop')) {
    const how = linked.length > 0 ? 'origin unknown' : 'origin unknown · not linked to a session record';
    return { text: active.current_state, blockers: active.blockers, meta: withIntent(`${when(active.updated_at)} · ${how}`), via, src: 'active_context', at: active.updated_at };
  }

  // 확인된 loop 기록 → 버린다. loop 를 뺀 최신 적격 행 하나.
  const hasEvidence = ['file_coverage', 'workspace_writes', 'modified_files'].every(c => cols.has(c));
  const hasSource = cols.has('summary_source');
  const hasBasis = cols.has('summary_basis');
  const rows = db.prepare(`
    SELECT id, last_work, issues, timestamp${hasEvidence ? ', file_coverage, workspace_writes, modified_files' : ''}${hasSource ? ', summary_source' : ''}${hasBasis ? ', summary_basis' : ''} FROM sessions
    WHERE project = ?
      AND COALESCE(run_origin, 'unknown') != 'loop'
      AND last_work NOT IN ('Session ended', 'Session work completed', 'Session started', '')
      AND length(last_work) > 15
    ORDER BY timestamp DESC, id DESC LIMIT 200
  `).all(project) as Array<{ id: number; last_work: string; issues: string | null; timestamp: string | null;
    file_coverage?: string | null; workspace_writes?: string | null; modified_files?: string | null; summary_source?: string | null; summary_basis?: string | null }>;
  const parse = <T>(raw: string | null | undefined, fallback: T): T => {
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
  };
  // Stop 훅(session-end)의 workedThisTurn 과 같은 기준. 커버리지가 없는 행(MCP session_end·옛 훅)은 State 를 늘 덮었다.
  const worked = (r: typeof rows[number]) => {
    if (!r.file_coverage) return true;
    const ws = parse<Array<{ written?: string[]; committed?: string[] }>>(r.workspace_writes, []);
    if (ws.some(w => (w.written?.length ?? 0) > 0 || (w.committed?.length ?? 0) > 0)) return true;
    const cov = parse<{ source?: string } | null>(r.file_coverage, null);
    return cov?.source === 'turn_scoped' && parse<string[]>(r.modified_files, []).length > 0;
  };
  const row = rows.find(worked);
  if (!row) {
    return { text: 'none', blockers: null, meta: 'no eligible record — the last recorded state is from a loop run, and loop records are excluded from this card', via: null, src: 'none' };
  }
  // MCP session_end 는 blockers 를 issues 에 글 그대로 적는다(훅 행은 JSON 메타). 같은 행의 것만 붙인다.
  const blockers = row.issues && row.issues.trim() !== '' && parse<unknown>(row.issues, undefined) === undefined ? row.issues : null;
  return { text: row.last_work, blockers, meta: `${when(row.timestamp)} · origin unknown · newer loop records excluded`, via: viaWithBasis(row.summary_source, row.summary_basis), src: `sessions:${row.id}`, at: row.timestamp };
}

/**
 * L-76: 행이 어느 체크아웃에서 적혔나 — file_coverage.checkout. 문자열 = 워크트리 이름, null = 본체,
 * undefined = 모름(칸 없는 옛 행·MCP session_end 행·JSON 깨짐).
 */
function rowCheckout(fileCoverage: string | null | undefined): string | null | undefined {
  if (!fileCoverage) return undefined;
  try {
    const cov: unknown = JSON.parse(fileCoverage);
    if (!cov || typeof cov !== 'object' || !('checkout' in cov)) return undefined;
    const c = cov.checkout;
    return typeof c === 'string' ? c : c === null ? null : undefined;
  } catch {
    return undefined;
  }
}
/** T261222-83e2af: 행의 작업 키 — file_coverage.taskKey(Stop 훅이 PASSBATON_TASK_KEY 로 적는다). 없음·못 읽음 = null */
function rowTaskKey(fileCoverage: string | null | undefined): string | null {
  if (!fileCoverage) return null;
  try {
    const cov: unknown = JSON.parse(fileCoverage);
    if (!cov || typeof cov !== 'object' || !('taskKey' in cov)) return null;
    return typeof cov.taskKey === 'string' ? cov.taskKey : null;
  } catch {
    return null;
  }
}
/** T261222-a9c15a: 행의 실행 범위 — file_coverage.scope(Stop 훅이 PASSBATON_SCOPE 로 적는다). 없음·못 읽음 = null */
function rowScope(fileCoverage: string | null | undefined): string | null {
  if (!fileCoverage) return null;
  try {
    const cov: unknown = JSON.parse(fileCoverage);
    if (!cov || typeof cov !== 'object' || !('scope' in cov)) return null;
    return typeof cov.scope === 'string' ? cov.scope : null;
  } catch {
    return null;
  }
}
const checkoutLabel = (c: string | null | undefined) => (c === undefined ? 'checkout unknown' : c === null ? 'main checkout' : `worktree ${c}`);
/**
 * T261222-03b10b: 워크트리 이름이 ops-hub 작업 ID 꼴(`T<yymmdd>-<6 hex>` · .ops-wt/<작업 ID>)이면 true — 그 행은 **다른 작업**의 기록이다.
 * 그 밖 이름(사람이 만든 워크트리)은 false(작업이라고 추정하지 않는다). 작업 ID 자체는 checkoutLabel 이 이미 적는다.
 */
const isTaskCheckout = (c: string | null | undefined): c is string => typeof c === 'string' && /^T\d{6}-[0-9a-f]{6}$/i.test(c);

/**
 * T261222-ddcefe (pbaudit 12-22 · Recent 3 줄이 같은 결론의 변형 6/6): 두 요약이 같은 뜻의 되풀이인가.
 * 소문자 · 공백·구두점·기호 제거 후 글자 2-gram Dice 계수 ≥ 0.6 이거나 한쪽이 다른 쪽을 품으면 true.
 * 표시용 판정만 — 행은 그대로 두고 Recent 노출에서 연속된 것만 접는다.
 */
const normWork = (s: string): string => s.slice(0, 140).toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
function similarWork(a: string, b: string): boolean {
  const x = normWork(a), y = normWork(b);
  if (!x || !y) return x === y;
  if (x.includes(y) || y.includes(x)) return true;
  if (x.length < 2 || y.length < 2) return false;
  const grams = new Map<string, number>();
  for (let i = 0; i < x.length - 1; i++) grams.set(x.slice(i, i + 2), (grams.get(x.slice(i, i + 2)) ?? 0) + 1);
  let common = 0;
  for (let i = 0; i < y.length - 1; i++) {
    const g = y.slice(i, i + 2), n = grams.get(g) ?? 0;
    if (n > 0) { common++; grams.set(g, n - 1); }
  }
  return (2 * common) / (x.length - 1 + y.length - 1) >= 0.6;
}

/**
 * T261222-e30ed3: 행의 역할 — 자동 작업 프롬프트는 첫 줄이 `# 역할: <role>` 이다(user_intent 앞부분).
 * 맨 앞에서만 읽고 이름 꼴(영문·숫자·_-)만 받는다. 없으면 null(역할을 추정하지 않는다).
 */
function rowRole(intent: string | null | undefined): string | null {
  if (!intent) return null;
  const m = /^\s*(?:#+\s*)?역할\s*:\s*([A-Za-z][A-Za-z0-9_-]{0,30})/.exec(intent);
  return m ? m[1] : null;
}

/**
 * T261222-d47e11 (루트 카드 11 건 · State 가 origin unknown 만): 행 요청(user_intent)이 자동 작업 프롬프트(역할 줄)면
 * 그 요청의 짧은 이름 — 역할 · 작업 ID(`작업 ID: T…`) · 제목(`제목: …`) 중 읽히는 것만. 역할 없는 요청(사람 대화)은 null(추정하지 않는다).
 * user_intent 는 250 자로 잘려 저장되므로 작업 ID·제목이 없을 수 있다 — 그때는 역할만.
 */
function intentLabel(intent: string | null | undefined): string | null {
  const role = rowRole(intent);
  if (!intent || !role) return null;
  const id = /작업\s*ID\s*:\s*(T\d{6}-[0-9a-f]{6})/i.exec(intent)?.[1] ?? null;
  // T261222-677a75: 새 저장 꼴은 한 줄(`역할: … · 작업 ID: … · 제목: …`) — ` · ` 뒤의 제목도 읽는다
  const rawTitle = /(?:^|\n|·)\s*[-*]?\s*제목\s*:\s*([^\r\n]+)/.exec(intent)?.[1]?.trim() ?? '';
  const title = rawTitle ? (rawTitle.length > 80 ? `${rawTitle.slice(0, 80)}…` : rawTitle) : null;
  return [`role ${role}`, id ? `task ${id}` : null, title ? `"${title}"` : null].filter(Boolean).join(' · ');
}

/**
 * T261222-4faa38: Recent `intent:` text for an auto-task prompt (starts with a role line) that has a `제목:` line —
 * title first, then task ID and role. Null when there is no role line or no title (caller falls back to the raw prefix).
 */
function recentIntentText(intent: string | null | undefined): string | null {
  const role = rowRole(intent);
  if (!intent || !role) return null;
  const rawTitle = /(?:^|\n|·)\s*[-*]?\s*제목\s*:\s*([^\r\n]+)/.exec(intent)?.[1]?.trim() ?? '';
  if (!rawTitle) return null;
  const title = rawTitle.length > 120 ? `${rawTitle.slice(0, 120)}…` : rawTitle;
  const id = /작업\s*ID\s*:\s*(T\d{6}-[0-9a-f]{6})/i.exec(intent)?.[1] ?? null;
  return [title, id ? `task ${id}` : null, `role ${role}`].filter(Boolean).join(' · ');
}

/**
 * T261222-d3b28b: source label for the verification-ledger (Heads up) row — `task <ID>` plus the checkout it was written in.
 * Task ID comes from file_coverage.taskId, else the auto-task prompt's `작업 ID:` line, else a task-shaped worktree name.
 * Null when no task ID is readable (human sessions keep the old line unchanged).
 */
function ledgerSource(r: { user_intent?: string | null; file_coverage?: string | null; workspace_writes?: string | null }): string | null {
  let id: string | null = null;
  try {
    const cov: unknown = r.file_coverage ? JSON.parse(r.file_coverage) : null;
    if (cov && typeof cov === 'object' && 'taskId' in cov && typeof cov.taskId === 'string' && cov.taskId.trim() !== '') id = cov.taskId.trim();
  } catch { /* broken JSON — fall through */ }
  if (!id && rowRole(r.user_intent)) id = /작업\s*ID\s*:\s*(T\d{6}-[0-9a-f]{6})/i.exec(r.user_intent ?? '')?.[1] ?? null;
  const co = rowCheckoutWithRoots(r.file_coverage, r.workspace_writes);
  if (!id && isTaskCheckout(co)) id = co;
  if (!id) return null;
  return co !== undefined ? `task ${id} · ${checkoutLabel(co)}` : `task ${id}`;
}

/**
 * T261222-18c8b0: 지시를 저장한 턴의 sessions 행 — user_directives 에는 세션 칸이 없다(스키마 그대로).
 * 저장 시각(created_at = 마지막으로 다시 말한 때) 뒤 12 시간 안의 행 중 **그 턴 요청(user_intent)에 지시 글이 든** 첫 행만 인정한다.
 * 글이 안 맞으면 null — 시각만으로 「이 세션」 이라고 추정하지 않는다.
 */
type DirectiveSource = { sessionId: string; origin: string | null; checkout: string | null | undefined; lastWork: string | null };
function directiveSource(db: Database.Database, cols: Set<string>, project: string, directive: string, createdAt: string | null): DirectiveSource | null {
  if (!createdAt || !cols.has('session_id') || !cols.has('user_intent')) return null;
  try {
    const rows = db.prepare(`
      SELECT session_id, user_intent, last_work${cols.has('run_origin') ? ', run_origin' : ''}${cols.has('file_coverage') ? ', file_coverage' : ''}${cols.has('workspace_writes') ? ', workspace_writes' : ''} FROM sessions
      WHERE project = ? AND timestamp >= datetime(?) AND timestamp <= datetime(?, '+12 hours')
        AND session_id IS NOT NULL AND user_intent IS NOT NULL
      ORDER BY timestamp ASC, id ASC LIMIT 50
    `).all(project, createdAt, createdAt) as Array<{ session_id: string; user_intent: string; last_work: string | null; run_origin?: string | null; file_coverage?: string | null; workspace_writes?: string | null }>;
    // user_intent 는 250 자로 잘려 저장된다 — 지시 앞 60 자로 맞춘다
    const needle = directive.slice(0, 60);
    const row = rows.find(r => r.user_intent.includes(needle));
    if (!row) return null;
    return { sessionId: row.session_id, origin: row.run_origin ?? null, checkout: rowCheckoutWithRoots(row.file_coverage, row.workspace_writes), lastWork: row.last_work ?? null };
  } catch {
    return null;
  }
}

/**
 * T261222-bcd391 (채점 #53 · 6/6 표본에 끝난 🔴 지시): 지시를 저장한 그 턴(directiveSource)의 결론이 완료를 보고하면 「완료 추정」.
 * 신호 없음(출처 턴 못 찾음 · 결론 없음) · 실패·남은 일 표시 · 금지/상시 규칙 꼴(절대·항상·하지 마 …)은 false — 🔴 그대로.
 * 「끝났다」 고 단정하지 않는다(표시는 추정 + 확인 요청).
 */
const STANDING_RULE_RE = /절대|항상|언제나|매번|하지\s*마|말\s*것|금지|\bnever\b|\balways\b|\bdon'?t\b|\bdo not\b/i;
const DONE_RE = /완료|마쳤|끝냈|끝났|배포했|반영했|고쳤|\bdone\b|\bdeployed\b|\bcompleted\b|✅/i;
const NOT_DONE_RE = /실패|못\s*했|안\s*됐|않았|보류|남았|아직|필요합니다|오류|에러|\bfail|\berror|❌|blocked|not yet/i;
function directiveLooksDone(directive: string, src: DirectiveSource | null): boolean {
  if (!src?.lastWork || STANDING_RULE_RE.test(directive)) return false;
  return DONE_RE.test(src.lastWork) && !NOT_DONE_RE.test(src.lastWork);
}

/**
 * T261222-82718c: 파일 루트 경로로 본 워크트리 이름 — `…/.ops-wt/<작업 ID>` 면 그 이름(ops-hub 는 작업 ID 로 워크트리를 만든다 ·
 * 작업 뒤 워크트리가 지워져도 경로만으로 읽는다). 그 밖엔 디렉터리가 있으면 checkoutId 로. 본체·모름 = undefined(본체라고 단정하지 않는다).
 */
function opsWtName(p: string): string | undefined {
  const segs = p.split(/[\\/]+/);
  const i = segs.findIndex(s => s.toLowerCase() === '.ops-wt');
  return i >= 0 && segs[i + 1] ? segs[i + 1] : undefined;
}
function rootCheckout(root: string): string | undefined {
  const wt = opsWtName(root);
  if (wt) return wt;
  try {
    const c = fs.existsSync(root) ? checkoutId(root) : null;
    return typeof c === 'string' ? c : undefined;
  } catch {
    return undefined;
  }
}

/**
 * T261222-82718c: rowCheckout 이 모름(undefined · 칸 없는 행)일 때 그 행의 파일 루트가 **모두 같은 워크트리**면 그 이름으로 본다.
 * 명시된 값(문자열·null)은 그대로 — 명시가 추정보다 앞선다.
 */
function rowCheckoutWithRoots(fileCoverage: string | null | undefined, workspaceWrites: string | null | undefined): string | null | undefined {
  const c = rowCheckout(fileCoverage);
  if (c !== undefined || !workspaceWrites) return c;
  try {
    const groups: unknown = JSON.parse(workspaceWrites);
    if (!Array.isArray(groups) || groups.length === 0) return undefined;
    const names = groups.map(g => (g && typeof g === 'object' && 'root' in g && typeof g.root === 'string' ? rootCheckout(g.root) : undefined));
    const first = names[0];
    return typeof first === 'string' && names.every(n => n === first) ? first : undefined;
  } catch {
    return undefined;
  }
}

/**
 * L-76: 워크트리 cwd 의 State — **같은 체크아웃**에서 적힌 최신 적격 행을 먼저 쓴다. 없으면 기존 selectState 결과에
 * 「다른 체크아웃」 꼬리표를 붙인다(지우지 않는다 · 마지막 상태로 읽히지 않게만).
 * here 가 null(본체 cwd)이면 selectState 결과를 쓰되, 그것이 워크트리 행에서 왔으면 워크트리 행을 뺀 최신 적격 행으로
 * 바꾸거나(없으면) 출처 꼬리표를 붙인다(L-76 후속 · 본체 세션이 .ops-wt 작업을 자기 마지막 상태로 읽던 문제).
 */
function selectStateForCheckout(db: Database.Database, project: string, thisOrigin: RunOrigin, here: string | null, sessionId: string | null = null): PickedState | null {
  const cols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(c => c.name));
  if (!cols.has('file_coverage')) return selectState(db, project, thisOrigin);
  const hasOrigin = cols.has('run_origin');
  const hasEvidence = ['workspace_writes', 'modified_files'].every(c => cols.has(c));
  const hasSource = cols.has('summary_source');
  const hasBasis = cols.has('summary_basis');
  const hasSession = cols.has('session_id');
  const rows = db.prepare(`
    SELECT id, last_work, issues, timestamp, file_coverage${hasEvidence ? ', workspace_writes, modified_files' : ''}${hasSource ? ', summary_source' : ''}${hasBasis ? ', summary_basis' : ''}${hasSession ? ', session_id' : ''} FROM sessions
    WHERE project = ?
      ${hasOrigin && thisOrigin !== 'loop' ? "AND COALESCE(run_origin, 'unknown') != 'loop'" : ''}
      AND last_work NOT IN ('Session ended', 'Session work completed', 'Session started', '')
      AND length(last_work) > 15
    ORDER BY timestamp DESC, id DESC LIMIT 200
  `).all(project) as Array<{ id: number; last_work: string; issues: string | null; timestamp: string | null; file_coverage: string | null;
    workspace_writes?: string | null; modified_files?: string | null; summary_source?: string | null; summary_basis?: string | null; session_id?: string | null }>;
  const parse = <T>(raw: string | null | undefined, fallback: T): T => {
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
  };
  // selectState 의 worked 와 같은 기준(이번 턴에 일한 증거)
  const worked = (r: typeof rows[number]) => {
    const ws = parse<Array<{ written?: string[]; committed?: string[] }>>(r.workspace_writes, []);
    if (ws.some(w => (w.written?.length ?? 0) > 0 || (w.committed?.length ?? 0) > 0)) return true;
    const cov = parse<{ source?: string } | null>(r.file_coverage, null);
    return cov?.source === 'turn_scoped' && parse<string[]>(r.modified_files, []).length > 0;
  };
  const when = (t: string | null | undefined) => recordedAt(t, Date.now());
  const pick = (row: typeof rows[number], where: string): PickedState => {
    const blockers = row.issues && row.issues.trim() !== '' && parse<unknown>(row.issues, undefined) === undefined ? row.issues : null;
    return { text: row.last_work, blockers, meta: `${when(row.timestamp)} · ${where}`,
      via: viaWithBasis(row.summary_source, row.summary_basis), src: `sessions:${row.id}`, at: row.timestamp };
  };
  const tagged = (base: PickedState, from: string | null | undefined): PickedState => {
    // T261222-e30ed3: 그 행의 요청 첫 줄이 `역할: <role>` (자동 작업 프롬프트)면 다른 자동 작업이라고 역할과 함께 적는다
    const role = stateRole(db, project, base);
    const tag = `⚠ not from this checkout (${checkoutLabel(here)}) — written in ${checkoutLabel(from)}${isTaskCheckout(from) ? ' (other task)' : ''}${role ? ` by another automated task (role ${role})` : ''}; not this ${here === null ? 'checkout' : 'worktree'}'s last state`;
    return { ...base, meta: base.meta ? `${base.meta} · ${tag}` : tag };
  };
  // T261222-a17bd9 (L-74 재발 · V2 원인 B): 출처 모름(origin unknown) State 의 기록 작업트리가 이 cwd 와 다르면 meta 에 적는다 —
  //   체크아웃을 못 읽은 경로(from 이 문자열 아님)에서만 · loop 경로(T261222-abe0d7)는 건드리지 않는다. 기록은 그대로 · 노출만.
  const recordedIn = (base: PickedState): PickedState => {
    if (thisOrigin === 'loop' || !base.meta?.includes('origin unknown')) return base;
    const wt = recordedWorktree(db, project, base);
    return wt && wt !== here ? { ...base, meta: `${base.meta} · recorded in .ops-wt\\${wt}` } : base;
  };
  // T261222-16dbef (L-74 재발 · pbaudit #28): 자동 실행(task·헤드리스)이 본체 cwd 에서 고른 행이 다른 작업 사본(작업 ID)이나
  //   역할이 적힌 자동 작업 프롬프트에서 왔으면 꼬리표 — 전엔 본체·모름 출처면 꼬리표 없이 실렸다.
  //   같은 판별 함수(isTaskCheckout · rowRole/stateRole)를 쓴다. 워크트리 cwd 는 아래 mine(같은 작업 ID) 우선 · tagged 가 처리한다.
  // T261222-d67d10 (pbaudit #22 V2·V4 2/7 FAIL): 자동 실행(task·헤드리스)은 State 를 같은 작업 종류의 기록으로 한정한다 —
  //   다른 작업 사본(작업 ID)·역할이 적힌 다른 자동 작업 기록은 꼬리표를 달아 싣지 않고 뺀다(none + 이유). 행은 그대로 · 노출만.
  //   SessionStart 는 이번 작업의 역할을 모르므로(프롬프트 전) 역할이 적힌 행은 모두 「다른 작업」 으로 본다.
  //   대화 카드·명시 loop(PASSBATON_ROLE=loop · 자기 기록을 이어 쓴다)의 판단은 기존 그대로.
  const automated = thisOrigin === 'task' || isHeadless();
  const excluded = (why: string): PickedState => ({ text: 'none', blockers: null, via: null, src: 'none',
    meta: `no record of this task — ${why}; records of other automated tasks are excluded from this card; this task's prompt is the source of truth` });
  const autoTagged = (res: PickedState | null): PickedState | null => {
    if (!res || res.src === 'none') return res;
    if (!automated) {
      // T261222-ed650a (pbaudit #33 V2 2/10 FAIL): 신호(task·헤드리스) 없이 본체 cwd 에서 도는 자동 작업(pbaudit 등)은 사람 세션과
      //   가를 수 없다 — 빼지는 않고(사람 세션 그대로), 역할이 적힌 자동 작업 프롬프트의 결론이면 꼬리표만 단다(워크트리 cwd 의 tagged 와 같은 뜻).
      //   loop 는 기존 그대로.
      const role = thisOrigin === 'loop' ? null : stateRole(db, project, res);
      if (!role) return res;
      const tag = `⚠ written by another automated task (role ${role}); not this session's last state — check the request before acting on it`;
      return { ...res, meta: res.meta ? `${res.meta} · ${tag}` : tag };
    }
    const from = stateCheckout(db, project, res);
    const role = stateRole(db, project, res);
    if (!isTaskCheckout(from) && !role) return res;
    return excluded(`latest eligible record is from another automated task${isTaskCheckout(from) ? ` (task ${from})` : ''}${role ? ` (role ${role})` : ''}`);
  };

  // T261222-79e07a: 본체 cwd 에서 도는 자동 작업(.ops-wt 없는 역할)은 체크아웃으로 작업을 가를 수 없다 —
  //   ops-hub 는 작업마다 --session-id 를 주고 재개 때 --resume 로 같은 값을 쓰므로, 같은 세션 ID 로 적힌 행 = 같은 작업 ID·역할의 기록.
  //   그 행만 이 작업의 State 로 쓴다(꼬리표 없이 · own). 없으면 아래 기존 경로(다른 자동 작업 기록은 none + 이유).
  if (automated && here === null && sessionId && hasSession) {
    const own = rows.filter(r => r.session_id === sessionId);
    const row = own.find(worked) ?? own[0];
    if (row) return { ...pick(row, `this session (${sessionId.slice(0, 8)}) · same automated task, written earlier in this run`), own: true };
  }

  if (here === null && thisOrigin === 'loop') {
    // T261222-c352fc (L-74 재발): loop 의 selectState 는 active_context 를 바로 돌려준다 — 본체에서 **명시적으로** 적힌
    //   최신 적격 행(loop 행 포함)이 있으면 그것을 먼저 쓴다. 없으면 아래 기존 경로(워크트리 출처 처리)로.
    const own = rows.filter(r => rowCheckoutWithRoots(r.file_coverage, r.workspace_writes) === null).find(worked);
    // T261222-abe0d7: selectState 의 loop 경로와 같이 「다른 작업일 수 있음」 을 시각 바로 뒤에 밝힌다(이 경로만 빠져 있었다).
    if (own) return autoTagged(pick(own, `loop run · may belong to a different task · this checkout (${checkoutLabel(null)}) · written by an earlier run, not this run's own last state`));
  }

  if (here === null) {
    // L-76 후속: 본체 cwd — 기존 선택이 워크트리에서 적힌 것일 때만 손댄다(본체·모름 출처면 그대로).
    // 워크트리 행을 뺀 최신 적격 행(본체 + 체크아웃 모름 옛 행)으로 바꾸고, 없으면 출처 꼬리표만 붙인다.
    const base = selectState(db, project, thisOrigin);
    if (!base || base.src === 'none') return base;
    const from = stateCheckout(db, project, base);
    if (typeof from !== 'string') return autoTagged(recordedIn(base));
    // T261222-ca81e4: stateCheckout 과 같은 규칙(칸 없는 행은 파일 루트로) — 칸 없는 .ops-wt 행을 대체 후보로 다시 고르지 않게
    const notWorktree = rows.filter(r => typeof rowCheckoutWithRoots(r.file_coverage, r.workspace_writes) !== 'string');
    // selectState 와 같이 커버리지 없는 행(MCP session_end·옛 훅)은 일한 것으로 본다
    const row = notWorktree.find(r => !r.file_coverage || worked(r));
    if (row) return autoTagged(pick(row, `${checkoutLabel(rowCheckoutWithRoots(row.file_coverage, row.workspace_writes))} · newer worktree records excluded (latest was from ${checkoutLabel(from)})`));
    // T261222-d67d10: 자동 실행은 다른 체크아웃(작업 사본) 기록을 꼬리표로 싣지 않는다
    return automated ? excluded(`only records from ${checkoutLabel(from)}${isTaskCheckout(from) ? ' (other task)' : ''}`) : tagged(base, from);
  }

  // T261222-c352fc: 칸 없는 행도 파일 루트가 모두 이 워크트리(.ops-wt/<작업 ID>)면 이 작업의 기록으로 본다
  const mine = rows.filter(r => rowCheckoutWithRoots(r.file_coverage, r.workspace_writes) === here);
  const row = mine.find(worked) ?? mine[0];
  if (row) return pick(row, `this checkout (${checkoutLabel(here)})`);

  // 같은 체크아웃 기록 없음 → 기존 선택 + 어디서 온 것인지 꼬리표
  const base = selectState(db, project, thisOrigin);
  if (!base || base.src === 'none') return base;
  const from = stateCheckout(db, project, base);
  // T261222-d67d10: 자동 실행 워크트리에 이 작업 사본의 기록이 없으면 **다른 워크트리(작업 사본)** 기록으로 채우지 않는다
  //   본체·체크아웃 모름 행은 다른 작업이라고 단정할 수 없으니 기존 꼬리표 그대로
  return automated && typeof from === 'string' ? excluded(`no record from this checkout (${checkoutLabel(here)}); latest was from ${checkoutLabel(from)}${isTaskCheckout(from) ? ' (other task)' : ''}`) : tagged(typeof from === 'string' ? base : recordedIn(base), from);
}

/**
 * T261222-83e2af (L-74 자동 실행 변형): 작업 키(PASSBATON_TASK_KEY)가 있으면 State 는 **같은 키로 적힌 행**에서만 고른다 —
 *   출처(loop·task·헤드리스)·체크아웃과 상관없이(명시 키가 추정보다 앞선다). active_context 에는 키 칸이 없으므로 쓰지 않는다.
 *   같은 키 행이 없으면 'none (other task)' — 다른 키·키 없는 기록(다른 역할의 결론 등)으로 채우지 않는다. 행은 그대로 · 노출만.
 *   키가 없으면 이 함수는 불리지 않는다(기존 동작).
 */
function selectStateForTaskKey(db: Database.Database, project: string, key: string): PickedState {
  const other: PickedState = { text: 'none (other task)', blockers: null, via: null, src: 'none',
    meta: `no record with this task key (${key}) — records of other task keys are excluded from this card; this task's prompt is the source of truth` };
  const cols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(c => c.name));
  if (!cols.has('file_coverage')) return other;
  const hasEvidence = ['workspace_writes', 'modified_files'].every(c => cols.has(c));
  const hasSource = cols.has('summary_source');
  const hasBasis = cols.has('summary_basis');
  const rows = db.prepare(`
    SELECT id, last_work, issues, timestamp, file_coverage${hasEvidence ? ', workspace_writes, modified_files' : ''}${hasSource ? ', summary_source' : ''}${hasBasis ? ', summary_basis' : ''} FROM sessions
    WHERE project = ?
      AND file_coverage LIKE '%"taskKey"%'
      AND last_work NOT IN ('Session ended', 'Session work completed', 'Session started', '')
      AND length(last_work) > 15
    ORDER BY timestamp DESC, id DESC LIMIT 200
  `).all(project) as Array<{ id: number; last_work: string; issues: string | null; timestamp: string | null; file_coverage: string | null;
    workspace_writes?: string | null; modified_files?: string | null; summary_source?: string | null; summary_basis?: string | null }>;
  const parse = <T>(raw: string | null | undefined, fallback: T): T => {
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
  };
  // selectStateForCheckout 의 worked 와 같은 기준(이번 턴에 일한 증거) — 없으면 같은 키의 최신 행
  const worked = (r: typeof rows[number]) => {
    const ws = parse<Array<{ written?: string[]; committed?: string[] }>>(r.workspace_writes, []);
    if (ws.some(w => (w.written?.length ?? 0) > 0 || (w.committed?.length ?? 0) > 0)) return true;
    const cov = parse<{ source?: string } | null>(r.file_coverage, null);
    return cov?.source === 'turn_scoped' && parse<string[]>(r.modified_files, []).length > 0;
  };
  const mine = rows.filter(r => rowTaskKey(r.file_coverage) === key);
  const row = mine.find(worked) ?? mine[0];
  if (!row) return other;
  const blockers = row.issues && row.issues.trim() !== '' && parse<unknown>(row.issues, undefined) === undefined ? row.issues : null;
  const when = recordedAt(row.timestamp, Date.now());
  return { text: row.last_work, blockers, meta: `${when} · same task key (${key}) · written earlier by this task`,
    via: viaWithBasis(row.summary_source, row.summary_basis), src: `sessions:${row.id}`, at: row.timestamp, keyed: true, newerIdle: countNewerIdle(mine, row), groupNewestAt: mine[0]?.timestamp ?? null };
}

/** T261222-80fe73: 행의 파일 루트(workspace_writes[].root) 중 하나라도 다른 작업 사본(.ops-wt/<작업 ID 꼴 · ≠ taskId>)이면 true. 못 읽음 = false */
function rowRootsInOtherTask(workspaceWrites: string | null | undefined, taskId: string): boolean {
  if (!workspaceWrites) return false;
  try {
    const groups: unknown = JSON.parse(workspaceWrites);
    if (!Array.isArray(groups)) return false;
    return groups.some(g => {
      const wt = g && typeof g === 'object' && 'root' in g && typeof g.root === 'string' ? opsWtName(g.root) : undefined;
      return isTaskCheckout(wt) && wt.toLowerCase() !== taskId.toLowerCase();
    });
  } catch {
    return false;
  }
}

/** T261222-7b332d: 행이 이 작업 ID 의 기록인가 — file_coverage.taskId(Stop 훅이 PASSBATON_TASK 로 적는다) 또는 작업 사본 체크아웃(.ops-wt/<작업 ID>) */
function rowIsTask(r: { file_coverage?: string | null; workspace_writes?: string | null }, taskId: string): boolean {
  if (!r.file_coverage && !r.workspace_writes) return false;
  // T261222-80fe73 (f66f4f5b): 파일 루트가 **다른 작업 사본**(.ops-wt/<다른 작업 ID>)을 가리키면 칸(taskId·checkout)이 맞아도 이 작업 기록이 아니다
  if (rowRootsInOtherTask(r.workspace_writes, taskId)) return false;
  try {
    const cov: unknown = r.file_coverage ? JSON.parse(r.file_coverage) : null;
    if (cov && typeof cov === 'object' && 'taskId' in cov && typeof cov.taskId === 'string') return cov.taskId.toLowerCase() === taskId.toLowerCase();
  } catch { /* 깨진 JSON — 체크아웃으로 본다 */ }
  const co = rowCheckoutWithRoots(r.file_coverage, r.workspace_writes);
  return typeof co === 'string' && co.toLowerCase() === taskId.toLowerCase();
}

/**
 * T261222-7b332d (L-74 재발 · #65 표본 8/8): 작업 ID(PASSBATON_TASK)가 있으면 State 는 **같은 작업 ID 행**에서만 고른다 —
 *   active_context(작업 칸 없음)·다른 작업·작업 표시 없는 행으로 채우지 않는다. 없으면 State = none. 행은 그대로 · 노출만.
 *   작업 키·범위·역할보다 앞선다. 작업 ID 가 없으면 불리지 않는다(기존 동작).
 */
function selectStateForTaskId(db: Database.Database, project: string, taskId: string): PickedState {
  const none: PickedState = { text: 'none', blockers: null, via: null, src: 'none',
    meta: `no record of this task (${taskId}) — records of other automated tasks are not shown; this task's prompt is the source of truth` };
  const cols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(c => c.name));
  if (!['file_coverage', 'workspace_writes', 'modified_files'].every(c => cols.has(c))) return none;
  const hasSource = cols.has('summary_source');
  const hasBasis = cols.has('summary_basis');
  const like = `%${taskId}%`;
  const rows = db.prepare(`
    SELECT id, last_work, issues, timestamp, file_coverage, workspace_writes, modified_files${hasSource ? ', summary_source' : ''}${hasBasis ? ', summary_basis' : ''} FROM sessions
    WHERE project = ?
      AND (file_coverage LIKE ? OR workspace_writes LIKE ?)
      AND last_work NOT IN ('Session ended', 'Session work completed', 'Session started', '')
      AND length(last_work) > 15
    ORDER BY timestamp DESC, id DESC LIMIT 200
  `).all(project, like, like) as Array<{ id: number; last_work: string; issues: string | null; timestamp: string | null; file_coverage: string | null;
    workspace_writes: string | null; modified_files: string | null; summary_source?: string | null; summary_basis?: string | null }>;
  const parse = <T>(raw: string | null | undefined, fallback: T): T => {
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
  };
  const mine = rows.filter(r => rowIsTask(r, taskId));
  // T261222-be9249 (채점 #69 · State 04:49 고정 10/12): 같은 작업 ID 행은 모두 이 작업의 기록이다 — 「파일을 고친 행」 을 앞세우면
  //   뒤에 적힌 보고·확인 턴(파일 변경 없음)이 있어도 State 가 앞선 수정 턴에 고정됐다. 같은 작업 안에서는 가장 최근 행.
  const row = mine[0];
  if (!row) return none;
  const blockers = row.issues && row.issues.trim() !== '' && parse<unknown>(row.issues, undefined) === undefined ? row.issues : null;
  const when = recordedAt(row.timestamp, Date.now());
  return { text: row.last_work, blockers, meta: `${when} · same task ID (${taskId}) · written earlier by this task`,
    via: viaWithBasis(row.summary_source, row.summary_basis), src: `sessions:${row.id}`, at: row.timestamp, keyed: true };
}

/**
 * T261222-a9c15a (L-74 재발 · pbaudit↔manager): 실행 범위(PASSBATON_SCOPE)가 있으면 State 는 **같은 범위로 적힌 행**에서만 고른다 —
 *   active_context(범위 칸 없음)·다른 범위·범위 없는 행으로 채우지 않는다. 같은 범위 행이 없으면 'none (other scope)'. 행은 그대로 · 노출만.
 *   작업 키가 있으면 키가 앞선다(이 함수는 불리지 않는다). 범위가 없으면 불리지 않는다(기존 동작).
 */
function selectStateForScope(db: Database.Database, project: string, scope: string): PickedState {
  const other: PickedState = { text: 'none (other scope)', blockers: null, via: null, src: 'none',
    meta: `no record with this run scope (${scope}) — records of other scopes/automated tasks are excluded from this card; this task's prompt is the source of truth` };
  const cols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(c => c.name));
  if (!cols.has('file_coverage')) return other;
  const hasEvidence = ['workspace_writes', 'modified_files'].every(c => cols.has(c));
  const hasSource = cols.has('summary_source');
  const hasBasis = cols.has('summary_basis');
  const rows = db.prepare(`
    SELECT id, last_work, issues, timestamp, file_coverage${hasEvidence ? ', workspace_writes, modified_files' : ''}${hasSource ? ', summary_source' : ''}${hasBasis ? ', summary_basis' : ''} FROM sessions
    WHERE project = ?
      AND file_coverage LIKE '%"scope"%'
      AND last_work NOT IN ('Session ended', 'Session work completed', 'Session started', '')
      AND length(last_work) > 15
    ORDER BY timestamp DESC, id DESC LIMIT 200
  `).all(project) as Array<{ id: number; last_work: string; issues: string | null; timestamp: string | null; file_coverage: string | null;
    workspace_writes?: string | null; modified_files?: string | null; summary_source?: string | null; summary_basis?: string | null }>;
  const parse = <T>(raw: string | null | undefined, fallback: T): T => {
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
  };
  // selectStateForTaskKey 의 worked 와 같은 기준 — 없으면 같은 범위의 최신 행
  const worked = (r: typeof rows[number]) => {
    const ws = parse<Array<{ written?: string[]; committed?: string[] }>>(r.workspace_writes, []);
    if (ws.some(w => (w.written?.length ?? 0) > 0 || (w.committed?.length ?? 0) > 0)) return true;
    const cov = parse<{ source?: string } | null>(r.file_coverage, null);
    return cov?.source === 'turn_scoped' && parse<string[]>(r.modified_files, []).length > 0;
  };
  const mine = rows.filter(r => rowScope(r.file_coverage) === scope);
  const row = mine.find(worked) ?? mine[0];
  if (!row) return other;
  const blockers = row.issues && row.issues.trim() !== '' && parse<unknown>(row.issues, undefined) === undefined ? row.issues : null;
  const when = recordedAt(row.timestamp, Date.now());
  return { text: row.last_work, blockers, meta: `${when} · same run scope (${scope}) · written by an earlier run of this scope`,
    via: viaWithBasis(row.summary_source, row.summary_basis), src: `sessions:${row.id}`, at: row.timestamp, scoped: true, newerIdle: countNewerIdle(mine, row), groupNewestAt: mine[0]?.timestamp ?? null };
}

/**
 * T261222-a68c50 (L-74 재발 · 채점 #54 V2 4/6): 이번 작업 역할(PASSBATON_TASK_ROLE)이 있으면 State 는 **같은 역할로 적힌 행**
 *   (요청 첫 줄 `역할: <role>` · rowRole)에서만 고른다 — 다른 역할(manager 결론이 pbaudit State 로 등)·역할 없는 행으로 채우지 않는다.
 *   같은 역할이라도 다른 작업일 수 있으므로 meta 에 그렇게 적는다. 없으면 'none (other role)'. 행은 그대로 · 노출만.
 *   작업 키가 있으면 키가 앞선다(이 함수는 불리지 않는다). 역할이 없으면 불리지 않는다(기존 동작).
 */
function selectStateForTaskRole(db: Database.Database, project: string, role: string): PickedState {
  const other: PickedState = { text: 'none (other role)', blockers: null, via: null, src: 'none',
    meta: `no record written with role ${role} — records of other roles/automated tasks are excluded from this card; this task's prompt is the source of truth` };
  const cols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(c => c.name));
  if (!cols.has('user_intent')) return other;
  const hasEvidence = ['file_coverage', 'workspace_writes', 'modified_files'].every(c => cols.has(c));
  const hasSource = cols.has('summary_source');
  const hasBasis = cols.has('summary_basis');
  const rows = db.prepare(`
    SELECT id, last_work, issues, timestamp, user_intent${hasEvidence ? ', file_coverage, workspace_writes, modified_files' : ''}${hasSource ? ', summary_source' : ''}${hasBasis ? ', summary_basis' : ''} FROM sessions
    WHERE project = ?
      AND user_intent IS NOT NULL
      AND last_work NOT IN ('Session ended', 'Session work completed', 'Session started', '')
      AND length(last_work) > 15
    ORDER BY timestamp DESC, id DESC LIMIT 200
  `).all(project) as Array<{ id: number; last_work: string; issues: string | null; timestamp: string | null; user_intent: string | null;
    file_coverage?: string | null; workspace_writes?: string | null; modified_files?: string | null; summary_source?: string | null; summary_basis?: string | null }>;
  const parse = <T>(raw: string | null | undefined, fallback: T): T => {
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
  };
  // selectStateForTaskKey 의 worked 와 같은 기준 — 없으면 같은 역할의 최신 행
  const worked = (r: typeof rows[number]) => {
    const ws = parse<Array<{ written?: string[]; committed?: string[] }>>(r.workspace_writes, []);
    if (ws.some(w => (w.written?.length ?? 0) > 0 || (w.committed?.length ?? 0) > 0)) return true;
    const cov = parse<{ source?: string } | null>(r.file_coverage, null);
    return cov?.source === 'turn_scoped' && parse<string[]>(r.modified_files, []).length > 0;
  };
  const mine = rows.filter(r => rowRole(r.user_intent) === role);
  const row = mine.find(worked) ?? mine[0];
  if (!row) return other;
  const blockers = row.issues && row.issues.trim() !== '' && parse<unknown>(row.issues, undefined) === undefined ? row.issues : null;
  const when = recordedAt(row.timestamp, Date.now());
  return { text: row.last_work, blockers, meta: `${when} · same role (${role}) · may be another task of the same role`,
    via: viaWithBasis(row.summary_source, row.summary_basis), src: `sessions:${row.id}`, at: row.timestamp, sameRole: true, newerIdle: countNewerIdle(mine, row), groupNewestAt: mine[0]?.timestamp ?? null };
}

/**
 * T261222-f65633: State 시각보다 **새** sessions 행 중 파일을 고치지 않은 것의 수.
 * Stop 훅은 일한 턴만 State 를 덮으므로(selectState 의 worked 와 같은 기준) manager·pbaudit·qa 처럼 파일을 안 고치는
 * 세션이 연달아 돌면 State 가 Recent 첫 줄보다 오래된다 — 그 이유를 카드에 적기 위한 수.
 * Recent 와 같은 글 거름 · 현재 출처가 loop 가 아니면 loop 행은 뺀다(Recent 와 같은 규칙). 커버리지 없는 행은 일한 것으로 본다.
 * T261222-e67f07 (L-74 재발): 파일 변경 없는 행으로 설명되지 않는 뒤 행(일한 행·커버리지 없는 행)의 수와 그중 가장 새 시각도 돌려준다 —
 *   그런 행이 있는데 State 가 안 바뀌었으면 State 는 다른 작업(다른 체크아웃·MCP 기록 등)의 것일 수 있다.
 */
function newerSessionCounts(db: Database.Database, project: string, thisOrigin: RunOrigin, at: string | null | undefined): { idle: number; other: number; newest: string | null } {
  const none = { idle: 0, other: 0, newest: null };
  if (!at) return none;
  const cols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(c => c.name));
  if (!['file_coverage', 'workspace_writes', 'modified_files'].every(c => cols.has(c))) return none;
  const hideLoop = cols.has('run_origin') && thisOrigin !== 'loop';
  const rows = db.prepare(`
    SELECT file_coverage, workspace_writes, modified_files, timestamp FROM sessions
    WHERE project = ? AND timestamp > ?
      ${hideLoop ? "AND COALESCE(run_origin, 'unknown') != 'loop'" : ''}
      AND last_work NOT IN ('Session ended', 'Session work completed', 'Session started', '')
      AND length(last_work) > 15
  `).all(project, at) as Array<{ file_coverage: string | null; workspace_writes: string | null; modified_files: string | null; timestamp: string | null }>;
  const parse = <T>(raw: string | null | undefined, fallback: T): T => {
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
  };
  const idle = rows.filter(r => {
    if (!r.file_coverage) return false;
    const ws = parse<Array<{ written?: string[]; committed?: string[] }>>(r.workspace_writes, []);
    if (ws.some(w => (w.written?.length ?? 0) > 0 || (w.committed?.length ?? 0) > 0)) return false;
    const cov = parse<{ source?: string } | null>(r.file_coverage, null);
    return !(cov?.source === 'turn_scoped' && parse<string[]>(r.modified_files, []).length > 0);
  }).length;
  const newest = rows.reduce<string | null>((m, r) => (r.timestamp && (m === null || r.timestamp > m) ? r.timestamp : m), null);
  return { idle, other: rows.length - idle, newest };
}

/**
 * T261222-68bb92 (L-74 24h 미만 재발): Recent Sessions 와 같은 거름(loop 제외 · 글 거름)으로 가장 새 기록 시각.
 *   newerSessionCounts 의 두 경고가 다 빠지는 경우(칸 없는 옛 DB · 같은 체크아웃 State 등)에도 「State 뒤에 기록이 더 있다」 를 적기 위한 값.
 *   State 와 같은 글의 행(같은 Stop 이 몇 초 차이로 적은 것)은 「뒤 기록」 이 아니므로 뺀다.
 */
function newestRecentAt(db: Database.Database, project: string, thisOrigin: RunOrigin, stateText: string): string | null {
  const cols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(c => c.name));
  const hideLoop = cols.has('run_origin') && thisOrigin !== 'loop';
  const row = db.prepare(`
    SELECT MAX(timestamp) AS newest FROM sessions
    WHERE project = ?
      ${hideLoop ? "AND COALESCE(run_origin, 'unknown') != 'loop'" : ''}
      AND last_work NOT IN ('Session ended', 'Session work completed', 'Session started', '')
      AND length(last_work) > 15
      AND last_work != ?
  `).get(project, stateText) as { newest: string | null } | undefined;
  return row?.newest ?? null;
}

/** DB 시각 비교용: ISO(`T`·`Z`·밀리초)와 `YYYY-MM-DD HH:MM:SS` 를 같은 꼴로 */
const dbTimeKey = (t: string): string => t.replace('T', ' ').slice(0, 19);

/** T261222-e786c1: State 시각 < 가장 새 적격 행 시각이면 `older than latest session (Nm)` — 같거나 늦으면·못 읽으면 null */
function olderThanLatest(stateAt: string, latestAt: string): string | null {
  const a = dbTimeKey(stateAt);
  const b = dbTimeKey(latestAt);
  if (!(a < b)) return null;
  const ms = Date.parse(`${b.replace(' ', 'T')}Z`) - Date.parse(`${a.replace(' ', 'T')}Z`);
  const mins = Number.isFinite(ms) ? Math.floor(ms / 60000) : null;
  return `older than latest session (${mins === null ? '?' : mins < 1 ? '<1m' : `${mins}m`})`;
}

/**
 * L-76: selectState 가 고른 State 가 어느 체크아웃 행에서 왔나(rowCheckout 과 같은 값 규칙)
 * T261222-ca81e4 (L-74 하위): 체크아웃 칸 없는 행은 파일 루트(.ops-wt/<작업 ID>)로 보충 — Recent·files 와 같은 규칙(rowCheckoutWithRoots).
 *   전엔 칸 없는 다른 작업 폴더 행이 「checkout unknown」 이 되어 본체 cwd 에선 표시 없이, 워크트리 cwd 에선 출처 없이 실렸다.
 */
function stateCheckout(db: Database.Database, project: string, base: PickedState): string | null | undefined {
  const cols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(c => c.name));
  const sel = `SELECT file_coverage${cols.has('workspace_writes') ? ', workspace_writes' : ''} FROM sessions`;
  type Row = { file_coverage: string | null; workspace_writes?: string | null } | undefined;
  const r = (base.src?.startsWith('sessions:')
    ? db.prepare(`${sel} WHERE id = ?`).get(Number(base.src.slice(9)))
    : db.prepare(`${sel} WHERE project = ? AND last_work = ? ORDER BY timestamp DESC, id DESC LIMIT 1`).get(project, base.text)) as Row;
  return rowCheckoutWithRoots(r?.file_coverage, r?.workspace_writes);
}

/**
 * T261222-a17bd9 (L-74 재발 · V2 원인 B): stateCheckout 은 active_context State 와 같은 글의 **가장 새 행 하나**만 본다 —
 *   그 행이 체크아웃 칸 없는 행(MCP session_end 등)이면 같은 글의 Stop 훅 행이 작업트리에서 적혔어도 모름이 되어 State 가
 *   「origin unknown」 만 달고 실렸다(다른 작업 결론인지 구분 불가). 같은 글 행 중 체크아웃이 읽히는 것이 **모두 같은 작업트리**면
 *   그 이름. 본체(null)가 섞이거나 갈리면 undefined(추정하지 않는다). 읽기 전용 · 표시용.
 */
function recordedWorktree(db: Database.Database, project: string, base: PickedState): string | undefined {
  if (base.src !== 'active_context') {
    const c = stateCheckout(db, project, base);
    return typeof c === 'string' ? c : undefined;
  }
  const cols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(c => c.name));
  if (!cols.has('file_coverage')) return undefined;
  const rows = db.prepare(`SELECT file_coverage${cols.has('workspace_writes') ? ', workspace_writes' : ''} FROM sessions WHERE project = ? AND last_work = ? ORDER BY timestamp DESC, id DESC LIMIT 50`)
    .all(project, base.text) as Array<{ file_coverage: string | null; workspace_writes?: string | null }>;
  const known = rows.map(r => rowCheckoutWithRoots(r.file_coverage, r.workspace_writes)).filter(c => c !== undefined);
  const first = known[0];
  return typeof first === 'string' && known.every(c => c === first) ? first : undefined;
}

/** T261222-8e80f6: wtFallback 라벨에 적는 기록 위치 */
const fallbackWhere = (from: string | null | undefined): string =>
  typeof from === 'string' ? `다른 작업트리 ${from}` : from === null ? '본체 체크아웃' : '기록 위치 모름';

/**
 * T261222-8e80f6 (#85 V2 0/11 · 한 작업트리의 결론이 뒤 세션 6개의 State 가 됨): cwd 가 git 작업트리(here = 워크트리 이름)면
 *   어느 경로(작업 ID·키·범위·역할·첫 요청·기본)로 골랐든 State 는 **같은 작업트리 기록**을 먼저 쓴다 — 고른 행이 이 작업트리 것이 아니면
 *   같은 작업트리의 최신 적격 행(일한 행 먼저)으로 바꾸고, 그런 행이 없으면 글은 그대로 두고 wtFallback 을 달아 라벨을
 *   「이 작업트리 기록 없음 · 프로젝트 최근 기록(…)」 으로 낮춘다. 작업트리 아님(here = null)·none·같은 세션(own)·같은 작업(keyed)은 그대로.
 *   바꾼 행도 명시 loop 면 loopConclusionWithheld 를 거친다(7f46eb). 기록은 그대로 · 노출만.
 */
function thisWorktreeFirst(db: Database.Database, project: string, thisOrigin: RunOrigin, here: string | null, res: PickedState | null): PickedState | null {
  if (here === null || !res || res.src === 'none' || res.own || res.keyed) return res;
  if (res.meta?.includes(' · this checkout (')) return res;
  let from: string | null | undefined;
  try { from = res.src === 'active_context' ? recordedWorktree(db, project, res) : stateCheckout(db, project, res); } catch { from = here; /* file_coverage 칸 없는 옛 DB — 판별 못 함 = 그대로 */ }
  if (from === here) return res;
  const cols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(c => c.name));
  if (!['file_coverage', 'workspace_writes', 'modified_files'].every(c => cols.has(c))) return { ...res, wtFallback: fallbackWhere(from) };
  const hasSource = cols.has('summary_source');
  const hasBasis = cols.has('summary_basis');
  const rows = db.prepare(`
    SELECT id, last_work, issues, timestamp, file_coverage, workspace_writes, modified_files${hasSource ? ', summary_source' : ''}${hasBasis ? ', summary_basis' : ''} FROM sessions
    WHERE project = ?
      ${cols.has('run_origin') && thisOrigin !== 'loop' ? "AND COALESCE(run_origin, 'unknown') != 'loop'" : ''}
      AND last_work NOT IN ('Session ended', 'Session work completed', 'Session started', '')
      AND length(last_work) > 15
    ORDER BY timestamp DESC, id DESC LIMIT 200
  `).all(project) as Array<{ id: number; last_work: string; issues: string | null; timestamp: string | null; file_coverage: string | null;
    workspace_writes: string | null; modified_files: string | null; summary_source?: string | null; summary_basis?: string | null }>;
  const parse = <T>(raw: string | null | undefined, fallback: T): T => {
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
  };
  // selectStateForCheckout 의 worked 와 같은 기준
  const worked = (r: typeof rows[number]) => {
    const ws = parse<Array<{ written?: string[]; committed?: string[] }>>(r.workspace_writes, []);
    if (ws.some(w => (w.written?.length ?? 0) > 0 || (w.committed?.length ?? 0) > 0)) return true;
    const cov = parse<{ source?: string } | null>(r.file_coverage, null);
    return cov?.source === 'turn_scoped' && parse<string[]>(r.modified_files, []).length > 0;
  };
  const mine = rows.filter(r => rowCheckoutWithRoots(r.file_coverage, r.workspace_writes) === here);
  const row = mine.find(worked) ?? mine[0];
  if (!row) return { ...res, wtFallback: fallbackWhere(from) };
  const blockers = row.issues && row.issues.trim() !== '' && parse<unknown>(row.issues, undefined) === undefined ? row.issues : null;
  const when = recordedAt(row.timestamp, Date.now());
  return loopConclusionWithheld(db, project, thisOrigin, { text: row.last_work, blockers,
    meta: `${when} · this checkout (${checkoutLabel(here)}) · same worktree record preferred over ${checkoutLabel(from)}`,
    via: viaWithBasis(row.summary_source, row.summary_basis), src: `sessions:${row.id}`, at: row.timestamp });
}

/**
 * T261222-ceb3a1 (자동 세션 V2 3/14 FAIL): 명시 loop(PASSBATON_ROLE=loop)는 기록을 그대로 쓰고 시각만 붙였다 —
 *   고른 행이 다른 작업 사본(.ops-wt/<작업 ID> ≠ 이 cwd)이거나 역할이 적힌 자동 작업 프롬프트(이 작업 사본의 것이 아님)면
 *   「from another loop run」 꼬리표를 단다. 기록은 바꾸지 않는다(노출만). 이미 출처 꼬리표(⚠)가 있거나 같은 세션 기록이면 그대로.
 */
function loopRunTagged(db: Database.Database, project: string, thisOrigin: RunOrigin, here: string | null, res: PickedState | null): PickedState | null {
  if (thisOrigin !== 'loop' || !res || res.src === 'none' || res.own || res.meta?.includes('⚠')) return res;
  let from: string | null | undefined;
  try { from = stateCheckout(db, project, res); } catch { from = undefined; /* file_coverage 칸 없는 옛 DB */ }
  const role = stateRole(db, project, res);
  const otherTask = isTaskCheckout(from) && from !== here;
  const sameTaskCheckout = isTaskCheckout(here) && from === here;
  if (!otherTask && !(role && !sameTaskCheckout)) return res;
  const tag = otherTask
    ? `⚠ from another loop run — written in ${checkoutLabel(from)} (other task)${role ? ` (role ${role})` : ''}, not ${checkoutLabel(here)}; not this run's own last state`
    : `⚠ may be from another loop run — written by an automated task (role ${role}) in ${checkoutLabel(from)}; this run's task is not known at session start — check the request before acting on it`;
  return { ...res, meta: res.meta ? `${res.meta} · ${tag}` : tag };
}

/**
 * T261222-7f46eb (반복 고리 차단): 명시 loop 는 고른 State 가 **다른 loop 실행의 결론**(run_origin = loop 인 행)이면 글을 싣지 않는다 —
 *   전엔 시각·꼬리표만 붙여 그대로 실어, 다음 loop 의 첫 답 머리가 직전 loop 결론을 되풀이했다(12-22 매니저 표본 4/5).
 *   같은 세션 기록(own)·사람·모름 출처 기록은 그대로. 행은 그대로 · 노출만. run_origin 칸 없는 옛 DB 는 판별 못 하므로 그대로.
 */
function loopConclusionWithheld(db: Database.Database, project: string, thisOrigin: RunOrigin, res: PickedState | null): PickedState | null {
  if (thisOrigin !== 'loop' || !res || res.src === 'none' || res.own) return res;
  let fromLoop = false;
  try {
    const cols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('run_origin')) return res;
    const rows = (res.src?.startsWith('sessions:')
      ? db.prepare('SELECT run_origin FROM sessions WHERE id = ?').all(Number(res.src.slice(9)))
      : db.prepare('SELECT run_origin FROM sessions WHERE project = ? AND last_work = ?').all(project, res.text)) as Array<{ run_origin: string | null }>;
    fromLoop = rows.some(r => r.run_origin === 'loop');
  } catch {
    return res;
  }
  if (!fromLoop) return res;
  return { text: 'none (previous loop conclusion withheld)', blockers: null, via: null, src: 'none',
    meta: `${res.at ? `latest record ${res.at.slice(0, 16)} (DB time) ` : ''}is the conclusion of an earlier loop run — not repeated here so loop runs do not echo each other; check the repo and this run's request instead` };
}

/** T261222-e30ed3: stateCheckout 과 같은 행을 찾아 그 행의 역할(rowRole) — 칸 없는 옛 DB·못 찾음 = null */
function stateRole(db: Database.Database, project: string, base: PickedState): string | null {
  return rowRole(stateIntent(db, project, base));
}

/** T261222-d47e11: stateRole 과 같은 행의 요청 글(user_intent) — 칸 없는 옛 DB·못 찾음 = null */
function stateIntent(db: Database.Database, project: string, base: PickedState): string | null {
  try {
    const cols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('user_intent')) return null;
    const r = (base.src?.startsWith('sessions:')
      ? db.prepare('SELECT user_intent FROM sessions WHERE id = ?').get(Number(base.src.slice(9)))
      : db.prepare('SELECT user_intent FROM sessions WHERE project = ? AND last_work = ? ORDER BY timestamp DESC, id DESC LIMIT 1').get(project, base.text)) as
      { user_intent: string | null } | undefined;
    return r?.user_intent ?? null;
  } catch {
    return null;
  }
}

/**
 * T261222-2cd2e0 (pbaudit #68 · 루트 표본 7/7 에 사람 Directive): ops-hub 실행기(core/runner.py)는 본체 cwd 자동 세션에
 *   PASSBATON_* 환경변수를 넘기지 않는다 — 대신 실행 전에 tasks.session_id 를 ops.db 에 적고 `--session-id`/`--resume` 로 같은 값을 준다.
 *   훅의 session_id 가 그 표에 있으면 그 작업 ID. 읽기 전용 · 못 찾거나 못 읽으면 null(사람 세션 · 기존 동작).
 *   ops.db 위치: OPS_DATA(실행기와 같은 변수 · 자식 프로세스가 물려받는다) 또는 cwd 와 그 위 폴더의 apps/ops-hub/data/ops.db.
 */
function opsTaskIdBySession(cwd: string, sessionId: string | null | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!sessionId || !/^[0-9a-f-]{36}$/i.test(sessionId)) return null;
  const files: string[] = [];
  const opsData = env.OPS_DATA?.trim();
  if (opsData) files.push(path.join(opsData, 'ops.db'));
  let dir = path.resolve(cwd);
  for (let i = 0; i < 4; i++) {
    files.push(path.join(dir, 'apps', 'ops-hub', 'data', 'ops.db'));
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    let ops: Database.Database | null = null;
    try {
      ops = new Database(f, { readonly: true, fileMustExist: true, timeout: 2000 });
      const row: unknown = ops.prepare('SELECT id FROM tasks WHERE session_id = ? LIMIT 1').get(sessionId);
      if (row && typeof row === 'object' && 'id' in row && typeof row.id === 'string' && row.id) return row.id;
    } catch { /* 표 없음·잠김 — 다음 후보 */ } finally {
      try { ops?.close(); } catch { /* ignore */ }
    }
  }
  return null;
}

/**
 * T261222-90a464 (#76 · 루트 cwd manager·pbaudit 에 다른 작업 State): 이번 세션의 **첫 요청**이 자동 작업 프롬프트(`# 역할: X`)면
 *   그 역할과 작업 ID(`작업 ID: T…`). 출처: 같은 세션 ID 의 가장 이른 sessions 행 요청 → 없으면 트랜스크립트의 첫 사람 메시지.
 *   역할 줄이 없으면 null(사람 대화 — 추정하지 않는다). 읽기 전용.
 */
type FirstAsk = { role: string; taskId: string | null };
function askSignals(text: string | null | undefined): FirstAsk | null {
  const role = rowRole(text);
  if (!text || !role) return null;
  const taskId = /작업\s*ID\s*:\s*(T\d{6}-[0-9a-f]{6})/i.exec(text)?.[1] ?? null;
  return { role, taskId };
}
function firstAskOfSession(db: Database.Database, project: string, sessionId: string | null | undefined, transcriptPath: string | undefined): FirstAsk | null {
  if (sessionId) {
    try {
      const r = db.prepare('SELECT user_intent FROM sessions WHERE project = ? AND session_id = ? AND user_intent IS NOT NULL ORDER BY timestamp ASC, id ASC LIMIT 1')
        .get(project, sessionId) as { user_intent: string | null } | undefined;
      const a = askSignals(r?.user_intent);
      if (a) return a;
    } catch { /* session_id·user_intent 칸 없는 옛 DB */ }
  }
  for (const e of readTailLines(transcriptPath)) {
    if (e.type !== 'user') continue;
    // T261222-ba9544: strip leading context wrappers (<system-reminder> with CLAUDE.md etc.) before reading the role line —
    //   the host can prepend them to the first prompt, and the anchored role regex then missed `# 역할: X` (any role, e.g. system).
    //   Meta/compaction lines, tool-result-only lines and harness notifications yield no text and are skipped.
    const turn = humanTurn(e);
    if (turn.uncertain) return null;
    if (!turn.text.trim()) continue;
    return askSignals(turn.text);
  }
  return null;
}

// 2.8 (PB170-100 N3): 카드 조각의 원천 식별 — 원천마다 경로@sha1(못 읽었으면 결과)
const cardIds = (c: ResumeCard) => c.items.map(i => `${i.path}@${i.sha ?? i.outcome}`).join(',');

function loadContext(dbPath: string, project: string, source?: string, projectPath?: string, sessionId?: string, transcriptPath?: string, hookCwd?: string,
  led: InjectLedger = new InjectLedger('session-start', '', null)): string | null {
  // 재개 카드는 DB 가 없어도 낸다 — 정본은 레포에 있다.
  // 2.7.3 (PB154-C): 출처가 loop 이고 프로젝트 설정이 loopCard: "minimal" 일 때만 최소 카드(그 판단은 카드 쪽이 한다)
  // T261222-b6f902: PASSBATON_ROLE 이 없어도 cwd 가 ops-hub 작업 사본(.ops-wt/<작업>)이면 loop — 아래 출처 판정은 모두 이 값을 쓴다
  const runOrigin = readRunOrigin(process.env, hookCwd || process.cwd());
  const card = projectPath ? buildResumeCard(projectPath, CARD_CHARS, { origin: runOrigin }) : null;
  if (!fs.existsSync(dbPath)) {
    return card ? `${led.add('header', `# ${project} - Session Resumed\n`)}\n${led.add('card', card.text, cardIds(card))}` : null;
  }

  // dbPath is "<workspaceRoot>/.claude/sessions.db" → strip two levels for feature-flag lookups.
  const workspaceRoot = path.dirname(path.dirname(dbPath));

  try {
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL'); // 다중 hook 프로세스 동시성 보장

    // 노이즈 메모리 자동 정리
    cleanupNoiseMemories(db);

    const lines: string[] = [led.add('header', `# ${project} - Session Resumed\n`)];
    let tokenBudget = MAX_CONTEXT_TOKENS;

    // [Priority 0] 재개 카드 — 레포 정본 발췌. 있으면 아래 DB 요약은 보조다.
    if (card) {
      lines.push(led.add('card', card.text, cardIds(card)), '');
      tokenBudget -= estimateTokens(card.text);
    }

    // L-74 (2026-11-24): State·Recent 를 읽을 프로젝트. 기본은 루트(기존 동작).
    //   이 세션이 하위 프로젝트로 라우팅돼 있고 `routing.record: "target"` 이면 Stop 은 그 턴들을 **대상 이름으로** 적는다
    //   (session-end · recordAttribution). 그런데 컴팩션·재개 카드는 루트 이름으로 읽어, 라우팅된 작업 대신 루트에 남은
    //   며칠 전 다른 작업이 「Last recorded state」 로 나왔다(실측 rebirth-life 11-24). 읽는 쪽도 같은 귀속 규칙을 쓴다
    //   (Astra reply-4: 「Recent뿐 아니라 State·검색·재개 카드에서 프로젝트 범위를 일관되게」). 새 세션(startup)은 선택이 없다.
    let readProject = project;
    // [Priority 0b] 2.7 (PB139-12): 이 세션이 루트에서 고른 하위 프로젝트 — 컴팩션·재개 뒤에도 선택을 잇는다.
    //   새 세션(startup)은 선택이 없다(세션별). 설정에서 사라진 선택은 내지 않는다.
    //   ★ 루트 판별은 UserPromptSubmit 과 같은 규칙(실제 cwd ↔ 루트 실제 경로 · reply-147 ①).
    if (sessionId && (source === 'compact' || source === 'resume') && isWorkspaceRootCwd(hookCwd, workspaceRoot)) {
      try {
        const row = db.prepare('SELECT session_id, project, command, target_rel, target_name FROM session_route WHERE session_id = ? AND project = ?')
          .get(sessionId, project) as { session_id: string; project: string; command: string; target_rel: string; target_name: string } | undefined;
        if (row) {
          const decl = readRoutingDeclaration(workspaceRoot);
          const t = decl.commands.size > 0 ? currentRoute(decl, row.command, row.target_rel) : null;
          if (!t) {
            // 골랐던 매핑이 사라졌다 — 한 번 알리고 지운다(UPS 와 같은 처리)
            db.prepare('DELETE FROM session_route WHERE session_id = ? AND project = ?').run(sessionId, project);
            lines.push(led.add('route-cleared', routeClearedBlock(row.command, row.target_name, project,
              decl.disabled ?? (decl.commands.size === 0 ? 'routing is no longer declared' : `${row.command} no longer maps to ${row.target_rel}`)), routeRowId(row)));
          } else {
            const block = routedBlock(row.command, t, project, releaseCommand(decl), CARD_CHARS, decl.record);
            const att = recordAttribution(db, decl, sessionId, project);
            if (att.routedFrom) readProject = att.project;
            const cost = estimateTokens(block.text);
            if (tokenBudget > cost) {
              lines.push(led.add('routed-card', block.text, [routeRowId(row), ...block.sources].join(',')));
              tokenBudget -= cost;
              db.prepare("UPDATE session_route SET card_hash = ?, updated_at = datetime('now') WHERE session_id = ? AND project = ?").run(block.hash, sessionId, project);
            } else {
              led.omit('routed-card', 'budget', routeRowId(row));
              // ⛔ 예산이 모자라 못 냈다 — 컴팩션으로 앞 카드는 사라졌으니 옛 해시로 다음 턴까지 억제하면 안 된다(reply-147 ⑤)
              db.prepare("UPDATE session_route SET card_hash = NULL, updated_at = datetime('now') WHERE session_id = ? AND project = ?").run(sessionId, project);
            }
          }
        }
      } catch { /* 표가 아직 없는 DB */ }
    }

    // [Priority 1a] 컴팩션 직후 — 같은 세션의 PreCompact 가 남긴 「마지막 사람 요청」.
    //   ⛔ 2.6.1: 요청은 결과가 아니다. 2.6.0 까지는 PreCompact 가 요청 줄로 current_state 를
    //   덮고 여기서 「Recovered」 라고 불렀다 — 하네스 알림이 그대로 「하던 일」 이 됐다.
    //   ★ 읽는 쪽 계약(reply-142 PB142-01): **이번 컴팩션의 행만** — PreCompact 가 적은 pre_uuid 뒤에
    //   대화가 이어졌으면 지난 컴팩션의 행이다(PreCompact 의 쓰기·지우기가 잠금으로 실패해 남은 것).
    //   판정할 근거(트랜스크립트·pre_uuid)가 없으면 내지 않는다. 시각·소비에 기대지 않으므로
    //   같은 컴팩션에서 다시 불려도 같은 복구가 나오고, 컴팩션이 오래 걸려도 버리지 않는다(PB142-02).
    if (source === 'compact' && sessionId) {
      try {
        const h = db.prepare('SELECT request, pending, active_file, pre_uuid FROM compact_handover WHERE session_id = ? AND project = ?')
          .get(sessionId, project) as { request: string | null; pending: number; active_file: string | null; pre_uuid: string | null } | undefined;
        const tail = readTailLines(transcriptPath);
        const current = !!h && matchCompaction(tail, h.pre_uuid) === 'current';
        let hid = `compact_handover:${sessionId}`;
        let rec: { request: string | null; pending: boolean; active_file: string | null } | null =
          h && current && (h.request || h.active_file) ? { request: h.request, pending: !!h.pending, active_file: h.active_file } : null;
        if (!rec) {
          const why = !h ? 'no-handover-row' : !current ? 'not-this-compaction' : 'empty-handover';
          // L-73 (블록 누락형): 미리 계산된 컴팩션은 PreCompact 가 경계보다 몇 분~한 시간 앞에 돈다 —
          //   행이 없거나 지난 것이면 지금 트랜스크립트의 마지막 경계 앞 구간으로 다시 만든다(utils/handover.ts).
          //   원장 ids 에 행이 빠진 사유를 남겨 둔다(transcript-boundary:<행 사유>)
          const t = handoverBeforeBoundary(tail, [hookCwd || process.cwd(), workspaceRoot]);
          if (t && (t.request || t.activeFile)) {
            rec = { request: t.request, pending: t.pending, active_file: t.activeFile };
            hid = `transcript-boundary:${why}:${sessionId}`;
          } else {
            led.omit('recovered', why, hid);
          }
        }
        if (rec) {
          const bits = ['♻️ **Recovered after compaction**'];
          if (rec.request) bits.push(`- Last human request (a request, not a result${rec.pending ? ' · no reply yet' : ''}): ${rec.request}`);
          // 2.8 (PB174-010 (d)): 사람 요청을 못 가렸으면 그렇다고 쓴다 — 빈자리를 남은 글(알림 등)로 채우지 않는다
          else bits.push('- Last human request: not identified (only system/harness lines before this compaction — ask, do not guess)');
          if (rec.active_file) bits.push(`- Active file: ${rec.active_file}`);
          const block = bits.join('\n');
          // 카드 다음 자리다. 카드가 예산을 다 먹었으면 넣지 않는다 — 예산을 넘기지 않는 것이 먼저
          const cost = estimateTokens(block);
          if (tokenBudget > cost) {
            lines.push(led.add('recovered', block, hid), '');
            tokenBudget -= cost;
          } else {
            led.omit('recovered', 'budget', hid);
          }
        }
      } catch { /* 테이블이 아직 없는 DB */ }
    }

    // [Priority 1] 현재 상태
    // 2.7.3 (reply-156 PB156-100): 대화 카드(현재 출처 ≠ loop)는 확인된 loop 기록을 State 로 쓰지 않는다 — selectState 참고.
    // L-76: 워크트리 cwd 면 같은 체크아웃의 기록을 먼저 · 본체 cwd(here=null)는 기존 그대로
    const here = checkoutId(hookCwd || process.cwd());
    const stateOrigin = runOrigin;
    // T261222-79e07a: 본체 cwd 자동 작업은 같은 세션 ID(같은 ops-hub 작업의 재개) 기록을 이 작업의 State 로
    // T261222-ceb3a1: loop 는 고른 기록이 다른 작업 사본·다른 자동 작업 것이면 꼬리표
    // T261222-83e2af: 작업 키(PASSBATON_TASK_KEY)가 있으면 같은 키 기록만 · 없으면 기존 그대로
    // T261222-7b332d: 작업 ID(PASSBATON_TASK)가 있으면 작업 키보다 앞선다 — State·Recent 는 같은 작업 ID 기록만(키 경로의 라벨·낡음 생략을 그대로 쓴다)
    // T261222-ea700c (L-74 재발 · pbaudit #68 10/10 V2): ops-hub 는 PASSBATON_TASK 를 안 넘기는 실행이 있다 — 그때 작업 사본 cwd
    //   (.ops-wt/<작업 ID>)의 헤드리스·task 실행은 기존 경로(active_context·다른 작업 행)로 떨어져 다른 작업 결론이 「📍 State」·
    //   Recent 에 꼬리표 없이 실렸다. 다른 작업 신호(키·범위·역할)가 없으면 cwd 의 작업 ID 로 같은 작업 기록만 싣는다(Directives 판별과
    //   같은 readOpsTaskId). 기록은 그대로 · 노출만.
    // T261222-80fe73 (f66f4f5b · 974cf8 세션이 b6a886 State 를 받음): 헤드리스·task 신호가 없어도 작업 사본 cwd 면 같은 작업 기록만 —
    //   `.ops-wt/<작업 ID>` 이름은 ops-hub 만 만든다. 명시 loop(PASSBATON_ROLE=loop)는 기존 경로 그대로(874043 라벨).
    // T261222-2f33bc (V2 FAIL 2/7 · e526fffc·a8405ba8): runOrigin 은 b6f902 로 .ops-wt cwd 만으로도 'loop' 라 이 조건이 늘 거짓이었다 —
    //   80fe73 의 뜻대로 **명시** loop(환경변수 · cwd 를 주지 않은 readRunOrigin)만 기존 경로로 둔다.
    const cwdTaskId = readRunOrigin(process.env) !== 'loop' && !readTaskKey() && !readScope() && !readTaskRole()
      ? readOpsTaskId({}, hookCwd || process.cwd()) : null;
    // T261222-be9249 (채점 #69 · 다른 작업 State 12/12): 본체 cwd 에서 환경변수 없이 도는 ops-hub 세션(ops.db 의 세션 ID 로만 판별 ·
    //   T261222-2cd2e0)은 Directives 만 빠지고 State·Recent 는 다른 작업 기록을 그대로 실었다 — 같은 작업 ID 로 한정한다.
    //   다른 작업 신호(키·범위·역할)가 있으면 그 경로가 정본. 못 찾으면 null(사람 세션 · 기존 동작). 아래 Directives 판별이 이 값을 다시 쓴다.
    const envOpsTaskId = readOpsTaskId(process.env, hookCwd || process.cwd());
    const sessionOpsTaskId = envOpsTaskId ? null : opsTaskIdBySession(hookCwd || process.cwd(), sessionId);
    const sessionStateTaskId = sessionOpsTaskId && !readTaskKey() && !readScope() && !readTaskRole() ? sessionOpsTaskId : null;
    const stateTaskId = readTaskId() ?? cwdTaskId ?? sessionStateTaskId;
    const stateKey = stateTaskId ?? readTaskKey();
    // T261222-a68c50: 작업 키가 없고 작업 역할(PASSBATON_TASK_ROLE)이 있으면 같은 역할 기록만 · 둘 다 없으면 기존 그대로
    // T261222-a9c15a: 작업 키가 없고 실행 범위(PASSBATON_SCOPE)가 있으면 같은 범위 기록만(역할보다 앞선다) · 없으면 기존 그대로
    const stateScope = stateKey ? null : readScope();
    const stateRoleEnv = stateKey || stateScope ? null : readTaskRole();
    // T261222-7f46eb: loop 는 다른 loop 실행의 결론을 State 글로 싣지 않는다(반복 고리 차단)
    // T261222-90a464 (#76 · 루트 cwd manager·pbaudit 에 다른 작업 State): 작업 신호(작업 ID·키·범위·역할 환경변수)가 없으면 이번 세션의
    //   첫 요청(`# 역할: X` · `작업 ID: T…`)으로 같은 작업 ID 행 → 같은 역할의 최신 행을 먼저 쓴다. 둘 다 없으면 기존 경로 그대로 고르고
    //   아래 anotherTaskNote 가 「다른 작업의 마지막 기록」 줄을 단다(autoSession). 기록은 그대로 · 노출만.
    const firstAsk = !stateKey && !stateScope && !stateRoleEnv ? firstAskOfSession(db, readProject, sessionId, transcriptPath) : null;
    let askPicked: PickedState | null = null;
    if (firstAsk?.taskId) {
      const p = selectStateForTaskId(db, readProject, firstAsk.taskId);
      if (p.src !== 'none') askPicked = p;
    }
    // T261222-e19f02 (L-74 재발 · 4/14): 같은 역할 행도 없으면 'none (other role)' — 환경변수 역할 경로(selectStateForTaskRole)와 같이
    //   다른 역할(manager·developer 등)의 결론을 State 로 싣지 않는다. 기록은 그대로 · 노출만.
    if (!askPicked && firstAsk) askPicked = selectStateForTaskRole(db, readProject, firstAsk.role);
    // 첫 요청 역할로 고른 경로(같은 역할 행 · 없으면 none)의 역할 — 라벨·Recent 한정에 쓴다
    const askRole = askPicked && !askPicked.keyed ? firstAsk?.role ?? null : null;
    // 라벨에 적는 역할 — 환경변수 역할 · 또는 첫 요청 역할로 고른 행
    const stateRoleLabel = stateRoleEnv ?? (askPicked?.sameRole ? firstAsk?.role ?? null : null);
    // T261222-8e80f6: 작업트리 cwd 면 어느 경로로 골랐든 같은 작업트리 기록을 먼저 · 없으면 라벨을 낮춘다(thisWorktreeFirst) · 작업트리 아님은 그대로
    const picked = thisWorktreeFirst(db, readProject, stateOrigin, here, askPicked ? askPicked
      : stateTaskId ? selectStateForTaskId(db, readProject, stateTaskId)
      : stateKey ? selectStateForTaskKey(db, readProject, stateKey)
      : stateScope ? selectStateForScope(db, readProject, stateScope)
      : stateRoleEnv ? selectStateForTaskRole(db, readProject, stateRoleEnv) : loopConclusionWithheld(db, readProject, stateOrigin, loopRunTagged(db, readProject, stateOrigin, here,
      selectStateForCheckout(db, readProject, stateOrigin, here, sessionId ?? null))));
    // T261222-22ad07: 실제로 카드에 실린 State 글 — Recent 에서 같은 글을 다시 적지 않게(아래 Recent 참고)
    let shownStateText: string | null = null;
    // T261222-fa8344: 실린 State 의 시각 · State 줄에 이미 「뒤에 기록이 더 있다」 경고가 붙었나 — Recent 첫 줄 아래 안내를 겹치지 않게
    let shownStateAt: string | null = null;
    let stateHasNewerNote = false;
    // T261222-d47e11: 작업 키·범위·역할 신호가 없어 거르지 못한 State·Recent 엔 그 기록의 요청 이름(intentLabel)을 붙인다 —
    //   이번 세션(같은 세션 ID)이 앞서 적은 요청과 같은 이름이면 붙이지 않는다. 기록은 그대로 · 노출만.
    const unscoped = !stateKey && !stateScope && !stateRoleEnv;
    let ownIntent: string | null = null;
    if (unscoped && sessionId) {
      try {
        const r = db.prepare('SELECT user_intent FROM sessions WHERE project = ? AND session_id = ? AND user_intent IS NOT NULL ORDER BY timestamp DESC, id DESC LIMIT 1')
          .get(readProject, sessionId) as { user_intent: string | null } | undefined;
        ownIntent = intentLabel(r?.user_intent);
      } catch { /* session_id·user_intent 칸 없는 옛 DB */ }
    }
    const otherIntent = (intent: string | null | undefined): string | null => {
      const label = unscoped ? intentLabel(intent) : null;
      return label && label !== ownIntent ? label : null;
    };
    if (picked) {
      // 카드가 있으면 State 는 「마지막으로 기록된 것」일 뿐이다 — 정본은 카드 쪽이다.
      // 컴팩션 직후라도 이 값은 마지막 Stop 이 적은 것이지 컴팩션이 만든 것이 아니다(2.6.1).
      // L-76 확장: 헤드리스(자동) 실행은 워크트리·본체 어디서든 이 값이 **다른 실행의 기록**이다 — 정본은 작업 프롬프트
      // ops-next (T261222-2d4fe2): PASSBATON_ROLE=task(서로 독립된 자동 작업)면 다른 작업의 기록이라고 가장 먼저 적는다
      // T261222-874043 (L-74 재발 · pbaudit #44 V2 2/8): loop 출처(PASSBATON_ROLE=loop · .ops-wt 작업 사본 cwd) 카드는 라벨이 「📍 **State**」 그대로라
      //   다른 자동 작업의 결론이 이 실행의 상태로 읽혔다(meta 꼬리표는 괄호 안 · 빠지는 경로도 있었다). 라벨 자체에 출처를 적는다 — 기록은 그대로 · 노출만.
      //   같은 작업 사본(.ops-wt/<이 작업 ID>)에서 적힌 행 = 이 작업의 앞선 실행 · 역할이 적힌 행·다른 작업 사본 행 = 다른 자동 작업 · 그 밖 = 다른 실행.
      let loopLabel: string | null = null;
      if (stateOrigin === 'loop' && picked.src !== 'none' && !picked.own && !picked.keyed && !picked.sameRole && !picked.scoped) {
        const inThisTaskCheckout = isTaskCheckout(here) && (picked.meta?.includes(` · this checkout (${checkoutLabel(here)})`) ?? false);
        if (inThisTaskCheckout) {
          loopLabel = '📍 **Earlier state in this task checkout** (written by an earlier run in this worktree — this task\'s prompt is the source of truth)';
        } else {
          let from: string | null | undefined;
          try { from = stateCheckout(db, readProject, picked); } catch { from = undefined; /* file_coverage 칸 없는 옛 DB */ }
          const byAutoTask = stateRole(db, readProject, picked) !== null || (isTaskCheckout(from) && from !== here);
          loopLabel = byAutoTask
            ? '📍 **Record from another automated task (not this one)** (written by a different automated run — not this run\'s state; this task\'s prompt is the source of truth)'
            : '📍 **Record from another run** (automated session — written by an earlier run, not this run\'s own last state; this run\'s task prompt is the source of truth)';
        }
      }
      // T261222-19329a (L-74 재발 · 표본 2/7): 신호 없는 본체 cwd 세션(pbaudit 등 · origin unknown · 헤드리스 아님)은 역할이 적힌 다른 자동 작업의
      //   결론이 meta 꼬리표만 단 채 「📍 **State**」 라벨로 실렸다. 그 기록이 자동 작업 프롬프트에서 왔으면 라벨에 「이전 작업 기록」 이라고 적는다 —
      //   기록 쪽 사실(역할이 적힌 요청)이라 사람 세션에서도 맞는 말이다. 역할 없는 기록(사람 세션)은 기존 라벨 그대로. 기록은 그대로 · 노출만.
      const otherTaskRole = stateOrigin === 'unknown' && !isHeadless() && !stateKey && !stateScope && !stateRoleEnv && picked.src !== 'none' && !picked.own && !picked.keyed
        ? stateRole(db, readProject, picked) : null;
      // T261222-2bc815 (L-74 재발 · 3/14): 같은 범위·같은 역할로 고른 State 라도 다른 작업 사본(.ops-wt/<다른 작업 ID>)에서 적혔으면
      //   다른 자동 작업의 기록이다 — 전엔 「Earlier state of scope/role」 라벨로 꼬리표 없이 실렸다. 라벨·meta 에 그렇게 적는다(기록은 그대로 · 노출만).
      //   본체·모름 출처는 다른 작업이라고 단정하지 않는다(기존 그대로).
      let otherTaskFrom: string | null = null;
      if ((picked.scoped || picked.sameRole) && picked.src !== 'none') {
        let from: string | null | undefined;
        try { from = stateCheckout(db, readProject, picked); } catch { from = undefined; /* file_coverage 칸 없는 옛 DB */ }
        if (isTaskCheckout(from) && from !== here) otherTaskFrom = from;
      }
      const otherTaskTag = otherTaskFrom ? `⚠ another automated task's record — written in ${checkoutLabel(otherTaskFrom)} (other task), not ${checkoutLabel(here)}; not this run's last state` : null;
      // T261222-e69621 (#64 V2 2/14 · 첫 답이 State 복창): 신호(키·범위·역할) 없는 대화·모름 출처 카드도 State 가 다른 작업 사본
      //   (.ops-wt/<다른 작업 ID>)에서 적혔으면 라벨이 「📍 **State**」 그대로였다(꼬리표는 괄호 안 meta 뿐). 라벨 자체에 작업 ID 를 적고
      //   「복창 금지」 한 줄을 단다. meta 꼬리표는 tagged 가 이미 단다(겹치지 않게 otherTaskTag 는 범위·역할 경로만). 기록은 그대로 · 노출만.
      let unscopedOtherTask: string | null = null;
      if (unscoped && picked.src !== 'none' && !picked.own && !picked.keyed) {
        let from: string | null | undefined;
        try { from = stateCheckout(db, readProject, picked); } catch { from = undefined; /* file_coverage 칸 없는 옛 DB */ }
        if (isTaskCheckout(from) && from !== here) unscopedOtherTask = from;
      }
      const baseLabel = picked.keyed ? '📍 **Earlier state of this task** (same task key — written by an earlier run of this task; this task\'s prompt is the source of truth)'
        : stateKey ? '📍 **State of this task**'
        : otherTaskFrom && picked.scoped ? `📍 **Record from another automated task (task ${otherTaskFrom} · same scope ${stateScope})** (written in another task checkout — not this run's state; this task's prompt is the source of truth)`
        // T261222-a9c15a: 같은 실행 범위 기록 — 다른 범위(다른 자동 작업)의 결론은 실리지 않는다
        : picked.scoped ? `📍 **Earlier state of scope ${stateScope}** (same run scope — written by an earlier run of this scope; this task's prompt is the source of truth)`
        : stateScope ? `📍 **State of scope ${stateScope}**`
        : otherTaskFrom && picked.sameRole ? `📍 **Record from another automated task (task ${otherTaskFrom} · same role ${stateRoleLabel})** (written in another task checkout — not this run's state; this task's prompt is the source of truth)`
        // T261222-a68c50: 같은 역할 기록 — 이 작업의 것이라고 단정하지 않는다
        : picked.sameRole ? `📍 **Earlier state of role ${stateRoleLabel}** (same role — may be another task of this role; this task's prompt is the source of truth)`
        : (stateRoleEnv ?? askRole) ? `📍 **State of role ${stateRoleEnv ?? askRole}**`
        : picked.own ? '📍 **Earlier state of this run** (same session ID — written before this resume; this task\'s prompt is the source of truth)'
        : stateOrigin === 'task' ? '📍 **Last state of another task (not this one)** (independent automated task — this task\'s prompt is the source of truth)'
        : loopLabel ? loopLabel
        : isHeadless() ? '📍 **Record from another run** (headless/automated session — not this run\'s state; this run\'s task prompt is the source of truth)'
        : otherTaskRole ? `📍 **Previous task record (another automated task · role ${otherTaskRole})** (not this session's last state — check the request before acting on it)`
        // T261222-e69621: 역할 줄 없는 기록이라도 다른 작업 사본에서 적혔으면 라벨에 그 작업 ID
        : unscopedOtherTask ? `📍 **Record from another automated task (task ${unscopedOtherTask})** (written in another task checkout, not ${checkoutLabel(here)} — not this session's last state; this session's request is the source of truth)`
        : card?.anyRead ? '📍 **Last recorded state** (DB · may be stale — the resume card above wins)'
        : source === 'compact' ? '📍 **Last recorded state** (DB · from the last Stop, not from this compaction)'
        : '📍 **State**';
      // T261222-8e80f6: 작업트리 cwd 인데 같은 작업트리 기록이 없다 — 라벨 바로 뒤에 낮춤 문구(기존 출처 라벨은 그대로 두고 덧붙인다)
      const stateLabel = picked.wtFallback
        ? `${baseLabel} — **이 작업트리 기록 없음 · 프로젝트 최근 기록(${picked.wtFallback})** (not written in ${checkoutLabel(here)} — not this worktree's last state)`
        : baseLabel;
      // 2.7.3 (PB165-200): 생성 출처를 맨 앞에 — 「assistant 가 그렇게 말했다」 가 검증 결과처럼 읽히지 않게
      // T261222-e786c1 (L-74 재발 · pbaudit V2): 증거 없는 턴은 State 를 덮지 않는다(session-end) — State 시각이 가장 새 적격 행보다
      //   이르면 meta 끝에 꼬리표. 아래 경고 줄들과 달리 늘 붙는다(경고 줄이 빠지거나 예산에 잘려도 같은 줄에서 보이게). 같거나 늦으면 없음
      // T261222-83e2af: 같은 키 State 는 다른 키 행이 더 새도 이 작업의 기록이 맞다 — 낡음 비교·「다른 작업」 경고를 하지 않는다
      // T261222-a68c50: 같은 역할 State 도 같다(더 새 행은 다른 역할의 기록)
      // T261222-d8e130: 키·범위·역할 State 도 **같은 그룹**의 더 새 행(그 그룹의 Recent 첫 줄)과는 견준다 — 전엔 「일한 행 먼저」 로 고른 뒤
      //   파일 변경 없는 같은 그룹 행이 더 새도 State 줄에 낡음 꼬리표가 없었다(아래 idleNote 만 · Recent 첫 줄 안내는 그 때문에 빠짐).
      const grouped = picked.keyed || picked.sameRole || picked.scoped;
      const latestAt = picked.src === 'none' || !picked.at ? null
        : grouped ? picked.groupNewestAt ?? null
        : newestRecentAt(db, readProject, stateOrigin, picked.text);
      const olderTag = latestAt && picked.at ? olderThanLatest(picked.at, latestAt) : null;
      // T261222-d47e11: 다른 요청(자동 작업 프롬프트)으로 적힌 State — 같은 줄에 그 요청 이름(⚠)을 적는다
      const recIntent = picked.src !== 'none' && !picked.own ? otherIntent(stateIntent(db, readProject, picked)) : null;
      const intentTag = recIntent ? `⚠ written for another request — intent: ${recIntent}` : null;
      // T261222-eeadc7: ⚠ 요청 꼬리표가 같은 이름을 적으면 selectState 의 meta 요청 이름(linked session request)은 겹치므로 뺀다
      const stateMeta = recIntent && picked.meta ? picked.meta.replace(` · linked session request: ${recIntent}`, '') : picked.meta;
      // T261222-095f26 (L-77 후보 · 표본 3df419ce): Recent 줄은 intent·파일 루트를 보이는데 State 줄 meta 엔 「origin unknown」 뿐이라
      //   다른 작업 사본(.ops-wt/<다른 작업 ID>)의 완료 문장이 이 세션의 상태로 읽혔다 — 고른 기록의 요청 첫 줄과, 그 기록이 이 cwd 와
      //   다른 작업트리에서 적혔으면 그 경로를 meta 에 적는다. 이미 같은 내용(요청 이름·작업트리 이름)이 있으면 겹치지 않게 뺀다.
      //   같은 세션(own)·같은 작업(keyed) 기록은 이 작업의 것이라 그대로. 기록은 그대로 · 노출만.
      let recordIntentTag: string | null = null;
      let recordWtTag: string | null = null;
      if (picked.src !== 'none' && !picked.own && !picked.keyed) {
        const shown = [stateMeta, otherTaskTag, intentTag].filter(Boolean).join(' · ');
        if (!intentTag && !shown.includes('linked session request:')) {
          const firstLine = stateIntent(db, readProject, picked)?.split(/\r?\n/).map(l => l.trim()).find(l => l !== '') ?? null;
          if (firstLine) recordIntentTag = `record intent: ${firstLine.length > 80 ? `${firstLine.slice(0, 80)}…` : firstLine}`;
        }
        let wt: string | undefined;
        try { wt = recordedWorktree(db, readProject, picked); } catch { wt = undefined; /* file_coverage 칸 없는 옛 DB */ }
        if (wt && wt !== here && !shown.includes(wt)) recordWtTag = `⚠ recorded in .ops-wt\\${wt}, not ${checkoutLabel(here)}`;
      }
      // T261222-f65633: 파일을 안 고친 뒤 세션은 State 를 덮지 않는다 — 24 시간 안쪽이라도 State 가 Recent 첫 줄보다 오래된 이유를 적는다
      // T261222-f85207 (pbaudit #74): 키·범위·역할 State 는 다른 그룹 행과 비교하지 않되, **같은 그룹**의 파일 변경 없는 뒤 행 수는 적는다
      //   (전엔 이 경로가 통째로 0 이라 읽기만 한 같은 범위 세션이 이어져도 오래된 State 가 경고 없이 「마지막 상태」 로 보였다)
      const newer = picked.src === 'none' ? { idle: 0, other: 0, newest: null }
        : picked.keyed || picked.sameRole || picked.scoped ? { idle: picked.newerIdle ?? 0, other: 0, newest: null }
        : newerSessionCounts(db, readProject, stateOrigin, picked.at);
      // T261222-32862e (pbaudit #87 루트 manager 12/14): 아래 경고 줄은 State 줄 밖이라 첫 답이 State 를 최신으로 옮겼다 —
      //   파일 변경 없는 뒤 세션 수를 State 줄 meta 에도 적는다(olderTag 앞 · 0 이면 없음). loop 카드는 기존 그대로. 기록은 그대로 · 노출만.
      //   olderTag 가 있을 때만 — 같은 글의 뒤 행(같은 Stop 의 중복)만 있으면 「더 새 기록」 이 아니다(newestRecentAt 과 같은 규칙).
      const idleTag = stateOrigin !== 'loop' && olderTag && newer.idle > 0
        ? `${newer.idle} newer session${newer.idle > 1 ? 's' : ''} without file changes did not update this State`
        : null;
      const tail = [readProject !== project ? `routed project ${readProject}` : null, picked.via, stateMeta, recordWtTag, otherTaskTag, idleTag, olderTag, intentTag, recordIntentTag].filter(Boolean).join(' · ');
      // L-74: 24 시간 넘게 낡았으면 글로 적는다 — 시각만 찍어 두면 읽는 쪽이 지금과 비교해야 한다
      const age = staleAge(picked.at, Date.now());
      const stale = age ? `\n⚠ **Stale** — this record is ${age}; it may be from an earlier, different block of work. Check the repo before acting on it.` : '';
      const idleNote = newer.idle > 0 ? `\n⚠ newer sessions without file changes: ${newer.idle} — they ran after this record and did not overwrite it; see Recent Sessions for what ran since.` : '';
      // T261222-e67f07 (L-74 재발): 파일 변경 없는 행으로 설명되지 않는 더 새 기록이 있으면 State 는 다른 작업의 것일 수 있다
      //   같은 체크아웃 행에서 고른 State(L-76)는 그 체크아웃의 기록이 맞으니 뺀다
      const fromThisCheckout = picked.meta?.includes(' · this checkout (') ?? false;
      const otherNote = newer.other > 0 && !fromThisCheckout ? `\n⚠ **May be another task's record** — ${newer.other} newer session record(s) (newest ${newer.newest ? newer.newest.slice(0, 16) : '?'} DB time) did not become this State; Recent Sessions is newer than this. Check the repo before acting on it.` : '';
      // T261222-68bb92 (L-74 24h 미만 재발): 위 두 줄이 다 빠져도 State 시각 < 가장 새 Recent 시각이면 한 줄 — 같은 시각이면 없음
      const newestRecent = !idleNote && !otherNote ? latestAt : null;
      const laterNote = newestRecent && picked.at && dbTimeKey(picked.at) < dbTimeKey(newestRecent)
        ? `\n⚠ **Newer sessions exist** — newest Recent record ${dbTimeKey(newestRecent).slice(0, 16)} (DB time) is later than this State; this State is from an earlier turn. See Recent Sessions for what ran since.`
        : '';
      // T261222-991bbe (묶음 B 7/7): loop 카드 State 는 직전 자동 실행의 결론이다 — manager 반복 실행의 첫 답이 이 글을 그대로 옮기는 고착이 있었다.
      //   라벨 아래 한 줄로 「직전 자동 실행 결론 · 다시 확인 필요」 를 적는다(📍/🚧 로 시작하지 않는 줄 · 기록은 그대로 · 노출만).
      // T261222-a9c15a: 같은 범위 loop 기록도 직전 자동 실행의 결론이다(7f46eb 반복 고리) — 같은 줄을 단다
      // T261222-e69621: 다른 작업 사본에서 적힌 State(신호 없는 카드)도 같은 줄 — 첫 답이 그 결론을 이 세션의 상태로 복창하지 않게
      // T261222-9497dd (L-74 재발 · 루트 cwd 자동 세션 7/14): manager·pbaudit 처럼 루트 cwd 에서 도는 자동 세션은 cwd 로 구별되지 않는다 —
      //   표지(헤드리스·출처·작업 신호 환경변수 = isAutomatedRun · 또는 SessionStart 입력의 session_id 가 ops.db 작업에 있음)가 있으면
      //   이 작업이 적은 기록(같은 세션 ID · 같은 작업 ID/키)이 아닌 State 에 「다른 작업의 마지막 기록」 줄을 단다.
      //   라벨이 이미 다른 작업이라고 적은 경로(task 출처 · 다른 작업 사본)는 겹치지 않게 뺀다. 표지가 없으면 기존 그대로. 기록은 그대로 · 노출만.
      // T261222-90a464: 첫 요청이 자동 작업 프롬프트(역할 줄)인 세션도 자동 세션이다
      const autoSession = isAutomatedRun(process.env, hookCwd || process.cwd()) || sessionOpsTaskId !== null || firstAsk !== null;
      const labelSaysOtherTask = stateOrigin === 'task' || Boolean(otherTaskFrom) || Boolean(unscopedOtherTask)
        || (loopLabel?.includes('another automated task') ?? false);
      // 같은 작업 사본(.ops-wt/<이 작업 ID>)에서 적힌 행 = 이 작업의 앞선 실행 — 「다른 작업」 이라고 쓰지 않는다
      const sameTaskCheckout = isTaskCheckout(here) && fromThisCheckout;
      // T261222-90a464: 첫 요청의 작업 ID·역할로 고른 State 는 라벨이 이미 출처(같은 작업 · 같은 역할)를 적는다 — 이 줄은 기존 경로로 떨어졌을 때만
      const anotherTaskNote = autoSession && !askPicked && picked.src !== 'none' && !picked.own && !picked.keyed && !labelSaysOtherTask && !sameTaskCheckout
        ? '\n⚠ **Last record of another task — not this task** — this automated session did not write it; this task\'s prompt is the source of truth.'
        : '';
      const recheckNote = loopLabel || (picked.scoped && stateOrigin === 'loop') || unscopedOtherTask || anotherTaskNote || picked.wtFallback
        ? '\n⚠ **Previous automated run\'s conclusion — re-check needed** — verify it against the repo and this run\'s request before relying on it; do not restate it as this run\'s answer.'
        : '';
      const stateBlock = `${stateLabel}: ${picked.text}${tail ? ` _(${tail})_` : ''}${anotherTaskNote}${recheckNote}${stale}${idleNote}${otherNote}${laterNote}` + (picked.blockers ? `\n🚧 **Blocker**: ${picked.blockers}` : '');
      const cost = estimateTokens(stateBlock);
      if (tokenBudget > cost) {
        lines.push(led.add('state', stateBlock, picked.src));
        lines.push('');
        tokenBudget -= cost;
        if (picked.src !== 'none') {
          shownStateText = picked.text.trim();
          shownStateAt = picked.at ?? null;
          stateHasNewerNote = Boolean(idleNote || otherNote || laterNote);
        }
      } else {
        led.omit('state', 'budget', picked.src);
      }
    }


/**
 * 한 세션 기록의 파일 증거를 렌더링한다.
 *
 * ★ 두 집합을 **합치지 않고 근거를 표시한다.** 겹침은 「같은 경로에 대한 관측이
 * 둘」이라는 뜻이지 「내가 고쳤다」가 아니다 — Edit/Write 호출 이후에 다른 쪽이
 * 덮어썼을 수도 있다. 차집합도 「도구를 안 거쳤다」를 정확히 뜻하지는 않는다:
 * 수집 실패·미지원 편집 도구·경로 불일치·턴 귀속 오류도 같은 차이를 만든다.
 *
 *   [E,M]  Edit/Write 관측 + 파일시스템 표본
 *   [M]    파일시스템 표본만  ← 이 기능이 존재하는 이유. 절대 잘라내지 않는다
 *   [E]    도구 관측만        ← 커밋·되돌림·삭제로 표본에 안 잡힌 것들
 *
 * ★ 아무것도 없을 때 「변경 없음」이라고 쓰지 않는다. 「검사한 범위에서 해당
 * 관측 없음」이다. 둘은 다른 말이다.
 */
function renderFileEvidence(row: {
  modified_files?: string | null;
  workspace_writes?: string | null;
  file_coverage?: string | null;
}, maxPaths: number, here?: string | null): string[] {
  const parse = <T>(raw: string | null | undefined, fallback: T): T => {
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
  };

  const edited = parse<string[]>(row.modified_files, []);
  const groups = parse<Array<{ root: string; written: string[]; committed?: string[] }>>(row.workspace_writes, []);
  const coverage = parse<{ workspace?: { boundary?: string; scope?: string; roots?: number; checked?: number; uncovered?: string[]; declared?: number; valid?: number; declStatus?: string; artifacts?: { problems?: string[] } } } | null>(row.file_coverage, null);

  const key = (p: string) => p.split(String.fromCharCode(92)).join('/').toLowerCase();
  const sampled = new Set<string>();
  for (const g of groups) {
    for (const p of g.written) sampled.add(key(p));
    for (const p of g.committed ?? []) sampled.add(key(p));
  }
  const editedKeys = new Set(edited.map(key));

  // (경로, 마커) — 루트별로 묶어 내되, 경로는 한 번만 낸다.
  const byRoot = new Map<string, Array<{ p: string; mark: string }>>();
  const push = (root: string, p: string, mark: string) => {
    const list = byRoot.get(root) ?? [];
    if (!list.some(e => key(e.p) === key(p))) list.push({ p, mark });
    byRoot.set(root, list);
  };

  for (const g of groups) {
    for (const p of [...g.written, ...(g.committed ?? [])]) {
      push(g.root, p, editedKeys.has(key(p)) ? 'E,M' : 'M');
    }
  }
  for (const p of edited) {
    if (sampled.has(key(p))) continue;
    const root = groups.find(g => key(p).startsWith(key(g.root) + '/'))?.root ?? '';
    push(root, p, 'E');
  }

  const ws = coverage?.workspace;
  const out: string[] = [];

  // 2.7 (PB139-11): 확인 범위 뒤에 **선언 수와 못 본 이유**를 붙인다 — 「0/0 roots」 만으로는
  //   「볼 곳이 없었다」 인지 「기준선이 없어 못 봤다」 인지 모른다.
  //   reply-147: 선언(declared)·유효(valid)·관측(checked/roots)을 가른다. 못 읽은 선언은 숫자 대신 상태로.
  const declText = (w: NonNullable<typeof ws>) =>
    w.declStatus ? `root declaration ${w.declStatus}`
      : w.declared === undefined ? ''
      : w.valid !== undefined ? `declared ${w.declared} (valid ${w.valid})` : `declared ${w.declared}`;
  const why = (w: NonNullable<typeof ws>) => [
    declText(w),
    w.uncovered?.length ? `skipped: ${w.uncovered.slice(0, 2).join('; ')}` : '',
  ].filter(Boolean).join(', ');

  // 2.7.3 (reply-165 PB165-300): 관측 0 인 **정상 완전 검사**만 짧게 — 범위(checked/roots)·경계·선언/유효 수는 그대로 남긴다.
  //   정상 = 루트가 있고 전부 봤고(checked = roots) · 턴 시작 경계 · 못 본 곳 없음 · 선언 오류·무효 선언 없음 · 산출물 스캔 문제 없음.
  //   ⛔ 부분 검사·미기록·선언 오류는 아래 긴 꼴 그대로 — 「0 obs」 가 「다 봤는데 없었다」 로만 읽히게 한다.
  const complete = (w: NonNullable<typeof ws>) => (w.roots ?? 0) > 0 && w.checked === w.roots && w.boundary === 'turn_start'
    && !w.uncovered?.length && !w.declStatus && (w.valid === undefined || w.valid === w.declared) && !w.artifacts?.problems?.length;

  if (byRoot.size === 0) {
    out.push(!ws ? '  files: not recorded'
      : complete(ws)
      ? `  files: 0 obs in checked scope · ${ws.checked}/${ws.roots} roots · boundary=${ws.boundary}${declText(ws) ? ` · ${declText(ws)}` : ''}`
      : `  files: no qualifying observations within checked scope (${ws.checked ?? 0}/${ws.roots ?? 0} roots, boundary=${ws.boundary ?? '?'}${why(ws) ? `, ${why(ws)}` : ''})`);
    return out;
  }

  // 커버리지를 **파일 바로 앞에** 둔다. 목록의 부재와 포함을 해석하는 근거다.
  if (ws) {
    const bits = [`boundary=${ws.boundary ?? '?'}`, `${ws.checked ?? 0}/${ws.roots ?? 0} roots`];
    if (why(ws)) bits.push(why(ws));
    out.push(`  coverage: ${bits.join(', ')} (${ws.scope ?? 'registered roots only'})`);
  }
  out.push('  files [E=edit/write, M=filesystem sample] — state and authorship unverified:');

  // ★ 잘라야 하면 항목을 통째로 버린다. 경로를 반토막 내지 않는다.
  //   그리고 M 만 있는 것을 먼저 낸다 — 그게 이 기능의 기여분이다.
  const order = { M: 0, 'E,M': 1, E: 2 } as Record<string, number>;
  const flat = [...byRoot.entries()].flatMap(([root, list]) =>
    list.map(e => ({ root, ...e }))
  ).sort((a, b) => (order[a.mark] ?? 3) - (order[b.mark] ?? 3));

  const shown = flat.slice(0, maxPaths);
  let currentRoot: string | null = null;
  let rootMarked = false;

  for (const e of shown) {
    if (e.root !== currentRoot) {
      currentRoot = e.root;
      // T261222-82718c: 다른 워크트리(작업 ID)의 루트면 루트 줄에 표시 — 남의 작업 경로가 이번 작업 파일처럼 읽혔다
      const rc = here === undefined || !e.root ? undefined : rootCheckout(e.root);
      const otherWt = typeof rc === 'string' && rc !== here ? ` (⚠ other worktree ${rc} — not this checkout's files)` : '';
      rootMarked = otherWt !== '';
      if (e.root) out.push(`  ${e.root}:${otherWt}`);
    }
    const rel = e.root && key(e.p).startsWith(key(e.root) + '/') ? e.p.slice(e.root.length + 1) : e.p;
    // T261222-cfedb2: 루트 줄이 안 걸려도(본체 루트 아래 · 루트 없음) 경로 자체가 다른 .ops-wt/<작업 ID> 면 그 줄에 표시
    const pc = here === undefined || rootMarked ? undefined : opsWtName(e.p);
    const otherPath = pc !== undefined && pc !== here ? ` (⚠ other checkout ${pc})` : '';
    out.push(`    ${rel} [${e.mark}]${otherPath}`);
  }

  if (flat.length > shown.length) {
    out.push(`    … ${flat.length - shown.length} more observed path(s) not listed`);
  }

  return out;
}

    // [Priority 2] 최근 3개 세션 (빈 세션 skip)
    // 새 컬럼이 없는 구스키마 DB 에서도 돌아야 한다.
    const sessionCols = new Set(
      (db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(c => c.name)
    );
    const hasEvidence = ['user_intent', 'workspace_writes', 'file_coverage', 'modified_files']
      .every(c => sessionCols.has(c));
    const extraCols = hasEvidence
      ? ', user_intent, modified_files, workspace_writes, file_coverage'
      : '';
    const hasSummarySource = sessionCols.has('summary_source');
    const hasSummaryBasis = sessionCols.has('summary_basis');

    // 2.7.3 (reply-154 PB154-B): 대화 카드에서는 **확인된 loop 행만** 뺀다 — 출처 필터를 먼저(WHERE) 걸고 LIMIT 3.
    //   ⛔ 먼저 3 개를 뽑고 빼면 최신 loop 행이 슬롯을 먹어 대화 칸이 빈다. 행은 지우지 않는다(노출만 바꾼다).
    //   현재 세션이 loop 면 기존 동작 그대로. unknown(옛 행 포함)은 남기되 표시한다 — 과거 랄프 잡음이 사라졌다고 하지 않는다.
    const thisOrigin = runOrigin;
    const hasOrigin = sessionCols.has('run_origin');
    const hideLoop = thisOrigin !== 'loop' && hasOrigin;
    const markUnknown = thisOrigin !== 'loop';
    // L-76: 워크트리 cwd 면 넉넉히 읽어 같은 체크아웃 행을 앞으로(시간 순 유지) · 다른 체크아웃 행엔 꼬리표. 본체 cwd 는 그대로 LIMIT 3.
    const byCheckout = here !== null && hasEvidence;
    // T261222-83e2af: 작업 키가 있으면 같은 키 행을 앞으로(시간 순 유지) · 다른 키·키 없는 행엔 [other task] 꼬리표 — State 와 같은 규칙
    const keyScoped = stateKey !== null && hasEvidence;
    // T261222-7b332d: 작업 ID 가 있으면 같은 작업 ID 행**만** 싣는다 — 다른 작업 행은 줄 대신 「다른 자동 작업 N건(표시 안 함)」 한 줄.
    //   작업 칸을 못 읽는 옛 DB(hasEvidence 아님)면 같은 작업으로 확인되는 행이 없다.
    // T261222-e19f02 (L-74 재발 · 4/14): 루트 cwd 자동 세션은 State 를 첫 요청(작업 ID → 역할)으로 고른다 — Recent 도 같은 신호로 한정한다
    //   (State 가 같은 작업 ID 행이면 같은 작업 ID 행만 · 같은 역할 경로면 같은 역할 행을 앞으로). 신호 없으면 기존 그대로.
    const recentTaskId = stateTaskId ?? (askPicked?.keyed ? firstAsk?.taskId ?? null : null);
    const recentRole = stateRoleEnv ?? askRole;
    const taskScoped = recentTaskId !== null;
    // T261222-a68c50: 키가 없고 작업 역할이 있으면 같은 역할 행을 앞으로(시간 순 유지) · 다른 역할·역할 없는 행엔 [other automated task] 꼬리표 — State 와 같은 규칙
    const roleScoped = !keyScoped && !taskScoped && recentRole !== null && hasEvidence;
    // T261222-a9c15a: 키가 없고 실행 범위가 있으면 같은 범위 행**만** 싣는다(다른 범위·범위 없는 행은 빼고 꼬리표도 없다) — State 와 같은 규칙.
    //   범위 칸을 못 읽는 옛 DB(hasEvidence 아님)면 같은 범위로 확인되는 행이 없으므로 Recent 가 비고 절째 빠진다.
    const scopeScoped = stateScope !== null;
    // T261222-22ad07: Recent 같은 글 접기는 자동 실행(헤드리스 · ops-hub 작업 사본 cwd)에서만 — 대화 카드의 Recent 줄 모양(2.7.3 계약)은 그대로.
    // T261222-ddcefe: 같은 조건에서 같은 뜻 연속 행을 접은 **뒤** 3 묶음을 고른다 — 그래서 넉넉히 읽는다.
    const foldSame = isHeadless() || isTaskCheckout(here);
    const recentRows = db.prepare(`
      SELECT id, last_work, next_tasks, issues, timestamp${extraCols}${hasOrigin ? ', run_origin' : ''}${hasSummarySource ? ', summary_source' : ''}${hasSummaryBasis ? ', summary_basis' : ''} FROM sessions
      WHERE project = ?
        ${hideLoop ? "AND COALESCE(run_origin, 'unknown') != 'loop'" : ''}
        AND last_work != 'Session ended'
        AND last_work != 'Session work completed'
        AND last_work != 'Session started'
        AND last_work != ''
        AND length(last_work) > 15
      ORDER BY timestamp DESC LIMIT ${byCheckout || keyScoped || taskScoped || roleScoped || scopeScoped || foldSame ? 50 : 3}
    `).all(readProject) as Array<{
      id: number; last_work: string; next_tasks: string; issues: string; timestamp: string;
      user_intent?: string | null; modified_files?: string | null;
      workspace_writes?: string | null; file_coverage?: string | null;
      run_origin?: string | null; summary_source?: string | null; summary_basis?: string | null;
    }>;
    const checkoutOrdered = byCheckout
      ? [...recentRows.filter(r => rowCheckoutWithRoots(r.file_coverage, r.workspace_writes) === here),
        ...recentRows.filter(r => rowCheckoutWithRoots(r.file_coverage, r.workspace_writes) !== here)]
      : recentRows;
    const sameKey = (r: { file_coverage?: string | null; workspace_writes?: string | null }) =>
      recentTaskId ? rowIsTask(r, recentTaskId) : rowTaskKey(r.file_coverage) === stateKey;
    const sameRoleRow = (r: { user_intent?: string | null }) => rowRole(r.user_intent) === recentRole;
    const otherTaskRows = taskScoped ? checkoutOrdered.filter(r => !sameKey(r)).length : 0;
    const groupOrdered = taskScoped ? checkoutOrdered.filter(sameKey)
      : keyScoped
      ? [...checkoutOrdered.filter(sameKey), ...checkoutOrdered.filter(r => !sameKey(r))]
      : scopeScoped ? checkoutOrdered.filter(r => rowScope(r.file_coverage) === stateScope)
      : roleScoped ? [...checkoutOrdered.filter(sameRoleRow), ...checkoutOrdered.filter(r => !sameRoleRow(r))]
      : checkoutOrdered;
    // T261222-8e80f6: 작업트리 cwd 면 키·역할로 다시 줄 세운 뒤에도 같은 작업트리 행을 맨 앞에(각 묶음 안 순서 유지) — State(thisWorktreeFirst)와 같은 규칙
    const inThisWorktree = (r: { file_coverage?: string | null; workspace_writes?: string | null }) => rowCheckoutWithRoots(r.file_coverage, r.workspace_writes) === here;
    const recentOrdered = byCheckout ? [...groupOrdered.filter(inThisWorktree), ...groupOrdered.filter(r => !inThisWorktree(r))] : groupOrdered;
    // T261222-ddcefe: 바로 앞 행과 같은 뜻(similarWork)인 행은 그 연속의 첫 행에 묶는다 — 첫 행만 줄로 내고 끝에 「… (×N)」.
    //   행은 그대로(노출만) · 연속된 것만(사이에 다른 결론이 끼면 따로 센다).
    // T261222-a042e1 (#65 manager 6/6): 같은 요청(user_intent 가 같고 비지 않음)·같은 날짜(DB 시각 앞 10 자)·정규화 앞 30 자가 같은 행은
    //   연속이 아니어도 그 첫(가장 새) 행에 묶어 「(같은 요약 N회)」 로 접는다 — 셋 중 하나라도 다르면 접지 않는다. 행은 그대로(노출만) · foldSame 일 때만.
    const repeatKey = (r: { last_work: string; timestamp: string; user_intent?: string | null }): string | null =>
      r.user_intent && r.timestamp ? `${r.user_intent}\u0000${dbTimeKey(r.timestamp).slice(0, 10)}\u0000${normWork(r.last_work).slice(0, 30)}` : null;
    const recentGroups: Array<{ head: (typeof recentOrdered)[number]; n: number; same: number; key: string | null }> = [];
    for (const r of recentOrdered) {
      const last = recentGroups[recentGroups.length - 1];
      const key = foldSame ? repeatKey(r) : null;
      const twin = key !== null ? recentGroups.find(g => g.key === key) : undefined;
      if (twin) twin.same++;
      else if (foldSame && last && similarWork(r.last_work, last.head.last_work)) last.n++;
      else if (recentGroups.length < 3) recentGroups.push({ head: r, n: 1, same: 1, key });
      else break;
    }
    const recentSessions = recentGroups.map(g => g.head);
    const runLen = recentGroups.map(g => g.n);
    const sameLen = recentGroups.map(g => g.same);

    // 2.7.3 (PB154-C): loop 최소 카드면 Recent Sessions 를 싣지 않는다(행은 그대로 · 노출만)
    if (recentSessions.length > 0 && tokenBudget > 100 && !card?.minimal) {
      // L-74: 라우팅된 프로젝트를 읽었으면 그렇다고 · 가장 최근 행이 24 시간 넘게 낡았으면 그렇다고 — 머리 바로 아래 들여쓴 한 줄.
      //   ⛔ 머리 줄 `## Recent Sessions` 자체는 바꾸지 않는다(그 줄로 절을 찾는 소비자·시험이 있다).
      const recentAge = staleAge(recentSessions[0].timestamp, Date.now());
      // ops-next (T261222-2d4fe2): task 출처면 머리 아래 같은 표시 — 이 목록은 다른 작업들의 기록이다
      // ops-next (T261222-225b9d): task 가 아닌 헤드리스(자동) 실행도 State 머리(「Record from another run」)와 같은 뜻을 여기 적는다 —
      //   표시가 State 에만 있으면 아래 목록 첫 줄이 이번 실행의 마지막 상태처럼 읽힌다. loop 는 기존 그대로(자기 기록을 이어 쓴다).
      // T261222-8e80f6: 작업트리 cwd 인데 실린 줄 중 같은 작업트리 행이 없으면 첫 줄은 다른 곳의 기록이다 — 머리 아래에 낮춰 적는다
      const firstCo = byCheckout ? rowCheckoutWithRoots(recentSessions[0].file_coverage, recentSessions[0].workspace_writes) : undefined;
      const noWorktreeRecord = byCheckout && !recentSessions.some(inThisWorktree)
        ? `이 작업트리 기록 없음 · 프로젝트 최근 기록(${fallbackWhere(firstCo)})` : null;
      const recentNotes = [noWorktreeRecord, taskScoped ? `same task (${recentTaskId}) only${otherTaskRows > 0 ? ` · 다른 자동 작업 ${otherTaskRows}건(표시 안 함)` : ''}`
        : keyScoped ? `same task key first; others tagged [other task]` : null,
        scopeScoped ? `same run scope (${stateScope}) only; records of other scopes are excluded` : null,
        roleScoped ? `same role (${recentRole}) first; others tagged [other automated task]` : null, thisOrigin === 'task' ? 'records of other tasks (not this one)'
        : thisOrigin !== 'loop' && isHeadless() ? 'records of other runs (headless/automated session — not this run)' : null,
        readProject !== project ? `routed project ${readProject}` : null, recentAge ? `⚠ newest record is ${recentAge}` : null].filter(Boolean);
      const sessionLines: string[] = ['## Recent Sessions', ...(recentNotes.length ? [`  _(${recentNotes.join(' · ')})_`] : [])];
      // T261222-22ad07 (pbaudit 12-22 · Recent 같은 뜻 줄 5/6): 위 State 와 글이 똑같은 행·앞 행과 글이 똑같은 행은
      //   앞 48 자만 남기고 「같은 글」 이라고 적어 접는다 — 날짜·꼬리표·출처·상세는 그대로(행은 그대로 · 노출만). 정확히 같은 글(앞뒤 공백 제외)만 접는다.
      //   자동 실행(헤드리스 · ops-hub 작업 사본 cwd)에서만(foldSame — 위 쿼리 앞에서 정함).
      // T261222-b2e31d (L-45 재발 · #61 표본 7/12): 똑같은 글뿐 아니라 거의 같은 글(similarWork — 위 연속 접기와 같은 판정)도
      //   위 State·앞 줄과 견줘 앞 48 자만 남기고 「similar to …」 라고 적는다. 연속이 아니어도(사이에 다른 결론이 껴도) 줄인다.
      //   줄·날짜·꼬리표·출처는 그대로 — 지우지 않고 줄이기만 한다(「같은 문구 ≠ 같은 의미」 · 행은 그대로 · 노출만).
      const seenWork: string[] = [];
      for (const [i, session] of recentSessions.entries()) {
        // P1-3 (2026-08-10): 60자는 문장 중간을 잘라 요약이 무의미했다(실측 최근30일 326/376 절단, AVG 121.9자).
        // 140자로 확대 — 예산 초과 시 이 블록은 통째로 skip되는 구조라 오버플로 위험 없음.
        const workKey = session.last_work.trim();
        const sameAs = !foldSame ? null
          : shownStateText !== null && workKey === shownStateText ? 'same text as State above'
          : seenWork.includes(workKey) ? 'same text as an earlier line'
          : shownStateText !== null && similarWork(workKey, shownStateText) ? 'similar to State above'
          : seenWork.some(w => similarWork(workKey, w)) ? 'similar to an earlier line' : null;
        // 접을 때도 앞 48 자는 남긴다 — 어느 기록인지 알아볼 수 있게
        const work = (sameAs ? `${workKey.length > 48 ? workKey.slice(0, 48) + '…' : workKey} (${sameAs})`
          : session.last_work.length > 140 ? session.last_work.slice(0, 140) + '...' : session.last_work)
          + (runLen[i] > 1 ? ` … (×${runLen[i]})` : '')
          + (sameLen[i] > 1 ? ` (같은 요약 ${sameLen[i]}회)` : '');
        seenWork.push(workKey);
        // L-76 후속: 본체 cwd 는 순서를 바꾸지 않고 워크트리에서 적힌 행에만 꼬리표(모름 출처는 그대로)
        // T261222-82718c: 체크아웃 칸이 없는 행은 파일 루트(.ops-wt/<작업 ID>)로 보충
        const rowCo = hasEvidence ? rowCheckoutWithRoots(session.file_coverage, session.workspace_writes) : undefined;
        // T261222-7b332d: 작업 ID 한정이면 실린 줄은 모두 이 작업 기록이다 — 이 작업 사본 행에 「other task」 꼬리표를 달지 않는다
        const otherCheckout = taskScoped ? false : byCheckout ? rowCo !== here : here === null && typeof rowCo === 'string';
        const role = hasEvidence ? rowRole(session.user_intent) : null;
        // T261222-d47e11: 역할은 아래 꼬리표가 이미 적는다 — 다른 요청이면 작업 ID·제목(읽히는 것만)을 덧붙인다
        const recIntent = hasEvidence ? otherIntent(session.user_intent) : null;
        const intentExtra = recIntent && role ? recIntent.slice(`role ${role}`.length).replace(/^ · /, '') : '';
        const tag = (markUnknown && session.run_origin !== 'loop' ? (session.run_origin === 'task' ? ' [origin task]' : ' [origin unknown]') : '')
          // T261222-03b10b: 다른 .ops-wt 작업 사본(작업 ID 이름)이면 다른 작업이라고 덧붙인다
          + (otherCheckout ? ` [other checkout: ${checkoutLabel(rowCo)}${isTaskCheckout(rowCo) ? ' · other task' : ''}]` : '')
          // T261222-e30ed3: 요청 첫 줄이 `역할: <role>` 인 행(자동 작업 프롬프트)은 역할을 적는다 — 같은 체크아웃이라도 다른 역할의 작업일 수 있다
          + (role ? ` [automated task · role ${role}]` : '')
          + (intentExtra ? ` [other request: ${intentExtra}]` : '')
          // T261222-83e2af: 작업 키가 다르거나 없는 행 — 이번 작업의 기록이 아니다
          + (keyScoped && !sameKey(session) ? ' [other task]' : '')
          // T261222-a68c50: 이번 작업 역할과 다른 역할·역할 없는 행 — 이번 작업의 마지막 기록이 아니다
          + (roleScoped && !sameRoleRow(session) ? ' [other automated task]' : '');
        // 2.7.3 (PB165-200): 그 행의 생성 출처 — 칸이 없는 옛 DB·NULL 은 via unknown
        // T261222-fa8344: 날짜만 적으면 같은 날 State(시각까지 적힘)가 더 새 기록처럼 읽혔다 — DB 시각 HH:MM 까지 적는다
        sessionLines.push(`- [${session.timestamp ? dbTimeKey(session.timestamp).slice(0, 16) : '?'}]${tag} ${work} _(${viaWithBasis(session.summary_source, session.summary_basis)})_`);
        // T261222-fa8344 (채점 #62 manager 9/10): 파일을 안 고친 세션은 State 를 덮지 않는다 — 위 State 가 이 첫 줄보다 이르면 한 줄 안내.
        //   State 줄에 이미 뒤 기록 경고가 붙었으면·같은 글이면·이번 작업 묶음(같은 키·같은 역할) 밖의 줄이면 적지 않는다. 기록은 그대로 · 노출만.
        // T261222-166f12 (pbaudit #73 묶음 B 5/6): 첫 줄 글이 State 와 같아도 시각이 더 늦으면 다른(더 나중) 실행이다 — 같은 글 제외를 뺐다.
        //   같은 시각(State 가 바로 그 행)이면 아래 `<` 비교로 여전히 없음.
        const otherGroupFirst = (keyScoped && !sameKey(session)) || (roleScoped && !sameRoleRow(session));
        if (i === 0 && shownStateAt && session.timestamp && !stateHasNewerNote && !otherGroupFirst
          && dbTimeKey(shownStateAt) < dbTimeKey(session.timestamp)) {
          sessionLines.push(`  ⚠ newer than State above (State recorded ${dbTimeKey(shownStateAt).slice(0, 16)} DB time) — later turns did not overwrite State; this line is the latest record.`);
        } else if (i === 0 && shownStateAt && session.timestamp && otherGroupFirst) {
          // T261222-5e8c59 (L-74 보조 · 표본 7/7 State 06:58 ↔ Recent 16:0x): 키·역할 그룹 밖의 첫 줄이면 위 안내가 빠져
          //   몇 시간 낡은 State 가 표시 없이 남았다 — 1 시간 넘게 이르면 차이만 한 줄로 적는다(그룹 판정·기록은 그대로 · 노출만)
          const gapMs = Date.parse(`${dbTimeKey(session.timestamp).replace(' ', 'T')}Z`) - Date.parse(`${dbTimeKey(shownStateAt).replace(' ', 'T')}Z`);
          if (Number.isFinite(gapMs) && gapMs > 3600000) {
            sessionLines.push(`  ⚠ State above is ${Math.floor(gapMs / 3600000)}h older than this line (State recorded ${dbTimeKey(shownStateAt).slice(0, 16)} DB time) — this line is outside State's task group and did not replace it; check which record matches this request.`);
          }
        }

        // ★ 상세(요청 → 한 일 → 커버리지 → 파일)는 **가장 최근 한 건에만** 붙인다.
        //   셋 다 붙이면 예산을 파일 목록이 다 먹고 정작 지시사항이 잘린다.
        //   순서는 「무엇을 하려 했나 → 무엇을 했나 → 어디까지 봤나 → 어떤 파일」이다.
        if (i === 0 && hasEvidence) {
          if (session.user_intent) {
            // T261222-4faa38: auto-task prompts all start with `# 역할: <role>`, so the first 120 chars
            // made every row read "역할: manager". Prefer the `제목:` line (plus task ID) when present.
            const intent = recentIntentText(session.user_intent)
              ?? (session.user_intent.length > 120
                ? session.user_intent.slice(0, 120) + '...' : session.user_intent);
            sessionLines.push(`  intent: ${intent}`);
          }
          sessionLines.push(...renderFileEvidence(session, 12, here));
        }

        if (session.issues) {
          try {
            const meta = JSON.parse(session.issues);
            if (meta.commits?.length > 0) {
              sessionLines.push(`  commits: ${meta.commits.slice(0, 2).join('; ').slice(0, 80)}`);
            }
          } catch { /* skip */ }
        }
      }
      const cost = estimateTokens(sessionLines.join('\n'));
      const sids = `sessions:${recentSessions.map(s => s.id).join(',')}`;
      if (tokenBudget > cost) {
        lines.push(led.add('recent-sessions', sessionLines.join('\n'), sids), '');
        tokenBudget -= cost;
      } else {
        led.omit('recent-sessions', 'budget', sids);
      }
    } else if (taskScoped && otherTaskRows > 0 && tokenBudget > 100 && !card?.minimal) {
      // T261222-7b332d: 이 작업 기록이 없고 다른 작업 기록만 있으면 줄 대신 한 줄 — 다른 작업의 결론을 싣지 않는다
      const block = `## Recent Sessions\n  _(same task (${stateTaskId}) only · 다른 자동 작업 ${otherTaskRows}건(표시 안 함))_`;
      lines.push(led.add('recent-sessions', block, 'none'), '');
      tokenBudget -= estimateTokens(block);
    }

    // [Priority 3] 사용자 지시사항 (가장 중요 - 예산 부족해도 high priority는 포함)
    // T261222-062093: 헤드리스(자동) 실행에는 넣지 않는다 — 사람 대화에서 저장된 🔴 지시(외부 배포 등)가
    // 자동 작업에 「지금 지시」 로 주입됐다. 그런 실행의 정본은 작업 프롬프트다.
    // T261222-dc1b2a: PASSBATON_ROLE=task(독립 자동 작업)도 같다 — 실행기가 sdk-* 진입점·PASSBATON_HEADLESS 를 안 넘겨도 빠지게.
    // T261222-2812e2 (pbaudit #31 V4 12/12 FAIL): ROLE=loop · cwd 가 ops-hub 작업 사본(.ops-wt/<작업 ID>)이어도 같다 —
    //   헤드리스·task 신호 없이 도는 자동 작업에 이미 끝난 사람 세션 🔴 지시가 실렸다. 사람 세션(신호 없음 · 본체·사람 워크트리)은 그대로.
    // T261222-aaa496 (원인 B): 실행기가 작업 신호(PASSBATON_TASK_KEY · PASSBATON_SCOPE · PASSBATON_TASK_ROLE)만 넘기고
    //   헤드리스·ROLE·작업 사본 신호가 없는 자동 작업 세션(본체 cwd)에도 오래된 사람 지시가 실렸다 — 그 신호도 자동 작업으로 본다.
    //   사람이 이 변수를 넣는 경우는 없다(실행기 전용 계약 · run-origin.ts). 신호 없는 사람 세션은 그대로.
    // T261222-aa1c1e (pbaudit #66): ops-hub 작업 세션 판별을 한 경로로 — 작업 ID 환경변수(PASSBATON_TASK · 본체 cwd)와
    //   작업 사본 cwd(.ops-wt/<작업 ID>)를 readOpsTaskId 하나로 본다. 아래 Key Memories 생략도 같은 값을 쓴다.
    // T261222-2cd2e0 (pbaudit #68 · 루트 표본 7/7): 실행기는 본체 cwd 세션에 그 환경변수를 넘기지 않는다 — ops.db 의 세션 ID 로도 본다.
    const envTaskId = envOpsTaskId;
    const sessionTaskId = sessionOpsTaskId;
    const opsTaskId = envTaskId ?? sessionTaskId;
    const directiveSkip = isHeadless() ? 'headless-run'
      : runOrigin === 'task' ? 'task-run'
      : runOrigin === 'loop' ? 'loop-run'
      : sessionTaskId ? 'ops-session'
      : opsTaskId || isTaskCheckout(here) ? 'task-checkout'
      : stateKey || stateScope || stateRoleEnv ? 'task-signal'
      // T261222-9dcbc9: 루트 cwd 에서 신호 없이 도는 자동 작업(manager·pbaudit)도 첫 요청이 `# 역할: X` 면 자동 작업이다 —
      //   State 는 firstAsk 로 골랐는데 Directives·Key Memories(·Hot files)는 사람 세션처럼 실렸다. 같은 firstAsk 를 쓴다.
      : firstAsk ? 'first-ask-role'
      : null;
    if (directiveSkip) {
      led.omit('directives', directiveSkip);
    } else try {
      const nowMs = Date.now();
      const candidates = (db.prepare(`
        SELECT directive, priority, context, created_at FROM user_directives
        WHERE project = ?
        ORDER BY CASE priority WHEN 'high' THEN 3 WHEN 'normal' THEN 2 WHEN 'low' THEN 1 ELSE 0 END DESC,
                 created_at DESC
        LIMIT 200
      `).all(project) as Array<{ directive: string; priority: string; context: string | null; created_at: string | null }>)
        // 저장 뒤에 규칙이 강화됐을 수 있다 — 이미 DB 에 있는 행도 지금 규칙(출처 + 문장)으로 다시 본다.
        // 앞쪽 행이 전부 무효여도 뒤의 유효 지시가 밀려나지 않게 넉넉히 읽고 거른 뒤 자른다.
        .map(d => ({ ...d, directive: revalidateDirective(d.directive, d.context) ?? '' }))
        .filter((d, i, all) => d.directive && all.findIndex(x => x.directive === d.directive) === i)
        // T261222-b4f4c6 (pbaudit #25): 24 시간 넘게 다시 말하지 않은 high 는 강등한다 — 🔴 를 떼고, 예산 부족 때 강제로 넣지 않고,
        //   새 지시들 뒤로 보낸다(안정 정렬 · 같은 무리 안 순서는 SQL 그대로). 끝난 한 번짜리 「…배포」 가 5/6 카드에 🔴 로 남았다.
        // T261222-a70939: 기록일 없음·모양 다름도 낡음과 같이 다룬다(🔴 떼기 · 「record date unknown」) — directiveAge.
        .map(d => ({ ...d, age: directiveAge(d.created_at, nowMs) }))
        // T261222-bcd391: 24 시간 안이라도 그 턴이 완료를 보고한 high 는 「완료 추정」 으로 강등(🔴 떼기 · 예산 강제 포함 안 함 · 뒤로).
        //   출처 조회는 강등 후보(high)만 한다 — 그 밖 행은 아래 recorded() 가 지금처럼 조회.
        // T261222-03e8f2 (루트 표본 4/6 에 끝난 지시가 남음): 완료 추정은 강등이 아니라 카드에서 뺀다(원장에 likely-done 으로 남김).
        //   낡은(24 시간 넘은) high 도 같이 본다 — 끝난 한 번짜리 「…배포」 는 대개 낡은 쪽이었다. 자르기(5) 전에 빼서 자리를 먹지 않게.
        .map(d => {
          const src = d.priority === 'high' ? directiveSource(db, sessionCols, project, d.directive, d.created_at) : undefined;
          return { ...d, src, done: src !== undefined && directiveLooksDone(d.directive, src) };
        });
      const likelyDone = candidates.filter(d => d.done).length;
      if (likelyDone > 0) led.omit('directives', 'likely-done', `n:${likelyDone}`);
      const directives = candidates
        .filter(d => !d.done)
        .sort((a, b) => Number(!!a.age) - Number(!!b.age))
        .slice(0, 5);

      if (directives.length > 0) {
        // L-77: 날짜 없는 옛 지시가 자동·신규 세션에서 「지금 지시」 로 읽혔다 — DB 기록일(마지막으로 다시 말한 날)을 붙인다.
        // T261222-2ad9ca: 날짜만으로는 끝난 한 번짜리 요청(「…배포해줘」)이 🔴 상시 지시처럼 읽혔다 — 24 시간 넘게 낡았으면 글로 적는다.
        //   날짜 꼬리 모양은 그대로 두고 뒤에 덧붙인다. 「끝났다」 고 단정하지 않는다(db-age 계약).
        // T261222-18c8b0: 날짜만으로는 다른 작업(다른 세션·워크트리)에서 저장된 🔴 지시를 구별할 수 없었다 — 시:분과 출처 세션을 붙인다.
        //   출처는 그 턴 요청 글이 맞는 행만(directiveSource) · 못 찾으면 「unknown」 이라고 적는다.
        const recorded = (d: { directive: string; priority: string; created_at: string | null; age: string | null; src: DirectiveSource | null | undefined; done: boolean }) => {
          const age = d.age;
          const s = d.src !== undefined ? d.src : directiveSource(db, sessionCols, project, d.directive, d.created_at);
          const from = !s ? 'source session unknown'
            : `from session ${s.sessionId.slice(0, 8)}`
              + (s.origin === 'task' || s.origin === 'loop' ? ` [origin ${s.origin}]` : '')
              + (s.checkout !== undefined && s.checkout !== here ? ` [other checkout: ${checkoutLabel(s.checkout)}]` : '');
          // T261222-3a76bc (pbaudit #90 V4): 24 시간 안 지시에도 경과를 적는다 — 낡은 지시는 아래 ⚠ 가 나이를 적는다
          const ago = age ? null : freshAgo(d.created_at, nowMs);
          return ` _(recorded ${d.created_at?.slice(0, 16) || '?'} (DB time)${ago ? ` · ${ago}` : ''} · ${from})_`
            + (age ? ` ⚠ **${age}** — may be a finished one-off request; confirm it still applies before acting` : '')
            + (age && d.priority === 'high' ? ' · demoted from high (stale)' : '');
        };
        const directiveLines = ['## Directives'];
        for (const d of directives) {
          const icon = d.priority === 'high' && !d.age && !d.done ? '🔴' : '📎';
          directiveLines.push(`- ${icon} ${d.directive}${recorded(d)}`);
        }
        const cost = estimateTokens(directiveLines.join('\n'));
        // 지시사항은 예산 초과해도 high priority는 포함(낡음·완료 추정은 빼고)
        const highOnly = directives.filter(d => d.priority === 'high' && !d.age && !d.done);
        if (tokenBudget > cost) {
          lines.push(led.add('directives', directiveLines.join('\n'), `n:${directives.length}`), '');
          tokenBudget -= cost;
        } else if (highOnly.length > 0) {
          const criticalLines = ['## Directives'];
          for (const d of highOnly) criticalLines.push(`- 🔴 ${d.directive}${recorded(d)}`);
          lines.push(led.add('directives', criticalLines.join('\n'), `n:${highOnly.length}`), '');
          led.omit('directives', 'budget-normal-priority', `n:${directives.length - highOnly.length}`);
          tokenBudget -= estimateTokens(criticalLines.join('\n'));
        } else {
          led.omit('directives', 'budget', `n:${directives.length}`);
        }
      }
    } catch { /* table may not exist yet */ }

    // [Priority 4] 미완료 태스크
    if (tokenBudget > 50) {
      try {
        const tasks = db.prepare(`
          SELECT title, priority, status FROM tasks
          WHERE project = ? AND status IN ('pending', 'in_progress')
          ORDER BY priority DESC LIMIT 5
        `).all(project) as Array<{ title: string; priority: number; status: string }>;

        if (tasks.length > 0) {
          const taskLines = ['## Pending Tasks'];
          for (const t of tasks) {
            const icon = t.status === 'in_progress' ? '🔄' : '⏳';
            taskLines.push(`- ${icon} [P${t.priority}] ${t.title}`);
          }
          const cost = estimateTokens(taskLines.join('\n'));
          if (tokenBudget > cost) {
            lines.push(led.add('tasks', taskLines.join('\n'), `n:${tasks.length}`), '');
            tokenBudget -= cost;
          } else {
            led.omit('tasks', 'budget', `n:${tasks.length}`);
          }
        }
      } catch { /* table may not exist */ }
    }

    // [Priority 5] 중요 메모리 (temporal decay 적용, 예산 내에서)
    // P0 (2026-05-22): reference/observation 타입 + global(project=NULL) 메모리 포함
    //   사용자 pain: "서버 주소 기억할 때도 있고 못할 때도 있다"
    //   원인: SessionStart가 reference 타입 미포함 + project filter가 NULL 거름
    // T261222-aa1c1e (pbaudit #66 · 12/14): ops-hub 작업 세션(작업 ID 환경변수 · 작업 사본 cwd)에는 싣지 않는다 —
    //   사람 세션에서 쌓인 다른 작업의 기억이 작업 카드에 실렸다. 정본은 작업 프롬프트. 신호 없는 사람 세션은 그대로.
    // T261222-b6a886 (본체 표본 10/10 · 다른 프로젝트 기억 5 줄): 작업 ID 가 없어도 Directives 와 같은 자동 작업 신호
    //   (헤드리스 · ROLE=task/loop · 작업 사본 · 작업 신호)면 싣지 않는다. 신호 없는 사람 세션은 그대로.
    if (opsTaskId) {
      led.omit('memories', 'task-checkout', opsTaskId);
    } else if (directiveSkip) {
      led.omit('memories', directiveSkip);
    } else if (tokenBudget > 80) try {
      const memories = db.prepare(`
        SELECT content, memory_type, importance, created_at, access_count FROM memories
        -- 2.6.0: 전역(project NULL) 기억은 reference·preference 만. 실 DB 의 전역 10 개는
        --   「TypeScript 는 …」 「Redis 는 …」 같은 일반 상식(시험 시드)이었고 모든 프로젝트의
        --   Key Memories 5 칸을 다 차지했다. 서버 주소 같은 인프라 정보(reference)는 그대로 온다.
        WHERE (project = ? OR (project IS NULL AND memory_type IN ('reference', 'preference')))
          AND memory_type IN ('decision', 'learning', 'error', 'preference', 'reference', 'observation')
          AND importance >= 3
          AND (tags NOT LIKE '%auto-tracked%' OR tags IS NULL)
          AND (tags NOT LIKE '%auto-compact%' OR tags IS NULL)
          -- 2.6.0: 정규식 후보(unverified)와 그 이전 판의 자동 추출 「결정」 은 주입하지 않는다
          AND COALESCE(tags, '') NOT LIKE '%unverified%'
          -- ⚠ tags 가 NULL 이면 NOT(TRUE AND NULL) = NULL 이라 사람이 넣은 decision 이 빠졌다 — COALESCE 필수
          -- 격리됐다가 사람이 되살린 것(quarantined-2.6 은 남고 unverified 는 뗀 것)은 주입한다
          AND NOT (memory_type = 'decision' AND COALESCE(tags, '') LIKE '%auto-extracted%'
                   AND COALESCE(tags, '') NOT LIKE '%quarantined-2.6%')
        ORDER BY importance DESC, accessed_at DESC LIMIT 30
      `).all(project) as Array<{ content: string; memory_type: string; importance: number; created_at: string; access_count: number }>;

      if (memories.length > 0) {
        // Decay 적용 후 top 5 선택 (reference는 decay 거의 0 — 인프라 정보는 영구)
        const DECAY_RATES: Record<string, number> = {
          decision: 0.001, learning: 0.003, error: 0.01, preference: 0.002,
          reference: 0.0001, observation: 0.005
        };
        const scored = memories.map(m => {
          const ageDays = (Date.now() - new Date(m.created_at).getTime()) / (1000 * 60 * 60 * 24);
          const decayRate = DECAY_RATES[m.memory_type] ?? 0.005;
          const score = m.importance * Math.exp(-decayRate * ageDays) * Math.log2(m.access_count + 2);
          return { ...m, score };
        }).sort((a, b) => b.score - a.score).slice(0, 5);

        const typeIcons: Record<string, string> = {
          decision: '🎯', learning: '📚', error: '⚠️', preference: '💡',
          reference: '🔧', observation: '👁'
        };
        const memoryLines = ['## Key Memories'];
        for (const m of scored) {
          const icon = typeIcons[m.memory_type] || '💭';
          const content = m.content.length > 80 ? m.content.slice(0, 80) + '...' : m.content;
          memoryLines.push(`- ${icon} ${content}`);
        }
        const cost = estimateTokens(memoryLines.join('\n'));
        if (tokenBudget > cost) {
          lines.push(led.add('memories', memoryLines.join('\n'), `n:${memoryLines.length - 1}`), '');
          tokenBudget -= cost;
        } else {
          led.omit('memories', 'budget');
        }
      }
    } catch { /* ignore */ }

    // [Priority 5.5] Verification ledger — warn if a recent session ended with a red build
    // or left issues open. Continuity of BUILD STATE, not just memory. (verificationLedger)
    try {
      if (isEnabled('verificationLedger', workspaceRoot) && tokenBudget > 15) {
        // T261222-d3b28b: also read the row's task identity (optional columns) so the warning names its source task
        const lcols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(c => c.name));
        const extra = ['user_intent', 'file_coverage', 'workspace_writes'].filter(c => lcols.has(c));
        const recent = db.prepare(
          `SELECT verification_result, issues, timestamp AS ts${extra.map(c => `, ${c}`).join('')}
           FROM sessions WHERE project = ?
           ORDER BY timestamp DESC LIMIT 3`
        ).all(project) as Array<{ verification_result: string | null; issues: string | null; ts: string | null; user_intent?: string | null; file_coverage?: string | null; workspace_writes?: string | null }>;
        const redRe = /fail|error|❌|red|broken/i;
        const bad = recent.find(r =>
          (r.verification_result && redRe.test(r.verification_result)) ||
          (r.issues && r.issues.trim() !== '' && r.issues.trim() !== '[]')
        );
        if (bad) {
          const why = bad.verification_result && redRe.test(bad.verification_result)
            ? 'a failing build'
            : 'issues left open';
          // 2.7.3 (reply-156 PB156-100): 출처로 거르지 않는다 — 세션 출처와 검증 결과의 유효성은 별개다.
          //   카드에 「프로젝트 공용 검증 기록」 임을 밝힌다(대상·시점·결과는 그대로).
          // T261222-86bda5: 시각은 카드의 다른 줄(State·Recent·Directives)과 같은 DB 시각 — 전에는 현지 시각이라 한 카드에 두 기준이 섞였다
          const at = bad.ts ? `${dbTimeKey(bad.ts).slice(0, 16)} (DB time)` : '? (DB time)';
          const src = ledgerSource(bad);
          const warn = `\n⚠️ **Heads up** (project-wide verification record — sessions of every origin, loop runs included): a recent session recorded ${at}${src ? ` (from ${src})` : ''} ended with ${why}. Check before building on top.`;
          lines.push(led.add('verification-ledger', warn, `sessions@${bad.ts ?? '?'}`));
          tokenBudget -= estimateTokens(warn);
        }
      }
    } catch { /* sessions table shape may vary */ }

    // [Priority 5.6] Hot-path pre-warm — surface the files you most often touch in THIS
    // project, ranked by real access_count. hot_paths is written on every tool use but was
    // never read back until now. (hotPathPrewarm)
    // T261222-b6a886: 자동 작업 세션(Directives 와 같은 판별)에는 싣지 않는다 — hot_paths 는 프로젝트 전체 누적이라
    //   다른 앱·다른 작업의 파일(page.tsx · index.html 등)이 작업 카드에 실렸다. 사람 세션은 그대로.
    if (directiveSkip) {
      led.omit('hot-files', directiveSkip);
    } else try {
      if (isEnabled('hotPathPrewarm', workspaceRoot) && tokenBudget > 20) {
        // T261222-427008: read more rows, merge worktree copies of the same file (sum counts), then keep 5
        const hot = mergeHotPaths(db.prepare(
          `SELECT file_path, access_count FROM hot_paths
           WHERE project = ? ORDER BY access_count DESC LIMIT 50`
        ).all(project) as Array<{ file_path: string; access_count: number }>).slice(0, 5);
        if (hot.length > 0) {
          // Windows 경로(역슬래시)도 파일명만 — 전에는 전체 절대 경로가 그대로 나갔다.
          // 이름이 겹치면(index.html 여러 개 등) 상위 폴더를 겹치지 않을 때까지 붙인다.
          const labels = hotFileLabels(hot.map(h => h.file_path));
          const files = hot.map((h, i) => `${labels[i]} (${h.access_count}×)`).join(', ');
          const hotLine = `\n**Hot files** (you edit these most here): ${files}`;
          lines.push(led.add('hot-files', hotLine, `hot_paths:${hot.length}`));
          tokenBudget -= estimateTokens(hotLine);
        }
      }
    } catch { /* hot_paths table may not exist */ }

    // [Priority 6] 솔루션 통계 (1줄, 저비용)
    // 2.7.3 (reply-165 PB165-300): 재개 카드가 **실제로 전달된**(발췌가 하나라도 실린) 비-loop 출력에서는 통계 줄을 뺀다 —
    //   일에 쓰는 정보가 아니다. loop·카드 없음·못 읽은 카드는 기존대로.
    // 2.8 (reply-170 PB170-030 · C6): 오류 때 자동 주입은 제거됐다 — 「auto-injected on error」 라고 약속하지 않는다.
    if (!(card?.anyRead && thisOrigin !== 'loop')) try {
      const solCount = (db.prepare(
        'SELECT COUNT(*) as cnt FROM solutions WHERE project = ?'
      ).get(project) as { cnt: number })?.cnt || 0;
      if (solCount > 0) {
        const solLine = `\nSolutions: ${solCount} recorded (look up with solution_find)\n`;
        if (tokenBudget > 10) {
          lines.push(led.add('solution-stats', solLine, `solutions:${solCount}`));
          tokenBudget -= estimateTokens(solLine);
        }
      }
    } catch { /* solutions table may not exist */ }

    db.close();

    lines.push(led.add('footer', `---\n_Auto-injected by session-continuity v2 (${buildLabel()}). Use \`session_end\` when done._`));

    return lines.join('\n');
  } catch (e) {
    return null;
  }
}

async function main() {
  try {
    // stdin에서 입력 읽기
    let inputData = '';
    for await (const chunk of process.stdin) {
      inputData += chunk;
    }

    const input: SessionInput = inputData ? JSON.parse(inputData) : {};
    const cwd = input.cwd || process.cwd();

    const resolvedRoot = resolveWorkspaceRoot(cwd);
    const workspaceRoot = resolvedRoot.root;
    const found = getProject(cwd, workspaceRoot);
    const project = found?.name ?? null;

    // 조기 반환과 loadContext **앞**에서 찍는다. 뒤에 두면 「발화 안 함」과
    // 「발화했으나 도중에 죽음」이 로그상 같아진다.
    trace('session-start', workspaceRoot, {
      project,
      tpath: tpathOf(input.transcript_path),
      source: input.source,
      cwd,
    });

    if (!project) {
      process.exit(0);
    }

    // 여기서 만든다 — 세션 **시작**에 만들어야 이번 세션의 나머지 훅도 전부 기록된다.
    // session-end 에서만 만들면 첫 세션은 마지막 한 줄만 남는다.
    ensureSessionsDb(resolvedRoot);

    const dbPath = path.join(workspaceRoot, '.claude', 'sessions.db');
    // 2.8 (PB170-100 N3): 조각 원장 — hookTrace 가 꺼져 있으면 아무것도 안 쓰고, 본문은 그대로다
    const led = new InjectLedger('session-start', workspaceRoot, project);
    const context = loadContext(dbPath, project, input.source, found?.dir, input.session_id, input.transcript_path, input.cwd, led);

    // 주입 결과는 별도 줄. injected 는 **문자 수**다 (토큰 아님 — 예산은 2000 토큰이고
    // 한글은 문자당 토큰이 더 든다. 대략 len/4 보다 나쁘다).
    trace('session-start:injected', workspaceRoot, {
      project,
      tpath: tpathOf(input.transcript_path),
      injected_chars: context ? context.length : 0,
    });

    if (context) {
      const body = `\n<session-context project="${project}">\n${context}\n</session-context>\n`;
      emitContext(body, 'SessionStart', input.transcript_path);
      led.flush(body);
      // 2.8 (PB170-100 C9): 재개 사건 기록의 자동 칸 — 판정 칸은 사람·대화 세션(docs/resume-events.md)
      traceResumeEvent(workspaceRoot, {
        project, host: isCodexHost(input.transcript_path) ? 'codex' : isGeminiHost(input.transcript_path) ? 'gemini' : 'claude',
        source: input.source, session: input.session_id, card: led.idsOf('card'), emittedSha: sha12(body),
      });
    } else {
      // Only Claude gets the plain "no context" placeholder; Codex and Gemini
      // expect JSON-only stdout, so a stray console.log would corrupt their parsing.
      if (!isCodexHost(input.transcript_path) && !isGeminiHost(input.transcript_path)) {
        console.log(`\n[Session] Project: ${project} (no context yet)\n`);
      }
    }

    process.exit(0);
  } catch (e) {
    logHookError('session-start', e);
    process.exit(0);
  }
}

main();
