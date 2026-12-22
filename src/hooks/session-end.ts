#!/usr/bin/env node
/**
 * SessionEnd Hook (Stop 이벤트) - 세션 종료 시 자동 저장
 *
 * Claude Code 세션 종료 시 자동으로 컨텍스트를 저장합니다.
 *
 * Stop 이벤트 입력 필드:
 * - session_id, cwd, permission_mode, hook_event_name, stop_hook_active
 * - transcript_path: JSONL 파일 경로 (전체 대화 기록)
 * - last_assistant_message: 마지막 assistant 메시지 텍스트
 */

import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import * as crypto from 'crypto';
import Database from 'better-sqlite3';
import { logHookError, isCodexHost, isGeminiHost } from '../utils/logger.js';
import { isEnabled } from '../utils/config.js';
import { detectWorkspaceRoot, isEphemeralRoot, resolveWorkspaceRoot, checkoutId } from '../utils/workspace.js';
import { readRoutingDeclaration, recordAttribution, isWorkspaceRootCwd } from '../utils/routing.js';
import { ensureSessionsDb } from '../db/bootstrap.js';
import { filterTrackedPaths, partitionTrackedPaths, displayName } from '../utils/paths.js';
import { migrateSchema } from '../db/migrate.js';
import { readRunOrigin, readTaskKey, readTaskId, readScope } from '../utils/run-origin.js';
import { writeActiveContext } from '../utils/active-context.js';
import { acquireStopLock } from '../utils/stop-lock.js';
import type { SummarySource } from '../utils/summary-source.js';
import { pickSummary, type SummaryBasis } from '../utils/summary-pick.js';
import { humanTurn, requestLine } from '../utils/human-turn.js';
import { taskIntentLine } from '../utils/task-intent.js';
import { writesSince, findWorktreeRoot, readHead, MAX_ROOTS, type RootWrites } from '../utils/worktree.js';
import { readWorkspaceDeclaration, scanArtifacts, countDeclaredRoots } from '../utils/workspace-config.js';

/**
 * 결과를 뽑지 못했을 때 last_work 에 적는 값.
 *
 * 빈 문자열도, 사용자 프롬프트도 아니다. **모른다는 것을 아는 상태**를 기록한다 —
 * 읽는 쪽이 「이 턴은 결과가 안 잡혔다」와 「이 턴은 이런 일을 했다」를 구분할 수
 * 있어야 하고, 나중에 추출기를 고쳤을 때 개선폭을 셀 수 있어야 한다.
 */
const NO_OUTCOME = '(결과 요약 없음)';

interface SessionEndInput {
  cwd?: string;
  session_id?: string;
  // 호스트가 주는 턴 식별자. Claude Code = prompt_id, Codex = turn_id.
  // 둘 다 실측했고(2026-09-08), PostToolUse 도 같은 값을 받는 것을 확인했다.
  // 이 값이 있으면 「같은 턴인가」를 텍스트 유사도로 추측할 필요가 없다.
  prompt_id?: string;
  turn_id?: string;
  transcript_path?: string;
  last_assistant_message?: string;
  // Stop 이벤트가 중첩 호출되는 경우 true (Claude Code 플랫폼 동작)
  stop_hook_active?: boolean;
  // 레거시: 이전 버전 호환
  transcript?: Array<{
    role: string;
    content: string;
  }>;
}

/**
 * DB 경로. **임시 작업 디렉터리에는 아무것도 만들지 않는다.**
 *
 * 만들면 `.claude/` 와 빈 DB 가 남고 쓰기는 실패한다 — 기록이 사라지는데
 * 디스크에는 흔적이 생겨서, 다음 사람이 「기록되고 있다」고 오독한다.
 * null 이면 호출부가 조용히 나간다.
 */
/**
 * 훅의 사람용 로그.
 *
 * ★ Codex·Gemini 호스트에서는 **stdout 을 쓰지 않는다.** 그 호스트들은 훅의 stdout 을
 * 구조화 출력으로 파싱하고, 평문이 오면 **성공한 훅을 `Stop Failed` 로 보고한다.**
 * 2026-09-08 실측: 행은 정상 저장되고 종료 코드도 0인데 화면에는 계속 Failed 가
 * 찍혔다 — 그것 때문에 「Astra 연동이 안 된다」고 오독하기 쉬웠다.
 *
 * stderr 로 보내면 호스트 로그에는 남고 파서는 건드리지 않는다.
 */
function hookLog(message: string): void {
  if (process.argv.includes('--codex') || process.argv.includes('--gemini')) {
    process.stderr.write(`${message}
`);
  } else {
    console.log(message);
  }
}

function getDbPath(cwd: string): string | null {
  const workspaceRoot = detectWorkspaceRoot(cwd);
  if (isEphemeralRoot(workspaceRoot)) return null;

  const claudeDir = path.join(workspaceRoot, '.claude');
  if (!fs.existsSync(claudeDir)) {
    fs.mkdirSync(claudeDir, { recursive: true });
  }
  return path.join(claudeDir, 'sessions.db');
}

function detectProject(cwd: string): string {
  const workspaceRoot = detectWorkspaceRoot(cwd);
  const appsDir = path.join(workspaceRoot, 'apps');

  if (cwd.startsWith(appsDir + path.sep)) {
    const relative = path.relative(appsDir, cwd);
    return relative.split(path.sep)[0];
  }

  if (cwd !== workspaceRoot) {
    let current = cwd;
    while (current !== workspaceRoot && current !== path.parse(current).root) {
      const pkgPath = path.join(current, 'package.json');
      if (fs.existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
          return pkg.name || path.basename(current);
        } catch {
          return path.basename(current);
        }
      }
      current = path.dirname(current);
    }
  }

  return path.basename(workspaceRoot);
}

/**
 * 마크다운 문법 제거 — 순수 텍스트로 변환
 */
function stripMarkdown(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, '$1')   // **bold** → bold
    .replace(/\*(.+?)\*/g, '$1')        // *italic* → italic
    .replace(/`([^`]+)`/g, '$1')        // `code` → code
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')  // [link](url) → link
    .replace(/#{1,6}\s*/g, '')           // ## heading → heading
    .trim();
}

/**
 * 텍스트 행이 "노이즈"인지 판별
 */
function isNoiseLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 15) return true;               // 너무 짧음
  if (trimmed.startsWith('|')) return true;             // 마크다운 테이블 행
  if (trimmed.startsWith('```')) return true;           // 코드 블록 경계
  if (trimmed.startsWith('---')) return true;           // 구분선
  if (/^[-*+]\s*$/.test(trimmed)) return true;          // 빈 리스트
  if (/^#+\s*$/.test(trimmed)) return true;             // 빈 헤딩
  if (/^\s*```/.test(trimmed)) return true;             // 들여쓴 코드 블록
  if (/^(Sources?|참고|Note|주의)[:\s]/i.test(trimmed)) return true; // 메타 텍스트
  return false;
}

// assistant 글에서 요약 한 줄을 고르는 규칙은 utils/summary-pick.ts (2.10 · Astra P5 reply-5 C2) —
// 제목형 문구·문장 한가운데 동사 조각을 쓰지 않는다. 못 고르면 null = 호출부가 no-result.

/**
 * 다음 할 일 추출 (텍스트에서)
 */
function extractNextTasks(content: string): string[] {
  const nextTasks: string[] = [];

  const cleaned = content
    .replace(/```[\s\S]*?```/g, '')
    .split('\n')
    .filter(line => !line.trim().startsWith('|'))
    .join('\n');

  const nextPatterns = [
    /(?:next steps?|todo|remaining|다음 (?:단계|작업|할 일)|남은 작업|해야 할)[:\s]*([^.!?\n]{10,})/gi,
    // P1-2 (2026-08-10): 위 패턴은 영어 리포트체를 가정해 한국어 구어체에 0/18 히트였다.
    // 실제 대화에서 다음 작업이 표현되는 형태를 추가한다.
    /(?:남음|남은 것|다음은|이어서|아직)[:\s]*([^.!?\n]{10,})/gi,
    /([^.!?\n]{10,}?)(?:해야 (?:한다|함|합니다)|필요하다|필요함|필요합니다|하면 된다|하면 됩니다)/gi,
    /(?:^|\n)\s*(?:[-*]|\d+\.)\s*\[\s\]\s*([^\n]{10,})/gm,
  ];

  for (const pattern of nextPatterns) {
    let match;
    while ((match = pattern.exec(cleaned)) !== null) {
      if (match[1]) {
        const task = stripMarkdown(match[1]).trim().slice(0, 100);
        if (task.length > 10) nextTasks.push(task);
      }
    }
  }

  return nextTasks;
}

// 사람 요청 판별은 ../utils/human-turn.ts — PreCompact 와 같은 규칙을 쓴다(2.6.1).
// 최소 길이는 **요약 품질** 규칙이라 여기(Stop)에만 건다 — 사람 여부 판정이 아니다.
//   PreCompact 는 「중단해」 같은 짧은 요청도 마지막 요청으로 봐야 한다(Astra reply-140 PB140-01).
//   옛 Stop 그대로: 명령 인자는 3 자 이상이면 받고, 일반 글은 5 자 미만을 버린다(reply-141 PB141-01).
function parseUserText(entry: Parameters<typeof humanTurn>[0]): string {
  const { text, viaCommand } = humanTurn(entry);
  return text.length < (viaCommand ? 3 : 5) ? '' : text;
}

/**
 * 메시지 content에서 텍스트 추출 (assistant/human 공통)
 */
function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return (content as Array<{ type: string; text?: string }>)
      .filter(b => b.type === 'text')
      .map(b => b.text || '')
      .join('\n');
  }
  return '';
}

/**
 * Codex support (2026-07-09): normalize a Codex CLI rollout JSONL line into the
 * Claude transcript entry shape, so the rest of parseTranscriptSinglePass
 * (role/content/timestamp/commit/user-request extraction) can be reused as-is.
 *
 * Codex format: {timestamp, type, payload}
 *   - payload.type=message, role=user/assistant, content[].text (input_text/output_text)
 *   - payload.type=function_call, arguments={command:["zsh","-lc","git commit..."]}
 *   - payload.type=session_meta (first line, ignored)
 *   - reasoning/token_count etc. are ignored
 * Returns a Claude-shaped entry ({type, timestamp, message:{content:[...]}}) or null (skip).
 */
function normalizeCodexLine(codexEntry: {
  timestamp?: string;
  type?: string;
  payload?: {
    type?: string;
    role?: string;
    content?: Array<{ type?: string; text?: string }>;
    arguments?: string;
  };
}): { type: string; timestamp?: string; message: { content: unknown } } | null {
  const p = codexEntry.payload;
  if (!p) return null;
  const ts = codexEntry.timestamp;

  // 1. user/assistant message -> text block
  if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
    const text = (p.content || [])
      .filter(c => c.type === 'input_text' || c.type === 'output_text' || c.type === 'text')
      .map(c => c.text || '')
      .join('\n');
    if (!text) return null;
    return {
      type: p.role === 'user' ? 'user' : 'assistant',
      timestamp: ts,
      message: { content: [{ type: 'text', text }] },
    };
  }

  // 2. function_call(shell) -> tool_use block (for git commit extraction).
  //    Codex passes command as an argv array (["zsh","-lc","git commit -m ..."]).
  if (p.type === 'function_call' && p.arguments) {
    let cmd = '';
    try {
      const args = JSON.parse(p.arguments) as { command?: string[] };
      if (Array.isArray(args.command)) {
        // Codex uses ["zsh","-lc","<actual cmd>"]. The commit regex requires
        // "^git" or "&& git", so strip the shell wrapper (zsh/bash -lc/-c)
        // and keep only the actual command.
        const a = args.command;
        cmd = (a.length >= 3 && /^(zsh|bash|sh)$/.test(a[0]) && /^-[lc]+$/.test(a[1]))
          ? a.slice(2).join(' ')
          : a.join(' ');
      }
    } catch { /* arguments not JSON -> skip */ }
    if (!cmd) return null;
    return {
      type: 'assistant',
      timestamp: ts,
      message: { content: [{ type: 'tool_use', input: { command: cmd } }] },
    };
  }

  return null;  // skip reasoning/token_count/session_meta etc.
}

type ClaudeEntry = { type: string; timestamp?: string; message: { content: unknown } };
type GeminiMsg = { type?: string; role?: string; timestamp?: string; content?: Array<{ text?: string }> };

/** One Gemini message object -> Claude entry (or null to skip). */
function geminiMsgToEntry(m: GeminiMsg): ClaudeEntry | null {
  const t = m.type || m.role;  // some builds use role
  if (t !== 'user' && t !== 'gemini' && t !== 'model' && t !== 'assistant') return null;
  const text = (m.content || []).map(c => c.text || '').filter(Boolean).join('\n');
  if (!text) return null;
  return {
    type: t === 'user' ? 'user' : 'assistant',
    timestamp: m.timestamp,
    message: { content: [{ type: 'text', text }] },
  };
}

/**
 * Normalize a Gemini CLI transcript line into Claude entries (2026-07-10).
 * REAL Gemini format has two shapes (verified against actual ~/.gemini transcripts —
 * the docs claimed only the flat shape, but older sessions use the $set diff shape):
 *  A) flat:  {type:"user"|"gemini", content:[{text}], timestamp}
 *  B) diff:  {"$set":{"messages":[ {type/role, content:[{text}]}, ... ]}}
 * Top-level type:"info" lines and message_update patches are skipped.
 * Returns an array (shape B can carry multiple messages per line).
 */
function normalizeGeminiLine(raw: unknown): ClaudeEntry | ClaudeEntry[] | null {
  const entry = raw as { '$set'?: { messages?: GeminiMsg[] } } & GeminiMsg;
  // Shape B: $set.messages array
  const setMsgs = entry?.['$set']?.messages;
  if (Array.isArray(setMsgs)) {
    const out = setMsgs.map(geminiMsgToEntry).filter((e): e is ClaudeEntry => e !== null);
    return out.length ? out : null;
  }
  // Shape A: flat message line
  return geminiMsgToEntry(entry);
}

interface TranscriptData {
  commitMessages: string[];
  errorsSolved: string[];
  decisions: string[];
  userRequests: { firstRequest: string; allRequests: string[] };
  recentAssistantMessages: string[];
  errorFixPairs: Array<{ error: string; fix: string }>;
  firstTimestamp: string | null; // 세션 시작 시각 (transcript 첫 entry)
  lastTimestamp: string | null;  // 세션 종료 시각 (transcript 마지막 entry)
  /**
   * 마지막 응답(assistant) **레코드**의 정체성 — Stop 이벤트 식별용 (2.7.1 · reply-149 PB149-01).
   * 줄 위치(뒤에 덧붙어도 그대로 · 새 완료는 더 뒤) + 레코드 ID(Claude uuid · 있으면 다른 호스트 id) + 시각.
   * ⛔ 사람 의도 추출용 필터(요청 수·응답 문장)는 쓰지 않는다 — 기계 알림 턴이 같은 말로 끝나면 합쳐진다.
   * null = 응답 레코드를 못 찾음(빈 파일 · 미지원 형식 · 읽기 실패) — 고정 키를 만들지 않는다.
   */
  completion: string | null;
  /** 트랜스크립트를 끝까지 읽었는가 — 없음·읽기 실패와 「읽었는데 응답이 없음」 을 가른다 */
  readOutcome: 'ok' | 'missing' | 'failed';
}

/**
 * Single-Pass Transcript Parser
 * JSONL을 1회 스트림으로 읽으며 모든 데이터를 동시 추출
 */
async function parseTranscriptSinglePass(transcriptPath: string): Promise<TranscriptData> {
  const result: TranscriptData = {
    commitMessages: [],
    errorsSolved: [],
    decisions: [],
    userRequests: { firstRequest: '', allRequests: [] },
    recentAssistantMessages: [],
    errorFixPairs: [],
    firstTimestamp: null,
    lastTimestamp: null,
    completion: null,
    readOutcome: 'missing',
  };

  if (!transcriptPath || !fs.existsSync(transcriptPath)) return result;

  // Host detection: Codex uses ~/.codex/sessions/...rollout-*.jsonl,
  // Gemini uses ~/.gemini/tmp/.../chats/*.jsonl, Claude uses ~/.claude/projects/...
  const isCodex = isCodexHost(transcriptPath);   // shared detection (argv marker or path)
  const isGemini = isGeminiHost(transcriptPath);

  // commit 추출용 패턴
  const commitPatterns = [
    /git commit.*?-m\s*"\$\(cat <<'?EOF'?\n(.+?)(?:\n\n|\nCo-Authored|\nEOF)/s,
    /git commit.*?-m\s*["']([^"'\n]{10,150})["']/,
  ];

  // decision 추출용 패턴
  const decisionPatterns = [
    /(?:chose|using|switched to|went with)\s+(.{10,80})\s+(?:because|since|instead of|over)/gi,
    /(?:instead of|rather than)\s+(.{10,60})/gi,
    /(.{10,60})(?:으로|로)\s+(?:결정|변경|전환)(?:했|함|합니다)/g,
    /(.{10,60})(?:대신|말고)\s+(.{10,60})(?:사용|적용)/g,
  ];

  // error-fix 추출용
  const recentEntries: Array<{ role: string; text: string }> = [];
  // L-76: 커밋은 **이번 턴**(마지막 실제 사람 발화 이후)의 것만 모은다. 옛 Set 은 트랜스크립트 전체에서
  //   넣은 순서대로 slice(0,5) 해서, 긴 세션은 세션 첫 커밋이 며칠간 State·Recent 에 굳었다
  //   (12-19~12-21 표본: 13 개 카드가 모두 12-19 커밋). 사람 발화를 만나면 비우고, 고를 때 최신 순.
  let turnCommits: string[] = [];
  const decisionSet = new Set<string>();

  try {
    const fileStream = fs.createReadStream(transcriptPath, { encoding: 'utf-8' });
    const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

    let lineNo = 0;
    for await (const line of rl) {
      lineNo++;
      if (!line.trim()) continue;
      try {
        const rawEntry = JSON.parse(line);
        // Normalize per host into Claude entry shape. Gemini's $set line can yield
        // multiple entries, so unify everything into an array and process each.
        const normalized = isCodex ? normalizeCodexLine(rawEntry)
          : isGemini ? normalizeGeminiLine(rawEntry)
          : rawEntry;
        if (!normalized) continue;
        const entries = Array.isArray(normalized) ? normalized : [normalized];
        for (const [k, entry] of entries.entries()) {
        const role = entry.type || entry.role || '';
        const content = entry.message?.content;

        // === 완료 레코드 (Stop 이벤트 식별) ===
        if (role === 'assistant') {
          const raw = rawEntry as { uuid?: unknown; id?: unknown; payload?: { id?: unknown } };
          const rid = [raw.uuid, raw.payload?.id, raw.id].find(v => typeof v === 'string' && v) ?? '';
          result.completion = `${lineNo}.${k}|${rid}|${entry.timestamp ?? ''}`;
        }

        // === 0. Timestamp 추출 (세션 duration 계산용) ===
        if (entry.timestamp) {
          if (!result.firstTimestamp) result.firstTimestamp = entry.timestamp;
          result.lastTimestamp = entry.timestamp;
        }

        // === 1. Commit 추출 (tool_use 블록에서) ===
        if (line.includes('git commit') && Array.isArray(content)) {
          for (const block of content) {
            if (block.type !== 'tool_use') continue;
            const cmd = block.input?.command as string;
            if (!cmd || !cmd.includes('-m')) continue;
            if (!/(?:^|&&\s*)git\s+commit/.test(cmd)) continue;

            for (const pattern of commitPatterns) {
              const match = cmd.match(pattern);
              if (match?.[1]) {
                const msg = match[1].trim().split('\n')[0];
                if (msg.length > 10 && !msg.startsWith('Co-Authored')) {
                  turnCommits.push(msg.slice(0, 150));
                }
                break;
              }
            }
          }
        }

        // === 2. User Requests 추출 ===
        if (role === 'human' || role === 'user') {
          // 턴 경계 = 사람 글이 있는 user 줄(길이 무관 — 「계속」 도 새 턴). 도구 결과·메타·하네스 알림은 경계가 아니다
          if (humanTurn(entry).text) turnCommits = [];
          const text = parseUserText(entry);
          if (text) {
            const planMatch = text.match(/^Implement the following plan:\s*\n+#\s*(.+)/);
            const cleaned = planMatch
              ? planMatch[1].trim().slice(0, 100)
              // T261222-677a75: 자동 작업 프롬프트(첫 줄 `역할:`)는 첫 줄 대신 작업 ID·제목 줄 — 사람 요청은 아래 그대로
              : taskIntentLine(requestLine(text)) ??
              // 요약 줄은 봉투 블록 밖의 사람 글을 우선한다(인용 + 질문이면 질문) — reply-144 PB144-02
                stripMarkdown(requestLine(text).split('\n')[0].trim()).slice(0, 100);

            if (cleaned && cleaned.length >= 3) {
              if (!result.userRequests.firstRequest) result.userRequests.firstRequest = cleaned;
              result.userRequests.allRequests.push(cleaned);
            }
          }
        }

        // === 3. Assistant 메시지 수집 (decisions + recentMessages) ===
        if (role === 'assistant') {
          const text = extractTextFromContent(content);
          if (text.length > 10) {
            // 최근 10개만 유지 (decision 추출용)
            result.recentAssistantMessages.push(text);
            if (result.recentAssistantMessages.length > 10) {
              result.recentAssistantMessages.shift();
            }
          }
        }

        // === 4. Error-Fix pair용 entries 수집 (최근 30개) ===
        const text = extractTextFromContent(content);
        if (text.length > 5) {
          recentEntries.push({ role, text: text.slice(0, 500) });
          if (recentEntries.length > 30) recentEntries.shift();
        }
        }  // end for (entry of entries)

      } catch { /* skip malformed lines */ }
    }
    result.readOutcome = 'ok';
  } catch {
    // 읽다가 실패 — 그때까지 본 완료 레코드는 「마지막」 이라고 할 수 없다
    result.readOutcome = 'failed';
    result.completion = null;
  }

  // === Post-processing ===

  // Commits — 이번 턴 것만, 최신 순(중복은 최신 위치 하나)
  result.commitMessages = [...new Set([...turnCommits].reverse())].slice(0, 5);

  // Decisions (최근 assistant 메시지에서)
  for (const msg of result.recentAssistantMessages) {
    for (const pattern of decisionPatterns) {
      pattern.lastIndex = 0;
      const matches = msg.match(pattern);
      if (matches) {
        for (const m of matches.slice(0, 1)) {
          decisionSet.add(stripMarkdown(m).slice(0, 150));
        }
      }
    }
  }
  result.decisions = [...decisionSet].slice(0, 3);

  // Error-Fix pairs (한국어 패턴 보강)
  // P3 (2026-07-08): '충돌' 제거 — 영상 파이프라인 "충돌(collision) 컷" 잡담이
  // 에러로 오분류되던 주 원인. 진짜 conflict 에러는 라틴 토큰으로 매칭됨.
  const errorRe = /(?:error|Error|ERROR|오류|에러|버그|예외|실패|FAILED|Exception|TypeError|ReferenceError|SyntaxError|crash|crashed|문제)[:\s](.{5,80})/;
  const fixRe = /(?:fixed|resolved|patched|수정|해결|고침|처리|완료|변경|적용|반영|커밋|Added|수정 완료|문제 해결|해결됨|되돌림)/i;
  const pairSet = new Set<string>();

  for (let i = 0; i < recentEntries.length - 1; i++) {
    const errorMatch = recentEntries[i].text.match(errorRe);
    if (errorMatch) {
      for (let j = i + 1; j < Math.min(i + 4, recentEntries.length); j++) {
        if (recentEntries[j].role === 'assistant' && fixRe.test(recentEntries[j].text)) {
          const errorStr = stripMarkdown(errorMatch[0]).slice(0, 80);
          const fixLine = recentEntries[j].text.split('\n').find(l => fixRe.test(l));
          const fixStr = fixLine ? stripMarkdown(fixLine).slice(0, 80) : 'resolved';
          const pairKey = `${errorStr} → ${fixStr}`;
          if (!pairSet.has(pairKey)) {
            pairSet.add(pairKey);
            result.errorFixPairs.push({ error: errorStr, fix: fixStr });
          }
          break;
        }
      }
    }
  }
  result.errorsSolved = [...pairSet].slice(0, 3);

  // recentAssistantMessages → 최근 5개만 유지 (lastWork 폴백용)
  result.recentAssistantMessages = result.recentAssistantMessages.slice(-5);

  return result;
}

/**
 * 슬래시 커맨드 prefix 제거 — "/mcp-dev 측정해줘" → "측정해줘"
 * 첫 토큰이 `/`로 시작하면 다음 의미 토큰까지 스킵
 * 슬래시뿐이면 빈 문자열 반환 (호출자가 폴백 처리)
 */
function stripSlashPrefix(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return trimmed;
  // 첫 줄에서 슬래시 토큰을 제거
  const firstLine = trimmed.split('\n')[0];
  const tokens = firstLine.split(/\s+/);
  let i = 0;
  while (i < tokens.length && tokens[i].startsWith('/')) i++;
  const rest = tokens.slice(i).join(' ').trim();
  if (rest.length >= 3) return rest;
  // 다음 줄에 의미 있는 본문이 있으면 사용
  const lines = trimmed.split('\n').slice(1).map(l => l.trim()).filter(l => l.length >= 3 && !l.startsWith('/'));
  return lines[0] || '';
}

/**
 * Jaccard 유사도 (토큰 단위) — 0~1 사이
 * 동일하면 1, 완전 다르면 0
 */
function jaccardSimilarity(a: string, b: string): number {
  const tokenize = (s: string) => new Set(
    s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(t => t.length >= 2)
  );
  const setA = tokenize(a);
  const setB = tokenize(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersect = 0;
  for (const t of setA) if (setB.has(t)) intersect++;
  const union = setA.size + setB.size - intersect;
  return union === 0 ? 0 : intersect / union;
}

/**
 * URL 정규화: 같은 도메인 + path는 같은 노이즈로 취급
 * (P1-3, 2026-05-22) Google Forms ID, AdMob app ID 같은 동적 segment 제거
 *
 * 예: https://docs.google.com/forms/d/e/1FAIpQLScm.../viewform
 *  →  https://docs.google.com/forms/...
 */
function normalizeUrls(text: string): string {
  if (!text) return text;
  return text.replace(/(https?:\/\/[^\s]+)/gi, (match) => {
    try {
      const url = new URL(match);
      // path의 첫 1~2 segment만 유지, 나머지(ID/토큰)는 '...'로 축약
      const segments = url.pathname.split('/').filter(s => s);
      const keepCount = segments.length <= 2 ? segments.length : 2;
      const truncated = segments.slice(0, keepCount).join('/');
      return `${url.protocol}//${url.host}/${truncated}${segments.length > keepCount ? '/...' : ''}`;
    } catch {
      return match;
    }
  });
}

/**
 * 사용자 메시지들을 세션 요약으로 압축
 * 예: ["MCP 테스트해줘", "개선해줘", "npm 배포하고 커밋해줘"] → "MCP 테스트 + 개선 + npm 배포/커밋"
 */
function summarizeUserRequests(requests: string[]): string {
  if (requests.length === 0) return '';

  // 슬래시 커맨드 도움말 본문(/work, /clone-pro 등이 첫 줄에 박히는 케이스) 제외
  // → 36건 동일 last_work 누적 문제 해결
  const meaningful = requests
    .map(r => stripSlashPrefix(r))
    .filter(r => {
      if (!r) return false;
      if (/^[A-Z][a-z]+\s+(skill|command):/i.test(r)) return false;
      return r.length > 0;
    });
  const source = meaningful.length > 0 ? meaningful : requests;

  if (source.length === 1) return source[0];

  // 중복/유사 요청 제거 (앞 20글자 기준)
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const req of source) {
    const key = req.slice(0, 20).toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(req);
    }
  }

  // 긴 세션: 첫 요청 + 마지막 2개 요청으로 세션 흐름 표현
  if (unique.length > 5) {
    const first = unique[0];
    const last2 = unique.slice(-2);
    const summary = `${first} ... ${last2.join(' + ')}`;
    return summary.length > 250 ? summary.slice(0, 250) : summary;
  }

  // 짧은 세션: 전부 연결
  const summary = unique.join(' + ');
  return summary.length > 250 ? summary.slice(0, 250) : summary;
}

async function main() {
  try {
    let inputData = '';
    for await (const chunk of process.stdin) {
      inputData += chunk;
    }

    const input: SessionEndInput = inputData ? JSON.parse(inputData) : {};

    // 중복 호출 가드 1: stop_hook_active 플래그 (Claude Code 공식 플래그)
    if (input.stop_hook_active === true) {
      process.exit(0);
    }

    const cwd = input.cwd || process.cwd();
    const project = detectProject(cwd);
    const dbPath = getDbPath(cwd);
    if (!dbPath) {
      process.exit(0);   // 임시 작업 디렉터리 — 기록할 워크스페이스가 없다
    }

    // 중복 호출 가드 2: transcript_path 해시 기반 5초 윈도우 파일락
    // Phase 3: session_id 5초 락 도입 (sid 있는 호출만 차단됨)
    // Phase 5: 실측에서 모든 stop이 [sid 있는 호출 + sid 없는 호출] 페어로 들어옴
    //          → transcript_path 해시를 우선 키로 사용해야 같은 페어가 같은 락을 공유
    //          → transcript_path 없을 때만 session_id 폴백
    // ★ 2.7.1 (reply-149 PB149-03): 경로만으로 잠그면 5 초 안에 끝난 **별개의 턴**도 막혔다(락이 기록을 버림).
    //   락은 같은 이벤트의 동시 재전달만 막으면 된다 — 키에 턴(호스트 id, 없으면 트랜스크립트 크기 = 새 완료가 붙으면
    //   커진다)을 넣는다. 락이 놓친 재전달은 아래 DB 정체성 판정이 한 번 더 거른다.
    let turnPart = input.prompt_id || input.turn_id || '';
    if (!turnPart && input.transcript_path) {
      try { turnPart = `size:${fs.statSync(input.transcript_path).size}`; } catch { /* 없으면 경로만 */ }
    }
    const lockKey = input.transcript_path
      ? crypto.createHash('md5').update(`${input.transcript_path}\u0000${turnPart}`).digest('hex').slice(0, 16)
      : (input.session_id ? `${input.session_id}-${turnPart}` : null);
    // ★ 2.8 (reply-195 PB195-300 · L-06): 처리 진입 중복 방지 락 — 역할·수명은 utils/stop-lock.ts 머리 주석.
    //   예전 락은 지우지 않아 Stop 마다 쌓였고(5 초 뒤엔 무효), 처리 중이어도 5 초가 지나면 막지 못했다.
    if (lockKey) {
      const lock = acquireStopLock(path.dirname(dbPath), lockKey);
      if (!lock.proceed) process.exit(0);   // 같은 이벤트를 다른 인스턴스가 처리 중이거나 방금 끝냈다
      process.on('exit', lock.release);      // 모든 process.exit 경로에서 완료 표시
    }

    // 디버그 로그
    const debugLogPath = path.join(path.dirname(dbPath), 'session-end-debug.log');
    const inputKeys = Object.keys(input);
    const lastMsgLen = input.last_assistant_message?.length || 0;
    // P2 (audit-7 2026-07-20): log the resolved workspace root + whether it fell
    // back to cwd. A wrong root reads the wrong config/db, so a user's `config set`
    // can silently no-op. This makes that observable instead of fail-silent.
    const resolvedRoot = resolveWorkspaceRoot(cwd);
    const wsRoot = resolvedRoot.root;
    // 판정 근거를 그대로 쓴다. 예전엔 `wsRoot === cwd` 에 `apps/`·DB 유무만 봐서,
    // `.git` 으로 옳게 잡은 레포 루트까지 「fallback=cwd」라고 잘못 불렀다.
    const wsFallback = resolvedRoot.reason === 'cwd';
    const debugLine = `[${new Date().toISOString()}] project=${project} sid=${input.session_id?.slice(0,8) || 'none'} keys=[${inputKeys.join(',')}] transcript_path=${input.transcript_path || 'none'} last_msg_len=${lastMsgLen} ws_root=${wsRoot} (by=${resolvedRoot.reason})${wsFallback ? ' [no marker, config/db may be off-target]' : ''}\n`;
    fs.appendFileSync(debugLogPath, debugLine);

    if (!fs.existsSync(dbPath)) {
      // 안전망. 정상 경로는 session-start 가 이미 만든다 — 그쪽이 안 돌았거나
      // (SessionStart 가 없는 호스트) 그 사이에 지워진 경우다.
      const bootstrapped = ensureSessionsDb(resolvedRoot);
      if (bootstrapped !== 'created') {
        hookLog(`[SessionEnd] No DB (bootstrap=${bootstrapped}, root=${wsRoot} by=${resolvedRoot.reason}), skipping`);
        process.exit(0);
      }
      hookLog(`[SessionEnd] Created ${dbPath}`);
    }

    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL'); // 다중 hook 프로세스 동시성 보장

    // === 추출 시작 ===
    let lastWork = '';
    // 2.7.3 (reply-165 PB165-200): lastWork 를 **실제로 채운 분기**. 채운 자리에서만 정한다 — 나중에 글로 추정하지 않는다.
    let lastWorkSource: SummarySource | null = null;
    // 2.10 (P5 reply-5 C2): assistant 글에서 골랐다면 어디서·어떤 규칙으로(원문 위치·턴·역할). 다른 분기면 null.
    let lastWorkBasis: Omit<SummaryBasis, 'turn'> | null = null;
    /** assistant 글 하나에서 고른다 — 고르면 lastWork·출처·근거를 한 자리에서 정한다 */
    const pickFrom = (content: string | undefined, msg: string): boolean => {
      const p = content ? pickSummary(content) : null;
      if (!p) return false;
      lastWork = p.text;
      lastWorkSource = 'assistant-text';
      lastWorkBasis = { role: 'assistant', msg, kind: p.kind, line: p.line };
      return true;
    };
    let nextTasks: string[] = [];
    let commitMessages: string[] = [];
    let errorsSolved: string[] = [];
    let decisions: string[] = [];

    // Single-pass transcript 파싱 (1회 스트림)
    let transcript: TranscriptData = {
      commitMessages: [], errorsSolved: [], decisions: [],
      userRequests: { firstRequest: '', allRequests: [] },
      recentAssistantMessages: [],
      errorFixPairs: [],
      firstTimestamp: null,
      lastTimestamp: null,
      completion: null,
      readOutcome: 'missing',
    };
    if (input.transcript_path) {
      transcript = await parseTranscriptSinglePass(input.transcript_path);
      commitMessages = transcript.commitMessages;
      errorsSolved = transcript.errorsSolved;
      decisions = transcript.decisions;
    }

    // === last_work 는 「무엇을 했는가」다. 요청이 아니다. ===
    //
    // ★ 옛 사다리는 사용자 프롬프트를 결과인 척 승격시켰다. 실측(최근 50행):
    //   프롬프트 원문 22 / 실제 결과 요약 **3** / 슬래시·기계 토큰 오염 25.
    //   그리고 누적이었다 — `firstRequest ... 직전 + 최신` 구조라 237행 중 94.1% 에
    //   `' + '`, 83.1% 에 `' ... '` 가 들어 있고, 한 문장이 4일간 21행의 머리에
    //   고착했다. 꼬리만 매번 달라지므로 COUNT(DISTINCT) 중복률은 「좋아졌는데」
    //   실제 정보 중복은 오히려 늘었다.
    //
    // ⛔ 그래서 (1) 턴 사이 연결을 없애고, (2) 요청은 last_work 가 아니라 별도
    //   컬럼(user_intent)에 넣고, (3) 결과를 못 뽑으면 **「결과 없음」이라고 적는다.**
    //   요청으로 대체하지 않는다 — 그게 지금까지 44% 를 만든 동작이다.
    //
    // 누적기(summarizeUserRequests)는 지우지 않고 남긴다: user_intent 가 여러 요청을
    // 담아야 할 때 쓸 수 있고, 무엇이 왜 폐기됐는지 코드에 남는 편이 낫다.
    const { allRequests } = transcript.userRequests;

    // 이 턴의 요청 = 트랜스크립트의 마지막 사용자 발화. 슬래시 prefix 는 벗긴다.
    const rawIntent = allRequests.length > 0 ? allRequests[allRequests.length - 1] : '';
    const userIntent = rawIntent ? (stripSlashPrefix(rawIntent) || rawIntent).slice(0, 250) : null;

    // 2a: 커밋 메시지 — 이 턴에 실제로 일어난 일 중 가장 강한 증거
    if (commitMessages.length > 0) {
      lastWork = commitMessages.slice(0, 3).join('; ');
      if (lastWork) lastWorkSource = 'commit';
    }

    // P1-2 (2026-08-10): nextTasks 추출을 `!lastWork` 폴백 밖으로 분리.
    //   기존에는 아래 2d/2c 폴백 안에서만 호출돼, 2a/2b/2c가 lastWork를 채우는
    //   정상 세션(대부분)에서는 도달조차 못 했다 — 실측 최근30일 376건 중 1건만 저장됨.
    //   lastWork 결정과 무관하게 항상 시도한다.
    if (input.last_assistant_message) {
      nextTasks = extractNextTasks(input.last_assistant_message);
    }
    if (nextTasks.length === 0 && transcript.recentAssistantMessages.length > 0) {
      for (let i = transcript.recentAssistantMessages.length - 1; i >= 0 && nextTasks.length === 0; i--) {
        nextTasks = extractNextTasks(transcript.recentAssistantMessages[i]);
      }
    }

    // 2d: last_assistant_message에서 추출
    if (!lastWork && input.last_assistant_message) {
      pickFrom(input.last_assistant_message, 'last');
    }

    // 2c: transcript에서 최근 assistant 메시지 스캔 (이미 파싱됨) — recent-0 = 트랜스크립트의 마지막 응답
    if (!lastWork && transcript.recentAssistantMessages.length > 0) {
      const n = transcript.recentAssistantMessages.length;
      for (let i = n - 1; i >= 0; i--) {
        if (pickFrom(transcript.recentAssistantMessages[i], `recent-${n - 1 - i}`)) break;
      }
    }

    // 2d: 액션 동사 기반 폴백 (이미 파싱된 메시지에서)
    if (!lastWork && transcript.recentAssistantMessages.length > 0) {
      const actionVerbs = /(?:created|modified|added|removed|fixed|updated|implemented|deployed|configured|refactored|만들|수정|추가|삭제|구현|배포|설정|완료)/i;
      for (const msg of [...transcript.recentAssistantMessages].reverse()) {
        const lines = msg.split('\n').filter(l => !isNoiseLine(l));
        for (const line of lines) {
          if (actionVerbs.test(line) && line.length > 20) {
            const cleaned = stripMarkdown(line).trim();
            if (cleaned.length > 15) { lastWork = cleaned.slice(0, 200); lastWorkSource = 'fallback'; break; }
          }
        }
        if (lastWork) break;
      }
    }

    // 2e: 레거시 transcript 배열
    if (!lastWork && input.transcript) {
      const assistantMsgs = input.transcript.filter(m => m.role === 'assistant');
      if (assistantMsgs.length < 2) {
        hookLog(`[SessionEnd] Skipping empty session for ${project}`);
        db.close();
        process.exit(0);
      }
      for (let i = assistantMsgs.length - 1; i >= Math.max(0, assistantMsgs.length - 5); i--) {
        if (pickFrom(assistantMsgs[i].content, 'legacy')) break;
      }
    }

    // === modified_files ===
    //
    // ★ 우선순위는 「이 턴에 이 세션이 고친 것」 > 「프로젝트 최근 스냅샷」이다.
    // 뒤엣것은 프로젝트당 하나뿐이라 동시에 붙은 세션들이 서로를 덮었고, 그래서
    // 같은 payload 가 여러 행에 복제되고 남의 %TEMP% 스크래치패드가 「내가 고친
    // 파일」로 들어왔다(30일 창 2,896항목 중 520개, 18.0%).
    //
    // ★ session_id 가 없으면 예전 스냅샷으로 떨어진다. 훅 페이로드에 그 키가
    // 온다는 것은 선언일 뿐이므로, 없더라도 동작이 후퇴하지 않아야 한다.
    const sessionId = input.session_id || null;

    let modifiedFiles: string[] = [];
    let filesFromSession = false;

    /**
     * modified_files 가 무엇을 봤고 무엇을 못 봤는가.
     *
     * ★ 목록만 있으면 「비어 있음」이 **「안 고쳤다」인지 「안 봤다」인지** 구분되지
     * 않는다. 다음 세션이 그 차이를 모르면 이미 끝난 일을 다시 하거나, 반대로
     * 손대지 않은 파일을 손댄 줄 안다.
     *
     * ⛔ 그리고 이 목록은 **완전하지 않다.** PostToolUse 는 Edit·Write 로만
     * 등록돼 있어 셸이 고친 파일을 하나도 못 본다. 실측(2026-09-08, 2일치 세션):
     * 도구 호출 578건 중 Bash 397 + PowerShell 87 이고 Edit·Write 는 73건뿐이다.
     * 그 세션에서 실제로 고친 소스 대부분이 python heredoc 을 거쳤다.
     *
     * 그 구멍을 메우는 선택지는 전부 기각·연기됐다(2026-09-08 Astra 리뷰):
     *   • 셸 명령 문자열에서 경로 추출 → **실측 0/113.** 경로가 `"$D"` 같은 변수이거나
     *     스크립트 본문 안에 있어 하나도 못 잡고 노이즈만 113건 나왔다
     *   • matcher 를 넓히기 → 같은 모호한 명령 문자열을 프로세스 484회분(≈65초)
     *     더 내고 살 뿐이다
     *   • git 스냅샷 비교 → 유효하나 별도 설계가 필요하다(F-7 조건 참조)
     *
     * 그래서 지금 하는 일은 **덮는 것이 아니라 적는 것**이다.
     */
    const coverage: {
      source: 'turn_scoped' | 'project_snapshot' | 'none';
      observedVia: string;
      unobserved: string;
      excluded?: number;
      attribution?: string;
      /** 이 기록의 Stop 이벤트를 식별하지 못해 중복 억제 없이 남겼다(2.7.1 · reply-149 PB149-02) */
      dedup?: string;
      workspace?: {
        boundary: 'turn_start' | 'none';
        /** ⛔ 「등록된 루트만」이다. uncovered 가 놓친 것 전부를 열거하지 않는다. */
        scope: 'registered roots only';
        roots: number;
        checked: number;
        elapsedMs: number;
        uncovered: string[];
        /** 2.8 (PB195-500 · L-48): 등록됐지만 디렉터리가 사라진 루트(basename) — roots·uncovered 에 넣지 않는다(예상된 건너뜀 · 주입 줄 잡음 아님) */
        removed?: string[];
        /** 설정(`workspace.roots`)이 선언한 루트 수 — 등록·관측과 따로 센다(2.7 PB139-11) */
        declared?: number;
        /** 선언 중 워킹트리로 풀린 수(reply-147) */
        valid?: number;
        /** 선언을 못 읽었거나 모양이 틀림 — 이때 declared 0 은 「선언 없음」 이 아니다 */
        declStatus?: 'unreadable' | 'malformed';
        artifacts?: { patterns: number; matched: number; problems: string[] };
      };
      /** L-76: 이 Stop 이 난 체크아웃 — git 워크트리면 그 폴더 이름, 본체(또는 git 밖)면 null. 칸이 없는 옛 행 = 모름 */
      checkout?: string | null;
      /** T261222-83e2af: 실행기가 넘긴 작업 키(PASSBATON_TASK_KEY) — 미설정이면 칸을 두지 않는다(기존 행과 같은 모양) */
      taskKey?: string;
      /** T261222-7b332d: 실행기가 넘긴 작업 ID(PASSBATON_TASK) — 미설정이면 칸을 두지 않는다(기존 행과 같은 모양) */
      taskId?: string;
      /** T261222-a9c15a: 실행기가 넘긴 실행 범위(PASSBATON_SCOPE) — 미설정이면 칸을 두지 않는다(기존 행과 같은 모양) */
      scope?: string;
    } = {
      source: 'none',
      observedVia: 'edit_write_hook',
      unobserved: 'shell-driven edits (Bash/PowerShell) and generated output are not observed',
      checkout: checkoutId(cwd),
    };
    const taskKey = readTaskKey();
    if (taskKey) coverage.taskKey = taskKey;
    const taskId = readTaskId();
    if (taskId) coverage.taskId = taskId;
    const scope = readScope();
    if (scope) coverage.scope = scope;



    if (sessionId) {
      try {
        // ★ 「행이 0개」와 「테이블이 없다」를 반드시 구분한다.
        //   행 0개 = 이 턴에 아무것도 안 고쳤다 → **빈 목록이 정답**이다.
        //   테이블 없음 = 이 호스트/DB 가 아직 턴 추적을 안 한다 → 폴백해야 한다.
        //   이걸 뭉개고 「비었으면 폴백」으로 두면, 아무것도 안 고친 턴이 옆
        //   세션의 파일 목록을 빌려온다 — 고치려던 그 증상 그대로다.
        const hasTable = db.prepare(`
          SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_files'
        `).get() as { 1: number } | undefined;

        if (hasTable) {
          const rows = db.prepare(`
            SELECT file_path FROM session_files
            WHERE session_id = ? AND project = ?
            ORDER BY updated_at DESC
          `).all(sessionId, project) as Array<{ file_path: string }>;

          modifiedFiles = rows.map(r => r.file_path);
          filesFromSession = true;
          coverage.source = 'turn_scoped';
        }
      } catch { /* 조회 실패 → 폴백 */ }
    }

    if (!filesFromSession) {
      try {
        const activeCtx = db.prepare('SELECT recent_files FROM active_context WHERE project = ?').get(project) as { recent_files: string } | undefined;
        if (activeCtx?.recent_files) {
          modifiedFiles = JSON.parse(activeCtx.recent_files);

          // ⚠ 이건 이 세션의 편집이 아니다. active_context.recent_files 는
          //   프로젝트당 한 칸이라 **누가 만졌든** 최근 것이 들어 있다. 구버전
          //   호스트에서 아무것도 없는 것보다는 낫지만, 「이 턴의 편집」인 척하면
          //   안 된다 — 그게 처음부터 고치려던 증상이다.
          coverage.source = 'project_snapshot';
          coverage.attribution = 'unknown — this is the project-wide snapshot, not this session';

          if (modifiedFiles.length > 0) {
            hookLog(`[SessionEnd] modified_files is DEGRADED for ${project}: `
              + `no turn-scoped record, using the project-wide snapshot `
              + `(${modifiedFiles.length} path(s), attribution unknown)`);
          }
        }
      } catch { /* active_context may not exist */ }
    }

    // 과거에 쌓인 경로에도 같은 규칙을 적용한다 — 폴백 경로로 들어온 목록에는
    // 필터가 배포되기 전의 스크래치패드 항목이 그대로 남아 있다.
    //
    // 버린 개수를 찍는다. 이 규칙의 근거는 커버리지 실측이지 정밀도가 아니므로,
    // 오탐이 생겼을 때 조용히 사라지지 않아야 한다.
    {
      const part = partitionTrackedPaths(modifiedFiles);
      modifiedFiles = part.kept;
      if (part.excluded.length > 0) {
        coverage.excluded = part.excluded.length;
        hookLog(`[SessionEnd] ${part.excluded.length} path(s) excluded from tracking `
          + `(e.g. ${displayName(part.excluded[0])})`);
      }
    }

    /**
     * 워킹트리에서 본 「이 턴에 쓰인 파일」.
     *
     * ⛔ **modified_files 와 합치지 않는다.** 근거의 종류가 다르다 —
     * modified_files 는 Edit/Write 로 직접 관측한 사건이고, 이쪽은 시간 창 안에
     * mtime 이 움직였다는 관측이다. 저작자를 모르고, git 이 무시하는 산출물은
     * 안 보이고, 썼다가 되돌린 파일도 안 보인다. 신뢰도 점수를 붙여 한 목록으로
     * 합치면 소비자는 결국 단서를 떼고 사실로 쓴다. (2026-09-08 Astra 리뷰)
     */
    let workspaceWrites: {
      root: string; written: string[]; committed?: string[]; status: string;
    }[] = [];

    try {
      const turn = db.prepare('SELECT started_at_ms FROM session_turns WHERE session_id = ? AND project = ?')
        .get(sessionId, project) as { started_at_ms: number } | undefined;

      // 루트 = UserPromptSubmit 이 등록한 것(이 프롬프트의 cwd) + 이 턴에 편집된
      // 파일들이 사는 워킹트리. 후자를 **여기서** 해석하는 이유는 둘이다:
      //   • 편집마다 `git rev-parse` 를 띄우면 비용이 편집 수에 비례한다
      //   • 디렉터리 단위로 중복을 걷어내면 턴당 한두 번이면 끝난다
      // ⛔ 루트에서 재귀 탐색으로 **발견**하지는 않는다. 모노레포 아래 중첩
      //   레포(별도 원격을 가진 apps/kenshi-fantasy)와 %TEMP% 워크트리까지 훑는 것은
      //   숨은 비용 폭탄이다. 작업이 그곳에서 일어났다는 신호가 있을 때만 본다.
      const roots: string[] = [];

      if (sessionId) {
        for (const r of db.prepare(
          'SELECT root FROM session_roots WHERE session_id = ? AND project = ? ORDER BY first_seen LIMIT ?'
        ).all(sessionId, project, MAX_ROOTS) as Array<{ root: string }>) {
          if (!roots.includes(r.root)) roots.push(r.root);
        }

        const seenDirs = new Set<string>();
        for (const f of modifiedFiles) {
          if (roots.length >= MAX_ROOTS) break;
          const dir = path.dirname(f);
          if (seenDirs.has(dir)) continue;
          seenDirs.add(dir);
          const wt = findWorktreeRoot(dir);
          if (wt && !roots.includes(wt)) roots.push(wt);
        }
      }

      // ★ 2.7 (reply-147 PB139-11): 선언 수·유효 수를 모든 분기에 같이 적는다 — 등록(roots)·관측(checked)과 다른 축이다.
      //   못 읽은 선언은 「선언 0」 이 아니라 declStatus 로 남긴다.
      const dc = countDeclaredRoots(wsRoot, findWorktreeRoot);
      const declFields = {
        declared: dc.declared, valid: dc.valid,
        ...(dc.status === 'unreadable' || dc.status === 'malformed' ? { declStatus: dc.status } : {}),
      };

      if (!turn) {
        // ★ 기준선이 없으면 델타를 **만들어내지 않는다.** 「검사 안 함」이지
        //   「변경 없음」이 아니다. UserPromptSubmit 이 안 돌았거나 이 세션의
        //   첫 턴이다.
        // ★ 2.7 (PB139-11): 이유를 **항상** 적는다. 전에는 루트가 0 이면 이유를 비워
        //   「0/0 roots」 만 남았다 — 「볼 곳이 없었다」 와 「기준선이 없어 못 봤다」 가 같은 줄이 됐다
        //   (10-22: 재설치로 passbaton 이 잠깐 없던 사이 UserPromptSubmit 이 안 돌았던 턴).
        coverage.workspace = {
          boundary: 'none', scope: 'registered roots only',
          roots: roots.length, checked: 0, elapsedMs: 0,
          uncovered: ['no turn-start baseline (UserPromptSubmit did not record this turn)'],
          ...declFields,
        };
      } else if (roots.length > 0) {
        const started = Date.now();
        const uncovered: string[] = [];
        const removed: string[] = [];
        const results: RootWrites[] = [];

        // ★ 훅 전체 데드라인. 루트당 5초 × 8루트 = 40초를 그냥 기다릴 수는 없다.
        //   경로 상한은 git 이 **끝난 뒤에** 적용되므로 git 의 열거 비용을 못 막는다.
        const DEADLINE_MS = 3000;

        const baselines = new Map(
          (db.prepare('SELECT root, head_baseline FROM session_roots WHERE session_id = ? AND project = ?')
            .all(sessionId, project) as Array<{ root: string; head_baseline: string | null }>)
            .map(r => [r.root, r.head_baseline])
        );

        for (const r of roots) {
          if (Date.now() - started > DEADLINE_MS) {
            uncovered.push(`${path.basename(r)}: skipped (hook deadline)`);
            continue;
          }
          results.push(writesSince(r, turn.started_at_ms, baselines.get(r) ?? null));
        }

        // ★ 이 턴에 처음 해석된 루트도 **저장한다.** 안 그러면 그 레포는 매 턴
        //   HEAD 기준선이 없어 **커밋이 영원히 안 보인다** — 편집 파일로만 발견되는
        //   레포(모노레포 밖의 형제 레포 등)가 정확히 그 경우다. 실측으로 잡혔다.
        //   Stop 에서 처음 등록된 루트는 과거 기준선이 없으므로, 지금 HEAD 를
        //   기준선으로 삼아 **다음 턴부터** 보이게 한다.
        const advance = db.prepare(`
          INSERT INTO session_roots (session_id, project, root, head_baseline)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(session_id, project, root) DO UPDATE SET head_baseline = excluded.head_baseline
        `);

        for (const r of results) {
          if (r.status === 'checked' || r.status === 'truncated') {
            if (r.written.length > 0 || (r.committed && r.committed.length > 0)) {
              workspaceWrites.push({
                root: r.root, written: r.written,
                committed: r.committed && r.committed.length > 0 ? r.committed : undefined,
                status: r.status,
              });
            }
            if (r.status === 'truncated') uncovered.push(`${path.basename(r.root)}: truncated`);
            if (!r.headBaseline) uncovered.push(`${path.basename(r.root)}: no HEAD baseline (commits invisible)`);
            // 다음 턴이 이 턴의 커밋을 다시 세지 않도록 기준선을 옮긴다.
            try { advance.run(sessionId, project, r.root, r.head ?? null); } catch { /* noop */ }
          } else if (r.status === 'missing') {
            removed.push(path.basename(r.root));
          } else {
            uncovered.push(`${path.basename(r.root)}: ${r.status}`);   // 실제 실패는 그대로 보인다
          }
        }

        let artifactCoverage: { patterns: number; matched: number; problems: string[] } | undefined;

        // 선언된 산출물 — git 이 무시해서 위 스캔에 절대 안 나오는 것들.
        // ★ 커버리지를 **따로** 적는다. git 스캔 성공이 산출물 스캔 실패를 가리면 안 된다.
        const declared = readWorkspaceDeclaration(wsRoot);
        if (declared.artifacts.length > 0) {
          const scan = scanArtifacts(wsRoot, declared.artifacts, turn.started_at_ms);
          if (scan.written.length > 0) {
            workspaceWrites.push({ root: wsRoot, written: scan.written, status: 'declared_artifacts' });
          }
          artifactCoverage = {
            patterns: declared.artifacts.length,
            matched: scan.written.length,
            problems: scan.results.filter(r => r.outcome === 'failed' || r.outcome === 'truncated')
              .map(r => `${r.pattern}: ${r.outcome}`),
          };
        }

        coverage.workspace = {
          boundary: 'turn_start',
          scope: 'registered roots only',
          roots: roots.length - removed.length,
          checked: results.filter(r => r.status === 'checked' || r.status === 'truncated').length,
          elapsedMs: Date.now() - started,
          uncovered,
          ...(removed.length ? { removed } : {}),
          artifacts: artifactCoverage,
          ...declFields,
        };
      } else {
        // 경계는 있는데 볼 워킹트리가 없다. 「변경 없음」이 아니라 「볼 곳이 없음」이다.
        coverage.workspace = {
          boundary: 'turn_start', scope: 'registered roots only',
          roots: 0, checked: 0, elapsedMs: 0,
          uncovered: ['no registered worktree (not a git repository?)'],
          ...declFields,
        };
      }
    } catch (e) {
      coverage.workspace = {
        boundary: 'none', scope: 'registered roots only',
        roots: 0, checked: 0, elapsedMs: 0,
        uncovered: [`lookup failed: ${(e as Error).message.slice(0, 80)}`],
      };
    }

    // last_work 최종 폴백: 파일 목록 기반
    if (!lastWork && modifiedFiles.length > 0) {
      const fileNames = modifiedFiles.slice(0, 5).map(f => displayName(f)).join(', ');
      lastWork = `Modified files: ${fileNames}`;
      lastWorkSource = 'fallback';
    }

    // Phase 5: 모든 last_work 결정 경로에 stripSlashPrefix 강제 적용
    // 베이스라인: 2a 경로(firstRequest)만 stripSlashPrefix 적용되고 2c~2e 폴백은 미적용
    //          → 같은 transcript에서 두 hook 인스턴스가 서로 다른 경로로 들어가
    //            한쪽은 "측정", 한쪽은 "/mcp-dev 측정"으로 분기 → Jaccard 0.85 미달로 둘 다 통과
    //          stripSlashPrefix가 빈 문자열을 반환하면 원본 유지 (의미 토큰이 없는 경우)
    if (lastWork) {
      const stripped = stripSlashPrefix(lastWork);
      if (stripped) lastWork = stripped;
    }

    // ★ 결과를 못 뽑았다면 그렇게 적는다. 요청으로 메우지 않는다.
    //
    // 단 아무 증거도 없는 턴(요청도·파일도·커밋도 없음)은 여전히 건너뛴다 — 그건
    // 「결과 없음」이 아니라 「기록할 것이 없음」이다.
    if (!lastWork) {
      const hasAnything = Boolean(userIntent) || modifiedFiles.length > 0
        || commitMessages.length > 0 || decisions.length > 0 || errorsSolved.length > 0;

      if (!hasAnything) {
        hookLog(`[SessionEnd] Skipping empty session for ${project} (no evidence at all)`);
        db.close();
        process.exit(0);
      }

      lastWork = NO_OUTCOME;
      lastWorkSource = 'no-result';
    }

    // 스키마 확장 — 세션·턴 식별자와 요청을 컬럼으로 갖는다.
    // 훅은 서버의 initDatabase 를 거치지 않고 DB 를 직접 열므로 여기서 보강한다.
    // 이미 있으면 ALTER 가 던지고 그게 정상이다.
    // ★ 2.7.1 (Astra reply-148 PB148-20): 호스트가 턴 식별자를 안 주면 아래 옛 텍스트 경로가 돌았다 —
    //   「project + 같은 요약 + 10 초/24 시간」 은 **세션을 가리지 않아** 다른 세션의 기록을 삼켰다
    //   (같은 「(결과 요약 없음)」 두 기록 중 하나가 사라짐 · 2026-10-23 시험 작성 중 재현).
    //   중복 억제가 막아야 하는 것은 「같은 Stop 이벤트의 재전달」 뿐이다. 그 정체성 = 트랜스크립트의 **마지막 응답
    //   레코드**(줄 위치 · 레코드 ID · 시각 — TranscriptData.completion). 재전달은 같은 레코드를 보고, 다음 완료는
    //   (기계 알림 턴이라도) 더 뒤의 새 레코드다. 세션은 판정 질의의 `session_id IS ?` 가 가른다.
    //   ⚠ 한계: 트랜스크립트를 고쳐 쓰는 호스트(앞부분 삭제·재작성)면 줄 위치가 움직여 재전달이 한 번 더 남을 수 있다.
    //   응답 레코드를 못 찾으면(빈 파일 · 미지원 형식 · 읽기 실패) **키를 만들지 않고 보존**한다(reply-149 PB149-02) —
    //   이 경로는 중복을 완전히 막지 못한다(coverage.dedup 에 적는다). 세션이 없으면 가를 근거가 없어 옛 경로 그대로.
    //   `tx:` 접두사 = 호스트가 준 값이 아니라는 표시(prompt_id 칸은 이 중복 판정만 읽는다).
    const hostTurnId = input.prompt_id || input.turn_id || null;
    const derivedTurnId = !hostTurnId && sessionId && transcript.completion
      // 레코드 위치는 **그 파일 안에서만** 정체성이다 — 다른 트랜스크립트의 같은 줄 번호는 다른 이벤트
      ? 'tx:' + crypto.createHash('sha1').update(`${input.transcript_path}\u0000${transcript.completion}`).digest('hex').slice(0, 16)
      : null;
    const turnId = hostTurnId ?? derivedTurnId;
    const keepUnidentified = !hostTurnId && !derivedTurnId && !!sessionId;
    if (keepUnidentified) {
      coverage.dedup = `unidentified Stop event (transcript ${transcript.readOutcome === 'ok' ? 'has no assistant record' : transcript.readOutcome}) — kept without duplicate suppression`;
    }
    let hasTurnColumns = false;
    let hasOriginColumn = false;
    let hasSourceColumn = false;
    let hasStateSourceColumn = false;
    let hasRoutedFromColumn = false;
    let hasBasisColumn = false;
    let hasStateBasisColumn = false;
    try {
      migrateSchema(db);
      const cols = (db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>)
        .map(c => c.name);
      hasTurnColumns = ['session_id', 'prompt_id', 'user_intent', 'file_coverage', 'workspace_writes']
        .every(c => cols.includes(c));
      hasOriginColumn = cols.includes('run_origin');
      hasSourceColumn = cols.includes('summary_source');
      const acCols = (db.prepare('PRAGMA table_info(active_context)').all() as Array<{ name: string }>).map(c => c.name);
      hasStateSourceColumn = acCols.includes('state_source');
      hasStateBasisColumn = acCols.includes('state_basis');
      hasRoutedFromColumn = cols.includes('routed_from');
      hasBasisColumn = cols.includes('summary_basis');
    } catch { /* 보강 실패 → 구스키마로 동작 */ }

    // ★ 2.9 (Astra P4 reply-4 P4-200) — 기록 귀속(옵트인 `routing.record: "target"`).
    //   루트에서 연 대화가 `/ashfall` 처럼 하위 프로젝트를 골랐으면, **이번 턴의** 기록을 그 프로젝트에 둔다.
    //   - 저장소(DB 파일)는 그대로 · `project` 값만 바뀐다. 다른 훅이 루트 이름으로 쓴 턴 자료(session_turns·
    //     session_files·session_roots)는 루트 이름으로 읽는다 — 그래서 `project`(루트)와 `recordProject` 를 따로 둔다.
    //   - 요약 입력은 **이번 턴의 응답만**. 트랜스크립트 전체에서 모은 커밋·이전 응답(다른 구간일 수 있다)은 쓰지 않는다.
    //   - 대상으로 못 보내면 루트에 두고 이유를 routed_from 에 남긴다.
    let recordProject = project;
    let routedFrom: string | null = null;
    let routedMetadataDropped = false;
    if (sessionId && hasRoutedFromColumn && isWorkspaceRootCwd(cwd, wsRoot)) {
      try {
        const att = recordAttribution(db, readRoutingDeclaration(wsRoot), sessionId, project);
        if (att.routedFrom) {
          recordProject = att.project;
          routedFrom = JSON.stringify({ ...att.routedFrom, turn: input.prompt_id || input.turn_id || null });
          const ownPick = input.last_assistant_message ? pickSummary(input.last_assistant_message) : null;
          const own = ownPick?.text ?? '';
          const ownStripped = own ? (stripSlashPrefix(own) || own) : '';
          lastWork = ownStripped || NO_OUTCOME;
          lastWorkSource = ownStripped ? 'assistant-text' : 'no-result';
          lastWorkBasis = ownStripped && ownPick ? { role: 'assistant', msg: 'last', kind: ownPick.kind, line: ownPick.line } : null;
          nextTasks = input.last_assistant_message ? extractNextTasks(input.last_assistant_message) : [];
          routedMetadataDropped = true;
        } else if (att.unattributed) {
          routedFrom = JSON.stringify({ root: project, unattributed: att.unattributed, session: sessionId });
        }
      } catch (e) { logHookError('session-end/route-record', e); }
    }

    // ★ 턴 식별자가 있으면 그것이 정체성이다. 유사도로 추측하지 않는다.
    //
    // 옛 3단계 dedup(exact 24h → URL 정규화 → Jaccard ≥ 0.85)은 「같은 사건인가」를
    // **텍스트가 비슷한가**로 대신 판정했다. 그래서 둘 다 틀렸다:
    //   • 다른 턴인데 문장이 비슷하면 삼켰다 — 하루 19발화 → 9행
    //   • 같은 턴의 재발화인데 문장이 달라지면 통과시켰다
    // 그리고 last_work 가 결과 요약으로 바뀌면서 「(결과 요약 없음)」이 여러 턴에
    // 반복되므로, 텍스트 기준을 그대로 두면 정상 턴이 통째로 사라진다.
    //
    // 식별자가 없는 호스트에서는 아래 옛 경로가 그대로 돈다 — 후퇴시키지 않는다.
    if (turnId && hasTurnColumns) {
      const already = db.prepare(`
        SELECT id FROM sessions
        WHERE project = ? AND session_id IS ? AND prompt_id = ?
        LIMIT 1
      `).get(recordProject, sessionId, turnId);

      if (already) {
        hookLog(`[SessionEnd] Skipping re-fire of the same turn (${turnId.slice(0, 8)}) for ${recordProject}`);
        db.close();
        process.exit(0);
      }
    }

    // 중복 저장 방지 — 3단계 dedup (턴 식별자가 없을 때만)
    // P1-3 (2026-05-22): Q8에서 발견된 3 클러스터(25 세션) 분석 결과
    //   • Google Forms URL × 12 (1h~2h 간격) — URL 정규화 + 24h 윈도우로 해결
    //   • IAP "이어서 진행해줘" × 8 (5h 분포, 동일 텍스트) — 24h exact로 해결
    //   • AdMob URL × 5 — URL 정규화로 해결
    // 1단계: 24시간 내 exact 일치 차단 (이전 1h → 24h, 동일 last_work 반복 막음)
    // 2단계: URL 정규화 후 exact 일치 (Forms/AdMob ID 무시)
    // 3단계: stripSlashPrefix 정규화 후 Jaccard >= 0.85 (1h 윈도우)
    // 턴 식별자가 없는 호스트에서만 도는 옛 경로. 위 정체성 검사가 성립하면
    // 이 유사도 판정은 정상 턴을 삼키기만 한다.
    if (!(turnId && hasTurnColumns) && !keepUnidentified) {
      const recentExact = db.prepare(`
        SELECT id FROM sessions
        WHERE project = ? AND last_work = ? AND timestamp > datetime('now', '-24 hour')
        LIMIT 1
      `).get(recordProject, lastWork);
      if (recentExact) {
        hookLog(`[SessionEnd] Skipping duplicate (exact, 24h) for ${recordProject}`);
        db.close();
        process.exit(0);
      }

      // 2단계: URL 정규화 후 exact (24h 윈도우)
      const normalizedLastWorkUrl = normalizeUrls(lastWork);
      if (normalizedLastWorkUrl !== lastWork) {
        const recent24h = db.prepare(`
          SELECT last_work FROM sessions
          WHERE project = ? AND timestamp > datetime('now', '-24 hour')
          ORDER BY timestamp DESC LIMIT 20
        `).all(recordProject) as Array<{ last_work: string }>;
        for (const row of recent24h) {
          if (!row.last_work) continue;
          if (normalizeUrls(row.last_work) === normalizedLastWorkUrl) {
            hookLog(`[SessionEnd] Skipping URL-normalized duplicate for ${recordProject}`);
            db.close();
            process.exit(0);
          }
        }
      }

      // 3단계: Jaccard 유사도 (24h 윈도우)
      // P2 (2026-07-08): 1h 윈도우가 너무 좁아 시간 넘는 near-dup이 통과했음.
      //   실측: /mcp-dev 클러스터 60건이 수 시간~수일 간격으로 반복 저장됨.
      //   1·2단계(exact/URL)가 이미 24h이므로 Jaccard만 1h인 건 불일치 → 24h로 통일.
      //   임계값 0.85는 매우 높아 "진짜 다른 작업"은 24h로 넓혀도 통과(Phase 4 검증).
      const recentRows = db.prepare(`
        SELECT last_work FROM sessions
        WHERE project = ? AND timestamp > datetime('now', '-24 hour')
        ORDER BY timestamp DESC LIMIT 30
      `).all(recordProject) as Array<{ last_work: string }>;
      for (const row of recentRows) {
        if (!row.last_work) continue;
        const normalizedCurrent = stripSlashPrefix(lastWork) || lastWork;
        const normalizedRow = stripSlashPrefix(row.last_work) || row.last_work;
        if (jaccardSimilarity(normalizedCurrent, normalizedRow) >= 0.85) {
          hookLog(`[SessionEnd] Skipping near-duplicate (jaccard >= 0.85) for ${recordProject}`);
          db.close();
          process.exit(0);
        }
      }
    }

    // 구조화 메타데이터 (issues 컬럼 활용)
    const metadata = {
      commits: commitMessages,
      decisions,
      errorsSolved
    };
    const hasMetadata = commitMessages.length > 0 || decisions.length > 0 || errorsSolved.length > 0;

    // P3 (2026-07-08): duration_minutes 계산 폐기.
    // transcript first↔last 차이는 resume/continue 시 벽시계 경과(최대 30일)를 담아
    // 실측 33%가 24h 초과로 신뢰 불가였고, 이 필드를 읽는 소비처가 코드 전체에 없음.
    // 컬럼은 스키마에 유지(NULL로 남김), INSERT만 중단.

    // 세션 기록 저장 — 원자적 조건부 INSERT로 페어 race 차단.
    // P2b (2026-07-08): 두 hook 인스턴스가 같은 초에 동시 발화하면(transcript 락을
    //   우회한 sid-less 페어) 앞 단계 dedup은 서로의 미커밋 행을 못 봐 둘 다 통과 →
    //   id 897/898처럼 동일 last_work+timestamp 2행 저장(실측 재현).
    //   INSERT ... WHERE NOT EXISTS로 "최근 10초 내 동일 project+last_work"를 원자적
    //   단일 문장에서 재확인 → race 윈도우 제거. 10초 초과 정당한 재작업은 통과.
    // ★ 읽기 → 조건부 INSERT → 회수를 **한 트랜잭션 안에서** 한다.
    //
    // 앞쪽(=== modified_files ===)의 읽기는 last_work 폴백 문구를 만들기 위한 것이고,
    // 그 지점과 여기 사이에는 Jaccard dedup 질의 3개가 끼어 있다. 그 창에 PostToolUse
    // 가 파일 b 를 기록하면 다음이 벌어졌다:
    //
    //     Stop: session_files 읽음 → [a]
    //     PostToolUse: b 기록
    //     Stop: modified_files=[a] 로 INSERT
    //     Stop: DELETE ... WHERE session_id=? AND project=?     ← b 까지 지운다
    //     → b 는 어느 행에도 실리지 못하고 사라진다
    //
    // 그래서 (1) 권위 있는 읽기를 트랜잭션 안으로 옮기고, (2) 삭제를 **실제로 실은
    // 경로들로 한정**한다. BEGIN IMMEDIATE 로 쓰기 예약을 읽기 전에 잡아, 동시
    // Stop 은 기다리거나 busy 로 떨어진다. 커밋 전 크래시는 INSERT 와 DELETE 를 함께
    // 되돌린다.
    //
    // ⚠ 다만 이것으로 「행 = 정확히 한 턴」이 되지는 않는다. dedup 에 걸려 INSERT 가
    //   0행이면 파일을 남기므로, 그때 modified_files 의 의미는 「이 턴」이 아니라
    //   **「마지막으로 기록된 행 이후」**다. 유사도로 턴을 버리면서 정확한 턴 귀속을
    //   동시에 주장할 수는 없다. dedup 키 자체(project + 유사 텍스트)는 이 수정의
    //   범위 밖이고 별도 결정이 필요하다.
    // ★ 원자적 조건부 INSERT. 조건도 턴 식별자가 있으면 그것으로 건다 —
    //   같은 초에 두 인스턴스가 발화해도 같은 턴이면 하나만 들어간다.
    // 컬럼을 조립한다. 세 가지가 서로 독립이라 미리 만든 문장 두 개로는 안 된다:
    //   • 새 컬럼이 있는가          (구스키마 DB 면 없다)
    //   • 턴 식별자가 있는가        (구버전 호스트면 없다)
    //   • 커버리지는 **둘 다와 무관하다** — 무엇을 봤는지는 언제나 적을 수 있다
    const insertCols = ['project', 'last_work', 'next_tasks', 'modified_files', 'issues'];
    if (hasTurnColumns) {
      insertCols.push('session_id', 'prompt_id', 'user_intent', 'file_coverage', 'workspace_writes');
    }
    // 2.7.3 (reply-154 PB154-A): 실행 출처. ⛔ 중복 판정(dedupWhere)에는 **넣지 않는다** —
    //   같은 Stop 의 재전달이 다른 환경으로 오더라도 같은 이벤트다. 출처가 새 행을 만들면 실패다.
    if (hasOriginColumn) insertCols.push('run_origin');
    // 2.7.3 (reply-165 PB165-200): 요약의 생성 출처 — 출처와 마찬가지로 중복 판정에는 넣지 않는다
    if (hasSourceColumn) insertCols.push('summary_source');
    // 2.9 (P4-200): 기록 귀속 출처 — 중복 판정에는 넣지 않는다(같은 턴의 재전달은 같은 귀속을 본다)
    if (hasRoutedFromColumn) insertCols.push('routed_from');
    // 2.10 (P5 reply-5 C2): 요약을 고른 원문 위치·규칙·턴·역할(JSON) — assistant 글에서 고른 행만 · 중복 판정에는 넣지 않는다
    //   stripSlashPrefix 가 글을 바꿨어도 고른 위치는 같다. 다른 분기(커밋·폴백·결과 없음)는 NULL.
    const basisJson = lastWorkSource === 'assistant-text' && lastWorkBasis
      ? JSON.stringify({ ...(lastWorkBasis as Omit<SummaryBasis, 'turn'>), turn: turnId ?? null } satisfies SummaryBasis)
      : null;
    if (hasBasisColumn) insertCols.push('summary_basis');
    // T261222-b6f902: ROLE 이 없어도 ops-hub 작업 사본 cwd(.ops-wt/<작업>)면 loop 로 적는다 — SessionStart 판정과 같은 규칙
    const runOrigin = readRunOrigin(process.env, cwd);

    const dedupWhere = turnId && hasTurnColumns
      ? 'project = ? AND session_id IS ? AND prompt_id = ?'
      : keepUnidentified
        // 식별 못 한 이벤트는 보존 — 같은 인자 모양을 유지한 채 절대 일치하지 않는 조건
        ? 'project = ? AND last_work = ? AND 0'
        : "project = ? AND last_work = ? AND timestamp > datetime('now', '-10 seconds')";

    const insertStmt = db.prepare(`
      INSERT INTO sessions (${insertCols.join(', ')})
      SELECT ${insertCols.map(() => '?').join(', ')}
      WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE ${dedupWhere})
    `);

    const commit = db.transaction((): { changes: number; files: string[] } => {
      // 권위 있는 재읽기 — 앞쪽 읽기 이후에 들어온 편집까지 이 행에 싣는다.
      let files = modifiedFiles;

      if (sessionId && filesFromSession) {
        const rows = db.prepare(`
          SELECT file_path FROM session_files
          WHERE session_id = ? AND project = ?
          ORDER BY updated_at DESC
        `).all(sessionId, project) as Array<{ file_path: string }>;
        files = filterTrackedPaths(rows.map(r => r.file_path));
      }

      const shipped = files.slice(0, 15);

      const common = [
        recordProject,
        lastWork,
        JSON.stringify([...new Set(nextTasks)].slice(0, 5)),
        JSON.stringify(shipped),
        // 2.9: 대상으로 보낸 턴엔 트랜스크립트 전체에서 모은 커밋·결정을 싣지 않는다(다른 구간 것일 수 있다)
        hasMetadata && !routedMetadataDropped ? JSON.stringify(metadata) : null,
      ];

      // 목록이 비었을 때 그것이 「안 고쳤다」인지 「안 봤다」인지 여기서 갈린다.
      if (coverage.source === 'turn_scoped' && shipped.length === 0) {
        coverage.attribution = 'no file edits observed in this turn';
      }

      const values = [
        ...(hasTurnColumns
          ? [...common, sessionId, turnId, userIntent, JSON.stringify(coverage),
             workspaceWrites.length > 0 ? JSON.stringify(workspaceWrites) : null]
          : common),
        ...(hasOriginColumn ? [runOrigin] : []),
        ...(hasSourceColumn ? [lastWorkSource] : []),
        ...(hasRoutedFromColumn ? [routedFrom] : []),
        ...(hasBasisColumn ? [basisJson] : []),
      ];

      const dedupArgs = turnId && hasTurnColumns
        ? [recordProject, sessionId, turnId]
        : [recordProject, lastWork];

      const res = insertStmt.run(...values, ...dedupArgs);

      // 회수 — 행이 실제로 들어갔을 때만, 그리고 **실은 경로들만** 지운다.
      // 15개 상한에 잘려 나간 나머지는 남겨 다음 행에 실리게 한다.
      if (res.changes > 0 && sessionId) {
        try {
          db.prepare(`
            UPDATE session_turns SET started_at_ms = ? WHERE session_id = ? AND project = ?
          `).run(Date.now(), sessionId, project);
        } catch { /* 테이블 없음 — 다음 UserPromptSubmit 이 만든다 */ }
      }

      if (res.changes > 0 && sessionId && filesFromSession && shipped.length > 0) {
        const del = db.prepare(
          'DELETE FROM session_files WHERE session_id = ? AND project = ? AND file_path = ?'
        );
        for (const f of shipped) del.run(sessionId, project, f);
      }

      return { changes: res.changes, files };
    });

    let sessionInsert = { changes: 0 };
    try {
      const r = commit.immediate();
      sessionInsert = { changes: r.changes };
      modifiedFiles = r.files;
    } catch (e) {
      // SQLITE_BUSY 등 — 다른 Stop 이 같은 순간에 잡고 있다. 이 턴의 파일은 남으므로
      // 다음 턴 행에 실린다. 유실이 아니라 지연이다.
      logHookError('session-end/commit', e);
    }

    // 활성 컨텍스트 업데이트
    // ⛔ 2.6.0: 일한 증거(커밋·파일)가 없는 턴은 State 를 **덮지 않는다.** 경로 한 줄 묻고
    //    끝난 세션이 앞선 긴 작업 세션의 State 를 「(결과 요약 없음)」이나 그 한 줄 답으로
    //    바꿔 놓았다(Ashfall 2026-10-22 실측). 증거가 없으면 recent_files 만 갱신한다.
    //    증거는 **이번 턴 범위**만 센다:
    //      - workspaceWrites: 턴 시작 이후 파일시스템에 쓰인 것·커밋된 것(셸 편집도 잡는 유일한 증거)
    //      - modifiedFiles: 이번 세션의 Edit/Write 관측일 때만(filesFromSession). 폴백인
    //        project_snapshot 은 다른 세션의 파일이라 증거가 아니다
    //    ⛔ commitMessages 는 쓰지 않는다 — 트랜스크립트 전체에서 모은 것이라, 커밋이 한 번 있던
    //       긴 세션은 뒤의 질문 턴까지 「일함」 이 됐다(2.6.0 검토).
    const workedThisTurn = workspaceWrites.some(w => w.written.length > 0 || (w.committed?.length ?? 0) > 0)
      || (filesFromSession && modifiedFiles.length > 0);
    const hadState = db.prepare(
      "SELECT 1 FROM active_context WHERE project = ? AND current_state IS NOT NULL AND current_state != ''"
    ).get(recordProject);
    if (workedThisTurn || !hadState) {
      // 2.7.3 (reply-165 PB165-200): State 와 **같은 행**에 그 글의 생성 출처 — 다른 행에서 가져다 붙이지 않는다
      // 2.8 (PB170-010): 이 세 칸만 — blockers·last_verification 은 Stop 이 모르는 칸이라 보존(옛 REPLACE 는 영구 삭제)
      writeActiveContext(db, recordProject, {
        current_state: lastWork,
        recent_files: JSON.stringify(modifiedFiles.slice(0, 15)),
        ...(hasStateSourceColumn ? { state_source: lastWorkSource } : {}),
        ...(hasStateBasisColumn ? { state_basis: basisJson } : {}),
      });
    }
    // 일한 증거가 없는 턴은 active_context 를 건드리지 않는다 — updated_at 을 올리면 오래된 State 가
    // 최신처럼 보이고, recent_files 를 덮으면 직전 작업의 파일 목록이 사라진다.

    // 에러→솔루션 자동 기록 (solutions 테이블)
    // P1-4 (2026-05-22): 품질 필터 + 동일 solution 텍스트 dedup 추가
    let solutionsRecorded = 0;
    // wsRoot는 위(디버그 로그)에서 이미 detectWorkspaceRoot(cwd)로 계산됨 — 재사용.
    // solutionCapture 토글 (기본 on = 하위호환, v1부터 있던 기능).
    // off면 error→fix 자동기록 자체를 건너뜀 (세션저장은 유지).
    const solutionCaptureOn = isEnabled('solutionCapture', wsRoot);
    // strictSolutionGate 토글 (기본 off = 하위호환, 기존 라틴문자 게이트 유지).
    // on일 때만 audit-7 P0 엄격 게이트(노이즈 80%→~50%, 단 일부 진짜에러 false-neg 가능).
    const strictGate = isEnabled('strictSolutionGate', wsRoot);
    if (solutionCaptureOn && transcript.errorFixPairs.length > 0) {
      try {
        for (const pair of transcript.errorFixPairs) {
          const errSig = pair.error?.trim() || '';
          const sol = pair.fix?.trim() || '';

          // 품질 필터: stub/짧음/footer 거부
          if (sol.length < 30) continue;
          if (/^(\[이미\s*완료\]|✅\s*완료|✅\s*푸시\s*완료|done|완료)\s*$/i.test(sol)) continue;
          if (sol.includes('Co-Authored-By:')) continue;
          if (errSig.length < 5) continue;

          if (!strictGate) {
            // ── 기본(off): 기존 라틴문자 게이트 (v2.0.0 하위호환) ──
            const hasErrorSignal =
              /[A-Za-z]/.test(errSig) ||
              /(실패|오류|누락|초과|깨짐|깨진|중단|크래시|안 ?됨|불가|타임아웃|한도)/.test(errSig);
            if (!hasErrorSignal) continue;
          } else {
          // ── strict(on): audit-7 P0 재설계 게이트 ──
          // P0 (2026-07-18, audit-7): error_signature 품질 게이트 재설계.
          // 이전 게이트('라틴문자 1자라도 있으면 통과')는 82% 노이즈 직통로였음
          // (실측 last-50 진짜에러 ~10/50). 라틴 통과가 tool/hook 자기출력·스킬목록·
          // 대화파편을 전부 흘려보냄. 3단계로 교체:
          //   (1) 자기출력/메타 블랙리스트 거부 (X 실측 노이즈 실제 패턴)
          //   (2) 문장중간 잘린 파편 거부 (한글 서술 조사로 시작/끝나는 것)
          //   (3) 진짜 에러 구조신호 요구 (영어 에러클래스/스택/코드/경로 OR 한국어 에러표현)
          // 회귀 방지: 한국어 진짜에러 통과율 유지가 목표(임베딩 필터 false-neg 전례).

          // (1) 자기출력/메타 노이즈 블랙리스트 — passbaton hook 출력, 툴 스키마,
          //     스킬 목록, 에이전트 설명이 시그니처로 새던 실측 패턴.
          const NOISE_BLACKLIST = /(Solutions auto-recorded|Errors?\s*:\s*\d|is_error|auto-recorded|스킬|어시스턴트|logic errors|potential root cause|FEASIBLE|BLOCKED|CONFIRMED|verdict|findings|The problem|README)/i;
          if (NOISE_BLACKLIST.test(errSig)) continue;

          // (2) 스킬/커맨드 목록 파편 (`/fix - ...`, `/algo`, `/work` 등) 거부.
          if (/^\/?[a-z][a-z-]{1,20}\s*[-–]\s/i.test(errSig)) continue;

          // (3) 잘린 대화 파편: 한글 종결/연결 조사로 끝나거나 닫는 괄호로 시작.
          if (/(습니다|했습니다|봅니다|됩니다|합니다|았다|었다|한다|이다|진행|경우|때문|이니까|으니|주세요|보입니다|입니다)[.)\s]*$/.test(errSig)) continue;
          if (/^[)\]}]/.test(errSig.trim())) continue;

          // (3b) 내레이션 문장 거부: 한글 서술 어미/조사가 문장 중간에 다수 출현하면
          //      에러 시그니처(짧은 명사구/코드)가 아니라 대화 서술문. errorRe가
          //      "에러 상태 + 재시도...", "실패 시 사용자는..." 같은 내 설명을
          //      '에러'/'실패' 단어만 보고 잡아낸 것 → 실측 노이즈 대다수가 이 유형.
          const koreanNarrationMarkers = (errSig.match(/(습니다|봅니다|합니다|됩니다|입니다|해요|어요|아요|는데|니까|면서|하면|해서|처럼|같은|이제|먼저|그다음|여기)/g) || []).length;
          if (koreanNarrationMarkers >= 2) continue;

          // (4) 진짜 에러 구조신호 요구.
          //   - 영어: 에러클래스/빌드실패/스택프레임/에러코드/경로:줄
          //   - 한국어: 구체적 에러 표현 (단, 내레이션은 위에서 이미 걸러짐)
          const hasStructuredError =
            /(TypeError|ReferenceError|SyntaxError|RangeError|Error:|Exception|Traceback|ENOENT|ECONN|EADDR|EEXIST|MODULE_NOT_FOUND|undefined|null|NaN|failed|Failed|cannot|Cannot|at \w+ \(|:\d+:\d+|\.\w{1,4}:\d+)/.test(errSig);
          const hasKoreanError =
            /(실패|오류|에러|누락|초과|깨짐|깨진|중단|크래시|안 ?됨|불가|타임아웃|한도|충돌|먹통|리셋|무한|폭주|ANR|누수|롤백)/.test(errSig);
          if (!hasStructuredError && !hasKoreanError) continue;
          } // ── end strict gate ──

          // 1차 dedup: 동일 error_signature
          const existingByError = db.prepare(
            'SELECT id FROM solutions WHERE project = ? AND error_signature = ? LIMIT 1'
          ).get(project, errSig);
          if (existingByError) continue;

          // 2차 dedup: 동일 solution 텍스트 (다른 error라도 같은 해법은 중복)
          const existingBySol = db.prepare(
            'SELECT id FROM solutions WHERE project = ? AND solution = ? LIMIT 1'
          ).get(project, sol);
          if (existingBySol) continue;

          db.prepare(
            'INSERT INTO solutions (project, error_signature, solution) VALUES (?, ?, ?)'
          ).run(project, errSig, sol);
          solutionsRecorded++;
        }
      } catch { /* solutions table may not exist */ }
    }

    // architecture_decisions 자동 누적 (세션에서 추출된 결정사항 병합)
    if (decisions.length > 0) {
      try {
        const existing = db.prepare(
          'SELECT architecture_decisions FROM project_context WHERE project = ?'
        ).get(project) as { architecture_decisions: string } | undefined;

        let existingDecisions: string[] = [];
        if (existing?.architecture_decisions) {
          try { existingDecisions = JSON.parse(existing.architecture_decisions); } catch { /* ignore */ }
        }

        // 중복 제거 후 병합 (최대 20개 유지)
        const merged = [...new Set([...existingDecisions, ...decisions])].slice(-20);
        db.prepare(`
          INSERT INTO project_context (project, architecture_decisions)
          VALUES (?, ?)
          ON CONFLICT(project) DO UPDATE SET architecture_decisions = ?
        `).run(project, JSON.stringify(merged), JSON.stringify(merged));
      } catch { /* project_context table may not exist */ }
    }

    // 고품질 자동 메모리 추출 (v1.10 노이즈 제거 정책 유지하면서 가치 있는 것만)
    // - decisions: 의미있는 의사결정 (importance=7)
    // - commits: feat/fix만 (importance=6)
    // - 동일 content 중복 방지 (검색해서 없을 때만 INSERT)
    try {
      const memoryDupCheck = db.prepare(
        'SELECT id FROM memories WHERE project = ? AND content = ? LIMIT 1'
      );
      const memoryInsert = db.prepare(`
        INSERT INTO memories (content, memory_type, tags, project, importance)
        VALUES (?, ?, ?, ?, ?)
      `);

      // ⛔ 2.6.0: 정규식이 잡은 문장은 **결정이 아니라 후보**다. `instead of …` 뒤 60 자를
      //    잘라 온 것이라 주체·근거·대체 관계가 없다 — Ashfall 실측 146 개 전부 이런 조각이었고
      //    한 번도 조회되지 않았다(access_count 0). 그래서 decision/7 이 아니라
      //    observation/2 + `unverified` 로 남기고, SessionStart 는 unverified 를 주입하지 않는다.
      //    지우지 않는 이유: 사람이 memory_search 로 보고 승격할 수 있게.
      for (const decision of decisions) {
        if (decision.length < 15) continue;
        if (!memoryDupCheck.get(project, decision)) {
          memoryInsert.run(decision, 'observation', JSON.stringify(['auto-extracted', 'unverified']), project, 2);
        }
      }

      // feat/fix 커밋만 (chore, docs, style은 학습 가치 낮음)
      for (const commit of commitMessages) {
        if (!/^(feat|fix)(\(.+\))?:/i.test(commit)) continue;
        if (commit.length < 20) continue;
        if (!memoryDupCheck.get(project, commit)) {
          memoryInsert.run(commit, 'learning', JSON.stringify(['auto-extracted', 'commit']), project, 6);
        }
      }
    } catch { /* memories table issue, skip */ }

    // 세션 임베딩 사전 생성 (search_sessions 성능 최적화)
    try {
      const lastSession = db.prepare(
        'SELECT id FROM sessions WHERE project = ? ORDER BY timestamp DESC LIMIT 1'
      ).get(project) as { id: number } | undefined;

      if (lastSession && lastWork) {
        // 간단한 임베딩은 동기적으로 시도하지 않고 DB에 표시만 남김
        // MCP 서버의 generateEmbedding이 search 시 캐시 miss에서 lazy 생성
        // session-end 훅은 transformers 모델 로드 오버헤드가 크므로 skip
      }
    } catch { /* ignore */ }

    db.close();

    hookLog(`[SessionEnd] Saved session for ${project}`);
    hookLog(`  Last work: ${lastWork.slice(0, 80)}`);
    hookLog(`  Commits: ${commitMessages.length}, Decisions: ${decisions.length}, Errors: ${errorsSolved.length}`);
    hookLog(`  Solutions auto-recorded: ${solutionsRecorded}`);
    hookLog(`  Modified files: ${modifiedFiles.length}`);
    hookLog(`  Next tasks: ${nextTasks.length}`);

    process.exit(0);
  } catch (e) {
    logHookError('session-end', e);
    process.exit(0);
  }
}

main();
