import { toNfc } from './unicode-nfc.js';

/** 승격 후보 fingerprint 용 꼴. 옛 후보의 fingerprint 와 맞도록 NFC 로 맞추지 않는다. 같은 글 비교는 comparablePromotionContent 를 쓴다 */
export function normalizePromotionContent(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * 같은 글인지 비교하는 꼴. NFC 와 NFD 판을 같게 본다. fingerprint 는 옛 후보와 맞도록 normalizePromotionContent 를 그대로 쓴다 (#2026)
 */
export function comparablePromotionContent(value: string): string {
  return normalizePromotionContent(toNfc(value));
}
