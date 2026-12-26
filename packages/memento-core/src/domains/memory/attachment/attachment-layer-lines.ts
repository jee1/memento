/**
 * 읽은 쪽 글에서 글 층과 겹치는 줄 버리기 (#2130, spec 20.10).
 * 부모 프로세스에서만 쓴다. 변환 자식은 자기 폴더 밖 모듈(shared)을 읽지 못해 attachment-page-pick 과 나눠 둔다.
 */

import { normalizeText } from '../../../shared/utils/unicode-nfc.js';

const squeeze = (s: string) => normalizeText(s, 'NFC').replace(/\s+/g, '');
/** 줄과 글 층을 비교할 때 쓰는 꼴: NFC, 소문자, 글자와 숫자만 남긴다 */
const norm = (s: string) => normalizeText(s, 'NFC').toLowerCase().replace(/[^0-9a-z가-힣]/g, '');
/** 줄의 글자 쌍 가운데 이 비율 이상이 글 층에 있으면 글 층을 잘못 다시 읽은 줄로 본다 */
const NEAR_LAYER = 0.5;

/** 읽은 글에서 그 쪽 글 층에 이미 든 줄과 글 층을 다시 읽다 틀린 줄(글자 쌍의 절반 이상이 글 층에 있음)을 버린다 */
export function dropLayerLines(read: string, layer: string): string {
  const layerSqueezed = squeeze(layer);
  if (layerSqueezed === '') return read;
  const layerNorm = norm(layer);
  const layerPairs = new Set<string>();
  for (let i = 0; i + 1 < layerNorm.length; i++) layerPairs.add(layerNorm.slice(i, i + 2));
  return read
    .split('\n')
    .filter((line) => {
      const s = squeeze(line);
      if (s === '' || layerSqueezed.includes(s)) return false;
      const n = norm(line);
      if (n.length < 2) return true;
      let near = 0;
      for (let i = 0; i + 1 < n.length; i++) if (layerPairs.has(n.slice(i, i + 2))) near++;
      return near / (n.length - 1) < NEAR_LAYER;
    })
    .join('\n');
}
