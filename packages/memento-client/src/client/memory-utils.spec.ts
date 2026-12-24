import { describe, expect, it } from 'vitest';
import { extractTagsFromContent } from './memory-utils.js';

describe('extractTagsFromContent 모든 언어의 글자 (#2165)', () => {
  it('해시태그, 멘션, 콜론 앞 낱말을 언어와 상관없이 뽑는다', () => {
    expect(extractTagsFromContent('#東京 #Köln @Алиса हिन्दी: 정리 #배포_2026')).toEqual([
      '東京', 'Köln', '배포_2026', 'Алиса', 'हिन्दी',
    ]);
  });

  it('키캡 이모지와 한글 낱자는 태그가 되지 않는다', () => {
    expect(extractTagsFromContent('#️⃣ 완료 @ㅋㅋ ㅠㅠ: ㅋㅋ설정:')).toEqual(['설정']);
  });
});
