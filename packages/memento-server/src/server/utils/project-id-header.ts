import { toNfc } from '@memento/core';
import type { Request } from 'express';

import { decodePercentEncodedId } from './id-header.js';

const MAX_PROJECT_ID_LENGTH = 200;

/**
 * `connect project` percent-encodes only non-ASCII names (#2037). A decoded name is stored in NFC, like project_id
 * arguments; a value that is not percent-encoded non-ASCII stays as sent.
 */
export function decodeProjectIdHeader(value: string): string {
  const id = decodePercentEncodedId(value);
  return id === null ? value : toNfc(id);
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
