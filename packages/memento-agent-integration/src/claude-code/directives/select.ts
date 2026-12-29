import { createHash } from 'node:crypto';

import {
  caseId,
  injId,
  type CaseCandidate,
  type CaseId,
  type CaseLocation,
  type InjId,
} from './types.js';

export const DIRECTIVE_POLICY = {
  caseTag: 'case',
  // #1694: 융합 점수에서 usage 상수항(0.10·ln2/10)이 빠졌다. 같은 후보가 같은 선택을 받도록 하한도 그만큼 내렸다.
  minFinalScore: 0.5 - (0.1 * Math.LN2) / 10,
  caseMaxChars: 300,
  queryMaxChars: 500,
  recallLimit: 15,
  maxCases: 5,
  maxCaseBytes: 4500,
  pinnedMaxBytes: 1024,
  recallTimeoutMs: 1500,
  deadlineMs: 3500,
} as const;

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** `attachments` 원소 하나의 위치. 모양이 틀리면 비운다 */
function parseLocation(raw: unknown): CaseLocation[] {
  const { index, host_path: hostPath, state, transcription, described, copy } = (raw ?? {}) as Record<string, unknown>;
  if (typeof index !== 'number' || !Number.isInteger(index) || typeof hostPath !== 'string' || hostPath === '') return [];
  const transcriptionState = typeof transcription === 'object' && transcription !== null
    ? (transcription as Record<string, unknown>).state
    : undefined;
  const describedState = typeof described === 'object' && described !== null
    ? (described as Record<string, unknown>).state
    : undefined;
  const { state: copyState, path: copyPath, download } = (typeof copy === 'object' && copy !== null ? copy : {}) as Record<string, unknown>;
  const copyAt = copyState === 'stored' ? copyPath ?? download : undefined;
  return [{
    index,
    hostPath,
    ...(typeof copyAt === 'string' && copyAt !== '' ? { copyAt } : {}),
    ...(state === 'present' || state === 'missing' || state === 'changed' ? { state } : {}),
    ...(transcriptionState === 'queued' || transcriptionState === 'running' || transcriptionState === 'done' || transcriptionState === 'failed' || transcriptionState === 'cancelled'
      ? { transcription: transcriptionState }
      : {}),
    ...(describedState === 'queued' || describedState === 'running' || describedState === 'failed'
      ? { described: describedState }
      : {}),
  }];
}

export function codePointLength(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

export function clipCodePoints(text: string, max: number): string {
  return Array.from(text).slice(0, max).join('');
}

/** 서버 `recall` 결과(`{ items: [...] }`)를 해석한다. 모양이 틀리면 던진다. */
export function parseRecallItems(raw: unknown): CaseCandidate[] {
  const items = (raw as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw new Error('recall result has no items array');
  const out: CaseCandidate[] = [];
  for (const item of items as unknown[]) {
    const { memory_id: id, content, final_score, attachments } = (item ?? {}) as Record<string, unknown>;
    if (typeof id !== 'string' || typeof content !== 'string') continue;
    if (typeof final_score !== 'number' || !Number.isFinite(final_score)) continue;
    const text = oneLine(content);
    if (!id || !text) continue;
    const locations = Array.isArray(attachments) ? attachments.flatMap(parseLocation) : [];
    out.push({ id: caseId(id), text, final_score, ...(locations.length > 0 ? { locations } : {}) });
  }
  return out;
}

export interface CasePlan {
  readonly chosen: readonly CaseCandidate[];
  readonly skipped: readonly CaseId[];
}

export function selectCases(
  candidates: readonly CaseCandidate[],
  inContext: ReadonlySet<CaseId>,
): CasePlan {
  const chosen: CaseCandidate[] = [];
  const skipped: CaseId[] = [];
  let bytes = 0;
  for (const candidate of candidates) {
    if (chosen.length >= DIRECTIVE_POLICY.maxCases) break;
    if (candidate.final_score < DIRECTIVE_POLICY.minFinalScore) continue;
    if (inContext.has(candidate.id)) continue;
    if (codePointLength(candidate.text) > DIRECTIVE_POLICY.caseMaxChars) {
      skipped.push(candidate.id);
      continue;
    }
    const size = Buffer.byteLength(candidate.text, 'utf8');
    if (bytes + size > DIRECTIVE_POLICY.maxCaseBytes) continue;
    bytes += size;
    chosen.push(candidate);
  }
  return { chosen, skipped };
}

export const sha1Hex = (text: string): string => createHash('sha1').update(text).digest('hex');

export function makeInjId(session: string, nowMs: number, prompt: string): InjId {
  return injId(`${session.slice(0, 8)}-${nowMs}-${sha1Hex(prompt).slice(0, 6)}`);
}

const LOCATION_STATE_WORD: Record<NonNullable<CaseLocation['state']>, string> = { present: '있음', missing: '없음', changed: '바뀜' };
const LOCATION_TRANSCRIPTION_WORD: Record<NonNullable<CaseLocation['transcription']>, string> = {
  queued: '받아쓰기 대기',
  running: '받아쓰는 중',
  done: '받아쓰기 끝',
  failed: '받아쓰기 실패',
  cancelled: '받아쓰기 취소',
};
/** 끝난 설명은 본문에 있어 주입 줄에 적지 않는다 */
const LOCATION_DESCRIPTION_WORD: Partial<Record<NonNullable<CaseLocation['described']>, string>> = {
  queued: '설명 쓰는 중',
  running: '설명 쓰는 중',
  failed: '설명 실패',
};

const quoted = (text: string): string => JSON.stringify(text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, '\uFFFD'));

/**
 * core 의 SERVER_LINE_HEADS.memoryAttachment 를 옮긴 사본. 세션 기록에 옮겨 적힌 이 줄을 core 가 같은 모양으로 알아본다.
 * 같은 글을 내는지는 tests/hook-attachment-location-parity.spec.ts 가 본다 (#1937).
 * 사례 본문은 한 줄로 접혀 있어(oneLine) 줄 앞을 띄운 이 모양을 흉내 내지 못한다
 */
function renderLocationLine(id: CaseId, { index, hostPath, state, transcription, described, copyAt }: CaseLocation): string {
  const shownId = /^[A-Za-z0-9_.:-]{1,128}$/.test(id) ? id : quoted(id);
  // 원본이 없거나 바뀌었다고 확인됐고 복사본이 있으면 복사본의 자리를 적는다
  const useCopy = state !== undefined && state !== 'present' && copyAt !== undefined;
  const words = [
    useCopy ? '복사본 있음' : state && LOCATION_STATE_WORD[state],
    transcription && LOCATION_TRANSCRIPTION_WORD[transcription],
    described && LOCATION_DESCRIPTION_WORD[described],
  ].filter(Boolean).join(', ');
  return `  기억 ${shownId} 첨부 ${index}${words ? ` (${words})` : ''}: ${quoted(useCopy ? copyAt : hostPath)}`;
}

export function renderContext(
  id: InjId,
  pinned: string | null,
  chosen: readonly CaseCandidate[],
  inContextAfter: readonly CaseId[],
): string {
  // 사례 글이 먼저다. 위치 줄은 사례가 쓰고 남은 바이트 안에서만 붙인다
  let remaining = DIRECTIVE_POLICY.maxCaseBytes;
  for (const c of chosen) remaining -= Buffer.byteLength(c.text, 'utf8');
  const lines: string[] = [];
  for (const c of chosen) {
    lines.push(`- ${c.text}`);
    for (const location of c.locations ?? []) {
      const line = renderLocationLine(c.id, location);
      const size = Buffer.byteLength(line, 'utf8');
      if (size > remaining) continue;
      remaining -= size;
      lines.push(line);
    }
  }
  return [
    `[inj:${id}]`,
    ...(pinned ? [pinned] : []),
    ...lines,
    `[cases-in-context: ${inContextAfter.join(', ')}]`,
  ].join('\n');
}

export function toHookStdout(context: string): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context },
  });
}

/** Cursor `beforeSubmitPrompt` 네이티브 스키마. */
export function toCursorHookStdout(context: string): string {
  return JSON.stringify({ additional_context: context, continue: true });
}
