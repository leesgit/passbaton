// L-76 — 워크트리·동시 세션 State 소속 (pbaudit #2: 자동 작업 12/12 가 다른 작업 State 를 받음)
//
// 계약: ① Stop 행의 file_coverage.checkout = 워크트리 폴더 이름 · 본체면 null
//       ② 워크트리 cwd 의 State·Recent 는 같은 체크아웃 행을 먼저 · 다른 체크아웃 것은 꼬리표
//       ③ 본체 cwd 는 재정렬 없음 · Recent 의 워크트리 행에만 꼬리표
//       ④ (후속) 본체 cwd State 가 워크트리 행에서 왔으면 → 워크트리 뺀 최신 적격 행, 없으면 꼬리표
// HOME 격리(L-53): 시험 프로세스가 진짜 프로필의 DB 로 새지 않게 HOME·USERPROFILE 을 임시 폴더로.

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { migrateSchema } from '../src/db/migrate.js';
import { checkoutId } from '../src/utils/workspace.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SESSION_START = path.resolve(here, '../dist/hooks/session-start.js');
const SESSION_END = path.resolve(here, '../dist/hooks/session-end.js');
const built = [SESSION_START, SESSION_END].every(f => fs.existsSync(f));
if (process.env.CI && !built) throw new Error('dist/ missing — run `npm run build` before the e2e tests');

const roots: string[] = [];
afterEach(() => {
  while (roots.length) {
    try { fs.rmSync(roots.pop()!, { recursive: true, force: true }); } catch { /* noop */ }
  }
});

/** ws/apps/game = 본체 레포(.git 디렉터리) · ws/apps/game/.ops-wt/T1 = 그 워크트리(.git 파일) */
function workspace(name = 'T1') {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-l76-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git', 'worktrees', name), { recursive: true });
  const wt = path.join(proj, '.ops-wt', name);
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(proj, '.git', 'worktrees', name)}\n`);
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  return { ws, proj, wt, home, dbPath: path.join(ws, '.claude', 'sessions.db') };
}

type Row = { work: string; at: string; checkout: string | null | undefined };
const cov = (checkout: string | null | undefined) =>
  JSON.stringify(checkout === undefined ? { source: 'turn_scoped' } : { source: 'turn_scoped', checkout });

function seed(dbPath: string, rows: Row[], active: string) {
  const db = new Database(dbPath);
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, 'unknown', ?, '[]', '["src/a.ts"]')`);
  for (const r of rows) ins.run(r.work, r.at, cov(r.checkout));
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, '2026-12-22 03:00:00')").run(active);
  db.close();
}

function hook(file: string, ws: string, home: string, payload: Record<string, unknown>, extraEnv: Record<string, string> = {}): string {
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  delete env.PASSBATON_ROLE;
  Object.assign(env, extraEnv);
  const r = spawnSync('node', [file], { input: JSON.stringify(payload), encoding: 'utf-8', env });
  expect(r.status, `${path.basename(file)} exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  expect(r.stderr ?? '').not.toMatch(/Error|SqliteError/);
  return r.stdout;
}
const start = (ws: string, home: string, cwd: string) => hook(SESSION_START, ws, home, { cwd, session_id: 'S', source: 'startup' });
// T261222-80fe73: 작업 ID 꼴 작업 사본 cwd 는 신호가 없어도 같은 작업 기록만 싣는다 — 다른 작업 사본 행의 라벨·접기 계약은 명시 loop 경로로 시험한다
const startLoop = (ws: string, home: string, cwd: string) => hook(SESSION_START, ws, home, { cwd, session_id: 'S', source: 'startup' }, { PASSBATON_ROLE: 'loop' });
const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';
const recentLines = (out: string) => {
  const ls = out.split(/\r?\n/);
  const i = ls.findIndex(l => l.includes('## Recent Sessions'));
  return i < 0 ? [] : ls.slice(i + 1).filter(l => l.startsWith('- ['));
};

const MAIN = '본체 작업 — 결제 화면 문구를 정리했습니다 (다른 체크아웃)';
const MINE = '워크트리 T1 작업 — 지도 렌더 캐시를 고쳤습니다';
const ROWS: Row[] = [
  { work: MINE, at: '2026-12-22 01:00:00', checkout: 'T1' },
  { work: '다른 워크트리 T2 작업 — 로그 회전 설정을 바꿨습니다', at: '2026-12-22 02:00:00', checkout: 'T2' },
  { work: MAIN, at: '2026-12-22 03:00:00', checkout: null },
];

describe('L-76 checkoutId', () => {
  it('워크트리 = 폴더 이름 · 본체 = null · 하위 폴더도 같은 체크아웃', () => {
    const { proj, wt } = workspace();
    fs.mkdirSync(path.join(wt, 'src'));
    expect(checkoutId(wt)).toBe('T1');
    expect(checkoutId(path.join(wt, 'src'))).toBe('T1');
    expect(checkoutId(proj)).toBeNull();
  });
});

describe.skipIf(!built)('L-76 State·Recent 체크아웃 소속', () => {
  it('① Stop 행에 체크아웃 식별 — 워크트리 T1 · 본체 null', () => {
    const { ws, proj, wt, home, dbPath } = workspace();
    const t = path.join(ws, 't.jsonl');
    const write = (text: string) => fs.writeFileSync(t, [
      { uuid: `u-${text.length}`, type: 'user', message: { role: 'user', content: '작업 지시' } },
      { uuid: `a-${text.length}`, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } },
    ].map(l => JSON.stringify(l)).join('\n') + '\n');
    write('워크트리에서 — 캐시 무효화 조건을 정리했습니다.');
    hook(SESSION_END, ws, home, { cwd: wt, session_id: 'W', transcript_path: t });
    write('본체에서 — 결제 화면 문구 묶음을 다시 정리했습니다.');
    hook(SESSION_END, ws, home, { cwd: proj, session_id: 'M', transcript_path: t });
    const db = new Database(dbPath, { readonly: true });
    const rows = db.prepare("SELECT session_id, file_coverage FROM sessions WHERE project = 'game'").all() as Array<{ session_id: string; file_coverage: string }>;
    db.close();
    const by = Object.fromEntries(rows.map(r => [r.session_id, JSON.parse(r.file_coverage) as { checkout?: unknown }]));
    expect(by.W.checkout).toBe('T1');
    expect(by.M).toHaveProperty('checkout', null);
  });

  it('② 워크트리 cwd: State = 같은 체크아웃 행 · Recent 같은 체크아웃 먼저 · 다른 것 꼬리표', () => {
    const { ws, wt, home, dbPath } = workspace();
    seed(dbPath, ROWS, MAIN);
    const out = start(ws, home, wt);
    const s = stateLine(out);
    expect(s).toContain(MINE);
    expect(s).toContain('this checkout (worktree T1)');
    expect(s).not.toContain(MAIN);
    const r = recentLines(out);
    expect(r[0]).toContain(MINE);
    expect(r[0]).not.toContain('[other checkout');
    expect(r.slice(1).every(l => l.includes('[other checkout: '))).toBe(true);
    expect(r.join('\n')).toContain('[other checkout: main checkout]');
    expect(r.join('\n')).toContain('[other checkout: worktree T2]');
  });

  it('② 워크트리 cwd 에 자기 행이 없으면: 기존 선택 + 「다른 체크아웃」 꼬리표', () => {
    const { ws, wt, home, dbPath } = workspace();
    seed(dbPath, ROWS.filter(r => r.checkout !== 'T1'), MAIN);
    const s = stateLine(start(ws, home, wt));
    expect(s).toContain(MAIN);
    expect(s).toContain('⚠ not from this checkout (worktree T1) — written in main checkout');
  });

  it('③ 본체 cwd + 최신이 본체 행: State 불변 · Recent 재정렬 없음 · 워크트리 행에만 꼬리표', () => {
    const { ws, proj, home, dbPath } = workspace();
    seed(dbPath, ROWS, MAIN);
    const out = start(ws, home, proj);
    const s = stateLine(out);
    expect(s).toContain(MAIN);
    expect(s).not.toMatch(/checkout/);
    const r = recentLines(out);
    expect(r[0]).toContain(MAIN);
    expect(r[0]).not.toContain('[other checkout');
    expect(r[1]).toContain('[other checkout: worktree T2]');
    expect(r[2]).toContain('[other checkout: worktree T1]');
  });

  it('④ 본체 cwd + 최신이 워크트리 행(L-76 후속): State = 본체 행 · 워크트리 기록 제외 표시', () => {
    const { ws, proj, home, dbPath } = workspace();
    const rows: Row[] = [
      { work: MAIN, at: '2026-12-22 01:00:00', checkout: null },
      { work: MINE, at: '2026-12-22 03:00:00', checkout: 'T1' },
    ];
    seed(dbPath, rows, MINE);
    const s = stateLine(start(ws, home, proj));
    expect(s).toContain(MAIN);
    expect(s).not.toContain(MINE);
    expect(s).toContain('main checkout · newer worktree records excluded (latest was from worktree T1)');
  });

  it('④ 본체 cwd 에 워크트리 행뿐이면: 기존 선택 + 「다른 체크아웃」 꼬리표', () => {
    const { ws, proj, home, dbPath } = workspace();
    seed(dbPath, [{ work: MINE, at: '2026-12-22 03:00:00', checkout: 'T1' }], MINE);
    const s = stateLine(start(ws, home, proj));
    expect(s).toContain(MINE);
    expect(s).toContain('⚠ not from this checkout (main checkout) — written in worktree T1');
  });

  it('T261222-abe0d7: 명시 loop · 본체 cwd 의 본체 행 State → 시각 뒤 「loop run · may belong to a different task」 · 출처', () => {
    const { ws, proj, home, dbPath } = workspace();
    seed(dbPath, [{ work: MAIN, at: '2026-12-22 03:00:00', checkout: null }], MAIN);
    const s = stateLine(startLoop(ws, home, proj));
    expect(s).toContain(MAIN);
    expect(s).toMatch(/recorded 2026-12-22 03:00 UTC( · \d+[mhd] ago)? · loop run · /);
    expect(s).toContain("loop run · may belong to a different task · this checkout (main checkout) · written by an earlier run, not this run's own last state");
  });

  it('④ 본체 cwd + 최신이 체크아웃 모름(옛 행): 그대로 둔다', () => {
    const { ws, proj, home, dbPath } = workspace();
    const old = '체크아웃 칸 없는 옛 행 — 빌드 스크립트를 정리했습니다';
    seed(dbPath, [{ work: MAIN, at: '2026-12-22 01:00:00', checkout: null }, { work: old, at: '2026-12-22 03:00:00', checkout: undefined }], old);
    const s = stateLine(start(ws, home, proj));
    expect(s).toContain(old);
    expect(s).not.toMatch(/checkout/);
  });

  it('T261222-a17bd9: 본체 cwd · origin unknown State 의 최신 같은 글 행이 체크아웃 모름이어도 같은 글 행이 작업트리에서 적혔으면 「recorded in .ops-wt\\<작업 ID>」', () => {
    const { ws, proj, home, dbPath } = workspace();
    const work = '다른 작업 사본 결론 — 알림 묶음 전송 간격을 바꿨습니다';
    seed(dbPath, [
      { work, at: '2026-12-22 02:00:00', checkout: 'T261222-bbbbbb' },
      { work, at: '2026-12-22 03:00:00', checkout: undefined },
    ], work);
    const s = stateLine(start(ws, home, proj));
    expect(s).toContain(work);
    expect(s).toContain('origin unknown · recorded in .ops-wt\\T261222-bbbbbb');
  });

  it('T261222-a17bd9: 같은 글 행이 본체·작업트리로 갈리면 추정하지 않는다(recorded in 없음)', () => {
    const { ws, proj, home, dbPath } = workspace();
    const work = '본체와 작업 사본에 같은 글 — 빌드 캐시 경로를 정리했습니다';
    seed(dbPath, [
      { work, at: '2026-12-22 01:00:00', checkout: null },
      { work, at: '2026-12-22 02:00:00', checkout: 'T261222-bbbbbb' },
      { work, at: '2026-12-22 03:00:00', checkout: undefined },
    ], work);
    const s = stateLine(start(ws, home, proj));
    expect(s).toContain(work);
    expect(s).not.toContain('recorded in');
  });
});

// T261222-03b10b: .ops-wt/<작업 ID> 작업 사본끼리 — 다른 작업 사본 행에는 작업 ID(worktree 이름)와 'other task' 표시
describe.skipIf(!built)('T261222-03b10b 다른 작업 사본 행 표시', () => {
  const ME = 'T261222-aaaaaa';
  const OTHER = 'T261222-bbbbbb';
  const MY_WORK = '이번 작업 사본 — 타일 캐시 만료 조건을 고쳤습니다';
  const OTHER_WORK = '다른 작업 사본 — 알림 묶음 전송 간격을 바꿨습니다';

  // T261222-80fe73 (f66f4f5b): 신호 없는 작업 사본 cwd = 같은 작업 기록만 — 다른 작업 사본 행은 줄 대신 건수 한 줄
  it('신호 없음 · 같은 cwd 행: State·Recent = 이 작업 사본 기록만 · 다른 작업 행은 건수만', () => {
    const { ws, wt, home, dbPath } = workspace(ME);
    seed(dbPath, [
      { work: MY_WORK, at: '2026-12-22 01:00:00', checkout: ME },
      { work: OTHER_WORK, at: '2026-12-22 02:00:00', checkout: OTHER },
    ], OTHER_WORK);
    const out = start(ws, home, wt);
    expect(stateLine(out)).toContain(MY_WORK);
    expect(stateLine(out)).toContain(`same task ID (${ME})`);
    const r = recentLines(out);
    expect(r).toHaveLength(1);
    expect(r[0]).toContain(MY_WORK);
    expect(out).not.toContain(OTHER_WORK);
    expect(out).toContain('다른 자동 작업 1건(표시 안 함)');
  });

  it('신호 없음 · 이 작업 사본 기록이 없으면 State none · 다른 작업 결론 없음', () => {
    const { ws, wt, home, dbPath } = workspace(ME);
    seed(dbPath, [{ work: OTHER_WORK, at: '2026-12-22 02:00:00', checkout: OTHER }], OTHER_WORK);
    const out = start(ws, home, wt);
    expect(stateLine(out)).toMatch(/: none\b/);
    expect(stateLine(out)).toContain(`no record of this task (${ME})`);
    expect(out).not.toContain(OTHER_WORK);
  });

  it('loop · 같은 cwd 행: State·Recent 첫 행 = 이 작업 사본 · other task 표시 없음 · 다른 작업 행만 표시', () => {
    const { ws, wt, home, dbPath } = workspace(ME);
    seed(dbPath, [
      { work: MY_WORK, at: '2026-12-22 01:00:00', checkout: ME },
      { work: OTHER_WORK, at: '2026-12-22 02:00:00', checkout: OTHER },
    ], OTHER_WORK);
    const out = startLoop(ws, home, wt);
    const s = stateLine(out);
    expect(s).toContain(MY_WORK);
    expect(s).toContain(`this checkout (worktree ${ME})`);
    expect(s).not.toContain('other task');
    const r = recentLines(out);
    expect(r[0]).toContain(MY_WORK);
    expect(r[0]).not.toContain('[other checkout');
    expect(r[0]).not.toContain('other task');
    // T261222-22ad07: 작업 사본 cwd 에서 State 와 같은 글인 Recent 행은 그렇다고 표시(앞부분은 남김)
    expect(r[0]).toContain('(same text as State above)');
    expect(r[1]).toContain(OTHER_WORK);
    expect(r[1]).not.toContain('same text as');
    expect(r[1]).toContain(`[other checkout: worktree ${OTHER} · other task]`);
  });

  it('loop · 다른 cwd 행: 이 작업 사본 기록이 없으면 State·Recent 첫 행에 작업 ID + other task', () => {
    const { ws, wt, home, dbPath } = workspace(ME);
    seed(dbPath, [{ work: OTHER_WORK, at: '2026-12-22 02:00:00', checkout: OTHER }], OTHER_WORK);
    const out = startLoop(ws, home, wt);
    const s = stateLine(out);
    expect(s).toContain(OTHER_WORK);
    expect(s).toContain(`⚠ not from this checkout (worktree ${ME}) — written in worktree ${OTHER} (other task)`);
    const r = recentLines(out);
    expect(r[0]).toContain(OTHER_WORK);
    expect(r[0]).toContain(`[other checkout: worktree ${OTHER} · other task]`);
  });

  // T261222-ddcefe (pbaudit 12-22 · Recent 3 줄이 「백로그에 이미 있음」 변형 6/6): 같은 뜻 연속 행은 첫 줄에 「… (×N)」 으로 접고 그 뒤 다른 결론을 낸다
  it('작업 사본 cwd: 같은 뜻 연속 행은 「… (×N)」 한 줄 · 접은 뒤 3 묶음까지 · 사이에 다른 결론이 끼면 따로', () => {
    const { ws, wt, home, dbPath } = workspace(ME);
    const DUP = [
      '이미 백로그에 있는 작업이라 새로 추가하지 않았습니다',
      '백로그에 이미 있는 작업이라 새로 추가하지 않았습니다.',
      '백로그에 이미 있는 작업이어서 추가하지 않았습니다',
    ];
    const OLDER = '다른 작업 사본 — 지도 타일 서버 주소를 바꿨습니다';
    const OLDEST = '백로그에 이미 있는 작업이라 새로 추가하지 않았습니다!';
    seed(dbPath, [
      { work: OLDEST, at: '2026-12-22 00:10:00', checkout: OTHER },
      { work: OLDER, at: '2026-12-22 00:20:00', checkout: OTHER },
      { work: DUP[0], at: '2026-12-22 01:00:00', checkout: OTHER },
      { work: DUP[1], at: '2026-12-22 02:00:00', checkout: OTHER },
      { work: DUP[2], at: '2026-12-22 03:00:00', checkout: OTHER },
      { work: MY_WORK, at: '2026-12-22 00:00:00', checkout: ME },
    ], MY_WORK);
    const r = recentLines(startLoop(ws, home, wt));
    expect(r).toHaveLength(3);
    expect(r[0]).toContain(MY_WORK);
    expect(r[0]).not.toContain('(×');
    expect(r[1]).toContain(DUP[2]);
    expect(r[1]).toContain('… (×3)');
    expect(r[2]).toContain(OLDER);
    expect(r[2]).not.toContain('(×');
    expect(r.join('\n')).not.toContain(DUP[0]);
  });

  // T261222-b2e31d (L-45 재발 · #61 표본 7/12): 연속이 아니어도 위 State 와 거의 같은 글이면 줄여 적는다(줄은 남긴다)
  it('작업 사본 cwd: 사이에 다른 결론이 낀 거의 같은 글은 「similar to State above」 · 다른 결론은 그대로', () => {
    const { ws, wt, home, dbPath } = workspace(ME);
    const MID = '알림 묶음 전송 간격을 5분으로 바꿨습니다';
    const NEAR = '이번 작업 사본에서 타일 캐시 만료 조건을 다시 고쳤습니다';
    seed(dbPath, [
      { work: MY_WORK, at: '2026-12-22 00:00:00', checkout: ME },
      { work: NEAR, at: '2026-12-22 02:00:00', checkout: OTHER },
      { work: MID, at: '2026-12-22 03:00:00', checkout: OTHER },
    ], MY_WORK);
    const r = recentLines(startLoop(ws, home, wt));
    expect(r).toHaveLength(3);
    expect(r[0]).toContain('(same text as State above)');
    expect(r[1]).toContain(MID);
    expect(r[1]).not.toContain('similar to');
    expect(r[2]).toContain(`${NEAR} (similar to State above)`);
    expect(r[2]).toContain(`[other checkout: worktree ${OTHER} · other task]`);
  });

  // T261222-a042e1 (#65 manager 6/6): 같은 요청·같은 날짜·정규화 앞 30 자가 같으면 연속이 아니어도 1 줄 + 「(같은 요약 N회)」
  const SAME_HEAD = '백로그에 이미 같은 작업이 있어서 새로 추가하지 않았고 코드도 고치지 않았습니다';
  const INTENT_A = '# 역할: manager\n작업 ID: T261222-cccccc\n제목: 백로그 점검';
  const INTENT_B = '# 역할: manager\n작업 ID: T261222-dddddd\n제목: 다른 점검';
  const seedIntent = (dbPath: string, rows: Array<{ work: string; at: string; intent: string }>) => {
    const db = new Database(dbPath);
    migrateSchema(db);
    const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, user_intent, file_coverage, workspace_writes, modified_files)
      VALUES ('game', ?, ?, 'unknown', ?, ?, '[]', '["src/a.ts"]')`);
    for (const r of rows) ins.run(r.work, r.at, r.intent, cov(OTHER));
    db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, '2026-12-22 03:00:00')").run('State 전용 문구 — 지도 범례 색을 바꿨습니다');
    db.close();
  };

  it('작업 사본 cwd: 같은 요청·같은 날·앞 30 자 같으면 접어 「(같은 요약 N회)」 · 요청이 다르면 접지 않는다', () => {
    const { ws, wt, home, dbPath } = workspace(ME);
    const MID = '알림 묶음 전송 간격을 5분으로 바꿨습니다';
    seedIntent(dbPath, [
      { work: `${SAME_HEAD} (근거 #12)`, at: '2026-12-22 03:00:00', intent: INTENT_A },
      { work: MID, at: '2026-12-22 02:30:00', intent: INTENT_A },
      { work: `${SAME_HEAD} — 근거는 백로그 #12 항목이며 다시 볼 필요 없음`, at: '2026-12-22 02:00:00', intent: INTENT_A },
      { work: `${SAME_HEAD} — 다른 점검에서 본 결과`, at: '2026-12-22 01:30:00', intent: INTENT_B },
    ]);
    const r = recentLines(startLoop(ws, home, wt));
    expect(r).toHaveLength(3);
    expect(r[0]).toContain(`${SAME_HEAD} (근거 #12)`);
    expect(r[0]).toContain('(같은 요약 2회)');
    expect(r[1]).toContain(MID);
    expect(r[1]).not.toContain('같은 요약');
    expect(r[2]).toContain('2026-12-22 01:30');
    expect(r[2]).not.toContain('같은 요약');
    expect(r.join('\n')).not.toContain('다시 볼 필요 없음');
  });

  it('작업 사본 cwd: 같은 요청·앞 30 자가 같아도 날짜가 다르거나 앞 30 자가 다르면 접지 않는다', () => {
    const { ws, wt, home, dbPath } = workspace(ME);
    const MID = '알림 묶음 전송 간격을 5분으로 바꿨습니다';
    const DIFF30 = '지도 타일 서버 주소를 새 주소로 옮기고 캐시 만료 시간도 줄였습니다';
    seedIntent(dbPath, [
      { work: `${SAME_HEAD} (근거 #12)`, at: '2026-12-22 03:00:00', intent: INTENT_A },
      { work: MID, at: '2026-12-22 02:30:00', intent: INTENT_A },
      { work: `${SAME_HEAD} — 어제 확인`, at: '2026-12-21 23:00:00', intent: INTENT_A },
    ]);
    const r = recentLines(startLoop(ws, home, wt));
    expect(r).toHaveLength(3);
    expect(r.join('\n')).not.toContain('같은 요약');
    expect(r[2]).toContain('2026-12-21 23:00');

    const w2 = workspace('T261222-eeeeee');
    seedIntent(w2.dbPath, [
      { work: DIFF30, at: '2026-12-22 03:00:00', intent: INTENT_A },
      { work: MID, at: '2026-12-22 02:30:00', intent: INTENT_A },
      { work: `${SAME_HEAD} (근거 #12)`, at: '2026-12-22 02:00:00', intent: INTENT_A },
    ]);
    const r2 = recentLines(startLoop(w2.ws, w2.home, w2.wt));
    expect(r2).toHaveLength(3);
    expect(r2.join('\n')).not.toContain('같은 요약');
  });

  it('작업 ID 꼴이 아닌 워크트리 이름은 other task 라고 하지 않는다', () => {
    const { ws, wt, home, dbPath } = workspace(ME);
    seed(dbPath, [{ work: OTHER_WORK, at: '2026-12-22 02:00:00', checkout: 'feature-x' }], OTHER_WORK);
    const out = startLoop(ws, home, wt);
    expect(stateLine(out)).toContain('written in worktree feature-x;');
    const r = recentLines(out);
    expect(r[0]).toContain('[other checkout: worktree feature-x]');
    expect(r[0]).not.toContain('other task');
  });
});
