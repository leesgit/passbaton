// PreCompact 복구 카드 Hot files 줄 (ops-hub T261222-d9cbaf)
//
// 계약: SessionStart 와 같은 규칙 — Windows(역슬래시) 경로도 파일 이름만 · 이름이 겹치면 상위 폴더를 붙여 구별.
//       겹침이 없는 '/' 경로는 이전 출력(split('/').pop())과 바이트까지 같다.
// 역검증: pre-compact.ts 의 옛 식(split('/').pop())으로 되돌리면 역슬래시·겹침 시험이 빨개져야 한다.

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { hotFilesRecoveryLine } from '../src/utils/hot-files.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const legacy = (paths: string[]) => `**Hot files**: ${paths.map(p => p.split('/').pop()).join(', ')}`;

describe('hotFilesRecoveryLine (PreCompact)', () => {
  it('역슬래시 경로 → 파일 이름만(절대 경로가 새지 않는다)', () => {
    const line = hotFilesRecoveryLine([
      'C:\\Users\\u\\repo\\src\\hooks\\session-start.ts',
      'C:\\Users\\u\\repo\\src\\hooks\\session-end.ts',
    ]);
    expect(line).toBe('**Hot files**: session-start.ts, session-end.ts');
    expect(line).not.toContain('\\');
    expect(line).not.toContain('C:');
  });

  it('이름 겹침 → 상위 폴더/파일명으로 구별', () => {
    const line = hotFilesRecoveryLine([
      'C:\\r\\.ops-wt\\T1\\src\\hooks\\session-start.ts',
      'C:\\r\\.ops-wt\\T2\\src\\hooks\\session-start.ts',
      '/w/apps/web/index.html',
      '/w/apps/admin/index.html',
      '/w/apps/web/app.ts',
    ]);
    expect(line).toBe('**Hot files**: T1/src/hooks/session-start.ts, T2/src/hooks/session-start.ts, web/index.html, admin/index.html, app.ts');
  });

  it('겹침 없는 / 경로 → 이전 출력과 바이트 동일', () => {
    const paths = ['/repo/src/hooks/pre-compact.ts', '/repo/src/utils/hot-files.ts', 'README.md', '/repo/package.json'];
    const line = hotFilesRecoveryLine(paths);
    expect(Buffer.from(line, 'utf8').equals(Buffer.from(legacy(paths), 'utf8'))).toBe(true);
  });

  it('pre-compact.ts 가 이 함수를 쓴다(옛 split(\'/\').pop() 식 없음)', () => {
    const src = fs.readFileSync(path.resolve(here, '../src/hooks/pre-compact.ts'), 'utf8');
    expect(src).toContain('hotFilesRecoveryLine(hot.map(h => h.file_path))');
    expect(src).not.toContain("file_path.split('/').pop()");
  });
});
