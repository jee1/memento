/** 에이전트 세션에 붙이는 글(context_text)의 첨부 위치 (#1937 spec 9.6) */
import type { CallerMemoryScope } from '../../../shared/utils/owned-ids.js';
import { logger } from '../../../shared/utils/logger.js';
import { fenceServerNotes, fenceStoredMaterial } from '../../../shared/utils/stored-material-fence.js';

/**
 * 고른 기억의 첨부 위치 줄을 고른 순서대로 준다. 줄의 번호는 ids 안의 자리(1부터)다.
 * scope 는 토큰에 묶인 범위 그대로다. 검색을 좁히는 itemScope 는 project 를 빼기도 해서 넘기지 않는다.
 */
export type AttachmentLocationSource = (scope: CallerMemoryScope, ids: readonly string[]) => Promise<string[]>;

/** 위치 줄을 뒤에서부터 빼며 남은 예산에 맞춘다. 한 줄도 못 들어가면 본문만 있는 글 그대로다 */
export function appendAttachmentLocations(
  contents: readonly string[],
  locations: readonly string[],
  remaining: number,
  estimateTokens: (text: string) => number,
): { contextText: string; locationTokens: number } {
  const plain = contents.join('\n\n');
  for (let count = locations.length; count > 0; count -= 1) {
    const contextText = withLocations(contents, locations.slice(0, count));
    const locationTokens = estimateTokens(contextText) - estimateTokens(plain);
    if (locationTokens <= remaining) return { contextText, locationTokens };
  }
  return { contextText: plain, locationTokens: 0 };
}

/** 위치는 덤이라 받는 폴더가 느려도 본문이 나가야 한다. 남은 시간의 절반만 기다리고 넘으면 위치 없이 간다. 500ms 상한은 조회 쪽(attachmentViewsForOrigins)에 있다 */
export async function locationsInTime(lookup: Promise<string[]>, remainingMs: number): Promise<string[]> {
  // 남은 시간이 정해지지 않았으면(Infinity) 타이머 없이 기다린다
  if (!Number.isFinite(remainingMs)) return lookup;
  const limitMs = Math.max(0, remainingMs / 2);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookup,
      new Promise<string[]>((resolve) => {
        timer = setTimeout(() => {
          logger.warn('첨부 위치 조회가 늦어 위치 없이 주입한다', { limitMs });
          resolve([]);
        }, limitMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const LINE_BREAK = /\r\n?|[\n\u2028\u2029\u0085]/g;

/**
 * 본문에는 번호가 없어, 위치 줄이 있을 때만 기억마다 번호를 앞에 붙인다.
 * 본문의 다음 줄은 들여 써서 가짜 「N번 기억:」 이 번호를 가로채지 못하게 한다.
 * 본문이 위치 줄을 흉내 내지 못하게 memory_injection 처럼 본문과 줄을 다른 경계에 둔다
 */
function withLocations(contents: readonly string[], locations: readonly string[]): string {
  const numbered = contents.map((content, index) => `${index + 1}번 기억: ${content.replace(LINE_BREAK, '\n  ')}`).join('\n\n');
  return `${fenceStoredMaterial(numbered)}\n\n${fenceServerNotes(locations)}`;
}
