// L-76 — Stop 의 커밋 요약은 이번 턴(마지막 실제 사람 발화 이후)의 것만, 최신 순
//
// 고치기 전: 트랜스크립트 전체의 커밋을 넣은 순서대로 slice(0,5) → slice(0,3) 해서, 긴 세션은 세션 첫 커밋이
// 며칠간 last_work·State 에 굳었다(12-19~12-21 표본: 13 개 카드가 모두 12-19 커밋).
// 역검증: 턴 경계를 빼거나 옛 순서로 고르면 첫 시험의 last_work 가 첫 커밋이 되어 빨강.

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SESSION_END = path.resolve(here, '../dist/hooks/session-end.js');
const built = fs.existsSync(SESSION_END);
if (process.env.CI && !built) throw new Error('dist/ missing — run `npm run build` before the e2e tests');

const roots: string[] = [];
afterEach(() => {
  while (roots.length) {
    try { fs.rmSync(roots.pop()!, { recursive: true, force: true }); } catch { /* noop */ }
  }
});

function workspace() {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-l76-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'mono', workspaces: ['apps/*'] }));
  return { ws, proj, dbPath: path.join(ws, '.claude', 'sessions.db') };
}

type Line = { user: string } | { commit: string } | { text: string } | { toolResult: string };
const user = (s: string): Line => ({ user: s });
const commit = (s: string): Line => ({ commit: s });
const text = (s: string): Line => ({ text: s });
const toolResult = (s: string): Line => ({ toolResult: s });

function stop(ws: string, proj: string, entries: Line[]): void {
  const lines = entries.map((e, i) => {
    if ('user' in e) return { uuid: `u${i}`, type: 'user', message: { role: 'user', content: e.user } };
    if ('toolResult' in e) {
      return { uuid: `r${i}`, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `c${i - 1}`, content: e.toolResult }] } };
    }
    const content = 'commit' in e
      ? [{ type: 'tool_use', id: `c${i}`, name: 'Bash', input: { command: `git commit -m "${e.commit}"` } }]
      : [{ type: 'text', text: e.text }];
    return { uuid: `a${i}`, type: 'assistant', message: { role: 'assistant', content } };
  });
  const t = path.join(ws, `t-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(t, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws };
  delete env.PASSBATON_ROLE;
  const r = spawnSync('node', [SESSION_END], {
    input: JSON.stringify({ cwd: proj, session_id: 'L76', transcript_path: t }), encoding: 'utf-8', env,
  });
  expect(r.status, `session-end exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
}

function lastRow(dbPath: string) {
  const db = new Database(dbPath, { readonly: true });
  const r = db.prepare("SELECT last_work, summary_source FROM sessions WHERE project = 'game' ORDER BY id DESC").get() as
    { last_work: string; summary_source: string | null } | undefined;
  db.close();
  return r;
}

const OLD = [
  'fix(rl): rival board 점수 정렬이 뒤집히던 것 고침',
  'feat(rl): 시즌 보상 표를 서버에서 읽게 바꿈',
  'fix(rl): 매칭 대기열이 두 번 들어가던 것 막음',
  'chore(rl): 랭크 아이콘 경로 정리하고 캐시 지움',
  'feat(rl): 관전 모드에 지연 표시를 붙였음',
];
const NEW = 'feat(webhook): 결제 웹훅 서명 검증을 붙였다';

/** 30 줄 이상: 옛 턴 다섯에 커밋 하나씩 + 잡담, 마지막 턴에 새 커밋 하나 */
function longSession(lastTurn: Line[]): Line[] {
  const out: Line[] = [];
  OLD.forEach((c, i) => {
    out.push(user(`랭크 작업 ${i + 1} 진행해줘`));
    out.push(text(`작업 ${i + 1} 을 살펴보는 중입니다.`));
    out.push(commit(c));
    out.push(toolResult(`[main ${i}abc] ${c}`));
    out.push(text(`작업 ${i + 1} 커밋했습니다.`));
    out.push(text(`다음 단계로 넘어갈 준비가 됐습니다 (${i + 1}).`));
  });
  return [...out, ...lastTurn];
}

describe.skipIf(!built)('L-76 커밋 요약 = 이번 턴 · 최신 순', () => {
  it('긴 세션(커밋 5 + 새 턴 커밋 1) → last_work 는 새 턴 커밋', () => {
    const { ws, proj, dbPath } = workspace();
    const entries = longSession([
      user('사주 웹훅 서명 검증 붙여줘'),
      text('웹훅 핸들러를 고칩니다.'),
      commit(NEW),
      toolResult(`[main fff] ${NEW}`),
      text('커밋했습니다.'),
    ]);
    expect(entries.length).toBeGreaterThanOrEqual(30);
    stop(ws, proj, entries);
    const r = lastRow(dbPath);
    expect(r).toMatchObject({ last_work: NEW, summary_source: 'commit' });
    for (const c of OLD) expect(r?.last_work).not.toContain(c);
  });

  it('이번 턴에 커밋이 없으면 옛 턴 커밋을 가져오지 않는다', () => {
    const { ws, proj, dbPath } = workspace();
    stop(ws, proj, longSession([user('지금 브랜치 이름만 알려줘'), text('ops-next 입니다.')]));
    const r = lastRow(dbPath);
    expect(r?.summary_source).not.toBe('commit');
    for (const c of OLD) expect(r?.last_work ?? '').not.toContain(c);
  });

  it('한 턴 안의 여러 커밋은 도구 결과 줄로 끊기지 않고, 최신 커밋이 앞에 온다', () => {
    const { ws, proj, dbPath } = workspace();
    stop(ws, proj, [
      user('두 개 고치고 각각 커밋해줘'),
      commit(OLD[0]),
      toolResult('[main a1] ok'),
      commit(NEW),
      toolResult('[main a2] ok'),
      text('둘 다 커밋했습니다.'),
    ]);
    expect(lastRow(dbPath)?.last_work).toBe(`${NEW}; ${OLD[0]}`);
  });
});
