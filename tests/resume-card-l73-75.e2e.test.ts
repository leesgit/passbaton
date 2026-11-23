// L-73 · L-74 (2026-11-24 · rebirth-life compact 재개 · 평가지 V1·V2) — 회귀 시험
//
// L-73: compact 카드가 「Last human request: not identified」 였는데 압축 직전에 실제 사람 요청이 있었다.
//   실측(그 세션 트랜스크립트 · 읽기 전용): 사람 요청 뒤 압축 경계까지 422 줄 · 그중 대화 줄 129 · 나머지는 호스트 장부 줄
//   (api-request·mode·queue-operation·last-prompt·attachment …). PreCompact 창 = 마지막 200 **날 줄** → 사람 요청이 창 밖.
// L-74: routing.record = target 인 세션의 compact 카드가 State·Recent 를 **루트** 이름으로 읽어, 라우팅된 작업 대신
//   루트에 남은 5 일 묵은 다른 작업을 「Last recorded state」 로 냈다 · 낡음 경고 없음.
//
// 거짓 초록 방지: 각 음성 단언 옆에 같은 출력의 양성 단언을 둔다(훅이 죽어도 「없음」 은 통과하므로).

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { snapshotHandover } from '../src/utils/handover.js';
import { staleAge } from '../src/utils/db-age.js';
import type { TranscriptLine } from '../src/utils/compact-id.js';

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

// ── L-73 ─────────────────────────────────────────────────────────────

let n = 0;
const id = () => `u${++n}`;
const human = (text: string): TranscriptLine => ({ uuid: id(), type: 'user', message: { role: 'user', content: text } });
const reply = (text: string): TranscriptLine => ({ uuid: id(), type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const toolUse = (file: string): TranscriptLine => ({ uuid: id(), type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: { file_path: file } }] } });
const toolResult = (): TranscriptLine => ({ uuid: id(), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } });
const notify = (): TranscriptLine => ({ uuid: id(), type: 'user', message: { role: 'user', content: '<task-notification>\n<task-id>bx</task-id>\n<status>completed</status>\n</task-notification>' } });
/** 호스트가 같은 파일에 쓰는 장부 줄 — 대화가 아니다(실측 종류 그대로) */
const BOOK = ['api-request', 'api-request-blob', 'mode', 'permission-mode', 'session-owner', 'queue-operation', 'ai-title', 'attachment', 'system'];
const book = (k: number): TranscriptLine => ({ type: BOOK[k % BOOK.length], ...(k % 3 === 0 ? { uuid: id() } : {}) });

const REQ = '잠깐 게임이 버벅이는데 cpu랑 램 사용율 너무 높지않게 해줘';

/** 사람 요청 1 개 → 도구 왕복·알림·장부 줄로 날 줄 400 개 이상 → 압축 직전(실측 모양). */
function longTail(): TranscriptLine[] {
  const out: TranscriptLine[] = [reply('이전 작업을 마쳤습니다.'), human(REQ)];
  for (let t = 0; t < 40; t++) {
    out.push(toolUse(`docs/f${t}.md`), toolResult());
    for (let k = 0; k < 8; k++) out.push(book(t * 8 + k));
    if (t % 4 === 0) out.push(notify());
  }
  out.push(reply('부하를 낮춘 설정으로 바꿨습니다.'));
  return out;
}

describe('L-73 — the last human request survives a tail full of host bookkeeping lines', () => {
  it('finds the request even when it is more than 200 raw lines before the compaction', () => {
    const lines = longTail();
    const idx = lines.findIndex(l => (l.message?.content as unknown) === REQ);
    expect(lines.length - idx).toBeGreaterThan(200);           // the fixture really puts the request outside the old window
    const s = snapshotHandover(lines, [process.cwd()]);
    expect(s.handover).not.toBeNull();
    expect(s.handover!.request).toBe(REQ);
    expect(s.handover!.pending).toBe(false);                   // an assistant text came after it
    expect(s.handover!.activeFile).toMatch(/docs[\\/]f39\.md/); // the newest tool path still wins
  });

  it('only looks after the last compaction boundary — an older request is not revived', () => {
    const lines = [human('경계 앞의 옛 요청'), { uuid: id(), type: 'system', subtype: 'compact_boundary' } as TranscriptLine,
      ...Array.from({ length: 300 }, (_, k) => book(k)), notify(), reply('알림 처리했습니다.')];
    const s = snapshotHandover(lines, [process.cwd()]);
    expect(s.handover).not.toBeNull();                         // a handover is produced (positive) …
    expect(s.handover!.request).toBeNull();                    // … but with no request: 「not identified」 stays correct
  });

  it('an unreadable line after the request still blocks the handover (PB144-01 kept)', () => {
    const lines = longTail();
    lines.splice(lines.length - 50, 0, { __broken: true });
    expect(snapshotHandover(lines, [process.cwd()]).handover).toBeNull();
  });
});

// ── L-74 (unit) ──────────────────────────────────────────────────────

describe('L-74 — staleAge', () => {
  const now = Date.parse('2026-11-24T01:00:00Z');
  it('warns past 24 hours, in days past 48 hours', () => {
    expect(staleAge('2026-11-19 08:54:04', now)).toBe('4.7 days old');
    expect(staleAge('2026-11-22 21:00:00', now)).toBe('28 hours old');
  });
  it('does not warn inside 24 hours, for future times, or for times it cannot read', () => {
    expect(staleAge('2026-11-23 18:05:11', now)).toBeNull();
    expect(staleAge('2026-11-25 00:00:00', now)).toBeNull();
    expect(staleAge('2026-11-19T08:54:04', now)).toBeNull();
    expect(staleAge(null, now)).toBeNull();
  });
});

// ── L-74 (hooks) ─────────────────────────────────────────────────────

function workspace() {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-l74-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game-a');
  fs.mkdirSync(path.join(proj, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'docs', 'HANDOFF.md'), '# 최신\n- game-a 카드\n');
  fs.writeFileSync(path.join(proj, '.claude', 'passbaton.config.json'),
    JSON.stringify({ continuity: { sources: [{ path: 'docs/HANDOFF.md', lines: 5, label: 'HANDOFF' }] } }));
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'home'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'mono', workspaces: ['apps/*'] }));
  fs.writeFileSync(path.join(ws, '.claude', 'passbaton.config.json'),
    JSON.stringify({ routing: { commands: { '/ga': 'apps/game-a', '/home': '.' }, record: 'target' } }));
  return { ws, dbPath: path.join(ws, '.claude', 'sessions.db') };
}

function hook(file: string, ws: string, payload: Record<string, unknown>): string {
  const home = path.join(ws, 'home');
  const r = spawnSync('node', [file], { input: JSON.stringify(payload), encoding: 'utf-8',
    env: { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home } });
  expect(r.status, `${path.basename(file)} exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

class Convo {
  lines: unknown[] = [];
  n = 0;
  constructor(readonly ws: string, readonly sid: string) {}
  get file() { return path.join(this.ws, `${this.sid}.jsonl`); }
  turn(prompt: string, answer: string) {
    const pid = `${this.sid}-p${++this.n}`;
    hook(USER_PROMPT, this.ws, { cwd: this.ws, session_id: this.sid, prompt_id: pid, prompt });
    this.lines.push({ uuid: `${pid}-u`, type: 'user', message: { role: 'user', content: prompt } });
    this.lines.push({ uuid: `${pid}-a`, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: answer }] } });
    fs.writeFileSync(this.file, this.lines.map(l => JSON.stringify(l)).join('\n') + '\n');
    hook(SESSION_END, this.ws, { cwd: this.ws, session_id: this.sid, prompt_id: pid, transcript_path: this.file, last_assistant_message: answer });
  }
}

const ROOT_FACT = 'ROOT-FACT 루트 쪽 행사 장면 정리를 끝냈습니다.';
const A_FACT = 'GAMEA-FACT 게임 A 의 R2 판정 결과를 기록했습니다.';

/** 카드에서 한 절(머리 줄부터 다음 빈 줄까지) */
const section = (out: string, head: string) => {
  const at = out.indexOf(head);
  return at < 0 ? '' : out.slice(at, out.indexOf('\n\n', at) < 0 ? undefined : out.indexOf('\n\n', at));
};

describe.skipIf(!built)('L-74 — a routed compact card reads State and Recent from the routed project', () => {
  it('compact at the root of a session routed with record = target shows the routed work, not the root rows', () => {
    const { ws } = workspace();
    hook(SESSION_START, ws, { cwd: ws, session_id: 's1' });
    const c = new Convo(ws, 's1');
    c.turn('루트 일 정리', ROOT_FACT);
    c.turn('/ga 이어서', A_FACT);
    const out = hook(SESSION_START, ws, { cwd: ws, session_id: 's1', source: 'compact', transcript_path: c.file });
    expect(out).toContain('<routed-context project="game-a"');            // routed block is there (positive)
    const state = section(out, '📍 **Last recorded state**');
    expect(state).toContain('GAMEA-FACT');
    expect(state).toContain('routed project game-a');
    expect(state).not.toContain('ROOT-FACT');
    const recent = section(out, '## Recent Sessions');
    expect(recent).toContain('GAMEA-FACT');
    expect(recent.split('\n')[0]).toBe('## Recent Sessions');                 // the header line itself is unchanged
    expect(recent.split('\n')[1]).toBe('  _(routed project game-a)_');
    expect(recent).not.toContain('ROOT-FACT');
    expect(state).not.toContain('Stale');                                  // fresh rows: no warning
  });

  it('a new root session (no route) still reads the root rows — default unchanged', () => {
    const { ws } = workspace();
    hook(SESSION_START, ws, { cwd: ws, session_id: 's1' });
    const c = new Convo(ws, 's1');
    c.turn('루트 일 정리', ROOT_FACT);
    c.turn('/ga 이어서', A_FACT);
    const out = hook(SESSION_START, ws, { cwd: ws, session_id: 's2' });
    expect(out).toContain('ROOT-FACT');
    expect(out).not.toContain('GAMEA-FACT');
    expect(out).not.toContain('routed project');
  });

  it('a record more than 24 hours old carries a stale warning on State and on the Recent header', () => {
    const { ws, dbPath } = workspace();
    hook(SESSION_START, ws, { cwd: ws, session_id: 's1' });
    const c = new Convo(ws, 's1');
    c.turn('/ga 이어서', A_FACT);
    const db = new Database(dbPath);
    db.prepare("UPDATE sessions SET timestamp = datetime('now', '-5 days')").run();
    db.prepare("UPDATE active_context SET updated_at = datetime('now', '-5 days')").run();
    db.close();
    const out = hook(SESSION_START, ws, { cwd: ws, session_id: 's1', source: 'compact', transcript_path: c.file });
    const state = section(out, '📍 **Last recorded state**');
    expect(state).toContain('GAMEA-FACT');
    expect(state).toMatch(/⚠ \*\*Stale\*\* — this record is 5\.0 days old/);
    expect(section(out, '## Recent Sessions').split('\n')[1]).toBe('  _(routed project game-a · ⚠ newest record is 5.0 days old)_');
  });
});
