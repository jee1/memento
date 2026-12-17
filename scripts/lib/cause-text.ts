/** 검색 오류는 원인이 originalError 에 있다. */
export function causeText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const original = (error as { originalError?: unknown }).originalError;
  return original instanceof Error ? `${error.message} (${original.message})` : error.message;
}
