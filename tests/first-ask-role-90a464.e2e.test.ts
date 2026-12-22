// T261222-90a464 (#76 · 루트 cwd 자동 세션에 다른 작업 State) — 작업 신호 환경변수 없이 본체 cwd 에서 도는 manager·pbaudit 세션은
//   이번 세션의 첫 요청(`# 역할: X` · `작업 ID: T…`)으로 같은 역할의 최신 행을 State 로 먼저 쓴다. 없으면 none (other role) · Recent 도 같은 신호(T261222-e19f02).
//   표본: 7854f98d(pbaudit 카드에 manager State) · bb9876e2(manager 카드에 og.png developer State). HOME 격리(L-53).

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { migrateSchema } from '../src/db/migrate.js';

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

const SIGNALS = ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'PASSBATON_TASK', 'PASSBATON_TASK_KEY', 'PASSBATON_TASK_ROLE',
  'PASSBATON_SCOPE', 'CLAUDE_CODE_ENTRYPOINT', 'OPS_DATA'];
const AUD = 'pbaudit 표본 7개를 채점했습니다 — V2 PASS 는 5/7 입니다.';
const MGR = 'manager 결론: 새 작업은 만들지 않고 기존 큐만 정리합니다.';
const DEV = 'og.png 를 새 이미지로 바꿨고 메타 태그 경로를 고쳤습니다.';

const OWN = '같은 작업 ID 의 앞선 실행 — 채점 기준표를 먼저 정리했습니다.';

type Opts = { ownIntent?: string; transcriptAsk?: string; ownTaskRow?: boolean };

/** 본체 cwd · 작업 신호 없음 · pbaudit(01:00) · manager(01:30) · developer og.png(02:00 · active_context) */
function card(o: Opts): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-90a4-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, user_intent, file_coverage, workspace_writes, modified_files, session_id)
    VALUES ('game', ?, ?, 'unknown', ?, ?, '[]', ?, ?)`);
  const cov = JSON.stringify({ source: 'turn_scoped', checkout: null });
  ins.run(AUD, '2026-12-22 01:00:00', '# 역할: pbaudit\n- 작업 ID: T261222-aaa001', cov, '["docs/audit.md"]', 'old-p');
  ins.run(MGR, '2026-12-22 01:30:00', '# 역할: manager\n- 작업 ID: T261222-bbb001', cov, '["docs/queue.md"]', 'old-m');
  ins.run(DEV, '2026-12-22 02:00:00', '# 역할: developer\n- 작업 ID: T261222-ccc001', cov, '["public/og.png"]', 'old-d');
  if (o.ownTaskRow) ins.run(OWN, '2026-12-22 00:45:00', '# 역할: pbaudit\n- 작업 ID: T261222-aaa999',
    JSON.stringify({ source: 'turn_scoped', checkout: null, taskId: 'T261222-aaa999' }), '[]', 'old-own');
  if (o.ownIntent) ins.run('이번 세션의 앞선 턴 — 관련 기록을 읽고 계획만 세웠습니다.', '2026-12-22 00:30:00', o.ownIntent, cov, '[]', 'S-cur');
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(DEV, '2026-12-22 02:00:00');
  db.close();
  let transcript: string | undefined;
  if (o.transcriptAsk) {
    transcript = path.join(ws, 't.jsonl');
    fs.writeFileSync(transcript, [
      { type: 'user', uuid: 'u0', isMeta: true, message: { role: 'user', content: 'caveat' } },
      { type: 'user', uuid: 'u1', message: { role: 'user', content: o.transcriptAsk } },
    ].map(l => JSON.stringify(l)).join('\n') + '\n');
  }
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of SIGNALS) delete env[k];
  const input: Record<string, string> = { cwd: proj, session_id: 'S-cur', source: 'startup' };
  if (transcript) input.transcript_path = transcript;
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify(input), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

const stateBlock = (out: string) => {
  const ls = out.split(/\r?\n/);
  const at = ls.findIndex(l => l.startsWith('📍'));
  if (at < 0) return '';
  const end = ls.findIndex((l, i) => i > at && (l.trim() === '' || l.startsWith('## ')));
  return ls.slice(at, end < 0 ? undefined : end).join('\n');
};

describe.skipIf(!built)('T261222-90a464 첫 요청의 역할로 State 고르기(루트 cwd 자동 세션)', () => {
  it('pbaudit(트랜스크립트 첫 요청): State = pbaudit 행 · manager·developer 결론 아님', () => {
    const s = stateBlock(card({ transcriptAsk: '# 역할: pbaudit\n\n- 작업 ID: T261222-aaa999\n- 제목: 재개 카드 채점' }));
    expect(s).toContain(AUD);
    expect(s).toContain('Earlier state of role pbaudit');
    expect(s).toContain('same role (pbaudit)');
    expect(s).not.toContain(MGR);
    expect(s).not.toContain(DEV);
  });

  it('manager(같은 세션 ID 의 앞선 요청): State = manager 행 · og.png developer 결론 아님', () => {
    const s = stateBlock(card({ ownIntent: '# 역할: manager\n- 작업 ID: T261222-bbb999' }));
    expect(s).toContain(MGR);
    expect(s).toContain('Earlier state of role manager');
    expect(s).not.toContain(DEV);
    expect(s).not.toContain(AUD);
  });

  // T261222-e19f02 (L-74 재발 · 4/14): 같은 역할 행이 없으면 다른 역할 결론으로 채우지 않는다(환경변수 역할 경로와 같은 none)
  it('같은 역할 행이 없으면: State = none (other role) · 다른 역할 결론 아님', () => {
    const s = stateBlock(card({ transcriptAsk: '# 역할: qa\n- 작업 ID: T261222-ddd999' }));
    expect(s).toContain('State of role qa');
    expect(s).toContain('none (other role)');
    expect(s).not.toContain(DEV);
    expect(s).not.toContain(MGR);
    expect(s).not.toContain(AUD);
  });

  it('Recent(T261222-e19f02): 첫 요청 역할 행을 앞으로 · 다른 역할 행엔 [other automated task]', () => {
    const out = card({ transcriptAsk: '# 역할: pbaudit\n- 작업 ID: T261222-aaa999' });
    const at = out.indexOf('## Recent Sessions');
    expect(at).toBeGreaterThan(-1);
    const recent = out.slice(at).split(/\r?\n/);
    expect(recent.join('\n')).toContain('same role (pbaudit) first');
    const rows = recent.filter(l => l.startsWith('- ['));
    expect(rows[0]).toContain('role pbaudit');
    expect(rows[0]).not.toContain('[other automated task]');
    expect(rows.slice(1).every(l => l.includes('[other automated task]'))).toBe(true);
  });

  it('Recent(T261222-e19f02): 첫 요청 작업 ID 행이 있으면 같은 작업 ID 행만', () => {
    const out = card({ transcriptAsk: '# 역할: pbaudit\n- 작업 ID: T261222-aaa999', ownTaskRow: true });
    const s = stateBlock(out);
    expect(s).toContain(OWN);
    const recent = out.slice(out.indexOf('## Recent Sessions'));
    expect(recent).toContain('same task (T261222-aaa999) only');
    expect(recent).not.toContain(MGR.slice(0, 20));
    expect(recent).not.toContain(DEV.slice(0, 20));
  });

  it('사람 대화(역할 줄 없음): 기존 동작 — 역할 라벨·다른 작업 줄 없음', () => {
    const s = stateBlock(card({ transcriptAsk: 'og 이미지가 안 바뀌는 것 같은데 봐줘' }));
    expect(s).toContain(DEV);
    expect(s).not.toContain('Earlier state of role');
    expect(s).not.toContain('Last record of another task');
  });
});
