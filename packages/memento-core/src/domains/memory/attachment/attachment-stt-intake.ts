/* eslint-disable security/detect-non-literal-fs-filename -- 서버가 만든 받아쓰기 사본 경로만 연다. fs 사용은 attachment-fs-boundary.spec.ts 가 허용 파일로 한정한다. */
/**
 * 소리 받기 (#1937 단계 4, spec 19.4, 19.5). 경로 가드가 연 받는 폴더 핸들을 흘려 읽어 sha256 을 세며 받아쓰기 사본에 쓴다.
 * 형식과 길이는 사본에서 읽는다. 받는 폴더의 파일이 그 사이 바뀌어도 sha256, 확장자, 길이가 모두 사본의 바이트를 가리킨다.
 * 실패하면 사본을 지운다. 받는 폴더 핸들은 연 쪽이 닫는다.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, readdirSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { detectAudioFormat, readAudioDurationMs, type ByteSource } from './attachment-audio-format.js';
import { currentDbPath } from './attachment-db-path.js';
import { AttachmentError } from './attachment-errors.js';
import { inboxStep } from './attachment-inbox-lane.js';
import { READ_CHUNK_BYTES } from './attachment-path-guard.js';
import { toStoreError } from './attachment-store.js';
import { ensureSpoolRoot, removeJobFiles, resolveSpoolRoot, spoolPathFor } from './attachment-stt-spool.js';
import { SPOOL_EXTENSIONS, TRANSCRIPTION_QUEUE_LIMIT, type SpoolExt } from './attachment-transcription-job.js';

/** 사본에서 길이를 잴 때 한 번에 읽는 최댓값 */
const CHUNK_BYTES = 1024 * 1024;
/** 더 키우면 읽다가 느려진 폴더에서 한 조각이 줄의 멈춤 상한(10초)을 넘기 쉽다. 값의 근거는 spec 682 의 4.3 */
const MAX_CHUNK_BYTES = 256 * 1024;
/** 한 조각이 이보다 빨리 돌아오면 다음 조각을 두 배로 읽는다 */
const FAST_READ_MS = 1000;
const SPOOL_FILE_MODE = 0o600;

export interface SpooledAudio {
  /** 작업 id. 사본 이름이 여기서 나온다 */
  jobId: string;
  spoolRoot: string;
  ext: SpoolExt;
  sha256: string;
  sizeBytes: number;
  durationMs: number;
}

export interface SpoolLimits {
  maxBytes: number;
  maxSeconds: number;
  signal?: AbortSignal;
  /** 같은 바이트를 받을 곳(복사본 보관). 버퍼를 다시 쓰므로 끝날 때까지 기다린다 */
  tee?: (chunk: Uint8Array) => Promise<void>;
}

/** 크기 상한은 실제로 읽은 바이트로 건다. 열 때 잰 크기는 그 뒤 파일이 자라면 맞지 않는다 */
async function copyCounted(source: FileHandle, target: string, limits: SpoolLimits): Promise<{ sha256: string; sizeBytes: number }> {
  const out = await open(target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, SPOOL_FILE_MODE);
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(MAX_CHUNK_BYTES);
  let want = READ_CHUNK_BYTES;
  let total = 0;
  try {
    for (;;) {
      const { bytesRead, tookMs } = await inboxStep(async () => {
        const started = performance.now();
        const read = await source.read(buffer, 0, want, total);
        return { bytesRead: read.bytesRead, tookMs: performance.now() - started };
      }, undefined, limits.signal);
      // 왕복이 긴 폴더에서 작은 조각만 읽으면 큰 녹음이 호출 전체 상한을 넘긴다
      want = tookMs < FAST_READ_MS ? Math.min(want * 2, MAX_CHUNK_BYTES) : READ_CHUNK_BYTES;
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > limits.maxBytes) throw new AttachmentError('attachment_too_large', { limit: 'bytes' });
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      for (let written = 0; written < bytesRead;) {
        written += (await out.write(chunk, written, bytesRead - written)).bytesWritten;
      }
      await limits.tee?.(chunk);
    }
    // 작업 행이 커밋된 뒤 서버가 죽어도 일꾼이 사본을 찾게 한다
    await out.datasync();
  } finally {
    await out.close().catch(() => undefined);
  }
  return { sha256: hash.digest('hex'), sizeBytes: total };
}

async function durationOfSpool(target: string, ext: SpoolExt): Promise<number> {
  const handle = await open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const size = Number((await handle.stat()).size);
    const source: ByteSource = {
      size,
      async read(position, length) {
        const want = Math.max(0, Math.min(length, size - position, CHUNK_BYTES));
        const buffer = Buffer.alloc(want);
        const { bytesRead } = await handle.read(buffer, 0, want, position);
        return buffer.subarray(0, bytesRead);
      },
    };
    // 받는 폴더 핸들의 앞 바이트로 고른 형식이 사본과 다르면 그 사이 파일이 바뀐 것이다
    if (detectAudioFormat(await source.read(0, 16)) !== ext) throw new AttachmentError('attachment_type_unsupported');
    return await readAudioDurationMs(ext, source);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** 사본 폴더의 사본 파일 수. 대기 작업의 사본과 아직 작업 행이 없는(뜨는 중, 커밋 전) 사본을 함께 센다 */
function spoolFileCount(root: string): number {
  const names = new Set(SPOOL_EXTENSIONS.map((ext) => `.${ext}`));
  return readdirSync(root).filter((name) => names.has(name.slice(name.lastIndexOf('.')))).length;
}

/** 받는 폴더 핸들의 소리를 사본으로 뜨고 sha256 과 길이를 구한다. 크기와 길이 상한을 넘거나 실패하면 사본 없이 던진다 */
export async function spoolInboxAudio(source: FileHandle, ext: SpoolExt, limits: SpoolLimits): Promise<SpooledAudio> {
  const spoolRoot = resolveSpoolRoot(currentDbPath());
  if (!spoolRoot) throw new AttachmentError('attachment_conversion_failed');
  ensureSpoolRoot(spoolRoot);
  // 대기열 확인(작업 행)은 뜨는 중인 사본을 세지 않는다. 동시 호출이 사본 폴더를 상한(10 x 소리 크기 상한) 넘게 채우지 않게 파일로도 센다
  // shortcut: 세기와 파일 만들기 사이에 같은 순간 들어온 호출은 함께 지나간다, 넘침은 동시 호출 수만큼이라 그대로 둔다
  if (spoolFileCount(spoolRoot) >= TRANSCRIPTION_QUEUE_LIMIT) throw new AttachmentError('attachment_busy');
  const jobId = randomUUID();
  try {
    const { sha256, sizeBytes } = await copyCounted(source, spoolPathFor(spoolRoot, jobId, ext), limits);
    const durationMs = await durationOfSpool(spoolPathFor(spoolRoot, jobId, ext), ext);
    if (durationMs > limits.maxSeconds * 1000) throw new AttachmentError('attachment_too_large', { limit: 'audio_seconds' });
    return { jobId, spoolRoot, ext, sha256, sizeBytes, durationMs };
  } catch (error) {
    removeJobFiles(spoolRoot, jobId);
    if (error instanceof AttachmentError) throw error;
    // 보관하는 호출은 받아쓰기 사본이 디스크를 채워도 같은 답을 준다. 보관을 끈 설치의 답은 그대로다
    throw limits.tee ? toStoreError(error) : new AttachmentError('attachment_conversion_failed');
  }
}

export function discardSpooledAudio(audio: Pick<SpooledAudio, 'spoolRoot' | 'jobId'>): void {
  removeJobFiles(audio.spoolRoot, audio.jobId);
}
