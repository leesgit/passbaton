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

/** PreCompact 복구 카드의 Hot files 줄 — SessionStart 와 같은 이름 규칙(역슬래시 분리 · 겹침 구별). */
export function hotFilesRecoveryLine(paths: readonly string[]): string {
  return `**Hot files**: ${hotFileLabels(paths).join(', ')}`;
}
