/** 승격 후보 본문을 비교하는 형태. fingerprint, 병합 대상 찾기, wipe 의 같은 글 찾기가 함께 쓴다 */
export function normalizePromotionContent(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * 같은 글인지 비교하는 꼴. NFC 와 NFD 판을 같게 본다. fingerprint 는 옛 후보와 맞도록 normalizePromotionContent 를 그대로 쓴다 (#2026)
 */
export function comparablePromotionContent(value: string): string {
  return normalizePromotionContent(value.normalize('NFC'));
}
