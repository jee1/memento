/**
 * remember 의 attachments 처리 (#1937 단계 2, spec 4.3).
 * 꺼짐, 묶인 토큰, Windows 를 먼저 거절하고, 변환 뮤텍스 안에서 첨부를 하나씩 읽어 글로 바꾼다.
 * 하나라도 실패하면 기억을 만들지 않는다(전부 아니면 없음). 호출 전체 상한 300초는 뮤텍스 대기를 포함한다.
 */

import { mementoConfig } from '../../../shared/config/index.js';
import type { ToolContext } from '../../../tools/types.js';
import { buildAttachmentBlocks, type AttachmentSummary, type ConvertedAttachment, type OriginAttachment } from '../attachment/attachment-body.js';
import { convertAttachment, detectAttachmentKind, withConversionSlot } from '../attachment/attachment-converter.js';
import { AttachmentError } from '../attachment/attachment-errors.js';
import { openInboxAttachment, readAttachmentBytes } from '../attachment/attachment-path-guard.js';
import { createJobDir, removeJobDir, sweepStaleTemp, writeJobFile } from '../attachment/attachment-temp.js';

const CALL_DEADLINE_MS = 300_000;
const childMaxChars = (): number => mementoConfig.attachmentTextMaxChars * 2;

export interface AttachmentInput {
  path: string;
  description?: string;
}

export interface IngestedAttachments {
  body: string;
  origin: OriginAttachment[];
  summaries: AttachmentSummary[];
}

/** spec 4.4 의 첫 거절들. 경로를 열기 전에 끝난다 */
function assertAttachmentsAllowed(context: ToolContext): void {
  if (!mementoConfig.attachmentsEnabled) throw new AttachmentError('attachments_disabled');
  if (context.boundAgentId || context.boundProjectId) throw new AttachmentError('attachment_bound_token_unsupported');
  if (process.platform === 'win32') throw new AttachmentError('attachment_platform_unsupported');
}

async function convertOne(input: AttachmentInput, index: number, signal: AbortSignal): Promise<ConvertedAttachment> {
  try {
    const opened = await openInboxAttachment(input.path);
    const { bytes, sha256 } = await readAttachmentBytes(opened.handle);
    const kind = detectAttachmentKind(bytes.subarray(0, 16));
    if (!kind) throw new AttachmentError('attachment_type_unsupported');
    const jobDir = await createJobDir().catch((error: unknown) => {
      process.stderr.write('[CONFIG WARN] 첨부 변환 폴더를 만들지 못했습니다. <DB 폴더>/tmp/attachments 의 소유자와 권한(0700)을 확인하십시오.\n');
      throw error;
    });
    try {
      const filePath = await writeJobFile(jobDir, bytes);
      const out = await convertAttachment({
        kind,
        filePath,
        jobDir,
        // 자식은 넉넉히 잘라 보내고(한 자 더 보내면 잘린 것), 예산에 맞춰 자르기와 (이하 생략) 표시는 본문을 만들 때 한다
        maxChars: childMaxChars(),
        modulesDir: mementoConfig.attachmentModulesDir,
        signal,
      });
      // 공백뿐인 설명은 없는 것과 같다
      const description = input.description?.trim() ? input.description : undefined;
      if (!out.text.trim() && !description) throw new AttachmentError('attachment_conversion_empty');
      return {
        kind,
        sha256,
        sizeBytes: bytes.length,
        relPath: opened.relPath,
        converter: out.converter,
        text: out.text,
        emptyPages: out.emptyPages,
        description,
        sourceTruncated: out.text.length > childMaxChars(),
      };
    } finally {
      await removeJobDir(jobDir).catch(() => undefined);
    }
  } catch (error) {
    const known = error instanceof AttachmentError ? error : new AttachmentError('attachment_conversion_failed');
    throw new AttachmentError(known.code, { limit: known.limit, attachmentIndex: index + 1, detail: known.detail });
  }
}

export async function ingestAttachments(inputs: AttachmentInput[], context: ToolContext): Promise<IngestedAttachments> {
  assertAttachmentsAllowed(context);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALL_DEADLINE_MS);
  try {
    return await withConversionSlot(async () => {
      await sweepStaleTemp().catch(() => undefined);
      const converted: ConvertedAttachment[] = [];
      for (const [i, input] of inputs.entries()) converted.push(await convertOne(input, i, controller.signal));
      return buildAttachmentBlocks(converted, mementoConfig.attachmentTextMaxChars);
    }, controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** 실패 로그와 Reflexion 에 경로와 설명이 남지 않게 attachments 칸 전체를 가린다. 모양이 깨져 있어도 가린다 (spec 4.4) */
export function redactAttachments<T>(params: T): T {
  if (params && typeof params === 'object' && 'attachments' in (params as object)) {
    return { ...(params as object), attachments: '[redacted]' } as T;
  }
  return params;
}
