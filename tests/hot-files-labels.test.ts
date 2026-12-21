// Hot files 이름 겹침 구별 (ops-hub T261222-ae7c42)
//
// 계약: 겹침이 없으면 파일 이름만. 같은 이름이 서로 다른 경로에 있으면 상위 폴더를 겹치지 않을 때까지 붙인다.
// 역검증: 경로를 잘라 파일 이름만 남기면(split().pop()) 「같은 이름 3개」 시험이 빨개져야 한다.

import { describe, it, expect } from 'vitest';
import { hotFileLabels } from '../src/utils/hot-files.js';

describe('hotFileLabels', () => {
  it('같은 이름 3개 → 모두 다른 표시 이름(상위 폴더 붙임)', () => {
    const labels = hotFileLabels([
      'C:\\work\\apps\\web\\public\\index.html',
      'C:\\work\\apps\\admin\\public\\index.html',
      '/home/u/site/index.html',
    ]);
    expect(labels).toEqual(['web/public/index.html', 'admin/public/index.html', 'site/index.html']);
    expect(new Set(labels).size).toBe(3);
    for (const l of labels) expect(l.endsWith('index.html')).toBe(true);
  });

  it('겹침 없음 → 파일 이름만', () => {
    expect(hotFileLabels([
      'C:\\work\\src\\hooks\\session-start.ts',
      '/repo/src/hooks/session-end.ts',
      'README.md',
    ])).toEqual(['session-start.ts', 'session-end.ts', 'README.md']);
  });

  it('겹치는 것만 늘리고 나머지는 파일 이름 그대로', () => {
    expect(hotFileLabels([
      '/a/x/index.html',
      '/a/y/index.html',
      '/a/y/app.ts',
    ])).toEqual(['x/index.html', 'y/index.html', 'app.ts']);
  });

  it('워크트리 사본처럼 꼬리가 길게 같아도 구별된다', () => {
    const labels = hotFileLabels([
      'C:\\r\\.ops-wt\\T1\\src\\hooks\\session-start.ts',
      'C:\\r\\.ops-wt\\T2\\src\\hooks\\session-start.ts',
    ]);
    expect(labels).toEqual(['T1/src/hooks/session-start.ts', 'T2/src/hooks/session-start.ts']);
  });

  it('구분자만 다른 같은 경로는 같은 이름(끝없이 늘지 않음)', () => {
    expect(hotFileLabels(['C:\\a\\b.ts', 'C:/a/b.ts'])).toEqual(['b.ts', 'b.ts']);
  });
});
