/**
 * 실행 출처 (2.7.3 · Astra reply-154 PB154-A).
 *
 * 랄프 같은 자동 루프는 `PASSBATON_ROLE=loop` 를 내보내고, 훅은 상속된 환경에서 그것을 읽는다.
 *
 * ⛔ 계약:
 *   - 명시된 값만 믿는다. 의미 있는 값은 `loop` · `task` 둘뿐이다.
 *   - 미설정·빈 값·그 밖의 값(`Loop` · `chat` · `1` …) = `unknown`.
 *   - `loop` 가 아니라는 이유로 「대화 세션」 이라고 단정하지 않는다 — 그래서 `chat` 같은 값을 만들지 않는다.
 *   - DB 의 옛 행(칸이 NULL)도 `unknown` 이다. 프롬프트 문구로 과거 행을 재분류하지 않는다.
 *   - ops-next (T261222-2d4fe2): `task` = 서로 독립된 자동 작업(ops-hub 등). loop 처럼 State 를 이어 쓰지 않고,
 *     카드의 State·Recent 를 「다른 작업의 기록」 으로 표시한다. 그 밖의 필터·숨김은 unknown 과 같다. 대소문자 엄격.
 */

export type RunOrigin = 'loop' | 'task' | 'unknown';

export const ORIGIN_ENV = 'PASSBATON_ROLE';

/**
 * ops-next (T261222-31e9d5 · 기본 꺼짐 opt-in): `PASSBATON_ROLE` 을 넘기지 않는 자동 실행기용.
 * 이 값이 정확히 `1` 이고 **`PASSBATON_ROLE` 이 미설정·빈 값**이며 헤드리스(`isHeadless`)일 때만 loop 로 본다.
 * 명시된 다른 값(`chat` · `Loop` …)은 덮지 않는다 — 명시가 추정보다 앞선다. opt-in 이 없으면 기존 계약 그대로.
 * 한 번 켜 두려면 Claude Code settings.json 의 `env` 에 넣는다(훅이 상속한다).
 */
export const HEADLESS_AS_LOOP_ENV = 'PASSBATON_HEADLESS_AS_LOOP';

/**
 * T261222-b6f902 (L-74 재발 3/7 · pbaudit #43): ops-hub 작업 사본 cwd(`…\.ops-wt\<작업>` · `…/.ops-wt/<작업>`).
 * ops-hub 는 `PASSBATON_ROLE` 을 넘기지 않는다 — 그런 사본에서 도는 세션은 자동 작업이므로 loop 로 본다.
 * 바로 아래 조각이 작업 ID 꼴(`T261222-abcdef` · session-start 의 isTaskCheckout 과 같은 꼴)일 때만 — 사람이 만든
 * `.ops-wt/feature-x` 같은 워크트리는 사람 세션 그대로(T261222-2812e2 계약). 사본 안 하위 폴더 cwd 도 같다.
 */
const OPS_WORKTREE_RE = /[\\/]\.ops-wt[\\/]T\d{6}-[0-9a-f]{6}(?:[\\/]|$)/i;

export function isOpsWorktreeCwd(cwd: string | null | undefined): boolean {
  return typeof cwd === 'string' && OPS_WORKTREE_RE.test(cwd);
}

/**
 * 환경에서 이번 프로세스의 출처를 읽는다. 앞뒤 공백만 허용 — 대소문자는 엄격하다.
 * cwd(선택 · 훅 입력의 cwd): `PASSBATON_ROLE` 이 미설정·빈 값이고 cwd 가 ops-hub 작업 사본이면 loop.
 * 명시된 다른 값(`chat` · `Loop` …)은 덮지 않는다. cwd 를 주지 않으면 기존 계약 그대로(process.cwd() 를 몰래 읽지 않는다).
 */
export function readRunOrigin(env: NodeJS.ProcessEnv = process.env, cwd?: string | null): RunOrigin {
  const v = env[ORIGIN_ENV];
  if (typeof v === 'string' && v.trim() === 'loop') return 'loop';
  if (typeof v === 'string' && v.trim() === 'task') return 'task';
  const unset = v === undefined || v.trim() === '';
  if (unset && isOpsWorktreeCwd(cwd)) return 'loop';
  const optIn = env[HEADLESS_AS_LOOP_ENV]?.trim() === '1';
  return unset && optIn && isHeadless(env) ? 'loop' : 'unknown';
}

/**
 * L-76 확장: 이번 프로세스가 **헤드리스(자동) 실행**인가 — Claude Code 는 `claude -p`·SDK 실행에서
 * `CLAUDE_CODE_ENTRYPOINT` 를 `sdk-*`(sdk-cli · sdk-ts · sdk-py)로 둔다. 훅은 그 환경을 물려받는다.
 * ops-hub 자동 작업(워크트리든 본체든)이 여기에 걸린다. 그런 실행의 정본은 작업 프롬프트이고,
 * DB 의 State 는 늘 **다른 실행이 남긴 기록**이다. 미설정·그 밖의 값 = 헤드리스 아님(대화라고 단정하지는 않는다).
 *
 * L-74 재발(T261222-5d040d): 자동 실행기가 직접 알리는 명시 신호 `PASSBATON_HEADLESS=1` 도 받는다 —
 * 실행기(ops-hub 등)가 `CLAUDE_CODE_ENTRYPOINT` 에 기대지 않고 출처를 넘길 수 있게. 값은 정확히 `1`(앞뒤 공백만 허용).
 */
export const HEADLESS_ENV = 'PASSBATON_HEADLESS';

export function isHeadless(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[HEADLESS_ENV]?.trim() === '1') return true;
  const v = env.CLAUDE_CODE_ENTRYPOINT;
  return typeof v === 'string' && v.trim().startsWith('sdk-');
}

/**
 * T261222-83e2af (L-74 자동 실행 변형): 실행기가 넘기는 **작업 키**(선택 · 예: ops-hub 작업 ID·역할).
 * 설정되면 Stop 훅이 sessions.file_coverage.taskKey 에 적고(스키마 변경 없음), SessionStart 는 State·Recent 를
 * 같은 키의 기록으로 한정한다 — 다른 키(다른 역할·다른 작업)의 결론을 이번 실행의 「마지막 상태」 로 싣지 않게.
 * 미설정·빈 값·꼴이 틀린 값 = null(기존 동작). 앞뒤 공백만 허용 · 대소문자 엄격 · 1~120 자 · 공백·제어문자 없음.
 */
export const TASK_KEY_ENV = 'PASSBATON_TASK_KEY';

export function readTaskKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env[TASK_KEY_ENV]?.trim();
  return v && /^[^\s\x00-\x1f\x7f]{1,120}$/.test(v) ? v : null;
}

/**
 * T261222-a68c50 (L-74 재발 · 자동 작업 간 소속): 실행기가 넘기는 **이번 작업의 역할**(선택 · 예: ops-hub 작업 역할 developer·manager).
 * 설정되면 SessionStart 는 State 를 같은 역할(요청 첫 줄 `역할: <role>`)로 적힌 행에서만 고르고, Recent 는 같은 역할 행을 앞에 ·
 * 다른 역할·역할 없는 행엔 꼬리표를 단다. Stop 훅이 따로 적을 칸은 없다(역할은 이미 요청 글에 있다).
 * 미설정·빈 값·꼴이 틀린 값 = null(기존 동작). 꼴은 rowRole 과 같다(영문으로 시작 · 영문·숫자·_- · 31 자 이하).
 */
export const TASK_ROLE_ENV = 'PASSBATON_TASK_ROLE';

export function readTaskRole(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env[TASK_ROLE_ENV]?.trim();
  return v && /^[A-Za-z][A-Za-z0-9_-]{0,30}$/.test(v) ? v : null;
}

/**
 * T261222-7b332d (L-74 재발 · #65 표본 8/8): 실행기가 넘기는 **작업 ID**(선택 · ops-hub 작업 ID 꼴 `T<yymmdd>-<6 hex>`).
 * 설정되면 Stop 훅이 sessions.file_coverage.taskId 에 적고(스키마 변경 없음), SessionStart 는 State·Recent 를
 * 같은 작업 ID 기록(taskId 칸 또는 작업 사본 `.ops-wt/<작업 ID>` 체크아웃)**만**으로 한정한다 — 작업 키·범위·역할보다 앞선다.
 * 미설정·빈 값·꼴이 틀린 값 = null(기존 동작). 앞뒤 공백만 허용.
 */
export const TASK_ID_ENV = 'PASSBATON_TASK';

export function readTaskId(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env[TASK_ID_ENV]?.trim();
  return v && /^T\d{6}-[0-9a-f]{6}$/i.test(v) ? v : null;
}

/**
 * T261222-aa1c1e (pbaudit #66 · 본체 cwd 자동 세션 12/14 에 사람 🔴 지시·다른 프로젝트 Key Memories): ops-hub 작업 세션의 작업 ID 를
 * **한 경로로** 판별한다 — 환경변수 PASSBATON_TASK(본체 cwd 에서도 보인다 · SessionStart 훅은 첫 요청을 못 본다)가 먼저,
 * 없으면 작업 사본 cwd(`.ops-wt/<작업 ID>` · T261222-e69621·b6f902 판별)의 작업 ID. 둘 다 없으면 null(사람 세션 · 기존 동작).
 * 사람이 만든 `.ops-wt/feature-x` 는 작업 ID 꼴이 아니라 null.
 */
export function readOpsTaskId(env: NodeJS.ProcessEnv = process.env, cwd?: string | null): string | null {
  const fromEnv = readTaskId(env);
  if (fromEnv) return fromEnv;
  if (typeof cwd !== 'string') return null;
  const m = /[\\/]\.ops-wt[\\/](T\d{6}-[0-9a-f]{6})(?:[\\/]|$)/i.exec(cwd);
  return m ? m[1] : null;
}

/**
 * T261222-a9c15a (L-74 재발 · 자동 작업 간 소속): 실행기가 넘기는 **실행 범위**(선택 · 예: pbaudit · manager).
 * 설정되면 Stop 훅이 sessions.file_coverage.scope 에 적고(스키마 변경 없음), SessionStart 는 State·Recent 를
 * 같은 범위로 적힌 행**만**으로 제한한다 — 다른 범위(다른 자동 작업)의 결론을 「마지막 상태」 로 싣지 않게.
 * 작업 키(PASSBATON_TASK_KEY)가 있으면 키가 앞선다. 미설정·빈 값·꼴이 틀린 값 = null(기존 동작). 꼴은 작업 키와 같다.
 */
export const SCOPE_ENV = 'PASSBATON_SCOPE';

export function readScope(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env[SCOPE_ENV]?.trim();
  return v && /^[^\s\x00-\x1f\x7f]{1,120}$/.test(v) ? v : null;
}

/** DB 칸 값을 출처로. NULL·모르는 값 = unknown. */
export function originOf(raw: unknown): RunOrigin {
  return raw === 'loop' ? 'loop' : raw === 'task' ? 'task' : 'unknown';
}

/**
 * T261222-d74730 (채점 #64 · Directives 노출 13/14): 이번 프로세스가 **자동 작업**인가 — 사람 Directives 를 싣지 않을 실행.
 * session-start 훅 카드의 directiveSkip 과 같은 신호 묶음: 출처(loop·task · ops-hub 작업 사본 cwd 포함) · 헤드리스 ·
 * 실행기 전용 작업 신호(PASSBATON_TASK_KEY · PASSBATON_SCOPE · PASSBATON_TASK_ROLE). 압축 복구 카드·MCP session_start·
 * auto-context 는 readRunOrigin 만 보거나 아예 안 봐서, 헤드리스·작업 신호만 있는 자동 실행에 사람 지시가 실렸다.
 * 신호 없는 사람 세션 = false(그대로).
 */
export function isAutomatedRun(env: NodeJS.ProcessEnv = process.env, cwd?: string | null): boolean {
  return readRunOrigin(env, cwd) !== 'unknown' || isHeadless(env)
    || readTaskKey(env) !== null || readScope(env) !== null || readTaskRole(env) !== null || readTaskId(env) !== null;
}
