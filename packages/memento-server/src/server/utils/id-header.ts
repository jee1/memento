import type { Request } from 'express';

/**
 * Header values carry ASCII, so clients percent-encode only non-ASCII ids (#2037, #2050) and send ASCII ids as they are.
 * Returns the trimmed decoded id, or null when the value is not ours: it already has non-ASCII bytes, or decodes to plain
 * ASCII, control characters or invalid UTF-8 (old clients may send `%` literally). Unicode form is left to the caller.
 */
export function decodePercentEncodedId(value: string): string | null {
  if (/\P{ASCII}/u.test(value)) return null;
  try {
    const decoded = decodeURIComponent(value);
    const id = decoded.trim();
    return /\P{ASCII}/u.test(id) && !/\p{Cc}/u.test(decoded) ? id : null;
  } catch {
    return null;
  }
}

/** An agent id from a header, decoded and kept in the Unicode form it was sent in, like owner_id and agent_id arguments. */
export function decodeAgentIdHeader(value: string): string {
  return decodePercentEncodedId(value) ?? value;
}

const AGENT_ID_HEADERS = ['x-memento-agent-id', 'x-agent-id'] as const;

/**
 * The agent a client claims in the first non-blank header of `names` (X-Memento-Agent-Id, then X-Agent-Id, #1258), decoded
 * (#2050). Every reader of an agent header goes through this, so the bound-agent check and the records see one value.
 */
export function readAgentIdHeader(
  req: Pick<Request, 'headers'>,
  names: readonly string[] = AGENT_ID_HEADERS,
): string | null {
  for (const name of names) {
    const value = req.headers[name];
    if (typeof value === 'string' && value.trim() !== '') return decodeAgentIdHeader(value.trim());
  }
  return null;
}
