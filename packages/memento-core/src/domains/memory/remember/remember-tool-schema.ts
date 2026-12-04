/**
 * Remember Tool 스키마 및 파라미터 타입 (remember-tool.ts에서 분리, #582).
 */

import { z } from 'zod';
import { CommonSchemas } from '../../../tools/types.js';
import { WorkRecordSchema } from './work-record.js';
import { mementoConfig } from '../../../shared/config/index.js';
import { UNSAFE_PATH_CHARS } from '../attachment/attachment-path-guard.js';

/** 호출자 설명에서 받는 제어 문자는 줄바꿈과 탭뿐이다. \r\n 은 먼저 \n 으로 바꾼다 (spec 4.1) */
const DESCRIPTION_CONTROL = /[^\P{Cc}\n\t]/u;

const AttachmentInputSchema = z.object({
  path: z.string().min(1).max(4096)
    .refine((value) => !UNSAFE_PATH_CHARS.test(value), { message: '첨부 경로에 제어 문자나 보이지 않는 글자가 있습니다. 파일 이름을 바꿔 다시 넣으십시오' }),
  description: z.string()
    .transform((value) => value.replace(/\r\n/g, '\n'))
    .pipe(z.string().max(2000).refine((value) => !DESCRIPTION_CONTROL.test(value), { message: 'description 에 줄바꿈과 탭 밖의 제어 문자가 있습니다' }))
    .optional(),
}).strict();

export const RememberSchema = z.object({
  content: CommonSchemas.Content,
  type: CommonSchemas.MemoryType.optional(),
  // 갱신 대상 지정 (Issue #1000)
  memory_id: z.string().max(200).optional()
    .describe('갱신 대상 memory_id. update_mode와 함께 사용한다. 생략하면 새 기억으로 저장되지만 incremental 은 비슷한 기억의 content 를 덮어쓰기도 한다'),
  // Core Memory / Knowledge Vault용 필드
  key: CommonSchemas.Key.optional(),
  value: CommonSchemas.Value.optional(),
  always_load: CommonSchemas.AlwaysLoad,
  immutable: CommonSchemas.Immutable,
  // Procedural Memory용 필드
  task_goal: CommonSchemas.TaskGoal,
  steps: CommonSchemas.Steps,
  reflection_notes: CommonSchemas.ReflectionNotes,
  // Procedural Memory Enhancement (v7.0) 필드
  workflow_name: CommonSchemas.WorkflowName,
  skill_name: CommonSchemas.SkillName,
  trigger_conditions: CommonSchemas.TriggerConditions,
  update_mode: CommonSchemas.UpdateMode,
  expected_version: z.number().int().min(1).optional()
    .describe('Compare-and-swap: 현재 memory_item.version(미설정 시 1)과 일치할 때만 replace/incremental 갱신'),
  // 기존 필드 유지
  tags: CommonSchemas.Tags,
  importance: CommonSchemas.Importance.default(0.5),
  source: CommonSchemas.Source,
  privacy_scope: CommonSchemas.PrivacyScope.default('private'),
  // Multi-agent ownership (Issue #57 Phase 2 D)
  owner_id: z.string().optional(),
  // Memori Attribution (Issue #87)
  process_id: z.string().optional(),
  session_id: z.string().optional(),
  // Project-scoped memory (Issue #81)
  project_id: z.string().max(200).optional()
    .describe('프로젝트 식별자. 동일 project_id로 저장한 기억끼리 recall/memory_injection 시 필터링 가능'),
  // Fact metadata (Issue #88): semantic 표준 메타
  num_times: z.number().int().min(1).optional(),
  last_mentioned_at: z.string().datetime().optional(),
  source_session_id: z.string().optional(),
  confidence: z.number().min(0).max(1).optional(),
  record: WorkRecordSchema.optional()
    .describe('episodic 작업 기록. 임베딩과 FTS 는 라벨 없는 필드 값만 본다'),
  // #1937: 광고 스키마에는 기능을 켠 설치에만 싣지만 검증은 늘 한다(꺼진 설치는 attachments_disabled 로 답한다)
  attachments: z.array(AttachmentInputSchema).min(1).optional(),
}).strict().refine((data) => {
  if (data.record && data.type !== 'episodic') {
    return false;
  }
  return true;
}, {
  message: 'record 는 type=episodic 에서만 쓸 수 있습니다',
}).refine((data) => {
  if (data.type === 'core' || data.type === 'vault') {
    return !!(data.key && data.value);
  }
  return !!(data.content || data.record || data.attachments);
}, {
  message: "type='core' 또는 'vault'일 때는 key, value가 필수이고, 나머지는 content, episodic record, attachments 중 하나가 필수입니다",
}).refine((data) => !data.attachments || (data.type !== 'core' && data.type !== 'vault'), {
  message: 'attachments 는 core, vault 기억에 붙이지 않습니다',
}).refine((data) => !data.attachments || (!data.memory_id && !data.update_mode && data.expected_version === undefined), {
  message: 'attachments 는 새 기억에만 붙입니다. memory_id, update_mode, expected_version 과 함께 쓰지 않습니다',
}).refine((data) => !data.attachments || data.attachments.length <= mementoConfig.attachmentMaxPerCall, {
  message: '첨부 수가 한 호출 상한(MEMENTO_ATTACHMENT_MAX_PER_CALL)을 넘었습니다',
}).refine((data) => {
  if (data.expected_version === undefined) {
    return true;
  }
  if (!data.memory_id) {
    return false;
  }
  return data.update_mode === 'replace' || data.update_mode === 'incremental';
}, {
  message: 'expected_version은 memory_id와 update_mode(replace|incremental)와 함께 사용해야 합니다',
});

/** Remember 도구 파라미터 타입 */
export type RememberParams = z.infer<typeof RememberSchema>;
