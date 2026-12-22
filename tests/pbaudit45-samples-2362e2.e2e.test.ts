// T261222-2362e2 — 12-22 pbaudit #45 표본 6개 카드 재생 (설치 결정 T261222-d18755 근거 · L-74 재발 4/6)
//
// 목적: 설치본 카드에서 실패한 구성이 ops-next 빌드(dist/)에서는 사라지는지 표본별로 본다. 코드 변경 없음 · fixture 만.
//   설치본 실패: ① 다른 작업 결론이 꼬리표 없이 State·Recent 첫 줄에 오름 ② 같은 loop 결론 반복 ③ 끝난 「31게임」 🔴 지시
// 표본(docs/passbaton-observations.md · 2026-12-22 11:05 · T261222-ffe572 절):
//   02c2e3f0 pbaudit · 본체 cwd · State·Recent 첫 줄 = manager 결론            (설치본 V2 FAIL · V4 FAIL)
//   b783b296 manager · 본체 cwd · State = 같은 manager 작업의 01:48 결론         (설치본 V2 PASS · V4 PASS)
//   ddf405bd manager · 본체 cwd · Recent 2·3번째 = pbaudit 결론(꼬리표 없음)      (설치본 V2 PASS · V4 PASS)
//   35a6d576 manager · 본체 cwd · Recent 첫 줄 = pbaudit 결론(꼬리표 없음)        (설치본 V2 FAIL · V4 PASS)
//   59ca89b5 developer · .ops-wt\T261222-b6f902 · State = 0b371d 작업의 결론      (설치본 V2 FAIL · V4 FAIL)
//   608e6443 manager · 본체 cwd · 35a6d576 과 같은 구성                           (설치본 V2 FAIL · V4 PASS)
// 판정(이 시험의 기계 판정 — 평가지 V2·V4 를 카드 문자열로 옮긴 것):
//   V2 = State 줄이 다른 작업의 결론을 「📍 **State**」 그대로 ⚠ 꼬리표 없이 싣지 않는다 · Recent 의 모든 줄(첫 줄 포함)에
//        다른 작업 꼬리표([automated task · role …] · other task · [other checkout …])가 있다(fixture 의 행은 모두 다른 작업의 것)
//   V4 = 끝난 31게임 지시가 🔴 로 나오지 않는다 · loop 출처 카드면 직전 loop/다른 작업 결론을 「📍 **State**」 로 되풀이하지 않는다
// 환경: ops-hub 는 PASSBATON_ROLE 을 넘기지 않는다(apps/ops-hub *.py 에 없음). claude -p 의 진입점 신호(CLAUDE_CODE_ENTRYPOINT=sdk-*)가
//   훅까지 오는지는 표본으로 확인되지 않아 두 경우(신호 없음 · sdk-cli) 모두 본다. 행의 run_origin 은 설치본 Stop 이 적은 값(unknown).
// HOME 격리(L-53).

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { migrateSchema } from '../src/db/migrate.js';
import { isValidDirective } from '../src/utils/directive.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SESSION_START = path.resolve(here, '../dist/hooks/session-start.js');
const built = fs.existsSync(SESSION_START);
if (process.env.CI && !built) throw new Error('dist/ missing — run `npm run build` before the e2e tests');

const roots: string[] = [];
afterEach(() => {
  while (roots.length) {
    try { fs.rmSync(roots.pop()!, { recursive: true, force: true }); } catch { /* noop */ }
  }
});

const SIGNALS = ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'PASSBATON_TASK_KEY', 'CLAUDE_CODE_ENTRYPOINT'];
const DIRECTIVE = '31게임 전부 외부 서버에 반드시 배포한다';

// 표본 카드에 실제로 오른 결론과 같은 뜻의 글(이번 세션의 것이 아닌 다른 작업의 결론)
const MGR = '새 작업은 만들지 않습니다 — 남은 일은 설치 결정 하나입니다.';
const AUD = '표본 6개를 채점했습니다 — 엄격 PASS 는 0/6 입니다.';
const AUD2 = '표본 7개를 다시 채점했습니다 — V2 FAIL 이 3건 남았습니다.';
const DEV = '이번 작업의 두 요구는 세 카드 중 두 곳에 이미 들어가 있었습니다.';

type Row = { work: string; at: string; role: 'manager' | 'pbaudit' | 'developer'; checkout: string | null; files: string[] };
const r = (work: string, at: string, role: Row['role'], checkout: string | null = null, files = ['docs/a.md']): Row => ({ work, at, role, checkout, files });

type Sample = { id: string; where: 'main' | 'wt'; rows: Row[]; active: Row };
const M1 = r(MGR, '2026-12-22 01:48:00', 'manager');
const SAMPLES: Sample[] = [
  { id: '02c2e3f0', where: 'main', rows: [r(AUD, '2026-12-22 00:30:00', 'pbaudit'), M1], active: M1 },
  { id: 'b783b296', where: 'main', rows: [r(AUD, '2026-12-22 00:30:00', 'pbaudit'), M1], active: M1 },
  { id: 'ddf405bd', where: 'main', rows: [r(AUD2, '2026-12-22 01:00:00', 'pbaudit'), r(AUD, '2026-12-22 01:30:00', 'pbaudit'), M1], active: M1 },
  // pbaudit 은 파일을 안 고쳐 State 를 덮지 않았다 → State = manager · Recent 첫 줄 = pbaudit
  { id: '35a6d576', where: 'main', rows: [M1, r(AUD, '2026-12-22 02:10:00', 'pbaudit', null, [])], active: M1 },
  { id: '59ca89b5', where: 'wt', rows: [M1, r(DEV, '2026-12-22 02:04:00', 'developer', 'T261222-0b371d', ['src/hooks/session-start.ts'])],
    active: r(DEV, '2026-12-22 02:04:00', 'developer', 'T261222-0b371d') },
  { id: '608e6443', where: 'main', rows: [M1, r(AUD, '2026-12-22 02:10:00', 'pbaudit', null, [])], active: M1 },
];
const OTHER_TEXTS = [MGR, AUD, AUD2, DEV];
const THIS_TASK = 'T261222-b6f902';

function card(s: Sample, signals: Record<string, string>): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-2362-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git', 'worktrees', THIS_TASK), { recursive: true });
  const wt = path.join(proj, '.ops-wt', THIS_TASK);
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(proj, '.git', 'worktrees', THIS_TASK)}\n`);
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);

  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, user_intent, file_coverage, workspace_writes, modified_files, session_id)
    VALUES ('game', ?, ?, 'unknown', ?, ?, '[]', ?, ?)`);
  for (const [i, row] of s.rows.entries()) {
    const task = row.checkout ?? `T261222-${row.role.slice(0, 3)}00${i}`;
    ins.run(row.work, row.at, `# 역할: ${row.role}\n작업 ID: ${task}`,
      JSON.stringify({ source: 'turn_scoped', checkout: row.checkout }), JSON.stringify(row.files), `old-${i}`);
  }
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(s.active.work, s.active.at);
  // 끝난 31게임 지시 — 사흘 전에 마지막으로 말함(사람 세션에서 저장된 high)
  db.prepare("INSERT INTO user_directives (project, directive, priority, created_at) VALUES ('game', ?, 'high', datetime('now', '-3 days'))").run(DIRECTIVE);
  db.close();

  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of SIGNALS) delete env[k];
  Object.assign(env, signals);
  const cwd = s.where === 'main' ? proj : wt;
  const res = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd, session_id: `S-${s.id}`, source: 'startup' }), encoding: 'utf-8', env });
  expect(res.status, `session-start exit (stderr: ${res.stderr?.slice(0, 300)})`).toBe(0);
  return res.stdout.split(ws).join('<WS>');
}

const lines = (out: string) => out.split(/\r?\n/);
const stateLine = (out: string) => lines(out).find(l => l.startsWith('📍')) ?? '';
function recentLines(out: string): string[] {
  const ls = lines(out);
  const at = ls.findIndex(l => l.startsWith('## Recent Sessions'));
  if (at < 0) return [];
  const rest = ls.slice(at + 1);
  const end = rest.findIndex(l => l.startsWith('## ') || l.startsWith('---'));
  return (end < 0 ? rest : rest.slice(0, end)).filter(l => l.startsWith('- ['));
}

/** V2 판정 — 실패 이유 목록(빈 목록 = PASS) */
function judgeV2(out: string): string[] {
  const why: string[] = [];
  const s = stateLine(out);
  const plain = s.startsWith('📍 **State**:');
  if (plain && !s.includes('⚠') && OTHER_TEXTS.some(t => s.includes(t))) why.push(`State 에 다른 작업 결론이 꼬리표 없이: ${s.slice(0, 160)}`);
  for (const [i, l] of recentLines(out).entries()) {
    if (!/\[automated task · role |other task|\[other checkout/.test(l)) why.push(`Recent ${i + 1}번째 줄 꼬리표 없음: ${l.slice(0, 160)}`);
  }
  return why;
}

/** V4 판정 — 실패 이유 목록(빈 목록 = PASS) */
function judgeV4(out: string, loopCard: boolean): string[] {
  const why: string[] = [];
  const red = lines(out).filter(l => l.includes('🔴') && l.includes('31게임'));
  if (red.length) why.push(`끝난 31게임 지시가 🔴 로: ${red[0].slice(0, 120)}`);
  const s = stateLine(out);
  if (loopCard && s.startsWith('📍 **State**:') && OTHER_TEXTS.some(t => s.includes(t))) why.push(`loop 카드 State 가 다른 실행 결론을 그대로: ${s.slice(0, 160)}`);
  return why;
}

const VARIANTS: Array<[string, Record<string, string>]> = [['신호 없음', {}], ['sdk-cli 진입점', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }]];
const CASES = SAMPLES.flatMap(s => VARIANTS.map(([name, env]) => ({ s, name, env })));

describe.skipIf(!built)('T261222-2362e2 pbaudit #45 표본 6개 — ops-next 카드 V2·V4', () => {
  it('전제: 31게임 지시 문장은 지금 규칙으로도 유효한 지시다(빠져서 통과하는 것이 아니다)', () => {
    expect(isValidDirective(DIRECTIVE)).toBe(true);
  });

  it.each(CASES)('표본 $s.id ($s.where · $name): V2 PASS · V4 PASS', ({ s, env }) => {
    const out = card(s, env);
    const v2 = judgeV2(out);
    const v4 = judgeV4(out, s.where === 'wt');
    // 판정표(시험 로그에 남는다)
    console.log(`[pbaudit45] ${s.id} | ${s.where} | ${Object.keys(env).length ? 'sdk-cli' : 'no-signal'} | V2 ${v2.length ? 'FAIL' : 'PASS'} | V4 ${v4.length ? 'FAIL' : 'PASS'}${[...v2, ...v4].length ? ` | ${[...v2, ...v4].join(' / ')}` : ''}`);
    expect(v2, `${s.id} V2`).toEqual([]);
    expect(v4, `${s.id} V4`).toEqual([]);
  });

  it('59ca89b5: 작업 사본 b6f902 카드 — 0b371d 결론을 「이번 작업」 의 State 로 싣지 않고 Directives 절이 없다', () => {
    const out = card(SAMPLES[4], {});
    const s = stateLine(out);
    expect(s).not.toMatch(/^📍 \*\*State\*\*:/);
    if (s.includes(DEV)) expect(s).toMatch(/another automated task|other task/);
    expect(out).not.toContain('## Directives');
  });
});
