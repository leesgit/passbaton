// Hot files 표시 이름 — 파일 이름만 보이되, 이름이 겹치면 상위 폴더를 겹치지 않을 때까지 붙인다.
// 예: a/web/index.html · b/admin/index.html · c/index.html → web/index.html · admin/index.html · c/index.html
// 겹침이 없으면 이전처럼 파일 이름만. 같은 전체 경로는 같은 이름으로 둔다(구별할 것이 없음).

function segmentsOf(p: string): string[] {
  return p.split(/[\\/]/).filter(s => s.length > 0);
}

function labelAt(segs: string[], depth: number): string {
  return segs.slice(Math.max(0, segs.length - depth)).join('/');
}

export function hotFileLabels(paths: readonly string[]): string[] {
  const segs = paths.map(segmentsOf);
  const full = segs.map(s => s.join('/'));
  const depth = segs.map(() => 1);

  for (;;) {
    const labels = segs.map((s, i) => labelAt(s, depth[i]));
    let grew = false;
    for (let i = 0; i < labels.length; i++) {
      const clash = labels.some((l, j) => j !== i && l === labels[i] && full[j] !== full[i]);
      if (clash && depth[i] < segs[i].length) {
        depth[i]++;
        grew = true;
      }
    }
    if (!grew) return labels;
  }
}

/**
 * T261222-427008: merge hot_paths rows that are the same file in different worktree copies
 * (`<repo>/.ops-wt/<name>/src/x.ts` and `<repo>/src/x.ts`) or differ only by separator/case.
 * Counts are summed; the result is sorted by count (desc, stable) and keeps the path without the
 * `.ops-wt/<name>` part so labels read like the main checkout. Without this the card showed
 * `session-start.ts` five times (one per worktree copy).
 */
export function mergeHotPaths<T extends { file_path: string; access_count: number }>(rows: readonly T[]): Array<{ file_path: string; access_count: number }> {
  const merged = new Map<string, { file_path: string; access_count: number; order: number }>();
  rows.forEach((r, order) => {
    const segs = segmentsOf(r.file_path);
    const wt = segs.findIndex(s => s.toLowerCase() === '.ops-wt');
    const main = wt >= 0 && wt + 1 < segs.length ? [...segs.slice(0, wt), ...segs.slice(wt + 2)] : segs;
    const path = main.join('/');
    const key = path.toLowerCase();
    const prev = merged.get(key);
    if (prev) prev.access_count += r.access_count;
    else merged.set(key, { file_path: path, access_count: r.access_count, order });
  });
  return [...merged.values()]
    .sort((a, b) => b.access_count - a.access_count || a.order - b.order)
    .map(({ file_path, access_count }) => ({ file_path, access_count }));
}

/** PreCompact 복구 카드의 Hot files 줄 — SessionStart 와 같은 이름 규칙(역슬래시 분리 · 겹침 구별). */
export function hotFilesRecoveryLine(paths: readonly string[]): string {
  return `**Hot files**: ${hotFileLabels(paths).join(', ')}`;
}
