// L-74 재발 (2026-12-22 · pbaudit #9 · -4 표본 3/3) — 회귀 시험
//
// 관찰: 같은 프로젝트·같은 시기의 카드인데 State 는 `recorded 2026-11-19 08:54 (DB time)`, Recent 는 2026-12-21 · 경고 없음.
// 원인(코드): Stop 훅은 일한 증거가 없는 턴이면 active_context 를 건드리지 않는다(session-end.ts 「workedThisTurn || !hadState」).
//   sessions 행(Recent)은 매 턴 새로 쌓이는데, 본체 cwd 카드의 State 는 active_context(selectState)에서 오므로
//   증거 없는 턴만 이어지면 State 시각만 멈춘다. 워크트리 cwd 카드는 같은 체크아웃의 sessions 행을 State 로 써서 시각이 새것이다.
// 이 시험이 고정하는 것: 그 모양(State 낡음 · Recent 새것)에서 State 에 낡음 경고가 붙고, Recent 머리에는 붙지 않는다.
//
// 거짓 초록 방지: 음성 단언 옆에 같은 출력의 양성 단언을 둔다.

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { migrateSchema } from '../src/db/migrate.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SESSION_START = path.resolve(here, '../dist/hooks/session-start.js');
const USER_PROMPT = path.resolve(here, '../dist/hooks/user-prompt-submit.js');
const SESSION_END = path.resolve(here, '../dist/hooks/session-end.js');
const built = [SESSION_START, USER_PROMPT, SESSION_END].every(f => fs.existsSync(f));
if (process.env.CI && !built) throw new Error('dist/ missing — run `npm run build` before the e2e tests');

const roots: string[] = [];
afterEach(() => {
  while (roots.length) {
    try { fs.rmSync(roots.pop()!, { recursive: true, force: true }); } catch { /* noop */ }
  }
});

const tmp = (prefix: string) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(d);
  return d;
};

/** 대화 세션 환경 — 시험을 돌리는 쪽이 헤드리스(ops-hub 자동 실행)여도 State 머리가 바뀌지 않게 */
function env(ws: string): NodeJS.ProcessEnv {
  const home = path.join(ws, 'home');
  const e: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  delete e.CLAUDE_CODE_ENTRYPOINT;
  for (const k of Object.keys(e)) if (k.startsWith('PASSBATON_')) delete e[k];
  return e;
}

function hook(file: string, ws: string, payload: Record<string, unknown>): string {
  const r = spawnSync('node', [file], { input: JSON.stringify(payload), encoding: 'utf-8', env: env(ws) });
  expect(r.status, `${path.basename(file)} exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

/** 파일을 쓰지 않는 대화 턴 — 트랜스크립트는 작업 폴더 **밖**에 둔다(그 쓰기가 「일한 증거」 가 되지 않게) */
class Convo {
  lines: unknown[] = [];
  n = 0;
  readonly file: string;
  constructor(readonly ws: string, readonly sid: string) {
    this.file = path.join(tmp('pb-l74r-tx-'), `${sid}.jsonl`);
  }
  turn(prompt: string, answer: string) {
    const pid = `${this.sid}-p${++this.n}`;
    hook(USER_PROMPT, this.ws, { cwd: this.ws, session_id: this.sid, prompt_id: pid, prompt });
    this.lines.push({ uuid: `${pid}-u`, type: 'user', message: { role: 'user', content: prompt } });
    this.lines.push({ uuid: `${pid}-a`, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: answer }] } });
    fs.writeFileSync(this.file, this.lines.map(l => JSON.stringify(l)).join('\n') + '\n');
    hook(SESSION_END, this.ws, { cwd: this.ws, session_id: this.sid, prompt_id: pid, transcript_path: this.file, last_assistant_message: answer });
  }
}

/** 카드에서 한 절(머리 줄부터 다음 빈 줄까지) */
const section = (out: string, head: string) => {
  const at = out.indexOf(head);
  return at < 0 ? '' : out.slice(at, out.indexOf('\n\n', at) < 0 ? undefined : out.indexOf('\n\n', at));
};

const OLD_FACT = 'OLD-FACT 십일월 행사 장면 정리를 마쳤습니다.';
const NEW_FACT = 'NEW-FACT 십이월 질문에 답했습니다.';

describe.skipIf(!built)('L-74 recurrence — State from an old active_context while Recent is fresh', () => {
  it('a no-evidence turn leaves active_context old; the card warns on State only', () => {
    const ws = tmp('pb-l74r-');
    fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'home'), { recursive: true });
    const dbPath = path.join(ws, '.claude', 'sessions.db');
    // Hooks alone never create the full schema (the MCP server / PostToolUse do) — start from a migrated DB like a real install.
    { const d0 = new Database(dbPath); migrateSchema(d0); d0.close(); }

    hook(SESSION_START, ws, { cwd: ws, session_id: 's1' });
    const c = new Convo(ws, 's1');
    c.turn('행사 장면 정리', OLD_FACT);                      // 첫 State(이전 State 없음 → 적힌다)

    let db = new Database(dbPath);
    db.prepare("UPDATE active_context SET updated_at = datetime('now', '-33 days')").run();
    db.prepare("UPDATE sessions SET timestamp = datetime('now', '-33 days')").run();
    db.close();

    c.turn('질문 하나', NEW_FACT);                            // 파일을 쓰지 않은 턴 — sessions 행만 새로

    // 원인: Stop 이 증거 없는 턴에서 active_context 를 그대로 둔다(시각도 글도)
    db = new Database(dbPath, { readonly: true });
    const ac = db.prepare("SELECT current_state, ROUND(julianday('now') - julianday(updated_at)) AS days FROM active_context").get() as
      { current_state: string; days: number };
    const newest = db.prepare("SELECT last_work, ROUND(julianday('now') - julianday(timestamp)) AS days FROM sessions ORDER BY timestamp DESC, id DESC LIMIT 1").get() as
      { last_work: string; days: number };
    db.close();
    expect(ac.current_state).toContain('OLD-FACT');
    expect(ac.days).toBe(33);
    expect(newest.last_work).toContain('NEW-FACT');
    expect(newest.days).toBe(0);

    const out = hook(SESSION_START, ws, { cwd: ws, session_id: 's2' });
    const state = section(out, '📍 **');
    expect(state).toContain('OLD-FACT');                                   // State 는 낡은 active_context (양성)
    expect(state).toMatch(/⚠ \*\*Stale\*\* — this record is 33\.0 days old/); // … 그리고 경고가 붙는다
    const recent = section(out, '## Recent Sessions');
    expect(recent).toContain('NEW-FACT');                                  // Recent 는 새 행 (양성)
    expect(recent).not.toContain('newest record is');                      // … 그래서 Recent 머리에는 경고 없음
  });
});
