import { toNfc } from '@memento/core';
import type { Request } from 'express';

/**
 * Header values carry ASCII, so clients percent-encode only non-ASCII ids (#2037, #2050) and send ASCII ids as they are.
 * A value that already has non-ASCII bytes, or decodes to trimmed plain ASCII, control characters or invalid UTF-8, is not
 * ours and stays as sent (old clients may send `%` literally).
 */
export function decodeIdHeader(value: string): string {
  if (/\P{ASCII}/u.test(value)) return value;
  try {
    const decoded = decodeURIComponent(value);
    const id = decoded.trim();
    return /\P{ASCII}/u.test(id) && !/\p{Cc}/u.test(decoded) ? toNfc(id) : value;
  } catch {
    return value;
  }
}

const AGENT_ID_HEADERS = ['x-memento-agent-id', 'x-agent-id'] as const;

/**
 * The agent a client claims: X-Memento-Agent-Id, then X-Agent-Id (#1258), decoded like the project header (#2050).
 * The bound-agent check, the records and the audit all read this one value. Blank values are skipped.
 */
export function readAgentIdHeader(
  req: Pick<Request, 'headers'>,
  names: readonly string[] = AGENT_ID_HEADERS,
): string | null {
  for (const name of names) {
    const value = req.headers[name];
    if (typeof value === 'string' && value.trim() !== '') return decodeIdHeader(value.trim());
  }
  return null;
}
