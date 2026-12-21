import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * 워크스페이스 루트 탐지 — 5개 훅 공용.
 *
 * 우선순위:
 *   1. WORKSPACE_ROOT 환경변수 (서버 쪽 src/db/database.ts 와 동일한 규칙)
 *   2. `apps/` 를 가진 가장 가까운 상위 = 모노레포 루트 — **레포 경계를 넘어서 찾는다**
 *   3. `.claude/sessions.db` 를 가진 가장 가까운 상위 — **레포 경계 안에서만**
 *   4. 레포 루트(.git 을 가진 가장 가까운 상위), 없으면 cwd
 *
 * cwd 가 git 워크트리 안이면 **본체 레포 루트에서** 위 규칙을 적용한다.
 *
 * 어느 순회도 홈 디렉터리를 넘지 않는다.
 *
 * ── 왜 이렇게 비대칭인가 (2026-09-07 감사 실측) ─────────────────────────
 *
 * ★ 2 가 3 보다 먼저, 그리고 별도 순회인 이유
 *   예전 구현은 한 순회에서 두 조건을 레벨마다 번갈아 봤다. 그래서
 *   `apps/<app>/.claude/sessions.db` 가 하나라도 있으면 모노레포 루트에 닿기 전에
 *   거기서 멈췄다. hero-maker 는 그 빈 파일(테이블 0개) 때문에 훅이 265번
 *   발화하고 세션 행이 0건이었다. 훅은 테이블을 만들지 않으므로 INSERT 가
 *   실패하고 fail-soft 로 조용히 넘어간다.
 *
 * ★ 2 는 레포 경계를 넘고 3 은 안 넘는 이유
 *   `apps/kenshi-fantasy` 는 모노레포 안에 있으면서 **자체 git 레포**다. 2 까지
 *   .git 에서 멈추게 하면 그 프로젝트가 모노레포 루트 DB 에서 떨어져 나간다
 *   (실측 450세션). 반대로 3 은 경계를 넘으면 안 된다 — `GitHub/.claude/sessions.db`
 *   같은 상위의 고아 DB 가 형제 프로젝트를 빨아들여, 실제로 프로젝트명이
 *   `GitHub`·`scea4`(윈도우 사용자명)로 기록된 행들이 남았다.
 *
 * ★ 홈 가드에 path.resolve 를 쓰는 이유
 *   `os.homedir()` 는 `C:\Users\x`(역슬래시)를 주는데 cwd 는 슬래시로 들어올 수
 *   있다. 문자열 비교로는 가드가 조용히 통과한다 — 실사용 확인에서 잡혔다.
 */
/**
 * cwd 부터 위로 올라가며 후보 디렉터리를 모은다.
 * **홈 디렉터리와 파일시스템 루트는 후보로 올리지 않는다** — cwd 자체일 때만 예외.
 * `~/.claude/sessions.db` 는 프로젝트 루트가 아니라 탐지 실패가 쌓인 결과물이다.
 */
/**
 * 홈 경계 — `os.homedir()`(HOME/USERPROFILE 환경 변수를 따른다) **와** OS 계정의 실제 프로필.
 * ★ 2.9 (L-53·L-54 · Astra P4 reply-4 P4-100): 환경 변수만 보면 HOME 을 다른 곳으로 돌린 프로세스
 *   (시험 하네스 · 격리 실행)에서 **진짜 프로필**이 경계가 아니게 되어 `C:\Users\<me>\.claude\sessions.db`
 *   까지 올라가 거기에 기록했다(10-26 · 11-06 두 번 실측 — 프로젝트 이름 = 윈도우 사용자명).
 * Windows 는 대소문자를 가리지 않으므로 비교도 그렇게 한다.
 */
function homeGuards(): Set<string> {
  const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const out = new Set<string>();
  try { out.add(norm(os.homedir())); } catch { /* 없으면 건너뛴다 */ }
  try { const h = os.userInfo().homedir; if (h) out.add(norm(h)); } catch { /* 계정 정보 없음(일부 컨테이너) */ }
  return out;
}

function candidateDirs(start: string): string[] {
  const fsRoot = path.parse(start).root;
  const homes = homeGuards();
  const isHome = (p: string) => homes.has(process.platform === 'win32' ? p.toLowerCase() : p);
  const dirs = [start];

  for (let current = start; ; ) {
    const parent = path.dirname(current);
    if (parent === current || isHome(parent) || parent === fsRoot) break;
    dirs.push(parent);
    current = parent;
  }

  return dirs;
}

/**
 * git 워크트리면 본체 레포 루트를 돌려준다. 워크트리가 아니면 null.
 *
 * 워크트리의 `.git` 은 디렉터리가 아니라 `gitdir: <path>` 한 줄이 든 **파일**이다.
 * 이걸 안 따라가면 워크트리가 자기 자신을 워크스페이스로 잡고, `%TEMP%` 안에
 * DB 를 만든 뒤 `worktree remove` 와 함께 통째로 사라진다.
 * `/ashfall-fleet` 이 정확히 그 구조로 돈다 (에이전트 11개, 끝나면 워크트리 제거).
 */
function mainWorktreeRoot(dir: string): string | null {
  const dotGit = path.join(dir, '.git');

  try {
    if (!fs.statSync(dotGit).isFile()) return null; // 디렉터리면 본체 레포다
  } catch {
    return null;
  }

  let gitdir: string;
  try {
    const match = fs.readFileSync(dotGit, 'utf-8').match(/^gitdir:\s*(.+)$/m);
    if (!match) return null;
    gitdir = path.resolve(dir, match[1].trim());
  } catch {
    return null;
  }

  // <main>/.git/worktrees/<name> → <main>
  const marker = path.sep + path.join('.git', 'worktrees') + path.sep;
  const idx = gitdir.indexOf(marker);
  if (idx > 0) return gitdir.slice(0, idx);

  // 폴백: <gitdir>/commondir 가 본체의 .git 을 가리킨다
  try {
    const common = fs.readFileSync(path.join(gitdir, 'commondir'), 'utf-8').trim();
    return path.dirname(path.resolve(gitdir, common));
  } catch {
    return null;
  }
}

/** cwd 가 워크트리 안이면 본체 레포 루트를, 아니면 null. 한 단계만 따라간다. */
function resolveWorktreeMain(start: string): string | null {
  for (const dir of candidateDirs(start)) {
    if (fs.existsSync(path.join(dir, '.git'))) return mainWorktreeRoot(dir);
  }
  return null;
}

/**
 * L-76: cwd 가 속한 **체크아웃** 식별 — git 워크트리면 그 워크트리 폴더 이름, 본체(또는 git 밖)면 null.
 *
 * resolveWorkspaceRoot 는 워크트리를 본체 루트로 접는다(DB 를 한 곳에 모으려고). 그래서 같은 프로젝트 행에
 * 여러 체크아웃의 기록이 섞이고, 워크트리 세션 카드가 다른 체크아웃의 State·Recent 를 「마지막 상태」 로 받았다
 * (pbaudit #2 · 자동 작업 12/12). 행에 이 값을 적어 두고 읽는 쪽이 같은 체크아웃을 먼저 고른다.
 * 서브모듈(.git 파일이지만 worktrees 아래가 아님)은 mainWorktreeRoot 가 null 이라 본체로 본다.
 */
export function checkoutId(cwd: string): string | null {
  for (const dir of candidateDirs(path.resolve(cwd))) {
    if (!fs.existsSync(path.join(dir, '.git'))) continue;
    return mainWorktreeRoot(dir) ? path.basename(dir) : null;
  }
  return null;
}

/**
 * 이 경로가 **워크스페이스가 아니라 임시 작업 디렉터리**인가.
 *
 * ★ 실측(2026-09-08)으로 잡힌 문제다. `codex exec` 를 스크래치패드에서 돌리면
 * detectWorkspaceRoot 의 모든 규칙(.git · apps/ · 기존 sessions.db)이 하나도 안 걸려
 * **스크래치패드 자신이 워크스페이스 루트가 된다.** 그러면 훅이 거기에 `.claude/`
 * 와 빈 DB 를 만들고 쓰기는 실패한다 — Codex(Astra) 쪽이 정확히 그 상태였고,
 * **훅이 12회 발화하는 동안 프로젝트 DB 에 남은 행은 0개였다.**
 *
 * ⛔ 「%TEMP% 하위면 전부 임시」로 판정하지 않는다. 멀티에이전트 워크트리가 거기
 * 생기고 그건 진짜 작업이다. 그래서 **표식이 하나도 없을 때만** 임시로 본다.
 */
export function isEphemeralRoot(root: string): boolean {
  let tmp: string;
  try {
    tmp = path.resolve(os.tmpdir()).toLowerCase();
  } catch {
    return false;
  }

  const resolved = path.resolve(root);
  if (!resolved.toLowerCase().startsWith(tmp + path.sep)) return false;

  // 표식이 하나라도 있으면 진짜 워크스페이스다 (워크트리·클론 등).
  for (const marker of ['.git', 'apps', path.join('.claude', 'sessions.db')]) {
    if (fs.existsSync(path.join(resolved, marker))) return false;
  }

  return true;
}

/**
 * 루트를 **무엇으로** 잡았는지. `cwd` 는 「아무 표식도 못 찾아 그냥 현재 디렉터리」라는 뜻이다.
 *
 * 근거를 돌려주는 이유는 하나다 — **DB 를 새로 만들어도 되는지가 여기에 걸린다.**
 * `~/Downloads` 에서 클로드를 한 번 띄웠다고 거기에 `.claude/sessions.db` 가 생기면 안 된다.
 * 표식 없이 잡힌 루트(`cwd`)에는 아무것도 만들지 않는다.
 */
export type RootReason = 'env' | 'apps' | 'db' | 'git' | 'cwd';

export interface WorkspaceRoot {
  root: string;
  reason: RootReason;
}

export function resolveWorkspaceRoot(cwd: string): WorkspaceRoot {
  if (process.env.WORKSPACE_ROOT) {
    return { root: process.env.WORKSPACE_ROOT, reason: 'env' };
  }

  // 워크트리면 본체 레포에서 판정한다 (아래 규칙들은 본체 기준이어야 뜻이 맞는다)
  const start = resolveWorktreeMain(path.resolve(cwd)) ?? path.resolve(cwd);
  const dirs = candidateDirs(start);

  // 레포 경계 — .git 을 가진 가장 가까운 디렉터리
  const repoRoot = dirs.find((d) => fs.existsSync(path.join(d, '.git'))) ?? null;

  // 2. 모노레포 루트 — 경계를 넘어서 찾는다 (자체 레포인 앱을 떼어내지 않기 위해)
  const monorepo = dirs.find((d) => fs.existsSync(path.join(d, 'apps')));
  if (monorepo) return { root: monorepo, reason: 'apps' };

  // 3. sessions.db — 레포 경계 안에서만 (상위 고아 DB 로 새지 않기 위해)
  for (const d of dirs) {
    if (fs.existsSync(path.join(d, '.claude', 'sessions.db'))) return { root: d, reason: 'db' };
    if (d === repoRoot) break;
  }

  if (repoRoot) return { root: repoRoot, reason: 'git' };
  return { root: start, reason: 'cwd' };
}

export function detectWorkspaceRoot(cwd: string): string {
  return resolveWorkspaceRoot(cwd).root;
}

/**
 * 이 루트에 `sessions.db` 를 **새로 만들어도 되는가.**
 *
 * ★ 왜 필요했나 (2026-09-09, relaydesk G3 로 발견)
 *   훅 다섯 개는 전부 DB 가 없으면 그냥 빠져나간다 — 아무도 만들지 않는다. 만드는 곳은
 *   `src/db/database.ts` 하나뿐인데 그건 `.git` 을 모르고 홈에서 멈추지도 않았다.
 *   그래서 `apps/` 도 없고 DB 도 아직 없는 **평범한 git 레포는 세션이 조용히 사라졌다.**
 *   실패 로그도, 빈 DB 도 남지 않아 알아채기 어려웠다. `~/.claude/sessions.db` 에
 *   `project` 가 윈도우 사용자명인 행 101개가 그 시절의 잔해다.
 *
 * 표식(`apps/`·기존 DB·`.git`)으로 잡힌 루트에만 만든다. 임시 디렉터리는 여전히 제외한다.
 */
export function canBootstrapDb(resolved: WorkspaceRoot): boolean {
  if (resolved.reason === 'cwd') return false;
  return !isEphemeralRoot(resolved.root);
}
