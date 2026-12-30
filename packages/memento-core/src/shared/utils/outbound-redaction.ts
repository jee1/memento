/**
 * 밖의 판정기로 보내기 직전에 글을 가리는 한 자리.
 *
 * 가린 뒤에 글자를 빼거나 형태를 바꾸면 규칙이 읽은 글과 보내는 글이 달라진다. 글자 형태(NFC)는 여기서 가리기 전에 맞추고,
 * 부르는 쪽이 글자를 빼는 일도 가리기 전에 끝낸다. 받은 글은 자르거나, 길이가 같은 다른 기호로 바꾸기만 한다.
 */
import { combineRedactions, prepareRedaction, redactOutboundStructured, type PreparedText, type RedactedTogether } from '@memento/agent-integration';
import { toNfc, toNfcJsonText } from './unicode-nfc.js';

/** 여러 요청에 되풀이해 드는 글을 한 번만 읽어 둔다. 요청마다 combineRedactions 로 번호를 맞춘다. */
export function prepareOutboundText(text: string): PreparedText {
  return prepareRedaction(toNfc(text));
}

/** 한 요청에 싣는 글을 함께 가린다. 결과는 입력과 같은 순서다. */
export function redactOutboundTexts(texts: readonly string[]): RedactedTogether {
  const prepared = new Map([...new Set(texts)].map((text) => [text, prepareOutboundText(text)]));
  return combineRedactions(texts.map((text) => prepared.get(text)!));
}

/** 보낼 JSON 값을 이름과 글 규칙으로 함께 가린다. original 은 가리기 직전의 값이다. */
export function redactOutboundJson(value: unknown): { original: unknown; redacted: unknown } {
  // 한 번 풀어 toJSON 이 있는 값도 보내는 모양 그대로 본다.
  const original: unknown = JSON.parse(toNfcJsonText(JSON.stringify(value)));
  return { original, redacted: redactOutboundStructured(original) };
}
