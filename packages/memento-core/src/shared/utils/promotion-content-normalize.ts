/** 승격 후보 본문을 비교하는 형태. fingerprint, 병합 대상 찾기, wipe 의 같은 글 찾기가 함께 쓴다 */
export function normalizePromotionContent(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}
