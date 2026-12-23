/**
 * 부른 쪽이 고르지 않아도 붙는 기억에서 첨부 글(그림 설명, 받아쓰기, 글자 인식, PDF 글, 호출자 설명)을 뺀다 (#1937 spec 9.6).
 * 어느 기억에 첨부 글이 들었는지는 밖의 모델을 막는 관문과 같은 규칙으로 정한다. `recall` 로 직접 찾은 결과에는 쓰지 않는다.
 */
import type Database from 'better-sqlite3';
import { holdsAttachmentLines, traceAttachmentText, type AttachmentTrace } from '../../../shared/utils/attachment-egress.js';
import { textBeforeBlocks } from './attachment-body.js';

const KIND_WORDS = [['image', '사진'], ['audio', '소리'], ['pdf', 'PDF']] as const;

interface AttachmentFacts {
  kinds: unknown[];
  /** 모양이 틀린 항목이 있으면 null */
  sha256s: string[] | null;
}

function attachmentFacts(originSource: string | null): AttachmentFacts {
  let entries: unknown;
  try {
    entries = (JSON.parse(originSource ?? 'null') as { attachments?: unknown } | null)?.attachments;
  } catch {
    entries = undefined;
  }
  if (!Array.isArray(entries)) return { kinds: [], sha256s: null };
  const items = entries.map((entry) => (entry ?? {}) as { kind?: unknown; sha256?: unknown });
  const sha256s = items.map((item) => item.sha256).filter((value): value is string => typeof value === 'string');
  return { kinds: items.map((item) => item.kind), sha256s: sha256s.length === items.length ? sha256s : null };
}

function attachmentWords(kinds: readonly unknown[]): string {
  return KIND_WORDS.flatMap(([kind, word]) => {
    const count = kinds.filter((value) => value === kind).length;
    if (count === 0) return [];
    return [count === 1 ? word : `${word} ${count}개`];
  }).join(', ');
}

function withoutAttachmentText(content: string, trace: AttachmentTrace): string {
  const { kinds, sha256s } = attachmentFacts(trace.originSource);
  const words = attachmentWords(kinds);
  const own = trace.blocksOnly && sha256s ? textBeforeBlocks(content, sha256s) : null;
  // 표시는 맨 앞에 둔다. 뒤 단계가 요약하며 잘라도 남는다
  if (own && !holdsAttachmentLines(own)) return `[${words || '첨부'} 있음, 거기서 읽은 글은 뺌] ${own}`;
  return words
    ? `[${words} 있음] 거기서 읽은 글과 맞아 붙은 기억. 그 글은 뺐고 recall 로 찾으면 나온다`
    : '[첨부에서 나온 글] 이 글과 맞아 붙은 기억. 본문은 뺐고 recall 로 찾으면 나온다';
}

/** 줄인 글(summary)에 첨부 표시의 종류 낱말까지 남았는가. 표시가 없는 본문이면 늘 참이다 */
export function keepsAttachmentMark(content: string, summary: string): boolean {
  const mark = /^\[[^\]]* 있음/.exec(content)?.[0];
  return mark === undefined || summary.startsWith(mark);
}

/**
 * 첨부 글이 든 기억의 본문을 id 별로 뺀 꼴. 첨부와 상관없는 기억은 들어 있지 않다.
 * 작업 기록 표시(overlayWorkRecordDisplay)를 입힌 뒤, 요약하거나 자르기 전에 부른다.
 */
export function attachmentFreeContents(
  db: Database.Database,
  memories: ReadonlyArray<{ id: string; content: string }>,
): Map<string, string> {
  if (memories.length === 0) return new Map();
  const traces = traceAttachmentText(db, memories);
  return new Map(memories.flatMap((memory) => {
    const trace = traces.get(memory.id);
    return trace ? [[memory.id, withoutAttachmentText(memory.content, trace)] as const] : [];
  }));
}

/** `attachmentFreeContents` 를 입힌 목록. 순서와 다른 칸은 그대로다 */
export function hideAttachmentText<T extends { id: string; content: string }>(db: Database.Database, memories: readonly T[]): T[] {
  const contents = attachmentFreeContents(db, memories);
  return memories.map((memory) => {
    const content = contents.get(memory.id);
    return content === undefined ? memory : { ...memory, content };
  });
}
