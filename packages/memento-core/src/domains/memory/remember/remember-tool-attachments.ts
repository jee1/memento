/**
 * remember 의 attachments 처리 (#1937 단계 2 spec 4.3, 단계 4 spec 19.1).
 * 꺼짐, 묶인 토큰, Windows 를 먼저 거절하고, 변환 뮤텍스 안에서 첨부를 하나씩 읽어 글로 바꾼다.
 * 하나라도 실패하면 기억을 만들지 않는다(전부 아니면 없음). 호출 전체 상한 300초는 뮤텍스 대기를 포함한다.
 * 받아쓰기 일꾼이 있으면 소리도 받는다: 사본을 뜨고 길이를 읽는 데까지 이 호출에서 하고(뮤텍스 밖), 받아쓰기는 일꾼이 한다.
 * 그림 설명 일꾼이 있으면 호출자 설명이 없는 그림마다 줄인 사본을 하나 남긴다(spec 21.2, 21.3). 설명은 일꾼이 한다.
 */

import { mementoConfig } from '../../../shared/config/index.js';
import { ATTACHMENT_CALL_DEADLINE_MS } from '../../../shared/config/attachment-config.js';
import { DatabaseUtils } from '../../../shared/utils/database.js';
import { toNfc } from '../../../shared/utils/unicode-nfc.js';
import type { ToolContext } from '../../../tools/types.js';
import {
  buildAttachmentBlocks,
  buildAudioBlock,
  DESCRIPTION_MAX_CHARS,
  tidyConvertedText,
  type AttachmentSummary,
  type ConvertedAttachment,
  type OriginAttachment,
  type OriginAudioAttachment,
} from '../attachment/attachment-body.js';
import { detectAudioFormat, isCertainAudioHead } from '../attachment/attachment-audio-format.js';
import { convertAttachment, detectAttachmentKind, withConversionSlot } from '../attachment/attachment-converter.js';
import { discardDescribeCopy, takeDescribeCopy, type DescribeCopy } from '../attachment/attachment-describe-intake.js';
import { assertDescriptionQueueRoom } from '../attachment/attachment-description-job.js';
import { AttachmentError, type AttachmentFailureKind } from '../attachment/attachment-errors.js';
import { closeInboxHandle } from '../attachment/attachment-inbox-lane.js';
import { openInboxAttachment, readAttachmentBytes, readAttachmentHead, type OpenedInboxAttachment } from '../attachment/attachment-path-guard.js';
import { commandTagOf, sttConverterOf } from '../attachment/attachment-stt-converter.js';
import { discardSpooledAudio, spoolInboxAudio, type SpooledAudio } from '../attachment/attachment-stt-intake.js';
import { describeSpoolRoot } from '../attachment/attachment-stt-spool.js';
import { createJobDir, removeJobDir, sweepStaleTemp, writeJobFile } from '../attachment/attachment-temp.js';
import { assertQueueRoom, findSameAudio, type SameAudioHit, type SameAudioKey, type SpoolExt } from '../attachment/attachment-transcription-job.js';

export { discardDescribeCopy, discardSpooledAudio };

const childMaxChars = (): number => mementoConfig.attachmentTextMaxChars * 2;
const sttUnavailableDetail = (): string =>
  mementoConfig.sttCommand
    ? '받아쓰기 일꾼이 떠 있지 않아 소리를 받지 않습니다. 서버 기동 로그를 확인하십시오.'
    : '받아쓰기 명령이 없거나 틀렸습니다. 소리는 운영자가 MEMENTO_STT_COMMAND 를 정해야 받습니다.';

export interface AttachmentInput {
  path: string;
  description?: string;
}

/** remember 응답의 소리 항목(19.1). 받아쓴 글은 싣지 않는다 */
export interface AudioSummary {
  index: number;
  kind: 'audio';
  sha256: string;
  size_bytes: number;
  duration_ms: number;
  converter: string;
  transcription: 'queued';
  description_chars: number;
}

export interface PendingAudio {
  spooled: SpooledAudio;
  /** 그림, PDF 와 설명이 쓰고 남은 글자 예산. 작업 행의 text_budget */
  textBudget: number;
}

export interface IngestedAttachments {
  kind: 'ingested';
  body: string;
  origin: Array<OriginAttachment | OriginAudioAttachment>;
  summaries: Array<AttachmentSummary | AudioSummary>;
  /** 부르는 쪽이 넘겨받는다. 작업 행이 커밋되지 않으면 사본을 지운다 */
  audio?: PendingAudio;
  /** 그림 설명 작업의 사본과 원본 sha256. 부르는 쪽이 audio 와 같이 넘겨받는다 */
  descriptions: PendingDescription[];
}

export interface PendingDescription extends DescribeCopy {
  sha256: string;
}

/** 이 호출에서 그림 설명 작업을 만드는 법. 사본은 made 에 쌓아 실패하면 모두 지운다 */
interface DescribePlan {
  context: ToolContext;
  spoolRoot: string;
  describer: string;
  made: PendingDescription[];
  /** 호출 전체 상한이 되는 때(epoch ms) */
  deadline: number;
  /** 지금 그림 하나가 쓸 시간. convertInOrder 가 첨부마다 정한다 */
  timeLimitMs?: number;
}

/** 마지막 그림을 바꾼 뒤 사본을 옮기고 본문을 만드는 몫 */
const AFTER_CONVERT_MS = 15_000;

/** 같은 owner, 프로젝트의 살아 있는 기억이 같은 소리를 품었다(19.1 규칙 2). 사본은 이미 지웠고 그림과 PDF 는 변환하지 않았다 */
export interface SameAudioFound {
  kind: 'same_audio';
  hit: SameAudioHit;
}

/** spec 4.4 의 첫 거절들. 경로를 열기 전에 끝난다 */
function assertAttachmentsAllowed(context: ToolContext): void {
  if (!mementoConfig.attachmentsEnabled) throw new AttachmentError('attachments_disabled');
  if (context.boundAgentId || context.boundProjectId) throw new AttachmentError('attachment_bound_token_unsupported');
  if (process.platform === 'win32') throw new AttachmentError('attachment_platform_unsupported');
}

/** 첨부 하나에서 난 오류에 순번을 붙인다. 모르는 오류는 attachment_conversion_failed */
async function atIndex<T>(index: number, run: () => Promise<T>, kind?: AttachmentFailureKind): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const known = error instanceof AttachmentError ? error : new AttachmentError('attachment_conversion_failed');
    throw new AttachmentError(known.code, { limit: known.limit, attachmentIndex: index + 1, detail: known.detail, kind: known.kind ?? kind });
  }
}

/** 판별을 지난 뒤의 실패에 종류를 싣는다(#2110) */
async function ofKind<T>(kind: AttachmentFailureKind, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const known = error instanceof AttachmentError ? error : new AttachmentError('attachment_conversion_failed');
    throw new AttachmentError(known.code, { limit: known.limit, detail: known.detail, kind });
  }
}

/** 앞 바이트 판별만 쓴다(확장자 아님) */
const imageKindOf = (kind: NonNullable<ReturnType<typeof detectAttachmentKind>>): AttachmentFailureKind => (kind === 'pdf' ? 'pdf' : 'image');

/** 연 핸들을 끝까지 읽어 그림이나 PDF 로 바꾼다. 핸들은 readAttachmentBytes 가 닫는다 */
async function convertOpened(opened: OpenedInboxAttachment, input: AttachmentInput, budgetChars: number, describe: DescribePlan | null, signal: AbortSignal): Promise<ConvertedAttachment> {
  const { bytes, sha256 } = await readAttachmentBytes(opened.handle, mementoConfig.attachmentMaxBytes, signal);
  const kind = detectAttachmentKind(bytes.subarray(0, 16));
  if (!kind) {
    throw new AttachmentError(
      'attachment_type_unsupported',
      isCertainAudioHead(bytes.subarray(0, 16)) ? { detail: sttUnavailableDetail(), kind: 'audio' } : {},
    );
  }
  return ofKind(imageKindOf(kind), () => convertDetected(kind, bytes, sha256, opened, input, budgetChars, describe, signal));
}

async function convertDetected(
  kind: NonNullable<ReturnType<typeof detectAttachmentKind>>,
  bytes: Buffer,
  sha256: string,
  opened: OpenedInboxAttachment,
  input: AttachmentInput,
  budgetChars: number,
  describe: DescribePlan | null,
  signal: AbortSignal,
): Promise<ConvertedAttachment> {
  const description = describedOrUndefined(input);
  const describing = kind === 'image' && !description ? describe : null;
  // 대기열이 차 있으면 변환하기 전에 거절한다. 넣는 트랜잭션 안에서 다시 본다
  if (describing) assertDescriptionQueueRoom(describing.context.db);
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
      ...(mementoConfig.attachmentPdfOcrMaxPages > 0
        ? { pageOcr: { maxPages: mementoConfig.attachmentPdfOcrMaxPages, budgetChars } }
        : {}),
      ...(describing ? { describeCopy: true, timeoutMs: describing.timeLimitMs } : {}),
      signal,
    });
    const copy = describing && { ...(await takeDescribeCopy(jobDir, describing.spoolRoot)), sha256 };
    if (copy) describing.made.push(copy);
    // 앞 첨부가 예산을 다 써 읽지 않은 PDF 는 빠진 쪽 수만 남긴다
    if (!out.text.trim() && !description && !copy) {
      if (out.error) throw out.error;
      if (!out.truncated) throw new AttachmentError('attachment_conversion_empty');
    }
    return {
      kind,
      sha256,
      sizeBytes: bytes.length,
      relPath: opened.relPath,
      converter: out.converter,
      // macOS 에서 만든 PDF 는 한글을 자모로 쪼개 담기도 한다
      text: toNfc(out.text),
      emptyPages: out.emptyPages,
      ocrPages: out.ocrPages,
      ocrDroppedLines: out.ocrDroppedLines,
      imageDroppedLines: out.imageDroppedLines,
      description,
      ...(copy ? { describe: { jobId: copy.jobId, describer: describing.describer } } : {}),
      sourceTruncated: out.truncated ?? out.text.length > childMaxChars(),
    };
  } finally {
    await removeJobDir(jobDir).catch(() => undefined);
  }
}

/** 공백뿐인 설명은 없는 것과 같다 */
function describedOrUndefined(input: AttachmentInput): string | undefined {
  return input.description?.trim() ? input.description : undefined;
}

/**
 * 앞 첨부부터 하나씩 바꾼다. 글자 예산에서 모든 설명과 앞 첨부의 글을 뺀 몫만 쪽 글자 읽기에 준다(buildAttachmentBlocks 와 같은 셈).
 * 서버가 나중에 쓸 그림 설명의 몫은 그 그림을 바꾼 뒤에 뺀다. 설명을 맡은 그림은 남은 호출 시간을 남은 첨부 수로 나눈 만큼만 글자를 읽는다.
 * 질감이 센 사진 다섯이 저마다 60초를 다 써 호출 전체 상한에 걸리면 기억이 하나도 남지 않는다(spec 21.2)
 */
async function convertInOrder(
  items: ReadonlyArray<{ index: number; input: AttachmentInput; open: () => Promise<OpenedInboxAttachment> }>,
  budgetChars: number,
  describe: DescribePlan | null,
  signal: AbortSignal,
): Promise<ConvertedAttachment[]> {
  let remaining = budgetChars - items.reduce((sum, { input }) => sum + (describedOrUndefined(input)?.length ?? 0), 0);
  const out: ConvertedAttachment[] = [];
  for (const [at, { index, input, open }] of items.entries()) {
    const plan = describe && { ...describe, timeLimitMs: Math.max(1, (describe.deadline - AFTER_CONVERT_MS - Date.now()) / (items.length - at)) };
    const item = await atIndex(index, async () => convertOpened(await open(), input, Math.max(0, remaining), plan, signal));
    remaining -= tidyConvertedText(item.text).length + (item.describe ? DESCRIPTION_MAX_CHARS : 0);
    out.push(item);
  }
  return out;
}

/** 작업마다 설명 글의 몫을 먼저 떼고 남은 예산(spec 21.2) */
const budgetAfterDescriptions = (budgetChars: number, items: readonly ConvertedAttachment[]): number =>
  budgetChars - DESCRIPTION_MAX_CHARS * items.filter((item) => item.describe).length;

/** 받아쓰기가 없는 설치의 길: 단계 2 그대로 하나씩 열고 바꾼다 */
async function ingestConvertOnly(inputs: AttachmentInput[], describe: DescribePlan | null, signal: AbortSignal): Promise<IngestedAttachments> {
  return withConversionSlot(async () => {
    const open = async (input: AttachmentInput, index: number) => {
      const opened = await openInboxAttachment(input.path, { signal });
      // 여는 일이 받는 폴더가 임시 폴더와 떨어졌는지 확인한다. 기동 검사가 확인하지 못했기도 해 그 뒤에 정리한다 (#2153)
      if (index === 0) await sweepStaleTemp().catch(() => undefined);
      return opened;
    };
    const converted = await convertInOrder(
      inputs.map((input, index) => ({ index, input, open: () => open(input, index) })),
      mementoConfig.attachmentTextMaxChars,
      describe,
      signal,
    );
    const built = buildAttachmentBlocks(converted, budgetAfterDescriptions(mementoConfig.attachmentTextMaxChars, converted));
    return { kind: 'ingested', body: built.body, origin: built.origin, summaries: built.summaries, descriptions: describe?.made ?? [] };
  }, signal);
}

interface ClassifiedInput {
  opened: OpenedInboxAttachment;
  /** 소리면 사본 확장자, 아니면 null(그림, PDF, 모르는 형식은 끝까지 읽은 바이트로 다시 판별한다) */
  audio: SpoolExt | null;
}

/** 두 상한 가운데 큰 값으로 열고 앞 바이트로 갈래를 고른 뒤 종류별 크기 상한을 건다(19.4) */
async function openClassified(input: AttachmentInput, signal: AbortSignal): Promise<ClassifiedInput> {
  const opened = await openInboxAttachment(input.path, { maxBytes: Math.max(mementoConfig.attachmentMaxBytes, mementoConfig.sttMaxBytes), signal });
  try {
    const head = await readAttachmentHead(opened.handle, signal);
    const image = detectAttachmentKind(head);
    const audio = image ? null : detectAudioFormat(head);
    const limit = audio ? mementoConfig.sttMaxBytes : mementoConfig.attachmentMaxBytes;
    if (opened.size > limit) {
      const kind = image ? imageKindOf(image) : audio ? 'audio' : undefined;
      throw new AttachmentError('attachment_too_large', { limit: 'bytes', kind });
    }
    return { opened, audio };
  } catch (error) {
    closeInboxHandle(opened.handle);
    throw error;
  }
}

function audioParts(index: number, input: AttachmentInput, relPath: string, spooled: SpooledAudio, converter: string) {
  const description = describedOrUndefined(input);
  const block = buildAudioBlock(index, { sha256: spooled.sha256, description });
  const origin: OriginAudioAttachment = {
    kind: 'audio',
    sha256: spooled.sha256,
    size_bytes: spooled.sizeBytes,
    path: relPath,
    duration_ms: spooled.durationMs,
    converter,
    caller_description: !!description,
    transcription: 'queued',
  };
  const summary: AudioSummary = {
    index,
    kind: 'audio',
    sha256: spooled.sha256,
    size_bytes: spooled.sizeBytes,
    duration_ms: spooled.durationMs,
    converter,
    transcription: 'queued',
    description_chars: description?.length ?? 0,
  };
  return { block, origin, summary, descriptionChars: description?.length ?? 0 };
}

function byIndex<T extends { index: number }>(items: T[]): T[] {
  return [...items].sort((a, b) => a.index - b.index);
}

/**
 * 받아쓰기 일꾼이 있는 설치의 길(19.1 규칙 2, 3). 모두 열어 갈래를 고르고, 소리는 대기열을 본 뒤 사본, sha256, 길이를 구해 같은 소리를 찾는다.
 * 걸리면 사본을 지우고 그림과 PDF 는 바꾸지 않는다. 소리 받기는 변환 뮤텍스를 잡지 않는다(19.4)
 */
async function ingestWithAudio(
  inputs: AttachmentInput[],
  context: ToolContext,
  scope: Omit<SameAudioKey, 'sha256'>,
  converter: string,
  describe: DescribePlan | null,
  signal: AbortSignal,
): Promise<IngestedAttachments | SameAudioFound> {
  const classified: ClassifiedInput[] = [];
  let spooled: SpooledAudio | undefined;
  try {
    let audioAt = -1;
    for (const [i, input] of inputs.entries()) {
      classified.push(await atIndex(i, () => openClassified(input, signal)));
      if (classified[i]!.audio && audioAt >= 0) throw new AttachmentError('attachment_too_large', { limit: 'audio_per_call', attachmentIndex: i + 1, kind: 'audio' });
      if (classified[i]!.audio) audioAt = i;
    }
    if (audioAt >= 0) {
      const ext = classified[audioAt]!.audio!;
      spooled = await atIndex(audioAt, async () => {
        // 대기열이 차 있으면 사본을 뜨기 전에 거절한다. 가득 찬 때 최대 200MB 를 읽고 쓰지 않으려는 순서다
        assertQueueRoom(context.db);
        return spoolInboxAudio(classified[audioAt]!.opened.handle, ext, {
          maxBytes: mementoConfig.sttMaxBytes,
          maxSeconds: mementoConfig.sttMaxSeconds,
          signal,
        });
      }, 'audio');
      const sha256 = spooled.sha256;
      // 확인에서 어긋난 표지를 cancelled 로 바꾸는 쓰기라 트랜잭션 안에서 부른다
      const hit = await DatabaseUtils.runTransaction(context.db, () => findSameAudio(context.db, { ...scope, sha256 }));
      if (hit) {
        discardSpooledAudio(spooled);
        spooled = undefined;
        return { kind: 'same_audio', hit };
      }
    }
    const audio = spooled && audioParts(audioAt + 1, inputs[audioAt]!, classified[audioAt]!.opened.relPath, spooled, converter);
    const budget = mementoConfig.attachmentTextMaxChars - (audio?.descriptionChars ?? 0);
    const imageAt = classified.flatMap((c, i) => (c.audio ? [] : [i]));
    const converted = imageAt.length === 0 ? [] : await withConversionSlot(async () => {
      await sweepStaleTemp().catch(() => undefined);
      return convertInOrder(
        imageAt.map((i) => ({ index: i, input: inputs[i]!, open: async () => classified[i]!.opened })),
        budget,
        describe,
        signal,
      );
    }, signal);
    const textBudget = budgetAfterDescriptions(budget, converted);
    const built = buildAttachmentBlocks(converted, textBudget, imageAt.map((i) => i + 1));
    const blocks = byIndex([
      ...built.blocks.map((block, k) => ({ index: imageAt[k]! + 1, block })),
      ...(audio ? [{ index: audioAt + 1, block: audio.block }] : []),
    ]);
    const origin = byIndex([
      ...built.origin.map((item, k) => ({ index: imageAt[k]! + 1, item })),
      ...(audio ? [{ index: audioAt + 1, item: audio.origin }] : []),
    ]).map((entry) => entry.item);
    const used = built.summaries.reduce((sum, s) => sum + s.description_chars + s.text_chars, 0);
    const result: IngestedAttachments = {
      kind: 'ingested',
      body: blocks.map((b) => b.block).join('\n\n'),
      origin,
      summaries: byIndex<AttachmentSummary | AudioSummary>([...built.summaries, ...(audio ? [audio.summary] : [])]),
      ...(spooled ? { audio: { spooled, textBudget: Math.max(0, textBudget - used) } } : {}),
      descriptions: describe?.made ?? [],
    };
    spooled = undefined;
    return result;
  } finally {
    if (spooled) discardSpooledAudio(spooled);
    for (const { opened } of classified) closeInboxHandle(opened.handle);
  }
}

/** 받아쓰기를 받는 설치면 넣을 때의 변환기 값. 일꾼이 떠 있고(기능 켜짐, 명령 기동 검사 통과) 명령이 있을 때만 */
function sttConverterFor(context: ToolContext): string | null {
  const command = mementoConfig.sttCommand;
  return context.services.attachmentTranscription && command ? sttConverterOf(command) : null;
}

/** 그림 설명을 쓰는 설치면 작업 만드는 법. 일꾼이 떠 있고 명령이 있고 사본 폴더를 둘 자리가 있는 DB 일 때만 */
function describePlanFor(context: ToolContext): DescribePlan | null {
  const command = mementoConfig.imageDescribeCommand;
  const spoolRoot = context.services.attachmentDescription && command ? describeSpoolRoot(context.db.name) : null;
  return spoolRoot && command ? { context, spoolRoot, describer: commandTagOf(command), made: [], deadline: Date.now() + ATTACHMENT_CALL_DEADLINE_MS } : null;
}

export async function ingestAttachments(
  inputs: AttachmentInput[],
  context: ToolContext,
  scope: Omit<SameAudioKey, 'sha256'>,
): Promise<IngestedAttachments | SameAudioFound> {
  assertAttachmentsAllowed(context);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ATTACHMENT_CALL_DEADLINE_MS);
  const describe = describePlanFor(context);
  try {
    const converter = sttConverterFor(context);
    return converter
      ? await ingestWithAudio(inputs, context, scope, converter, describe, controller.signal)
      : await ingestConvertOnly(inputs, describe, controller.signal);
  } catch (error) {
    describe?.made.forEach(discardDescribeCopy);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
