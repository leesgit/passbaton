// Hot files 이름 겹침 구별 (ops-hub T261222-ae7c42)
//
// 계약: 겹침이 없으면 파일 이름만. 같은 이름이 서로 다른 경로에 있으면 상위 폴더를 겹치지 않을 때까지 붙인다.
// 역검증: 경로를 잘라 파일 이름만 남기면(split().pop()) 「같은 이름 3개」 시험이 빨개져야 한다.

import { describe, it, expect } from 'vitest';
import { hotFileLabels, mergeHotPaths } from '../src/utils/hot-files.js';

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

// T261222-427008: card showed session-start.ts 16x/15x/13x/11x/11x (one per worktree copy).
// Reverse check: without mergeHotPaths the "five worktree copies" test yields 5 rows and repeated labels.
describe('mergeHotPaths', () => {
  it('worktree copies of the same file merge into one row (counts summed)', () => {
    const rows = [
      { file_path: 'C:\\r\\.ops-wt\\T261222-aaaaaa\\src\\hooks\\session-start.ts', access_count: 16 },
      { file_path: 'C:\\r\\.ops-wt\\T261222-bbbbbb\\src\\hooks\\session-start.ts', access_count: 15 },
      { file_path: 'C:\\r\\src\\hooks\\session-start.ts', access_count: 13 },
      { file_path: 'C:\\r\\.ops-wt\\feature-x\\src\\hooks\\session-start.ts', access_count: 11 },
      { file_path: 'C:\\r\\src\\hooks\\session-end.ts', access_count: 11 },
    ];
    const merged = mergeHotPaths(rows);
    expect(merged).toEqual([
      { file_path: 'C:/r/src/hooks/session-start.ts', access_count: 55 },
      { file_path: 'C:/r/src/hooks/session-end.ts', access_count: 11 },
    ]);
    const labels = hotFileLabels(merged.map(m => m.file_path));
    expect(labels).toEqual(['session-start.ts', 'session-end.ts']);
  });

  it('same path differing only by case or separator merges (index.html 4x twice)', () => {
    const merged = mergeHotPaths([
      { file_path: 'C:\\site\\index.html', access_count: 4 },
      { file_path: 'c:/site/index.html', access_count: 4 },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].access_count).toBe(8);
  });

  it('different files with the same name stay separate and get distinct labels', () => {
    const merged = mergeHotPaths([
      { file_path: '/a/web/index.html', access_count: 4 },
      { file_path: '/a/admin/index.html', access_count: 4 },
    ]);
    expect(merged).toHaveLength(2);
    const labels = hotFileLabels(merged.map(m => m.file_path));
    expect(new Set(labels).size).toBe(2);
  });

  it('re-sorts by merged count', () => {
    const merged = mergeHotPaths([
      { file_path: '/r/a.ts', access_count: 10 },
      { file_path: '/r/.ops-wt/T1/b.ts', access_count: 6 },
      { file_path: '/r/b.ts', access_count: 6 },
    ]);
    expect(merged.map(m => m.file_path)).toEqual(['r/b.ts', 'r/a.ts']);
  });
});
