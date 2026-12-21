import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // ★ 워커 스레드가 아니라 자식 프로세스로 돈다. better-sqlite3 은 네이티브
    // 애드온이고, 기본 'threads' 풀에서 여러 워커가 같은 애드온을 올렸다 내리면
    // **종료 시점에 세그폴트가 난다.** 실측(2026-09-08): 전체 스위트가 종료코드
    // 139 로 5회 중 5회 죽었고(변경 전에도 5회 중 3회), `--pool=forks` 로는 3회 중
    // 0회다. 테스트는 전부 통과한 뒤 죽는 형태라 결과만 보면 초록으로 보이지만
    // 종료코드가 139 이므로 CI 는 실패한다.
    pool: 'forks',
    // L-76 확장: 헤드리스 판별(CLAUDE_CODE_ENTRYPOINT=sdk-*)이 시험을 돌린 셸에서 새지 않게 — 자동 작업이
    // `claude -p` 안에서 시험을 돌려도 훅 자식은 대화 카드 기준으로 돈다. 헤드리스 시험은 자식 env 에 직접 넣는다.
    // 같은 이유로 헤드리스→loop opt-in(PASSBATON_HEADLESS_AS_LOOP)도 셸에서 새지 않게 끈다.
    env: { CLAUDE_CODE_ENTRYPOINT: '', PASSBATON_HEADLESS_AS_LOOP: '', PASSBATON_HEADLESS: '' },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/dashboard.ts']
    }
  }
});
