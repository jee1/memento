/* eslint-disable security/detect-non-literal-fs-filename -- 변환 폴더의 정해진 이름 하나를 읽고 서버가 만든 사본 경로에만 쓴다. fs 사용은 attachment-fs-boundary.spec.ts 가 허용 파일로 한정한다. */
/**
 * 그림 설명 사본 받기 (#1937 단계 9, spec 21.3). 변환 자식이 자기 폴더에 쓴 그림을 사본 폴더에 0600 으로 다시 쓴다.
 * 자식은 남이 만든 파일을 해석하는 프로세스라, 이름을 옮기지 않고 링크가 아닌 일반 JPEG 인지 본 바이트만 옮긴다.
 * 실패하면 사본을 지운다. 작업 행이 커밋되지 않은 사본은 부르는 쪽이 discardDescribeCopy 로 지운다.
 */
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { DESCRIBE_COPY_NAME } from './attachment-describe-copy.js';
import { AttachmentError } from './attachment-errors.js';
import { ensureSpoolRoot, removeJobFiles, spoolPathFor } from './attachment-stt-spool.js';

const SPOOL_FILE_MODE = 0o600;
/** 긴 변 1,280px JPEG 는 1MB 안팎이다. 넘으면 자식이 낸 것이 그 그림이 아니다 */
const COPY_MAX_BYTES = 8 * 1024 * 1024;

export interface DescribeCopy {
  /** 작업 id. 사본 이름이 여기서 나온다 */
  jobId: string;
  spoolRoot: string;
}

async function readCopy(file: string): Promise<Buffer> {
  // 자식이 FIFO 를 두어도 열기에서 멈추지 않게 한다
  const handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size === 0 || st.size > COPY_MAX_BYTES) throw new AttachmentError('attachment_conversion_failed');
    const bytes = Buffer.alloc(st.size);
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    if (read < bytes.length || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw new AttachmentError('attachment_conversion_failed');
    return bytes;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** 변환 폴더의 그림을 사본 폴더로. 디스크가 모자라면 attachment_storage_full 이고 사본이 남지 않는다 */
export async function takeDescribeCopy(jobDir: string, spoolRoot: string): Promise<DescribeCopy> {
  const jobId = randomUUID();
  try {
    const bytes = await readCopy(path.join(jobDir, DESCRIBE_COPY_NAME));
    ensureSpoolRoot(spoolRoot);
    const out = await open(
      spoolPathFor(spoolRoot, jobId, 'jpg'),
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      SPOOL_FILE_MODE,
    );
    try {
      await out.chmod(SPOOL_FILE_MODE);
      await out.writeFile(bytes);
      // 작업 행이 커밋된 뒤 서버가 죽어도 일꾼이 사본을 찾게 한다
      await out.datasync();
    } finally {
      await out.close();
    }
    return { jobId, spoolRoot };
  } catch (error) {
    removeJobFiles(spoolRoot, jobId);
    if (error instanceof AttachmentError) throw error;
    const full = (error as NodeJS.ErrnoException).code === 'ENOSPC';
    throw new AttachmentError(full ? 'attachment_storage_full' : 'attachment_conversion_failed');
  }
}

export function discardDescribeCopy(copy: DescribeCopy): void {
  removeJobFiles(copy.spoolRoot, copy.jobId);
}
