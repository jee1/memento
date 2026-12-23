// packages/memento-assistant/src/transport/transport.ts

import type { AttachmentLocation } from '@jee1/memento-client';

/** Types the assistant writes (auto-remember-policy); recall searches them when the caller gives no type filter (#1242). */
export const DEFAULT_RECALL_MEMORY_TYPES = ['working', 'episodic', 'semantic'] as const;

export interface RecallParams {
  query: string;
  filters?: { tags?: string[]; ownerId?: string; type?: string[] };
  limit?: number;
}

export interface RememberParams {
  content: string;
  type: 'working' | 'episodic' | 'semantic' | 'procedural';
  tags?: string[];
  importance?: number;
  ownerId?: string;
  updateExisting?: { id: string };
}

export interface RecallResult {
  items: ReadonlyArray<{ id: string; content: string; type: string; importance?: number; score?: number; attachments?: AttachmentLocation[] }>;
}

export interface RememberResult {
  id: string;
}

export interface Transport {
  /** automatic: 사용자가 찾지 않았는데 대화에 붙이는 검색이면 true. 서버가 첨부에서 읽은 글을 빼고 준다 */
  recall(query: string, filters?: RecallParams['filters'], limit?: number, automatic?: boolean): Promise<RecallResult>;
  remember(params: RememberParams): Promise<RememberResult>;
  close(): Promise<void>;
}
