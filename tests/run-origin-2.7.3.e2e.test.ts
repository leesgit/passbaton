// 2.7.3 — 실행 출처 저장 (Astra reply-154 PB154-A)
//
// 계약: 명시된 값(`PASSBATON_ROLE=loop`)만 믿는다 · 미설정·잘못된 값·옛 행 = unknown ·
// 「loop 아님 = 대화」 로 단정하지 않는다 · 출처 추가로 같은 Stop 재전달이 새 행이 되면 실패.
// 역검증(reply-154 §4 A): 부모만 설정하고 자식에서 제거 · 잘못된 값 → loop 로 저장되면 빨강 ·
// 이전 DB 사본 이행 후 같은 Stop 재전달 → 기존 행 손실·추가 중복이면 빨강.

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { readRunOrigin, originOf } from '../src/utils/run-origin.js';
import { migrateSchema } from '../src/db/migrate.js';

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

function workspace() {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-273a-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'mono', workspaces: ['apps/*'] }));
  return { ws, proj, dbPath: path.join(ws, '.claude', 'sessions.db') };
}

/** role: undefined = 자식 환경에서 **지운다**(부모에 남아 있어도) */
function hook(file: string, ws: string, payload: Record<string, unknown>, role?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws };
  delete env.PASSBATON_ROLE;
  if (role !== undefined) env.PASSBATON_ROLE = role;
  const r = spawnSync('node', [file], { input: JSON.stringify(payload), encoding: 'utf-8', env });
  expect(r.status, `${path.basename(file)} exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
}

function transcript(ws: string, name: string, requests: string[]): string {
  const p = path.join(ws, name);
  const lines = requests.flatMap((q, i) => [
    { uuid: `${name}-u${i}`, type: 'user', message: { role: 'user', content: q } },
    { uuid: `${name}-a${i}`, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `지도 화면 ${i} 번 항목을 고치고 회귀 시험을 붙였습니다.` }] } },
  ]);
  fs.writeFileSync(p, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

const dropLocks = (ws: string) => {
  for (const f of fs.readdirSync(path.join(ws, '.claude'))) if (f.startsWith('.session-end-')) fs.rmSync(path.join(ws, '.claude', f));
};
const rows = (dbPath: string) => {
  const db = new Database(dbPath, { readonly: true });
  const r = db.prepare("SELECT id, session_id, last_work, run_origin FROM sessions WHERE project = 'game' ORDER BY id").all() as Array<{ id: number; session_id: string | null; last_work: string; run_origin: string | null }>;
  db.close();
  return r;
};

describe('readRunOrigin — 명시된 loop 만', () => {
  it('loop(앞뒤 공백 허용)만 loop · 나머지는 전부 unknown', () => {
    expect(readRunOrigin({ PASSBATON_ROLE: 'loop' })).toBe('loop');
    expect(readRunOrigin({ PASSBATON_ROLE: ' loop\r\n' })).toBe('loop');
    for (const v of [undefined, '', 'Loop', 'LOOP', 'chat', 'conversation', '1', 'true', 'loops', 'loop1']) {
      expect(readRunOrigin(v === undefined ? {} : { PASSBATON_ROLE: v }), String(v)).toBe('unknown');
    }
  });
  it('DB 칸: loop 만 loop · NULL·모르는 값 = unknown (「대화」 값은 없다)', () => {
    expect(originOf('loop')).toBe('loop');
    for (const v of [null, undefined, 'unknown', 'chat', 'LOOP', 1]) expect(originOf(v)).toBe('unknown');
  });
});

describe('ops-next PASSBATON_ROLE=task — 독립 자동 작업 (T261222-2d4fe2)', () => {
  it('readRunOrigin: task(공백 허용)만 task · 대소문자 엄격', () => {
    expect(readRunOrigin({ PASSBATON_ROLE: 'task' })).toBe('task');
    expect(readRunOrigin({ PASSBATON_ROLE: ' task\n' })).toBe('task');
    for (const v of ['Task', 'TASK', 'tasks']) expect(readRunOrigin({ PASSBATON_ROLE: v }), v).toBe('unknown');
    // 명시된 task 는 헤드리스 opt-in 이 loop 로 덮지 않는다
    expect(readRunOrigin({ PASSBATON_ROLE: 'task', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', PASSBATON_HEADLESS_AS_LOOP: '1' })).toBe('task');
    expect(originOf('task')).toBe('task');
  });

  /** 다른 작업의 기록 하나(sessions + active_context)를 심고, 출처만 바꿔 SessionStart 카드를 읽는다 */
  const cardFor = (role: string | undefined) => {
    const { ws, proj, dbPath } = workspace();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const home = path.join(ws, 'home');   // L-53: 진짜 프로필로 새지 않게
    fs.mkdirSync(home);
    const work = '다른 작업 — 결제 화면 문구를 정리했습니다';
    {
      const db = new Database(dbPath);
      migrateSchema(db);
      db.prepare("INSERT INTO sessions (project, last_work, timestamp, run_origin) VALUES ('game', ?, '2026-12-22 03:00:00', 'task')").run(work);
      db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, '2026-12-22 03:00:00')").run(work);
      db.close();
    }
    const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
    for (const k of ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT']) delete env[k];
    if (role !== undefined) env.PASSBATON_ROLE = role;
    const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: proj, session_id: 'N', source: 'startup' }), encoding: 'utf-8', env });
    expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
    return r.stdout;
  };

  it.skipIf(!built)('task → State 라벨 「another task」 · Recent 머리 아래 같은 표시', () => {
    const out = cardFor('task');
    expect(out).toContain('📍 **Last state of another task (not this one)**');
    expect(out).not.toContain('📍 **State**');
    expect(out).toMatch(/## Recent Sessions\n {2}_\(records of other tasks \(not this one\)/);
  });

  it.skipIf(!built)('loop · unknown → task 표시 없음', () => {
    for (const role of ['loop', undefined]) {
      const out = cardFor(role);
      expect(out, String(role)).toContain('📍 **');
      expect(out, String(role)).not.toContain('Last state of another task (not this one)');
      expect(out, String(role)).not.toContain('records of other tasks');
    }
    // the human (unknown) card carries no automated-run warning at all; loop runs get one (4073ab7)
    expect(cardFor(undefined)).not.toContain('another task');
  });
});

describe('T261222-b6f902 ROLE 없음 + ops-hub 작업 사본 cwd(.ops-wt/<작업 ID>) → loop', () => {
  it('env 없음 + .ops-wt 작업 사본 cwd(Windows·POSIX·하위 폴더) → loop', () => {
    for (const cwd of [
      'C:\\Users\\u\\repo\\.ops-wt\\T261222-b6f902',
      'C:\\Users\\u\\repo\\.ops-wt\\T261222-b6f902\\src\\hooks',
      '/home/u/repo/.ops-wt/T261222-abcdef',
      '/home/u/repo/.ops-wt/T261222-abcdef/apps/game',
    ]) {
      expect(readRunOrigin({}, cwd), cwd).toBe('loop');
      expect(readRunOrigin({ PASSBATON_ROLE: ' ' }, cwd), cwd).toBe('loop');
    }
  });
  it('일반 cwd · 사람 워크트리 이름 · cwd 미지정 → unknown', () => {
    for (const cwd of [undefined, null, '', 'C:\\Users\\u\\repo', '/home/u/repo/apps/game',
      'C:\\Users\\u\\repo\\.ops-wt\\feature-x', '/home/u/repo/.ops-wt/T1', '/home/u/repo/.ops-wt', '/home/u/repo/x.ops-wt/T261222-abcdef',
      '/home/u/repo/.ops-wt/T261222-abcdef0']) {
      expect(readRunOrigin({}, cwd), String(cwd)).toBe('unknown');
    }
  });
  it('명시된 ROLE 값은 cwd 가 덮지 않는다 — task 는 task · Loop·chat 은 unknown', () => {
    const cwd = '/home/u/repo/.ops-wt/T261222-abcdef';
    expect(readRunOrigin({ PASSBATON_ROLE: 'task' }, cwd)).toBe('task');
    for (const v of ['Loop', 'chat', '1']) expect(readRunOrigin({ PASSBATON_ROLE: v }, cwd), v).toBe('unknown');
  });
});

describe('ops-next 헤드리스→loop opt-in (PASSBATON_HEADLESS_AS_LOOP=1)', () => {
  const H = { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' };
  it('opt-in + 헤드리스 + ROLE 미설정·빈 값 → loop', () => {
    expect(readRunOrigin({ ...H, PASSBATON_HEADLESS_AS_LOOP: '1' })).toBe('loop');
    expect(readRunOrigin({ ...H, PASSBATON_HEADLESS_AS_LOOP: ' 1\n', PASSBATON_ROLE: '' })).toBe('loop');
    expect(readRunOrigin({ CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', PASSBATON_HEADLESS_AS_LOOP: '1', PASSBATON_ROLE: '  ' })).toBe('loop');
  });
  it('opt-in 없음·다른 값 → 기존대로 unknown (기본 꺼짐)', () => {
    for (const v of [undefined, '', '0', 'true', 'yes', '01']) {
      expect(readRunOrigin(v === undefined ? H : { ...H, PASSBATON_HEADLESS_AS_LOOP: v }), String(v)).toBe('unknown');
    }
  });
  it('헤드리스 아님(대화·미설정) → opt-in 이 있어도 unknown', () => {
    for (const e of [undefined, '', 'cli']) {
      const env: NodeJS.ProcessEnv = { PASSBATON_HEADLESS_AS_LOOP: '1' };
      if (e !== undefined) env.CLAUDE_CODE_ENTRYPOINT = e;
      expect(readRunOrigin(env), String(e)).toBe('unknown');
    }
  });
  it('명시된 ROLE 값은 덮지 않는다 — Loop·chat 은 unknown 그대로', () => {
    for (const v of ['Loop', 'chat', '1']) {
      expect(readRunOrigin({ ...H, PASSBATON_HEADLESS_AS_LOOP: '1', PASSBATON_ROLE: v }), v).toBe('unknown');
    }
  });

  it.skipIf(!built)('Stop: opt-in 헤드리스 행은 loop · opt-in 없는 헤드리스 행은 unknown', () => {
    const { ws, proj, dbPath } = workspace();
    hook(SESSION_START, ws, { cwd: proj, session_id: 'S' });
    const run = (sid: string, extra: Record<string, string>) => {
      const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, ...extra };
      delete env.PASSBATON_ROLE;
      const r = spawnSync('node', [SESSION_END], { input: JSON.stringify({ cwd: proj, session_id: sid, transcript_path: transcript(ws, `${sid}.jsonl`, [`일 ${sid}`]) }), encoding: 'utf-8', env });
      expect(r.status, `session-end exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
    };
    run('H1', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', PASSBATON_HEADLESS_AS_LOOP: '1' });
    run('H0', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', PASSBATON_HEADLESS_AS_LOOP: '' });
    expect(rows(dbPath).map(x => [x.session_id, x.run_origin])).toEqual([['H1', 'loop'], ['H0', 'unknown']]);
  });
});

describe.skipIf(!built)('PB154-A Stop 이 실행 출처를 저장한다', () => {
  it('PASSBATON_ROLE=loop → loop · 미설정 → unknown', () => {
    const { ws, proj, dbPath } = workspace();
    hook(SESSION_START, ws, { cwd: proj, session_id: 'L' });
    hook(SESSION_END, ws, { cwd: proj, session_id: 'L', transcript_path: transcript(ws, 'l.jsonl', ['루프 일']) }, 'loop');
    hook(SESSION_END, ws, { cwd: proj, session_id: 'C', transcript_path: transcript(ws, 'c.jsonl', ['대화 일']) });
    const r = rows(dbPath);
    expect(r.map(x => [x.session_id, x.run_origin])).toEqual([['L', 'loop'], ['C', 'unknown']]);
  });

  it('부모 프로세스에만 있고 자식(훅) 환경에서 지워지면 → unknown', () => {
    const { ws, proj, dbPath } = workspace();
    const before = process.env.PASSBATON_ROLE;
    process.env.PASSBATON_ROLE = 'loop';
    try {
      hook(SESSION_START, ws, { cwd: proj, session_id: 'P' });
      hook(SESSION_END, ws, { cwd: proj, session_id: 'P', transcript_path: transcript(ws, 'p.jsonl', ['일']) });
    } finally {
      if (before === undefined) delete process.env.PASSBATON_ROLE; else process.env.PASSBATON_ROLE = before;
    }
    expect(rows(dbPath).map(x => x.run_origin)).toEqual(['unknown']);
  });

  it('잘못된 값(Loop · chat · 1) → loop 로 저장되지 않는다', () => {
    const { ws, proj, dbPath } = workspace();
    hook(SESSION_START, ws, { cwd: proj, session_id: 'S' });
    for (const [i, v] of ['Loop', 'chat', '1'].entries()) {
      hook(SESSION_END, ws, { cwd: proj, session_id: `W${i}`, transcript_path: transcript(ws, `w${i}.jsonl`, [`일 ${i}`]) }, v);
    }
    const r = rows(dbPath);
    expect(r).toHaveLength(3);
    expect(r.every(x => x.run_origin === 'unknown')).toBe(true);
  });

  it('같은 Stop 의 재전달이 다른 출처로 와도 한 행 — 출처는 중복 판정에 끼지 않는다', () => {
    const { ws, proj, dbPath } = workspace();
    hook(SESSION_START, ws, { cwd: proj, session_id: 'A' });
    const t = transcript(ws, 'a.jsonl', ['지도 화면 봐줘']);
    hook(SESSION_END, ws, { cwd: proj, session_id: 'A', transcript_path: t }, 'loop');
    dropLocks(ws);
    hook(SESSION_END, ws, { cwd: proj, session_id: 'A', transcript_path: t });
    hook(SESSION_END, ws, { cwd: proj, session_id: 'A', transcript_path: t }, 'loop');   // 락 안에서도
    const r = rows(dbPath);
    expect(r).toHaveLength(1);
    expect(r[0].run_origin).toBe('loop');
  });

  it('이전(2.7.2) DB 사본 이행 → 기존 행 보존(=unknown) · 같은 Stop 재전달은 한 번 · 새 행만 출처를 갖는다', () => {
    const { ws, proj, dbPath } = workspace();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    // 2.7.2 스키마 그대로(run_origin 없음) + 옛 행 둘(대화·루프 — 옛 행은 출처를 모른다)
    const t = transcript(ws, 'old.jsonl', ['지도 화면 봐줘']);
    {
      const old = new Database(dbPath);
      old.exec(`CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
        last_work TEXT, current_status TEXT, next_tasks TEXT, modified_files TEXT, issues TEXT,
        session_id TEXT, prompt_id TEXT, user_intent TEXT, file_coverage TEXT, workspace_writes TEXT)`);
      old.prepare("INSERT INTO sessions (project, last_work, session_id, prompt_id) VALUES ('game', '옛 대화 기록 — 지도 렌더 조사 결과를 남겼다', 'OLD', 'p-1')").run();
      old.prepare("INSERT INTO sessions (project, last_work, session_id, prompt_id) VALUES ('game', '옛 루프 기록 — BLOCKED 사유와 재개 조건을 적었다', 'OLD', 'p-2')").run();
      old.close();
    }
    hook(SESSION_START, ws, { cwd: proj, session_id: 'NEW' });
    hook(SESSION_END, ws, { cwd: proj, session_id: 'NEW', transcript_path: t }, 'loop');
    dropLocks(ws);
    hook(SESSION_END, ws, { cwd: proj, session_id: 'NEW', transcript_path: t }, 'loop');   // 같은 이벤트 재전달
    dropLocks(ws);
    hook(SESSION_END, ws, { cwd: proj, session_id: 'NEW', transcript_path: t });           // 다른 환경으로 재전달
    const r = rows(dbPath);
    expect(r.map(x => x.last_work).slice(0, 2)).toEqual(['옛 대화 기록 — 지도 렌더 조사 결과를 남겼다', '옛 루프 기록 — BLOCKED 사유와 재개 조건을 적었다']);
    expect(r.slice(0, 2).map(x => originOf(x.run_origin))).toEqual(['unknown', 'unknown']);
    expect(r.slice(0, 2).map(x => x.run_origin)).toEqual([null, null]);   // 소급해 채우지 않는다
    expect(r).toHaveLength(3);
    expect(r[2].run_origin).toBe('loop');
  });

  it('변경·커밋 0 인 BLOCKED 진단 턴도 loop 행으로 남는다(공회전 저장 생략 기각)', () => {
    const { ws, proj, dbPath } = workspace();
    hook(SESSION_START, ws, { cwd: proj, session_id: 'B' });
    const last = 'BLOCKED — 원인: 빌드 서버 응답 없음 / 영향: N153 촬영 불가 / 재개 조건: 서버 재기동 뒤 다음 루프.';
    hook(SESSION_END, ws, { cwd: proj, session_id: 'B', transcript_path: transcript(ws, 'b.jsonl', ['계속']), last_assistant_message: last }, 'loop');
    const r = rows(dbPath);
    expect(r).toHaveLength(1);
    expect(r[0].run_origin).toBe('loop');
  });
});
