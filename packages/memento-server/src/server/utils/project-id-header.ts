import { toNfc } from '@memento/core';
import type { Request } from 'express';

const MAX_PROJECT_ID_LENGTH = 200;

/**
 * `connect project` percent-encodes only non-ASCII names (#2037). A decode that yields plain ASCII, control
 * characters or invalid UTF-8 is not ours, so the value stays as sent (old clients may send `%` literally).
 */
export function decodeProjectIdHeader(value: string): string {
  try {
    const decoded = decodeURIComponent(value);
    return /\P{ASCII}/u.test(decoded) && !/\p{Cc}/u.test(decoded) ? toNfc(decoded.trim()) : value;
  } catch {
    return value;
  }
}

/** #1270, #1094: X-Memento-Project-Id or X-Project-Id → default project_id for new memories. Blank or over-length values are ignored. */
export function readProjectIdHeader(req: Request): string | undefined {
  for (const name of ['x-memento-project-id', 'x-project-id']) {
    const raw = req.get(name)?.trim();
    const value = raw && decodeProjectIdHeader(raw);
    if (value && value.length <= MAX_PROJECT_ID_LENGTH) return value;
  }
  return undefined;
}
