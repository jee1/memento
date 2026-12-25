/**
 * 컨텍스트 번들의 글: 요약, token_budget 맞추기, 항목 모양. 검색과 거르기는 knowledge-context-bundle-builder.ts 가 한다.
 */
import { fenceServerNotes } from '../../../shared/utils/stored-material-fence.js';
import { normalizeText } from '../../../shared/utils/unicode-nfc.js';
import type { HybridSearchResult } from '../../search/index.js';
import { keepsAttachmentMark } from '../attachment/attachment-auto-text.js';

export interface ServerNoteLines {
  /** 첨부 위치 줄(#1937). 예산이 모자라면 본문보다 먼저, 뒤에서부터 빠진다 */
  locations: string[];
  /** 부분 대체 줄(#1943). 가리키는 항목이 실리면 늘 싣는다 */
  partial: string[];
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** 본문 뒤에 붙는 글의 토큰. 앞 글과 잇는 빈 줄(2글자)까지 본문과 같은 4글자 1토큰으로 센다. */
export function sectionTokens(text: string): number {
  return text ? Math.ceil((text.length + 2) / 4) : 0;
}

function getMemoryTypeEmoji(type: string): string {
  const emojiMap: Record<string, string> = {
    working: '🧠',
    episodic: '📝',
    semantic: '📚',
    procedural: '⚙️',
  };
  return emojiMap[type] || '💭';
}

function summarizeMemoryContent(content: string, maxTokens: number): string {
  const words = content.split(' ');
  const maxWords = Math.floor(maxTokens / 1.5);

  if (words.length <= maxWords) {
    return content;
  }

  const sentences = content.split(/[.!?]+/).filter((s) => s.trim().length > 0);

  if (sentences.length <= 2) {
    return words.slice(0, maxWords).join(' ') + '...';
  }

  const firstSentence = sentences[0]?.trim() || '';
  const lastSentence = sentences[sentences.length - 1]?.trim() || '';
  const middleSentences = sentences.slice(1, -1);

  let summary = firstSentence;
  let remainingWords = maxWords - firstSentence.split(' ').length;

  if (remainingWords > 0 && middleSentences.length > 0) {
    const middleText = middleSentences.join('. ');
    const middleWords = middleText.split(' ');
    const middleWordsToInclude = Math.min(remainingWords - lastSentence.split(' ').length, middleWords.length);

    if (middleWordsToInclude > 0) {
      summary += ' ' + middleWords.slice(0, middleWordsToInclude).join(' ');
      remainingWords -= middleWordsToInclude;
    }
  }

  if (remainingWords > 0) {
    summary += ' ' + lastSentence;
  }

  return summary + (summary.length < content.length ? '...' : '');
}

export type MemorySummary = { id: string; content: string; type: string; importance: number; summary: string };

function summarizeMemories(
  memories: HybridSearchResult[],
  tokenBudget: number,
  maxMemories: number,
): Array<{ id: string; content: string; type: string; importance: number; summary: string }> {
  const summaries: Array<{ id: string; content: string; type: string; importance: number; summary: string }> = [];
  let usedTokens = 0;
  const maxTokensPerMemory = Math.floor(tokenBudget / maxMemories);

  // #1177: 순위 출처는 엔진의 finalScore 하나다. raw importance 를 더하면 폭이 8배라 엔진 순위가 뒤집힌다.
  const selectedMemories = memories.slice(0, maxMemories);

  for (const memory of selectedMemories) {
    if (usedTokens >= tokenBudget) break;

    const summary = summarizeMemoryContent(memory.content, maxTokensPerMemory);
    const summaryTokens = estimateTokens(summary);

    if (usedTokens + summaryTokens <= tokenBudget) {
      summaries.push({
        id: memory.id,
        content: memory.content,
        type: memory.type,
        importance: memory.importance,
        summary,
      });
      usedTokens += summaryTokens;
    }
  }

  return summaries;
}

/** loadServerNotes 를 넘긴 호출에서 예산이 모자라 한 건도 싣지 못했을 때의 본문. 검색 결과가 없을 때와 가른다. */
const BUDGET_TOO_SMALL_TEXT = '토큰 예산이 모자라 기억을 싣지 못했습니다.';

export interface FittedSummary {
  rows: MemorySummary[];
  notes: string[];
  /** 항목 머리에 실제로 붙일 시각. 예산을 맞추려고 뺐으면 없다. 렌더는 이 값으로 한다 */
  dates?: ReadonlyMap<string, string>;
  /** dates 가 있을 때 함께 있다. 같은 기억을 시각 없이 맞춘 결과 */
  undated?: FittedSummary;
  /** 연관 기억 자리를 남기려고, 시각까지 합친 본문을 시각 없는 본문의 토큰 안에 맞춘 것. dates 가 있을 때만 있다 */
  tight?: FittedSummary;
}

/** 요약을 줄여 가며 위치 줄에 내주는 몫의 상한. 긴 경로가 다른 기억의 본문을 밀어내지 않게 한다 */
const LOCATION_BUDGET_SHARE = 0.25;

/**
 * 요약은 본문만 예산에 맞춘다. 항목 머리와 뒤에 붙일 서버 표시 줄까지 합쳐 상한을 지키게 한다 (#1943).
 * 처음에 맞으면 그대로 돌려줘 예산 안의 응답은 글자 그대로 같다. 넘치면 처음 요약에 실린 항목들 안에서만 고친다:
 * 위치 줄 없이 넘친 몫만큼 요약을 줄이고, 그래도 넘치면 항목을 뒤에서 한 건씩 뺀다. 그렇게 정한 항목에 위치 줄을 들어가는 만큼 더한다.
 */
function fitWithinBudget(
  memories: HybridSearchResult[],
  tokenBudget: number,
  maxMemories: number,
  renderServerNotes: ((keptIds: string[]) => ServerNoteLines) | undefined,
): FittedSummary {
  const summary = summarizeMemories(memories, tokenBudget, maxMemories);
  if (!renderServerNotes || summary.length === 0) {
    return { rows: summary, notes: [] };
  }
  /** 위치 줄을 앞에서 locationCount 개만 남긴 서버 표시 줄 */
  const notesFor = (rows: MemorySummary[], locationCount: number): string[] => {
    const { locations, partial } = renderServerNotes(rows.map((row) => row.id));
    return [...locations.slice(0, locationCount), ...partial];
  };
  const overBy = (rows: MemorySummary[], notes: string[]) =>
    estimateTokens(formatMemoryPrompt(rows)) + sectionTokens(fenceServerNotes(notes)) - tokenBudget;

  const allNotes = notesFor(summary, Infinity);
  if (overBy(summary, allNotes) <= 0) {
    return { rows: summary, notes: allNotes };
  }
  const shrinkToFit = (items: HybridSearchResult[], locationCount: number): FittedSummary | undefined => {
    let reserve = 0;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const rows = summarizeMemories(items, Math.max(0, tokenBudget - reserve), maxMemories);
      const notes = notesFor(rows, locationCount);
      // 위치 줄을 실으려고 항목이나 첨부 표시를 잃지는 않는다
      if (locationCount > 0 && (rows.length < items.length || !rows.every((row) => keepsAttachmentMark(row.content, row.summary)))) {
        return undefined;
      }
      const over = overBy(rows, notes);
      if (over <= 0) return { rows, notes };
      if (locationCount > 0 && sectionTokens(fenceServerNotes(notes)) > tokenBudget * LOCATION_BUDGET_SHARE) return undefined;
      reserve += over;
    }
    return undefined;
  };

  const byId = new Map(memories.map((memory) => [memory.id, memory]));
  const chosen = summary.flatMap((row) => byId.get(row.id) ?? []);
  let plain: FittedSummary | undefined;
  for (let count = chosen.length; count > 0 && !plain; count -= 1) {
    plain = shrinkToFit(chosen.slice(0, count), 0);
  }
  if (!plain) return { rows: [], notes: [] };
  const items = plain.rows.flatMap((row) => byId.get(row.id) ?? []);
  const total = renderServerNotes(items.map((item) => item.id)).locations.length;
  for (let locationCount = total; locationCount > 0; locationCount -= 1) {
    const fitted = shrinkToFit(items, locationCount);
    if (fitted) return fitted;
  }
  return plain;
}

/**
 * 시각 없이 맞춘 기억과 서버 표시 줄은 그대로 두고, 시각까지 합쳐 limit 안에 들게 요약만 줄인다 (#2159).
 * 들어가는 가장 긴 요약 길이를 이분 탐색한다. 실린 기억이 없거나, 첨부 표시를 잃거나, 요약이 절반 아래로 줄면 undefined.
 */
function fitDates(
  undated: FittedSummary,
  limit: number,
  maxTokensPerMemory: number,
  dates: ReadonlyMap<string, string>,
): FittedSummary | undefined {
  // 실린 기억이 없으면 줄일 요약도 없다. maxMemories 가 0 이면 maxTokensPerMemory 가 유한하지 않아 탐색이 끝나지 않는다
  if (undated.rows.length === 0) return undefined;
  const noteTokens = sectionTokens(fenceServerNotes(undated.notes));
  const fits = (rows: MemorySummary[]) => estimateTokens(formatMemoryPrompt(rows, dates)) + noteTokens <= limit;
  const capped = (maxTokens: number) =>
    undated.rows.map((row) => {
      const summary = summarizeMemoryContent(row.content, maxTokens);
      return summary.length < row.summary.length ? { ...row, summary } : row;
    });
  let rows: MemorySummary[] | undefined = fits(undated.rows) ? undated.rows : undefined;
  if (!rows) {
    let low = 0;
    let high = maxTokensPerMemory;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = capped(middle);
      if (fits(candidate)) {
        rows = candidate;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
  }
  // 말줄임표는 내용이 아니다
  const contentLength = (summary: string) => summary.replace(/\.\.\.$/, '').length;
  const enough = rows?.every((row, i) => {
    const before = undated.rows[i]!.summary;
    return contentLength(row.summary) * 2 >= contentLength(before) && (!keepsAttachmentMark(row.content, before) || keepsAttachmentMark(row.content, row.summary));
  });
  return rows && enough ? { rows, notes: undated.notes, dates, undated } : undefined;
}

/**
 * 시각(#2159)은 token_budget 에 세되, 실리는 기억과 서버 표시 줄은 시각 없이 맞춘 것 그대로다. 요약만 더 줄어든다.
 * 그렇게 맞출 수 없으면 시각을 모두 뺀다.
 */
export function summarizeWithinBudget(
  memories: HybridSearchResult[],
  tokenBudget: number,
  maxMemories: number,
  renderServerNotes: ((keptIds: string[]) => ServerNoteLines) | undefined,
  dates?: ReadonlyMap<string, string>,
): FittedSummary {
  const undated = fitWithinBudget(memories, tokenBudget, maxMemories, renderServerNotes);
  if (!dates) return undated;
  const perMemory = Math.floor(tokenBudget / maxMemories);
  const dated = fitDates(undated, tokenBudget, perMemory, dates);
  if (!dated) return undated;
  const undatedTokens = estimateTokens(formatMemoryPrompt(undated.rows)) + sectionTokens(fenceServerNotes(undated.notes));
  return { ...dated, tight: fitDates(undated, undatedTokens, perMemory, dates) };
}

/** 예산을 맞춘 호출(budgetFitted)에서 한 건도 못 실었으면 검색 결과 없음과 다른 문구, 토큰 0. */
export function renderSummary(
  summary: MemorySummary[],
  budgetFitted: boolean,
  dates?: ReadonlyMap<string, string>,
): { formattedPrompt: string; tokenEstimate: number } {
  if (summary.length === 0 && budgetFitted) {
    return { formattedPrompt: BUDGET_TOO_SMALL_TEXT, tokenEstimate: 0 };
  }
  const formattedPrompt = formatMemoryPrompt(summary, dates);
  return { formattedPrompt, tokenEstimate: estimateTokens(formattedPrompt) };
}

const OTHER_LINE_BREAKS = /\r\n?|[\u2028\u2029\u0085]/g;
/** 항목 머리(「## 2.」) 모양. 앞뒤의 공백과 서식 문자, 전각 글자(NFKC)도 같은 모양으로 본다 */
const ITEM_HEADING = /^[\s\p{Cf}]*#{1,6}[\s\p{Cf}]*\p{Nd}+\./u;

/** 서버 표시 경계가 기억을 번호로 가리키니(#1937 9.2) 본문 안의 항목 머리 모양 줄에 「> 」 를 붙여 가짜 항목이 번호를 가로채지 못하게 한다 */
function quoteItemHeadings(text: string): string {
  return text
    .replace(OTHER_LINE_BREAKS, '\n')
    .split('\n')
    .map((line) => (ITEM_HEADING.test(normalizeText(line, 'NFKC')) ? `> ${line}` : line))
    .join('\n');
}

function formatMemoryPrompt(
  summaries: Array<{ id: string; content: string; type: string; importance: number; summary: string }>,
  dates?: ReadonlyMap<string, string>,
): string {
  if (summaries.length === 0) {
    return '관련 기억을 찾을 수 없습니다.';
  }

  let prompt = `# 관련 기억 (${summaries.length}개)\n\n`;

  summaries.forEach((memory, index) => {
    const typeEmoji = getMemoryTypeEmoji(memory.type);
    const importanceStars = '★'.repeat(Math.ceil(memory.importance * 5));
    const date = dates?.get(memory.id);

    prompt += date
      ? `## ${index + 1}. ${typeEmoji} ${memory.type.toUpperCase()} 기억 (${date})\n`
      : `## ${index + 1}. ${typeEmoji} ${memory.type.toUpperCase()} 기억\n`;
    prompt += `**중요도**: ${importanceStars} (${memory.importance.toFixed(2)})\n`;
    prompt += `**내용**: ${quoteItemHeadings(memory.summary)}\n\n`;
  });

  return prompt.trimEnd();
}
