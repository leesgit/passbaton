/**
 * T261222-677a75 (pbaudit #74): 자동 작업 프롬프트의 요청 한 줄.
 *
 * 자동 작업 프롬프트는 첫 줄이 `# 역할: <role>` 이고 본문 아래쪽에 `- 작업 ID: T…` · `- 제목: …` 줄이 있다.
 * 옛 저장은 요청 **첫 줄**만 남겨 모든 자동 작업 행의 intent 가 `역할: developer` 로 같았다 — 어느 작업 기록인지 구분 못 했다.
 * 그래서 역할 줄로 시작하는 요청이면 `역할: <role> · 작업 ID: <id> · 제목: <title>` 한 줄로 줄인다(읽히는 것만).
 * 역할 뒤를 이렇게 적는 이유: session-start 의 rowRole(맨 앞 역할)·intentLabel(작업 ID·제목) 이 그대로 읽는다.
 *
 * 역할 줄이 없거나(사람 요청) 작업 ID·제목이 둘 다 없으면 null — 호출자는 기존 첫 줄 그대로 쓴다.
 */
export function taskIntentLine(text: string): string | null {
  const role = /^\s*(?:#+\s*)?역할\s*:\s*([A-Za-z][A-Za-z0-9_-]{0,30})/.exec(text)?.[1];
  if (!role) return null;
  const id = /(?:^|\n)\s*[-*]?\s*작업\s*ID\s*:\s*(T\d{6}-[0-9a-f]{6})/i.exec(text)?.[1] ?? null;
  const rawTitle = /(?:^|\n)\s*[-*]?\s*제목\s*:\s*([^\r\n]+)/.exec(text)?.[1]?.trim() ?? '';
  if (!id && !rawTitle) return null;
  const title = rawTitle.length > 120 ? `${rawTitle.slice(0, 120)}…` : rawTitle;
  return [`역할: ${role}`, id ? `작업 ID: ${id}` : null, title ? `제목: ${title}` : null]
    .filter(Boolean).join(' · ');
}
