export function parseQueryString(
  raw: unknown,
  field: string,
): string | undefined | { error: string; status: number } {
  if (raw === undefined || raw === '') {
    return undefined;
  }
  if (Array.isArray(raw) || typeof raw !== 'string') {
    return { error: `Invalid ${field} query`, status: 400 };
  }
  return raw;
}
