import type Database from 'better-sqlite3';
import { type OutboundFilter, outboundFilter } from '../../shared/utils/attachment-egress.js';

/** 물어본 id 가 모두 첨부 없는 기억으로 있는 가짜 DB. 관문이 아니라 그 뒤의 판정을 보는 시험용 */
export const PLAIN_MEMORY_DB = {
  prepare: () => ({
    all: (idsJson: string) => (JSON.parse(idsJson) as string[]).map((id) => ({ id, originSource: null, content: '' })),
  }),
} as unknown as Database.Database;

export const plainOutbound: OutboundFilter = outboundFilter(PLAIN_MEMORY_DB);
