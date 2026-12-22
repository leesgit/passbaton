// T261222-d74730 (채점 #64 · Directives 노출 13/14) — isAutomatedRun: 사람 Directives 를 싣지 않을 자동 실행 판별
//
// 압축 복구 카드·MCP session_start·auto-context 가 readRunOrigin 만 보거나 아예 안 봐서, 헤드리스·작업 신호만 있는
// 자동 실행에 사람 세션 지시가 실렸다. session-start 훅의 directiveSkip 과 같은 신호 묶음인지 본다.
// 변이: isAutomatedRun 에서 작업 신호(readTaskKey·readScope·readTaskRole) 하나를 빼면 해당 줄이 RED.

import { describe, it, expect } from 'vitest';
import { isAutomatedRun } from '../src/utils/run-origin.js';

const HUMAN_CWD = 'C:\\Users\\me\\repo';

describe('isAutomatedRun', () => {
  it('신호 없는 사람 세션은 false(본체·사람 워크트리)', () => {
    expect(isAutomatedRun({}, HUMAN_CWD)).toBe(false);
    expect(isAutomatedRun({}, 'C:\\Users\\me\\repo\\.ops-wt\\feature-x')).toBe(false);
    expect(isAutomatedRun({ PASSBATON_ROLE: 'chat' }, HUMAN_CWD)).toBe(false);
    expect(isAutomatedRun({ CLAUDE_CODE_ENTRYPOINT: 'cli' }, HUMAN_CWD)).toBe(false);
  });

  it('출처(loop·task) · ops-hub 작업 사본 cwd 는 true', () => {
    expect(isAutomatedRun({ PASSBATON_ROLE: 'loop' }, HUMAN_CWD)).toBe(true);
    expect(isAutomatedRun({ PASSBATON_ROLE: 'task' }, HUMAN_CWD)).toBe(true);
    expect(isAutomatedRun({}, 'C:\\Users\\me\\repo\\.ops-wt\\T261222-d74730')).toBe(true);
  });

  it('헤드리스 신호만 있어도 true', () => {
    expect(isAutomatedRun({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, HUMAN_CWD)).toBe(true);
    expect(isAutomatedRun({ PASSBATON_HEADLESS: '1' }, HUMAN_CWD)).toBe(true);
  });

  it('실행기 작업 신호(TASK_KEY · SCOPE · TASK_ROLE)만 있어도 true', () => {
    expect(isAutomatedRun({ PASSBATON_TASK_KEY: 'T261222-d74730' }, HUMAN_CWD)).toBe(true);
    expect(isAutomatedRun({ PASSBATON_SCOPE: 'pbaudit' }, HUMAN_CWD)).toBe(true);
    expect(isAutomatedRun({ PASSBATON_TASK_ROLE: 'developer' }, HUMAN_CWD)).toBe(true);
  });
});
