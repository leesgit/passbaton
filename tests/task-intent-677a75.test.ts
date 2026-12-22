// T261222-677a75 (pbaudit #74): 자동 작업 프롬프트의 intent 는 첫 줄(`역할: developer`) 대신 작업 ID·제목 한 줄.
// 사람 요청은 null(호출자가 기존 첫 줄을 그대로 쓴다).

import { describe, it, expect } from 'vitest';
import { taskIntentLine } from '../src/utils/task-intent.js';

const OPS_PROMPT = [
  '# 역할: developer',
  '',
  '너는 Developer Agent 다. 배포 정보가 있는 서비스는 ...',
  '',
  '# 이번 실행 = 구현 모드',
  '- 지금 작업 폴더는 격리된 작업 사본이다(브랜치 ops/T261222-677a75).',
  '',
  '# 이번 작업',
  '- 작업 ID: T261222-677a75',
  '- 서비스: passbaton',
  '- 역할: developer',
  "- 제목: Recent intent 에 요청 첫 줄 대신 '작업 ID·제목' 줄을 우선 표시 (ops-next)",
  '- 목적: ...',
].join('\n');

describe('taskIntentLine', () => {
  it('ops 요청 → 역할 · 작업 ID · 제목 한 줄', () => {
    expect(taskIntentLine(OPS_PROMPT)).toBe(
      "역할: developer · 작업 ID: T261222-677a75 · 제목: Recent intent 에 요청 첫 줄 대신 '작업 ID·제목' 줄을 우선 표시 (ops-next)",
    );
  });

  it('ops 요청의 결과도 맨 앞이 역할 줄이다(rowRole 호환) · 한 줄이다', () => {
    const line = taskIntentLine(OPS_PROMPT) ?? '';
    expect(line).toMatch(/^역할: developer /);
    expect(line).not.toContain('\n');
  });

  it('긴 제목은 120 자에서 자른다', () => {
    const long = 'x'.repeat(200);
    const line = taskIntentLine(`# 역할: manager\n- 작업 ID: T261222-aaaaaa\n- 제목: ${long}`) ?? '';
    expect(line).toBe(`역할: manager · 작업 ID: T261222-aaaaaa · 제목: ${'x'.repeat(120)}…`);
  });

  it('작업 ID·제목이 없는 역할 프롬프트 → null(기존 첫 줄 그대로)', () => {
    expect(taskIntentLine('# 역할: developer\n\n너는 Developer Agent 다.')).toBeNull();
  });

  it('일반(사람) 요청 → null(기존 그대로)', () => {
    expect(taskIntentLine('session-start 카드에서 intent 가 잘 보이게 고쳐줘')).toBeNull();
    expect(taskIntentLine('제목: 이건 사람이 쓴 글\n작업 ID: T261222-677a75')).toBeNull();
  });
});
