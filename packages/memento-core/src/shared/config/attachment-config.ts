import os from 'node:os';
import path from 'node:path';
import type { MementoConfig } from '../types/memory.types.js';
import { expandHomeDirPath, getRawEnvValue, resolveBoolean } from './environment.js';

type AttachmentConfig = Pick<
  MementoConfig,
  | 'attachmentsEnabled'
  | 'attachmentInboxDir'
  | 'attachmentInboxHostDir'
  | 'attachmentMaxBytes'
  | 'attachmentMaxPerCall'
  | 'attachmentTextMaxChars'
  | 'attachmentModulesDir'
  | 'attachmentPdfOcrMaxPages'
  | 'attachmentTextEgress'
  | 'sttCommand'
  | 'sttMaxBytes'
  | 'sttMaxSeconds'
  | 'sttTimeFactor'
  | 'imageDescribeCommand'
  | 'attachmentStoreMaxBytes'
  | 'attachmentStoreDir'
>;

const MIB = 1024 * 1024;
/** 소리는 흘려 읽어 사본에 써서 서버 메모리와 무관하다(spec 19.4). 상한은 사본 디스크 몫이다 */
const STT_DEFAULT_MAX_BYTES = 200 * MIB;
const STT_MAX_BYTES_RANGE = [MIB, 1024 * MIB] as const;
const STT_DEFAULT_MAX_SECONDS = 1800;
const STT_MAX_SECONDS_RANGE = [60, 14_400] as const;
const STT_DEFAULT_TIME_FACTOR = 3;
const STT_TIME_FACTOR_RANGE = [1, 20] as const;
/** 전체 시간을 잰 범위가 12쪽까지다(spec 20.6). attachment-page-ocr.ts 의 PAGE_OCR_MAX_PAGES 와 같은 값이고 시험이 견준다(그 모듈은 켠 설치만 불러온다) */
const PDF_OCR_MAX_PAGES_RANGE = [0, 12] as const;
const STORE_MAX_BYTES_RANGE = [MIB, 1024 * MIB] as const;

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_PER_CALL = 5;
const DEFAULT_TEXT_MAX_CHARS = 15_000;
const MAX_PER_CALL_LIMIT = 5;
/** 첨부가 든 remember 한 호출의 상한. 변환 차례 대기를 포함한다 (spec 4.3) */
export const ATTACHMENT_CALL_DEADLINE_MS = 300_000;
/**
 * 파일은 서버 메모리로 한 번 읽어(크기만큼 한 벌) sha256 을 세고 변환 폴더로 옮긴다. 이 메모리는 자식과 달리
 * oom_score_adj 보호 밖이라, 1.5g 컨테이너에서도 서버가 먼저 죽지 않게 50MB 천장을 둔다
 */
const MAX_BYTES_CEILING = 50 * 1024 * 1024;
/** 호출자 설명은 하나에 2,000자까지라, 글 합계가 이보다 낮으면 설명만으로 예산을 넘는다(spec 4.3). 변환 글 몫은 최소 5,000자. */
const DESCRIPTION_MAX_CHARS = 2_000;
const CONVERTED_TEXT_MIN_CHARS = 5_000;

/** 0 이상의 정수만 받는다. 아니면 경고 한 줄을 남기고 기본값으로 떨어진다(첨부 설정 오류가 기동을 막지 않게). */
function resolvePositiveInt(key: string, fallback: number): number {
  const raw = getRawEnvValue(key)?.trim();
  if (!raw) return fallback;
  if (/^\d{1,15}$/.test(raw)) return Number(raw);
  warn(key, `="${raw.slice(0, 32)}" 은 양의 정수가 아니어서 기본값 ${fallback} 을 씁니다.`);
  return fallback;
}

function resolveMaxBytes(): number {
  const raw = resolvePositiveInt('MEMENTO_ATTACHMENT_MAX_BYTES', DEFAULT_MAX_BYTES);
  const value = Math.min(Math.max(raw, 1), MAX_BYTES_CEILING);
  if (value !== raw) warn('MEMENTO_ATTACHMENT_MAX_BYTES', `=${raw} 은 1~${MAX_BYTES_CEILING} 밖이어서 ${value} 을 씁니다.`);
  return value;
}

function resolveClampedInt(key: string, fallback: number, [min, max]: readonly [number, number]): number {
  const raw = resolvePositiveInt(key, fallback);
  const value = Math.min(Math.max(raw, min), max);
  if (value !== raw) warn(key, `=${raw} 은 ${min}~${max} 밖이어서 ${value} 을 씁니다.`);
  return value;
}

/**
 * 복사본 보관 크기 상한(#1937 단계 3). 0 은 보관하지 않음이고 기본값이다. resolveClampedInt 로 자르면 0 이 1MiB 로 올라가
 * 기능이 켜지므로, 0 은 자르기 전에 돌려준다. 그 밖의 값만 STORE_MAX_BYTES_RANGE 로 자른다.
 */
function resolveStoreMaxBytes(): number {
  const raw = resolvePositiveInt('MEMENTO_ATTACHMENT_STORE_MAX_BYTES', 0);
  if (raw === 0) return 0;
  const [min, max] = STORE_MAX_BYTES_RANGE;
  const value = Math.min(Math.max(raw, min), max);
  if (value !== raw) warn('MEMENTO_ATTACHMENT_STORE_MAX_BYTES', `=${raw} 은 ${min}~${max} 밖이어서 ${value} 을 씁니다.`);
  return value;
}

/**
 * 받아쓰기와 그림 설명 명령의 모양만 본다(spec 19.5): JSON 문자열 배열이나 실행 파일 절대 경로 하나. 공백으로 나누지 않고 첫 칸은 절대 경로여야 한다.
 * 틀리면 경고 한 줄(whenOff 는 무엇이 꺼지는지)과 없음. 값은 사용자 이름이 든 경로라 경고에 넣지 않는다
 */
function resolveCommand(key: string, whenOff: string): readonly string[] | undefined {
  const raw = getRawEnvValue(key)?.trim();
  if (!raw) return undefined;
  let argv: unknown = [raw];
  if (raw.startsWith('[')) {
    try {
      argv = JSON.parse(raw);
    } catch {
      argv = null;
    }
  }
  const valid = Array.isArray(argv) && argv.length > 0
    && argv.every((arg) => typeof arg === 'string' && arg !== '' && !arg.includes('\0'))
    && path.isAbsolute(argv[0] as string);
  if (!valid) {
    warn(key, ` 는 JSON 문자열 배열이나 실행 파일 절대 경로 하나여야 하고 첫 칸은 절대 경로여야 합니다. ${whenOff}`);
    return undefined;
  }
  return Object.freeze([...(argv as string[])]);
}

function warn(key: string, message: string): void {
  process.stderr.write(`[CONFIG WARN] ${key}${message}\n`);
}

function resolvePath(key: string, fallback: string): string {
  const raw = getRawEnvValue(key)?.trim();
  return path.resolve(expandHomeDirPath(raw || fallback));
}

/** #1937 단계 2 첨부 설정. 기능이 꺼져 있으면 아무도 읽지 않는 값이다. */
export function resolveAttachmentConfig(): AttachmentConfig {
  const perCallRaw = resolvePositiveInt('MEMENTO_ATTACHMENT_MAX_PER_CALL', DEFAULT_MAX_PER_CALL);
  const perCall = Math.min(Math.max(perCallRaw, 1), MAX_PER_CALL_LIMIT);
  if (perCall !== perCallRaw) {
    warn('MEMENTO_ATTACHMENT_MAX_PER_CALL', `=${perCallRaw} 은 1~${MAX_PER_CALL_LIMIT} 밖이어서 ${perCall} 으로 줄입니다.`);
  }
  const textFloor = DESCRIPTION_MAX_CHARS * perCall + CONVERTED_TEXT_MIN_CHARS;
  const textRaw = resolvePositiveInt('MEMENTO_ATTACHMENT_TEXT_MAX_CHARS', DEFAULT_TEXT_MAX_CHARS);
  const text = Math.max(textRaw, textFloor);
  if (text !== textRaw) {
    warn('MEMENTO_ATTACHMENT_TEXT_MAX_CHARS', `=${textRaw} 은 하한(${DESCRIPTION_MAX_CHARS} x 한 호출 첨부 수 + ${CONVERTED_TEXT_MIN_CHARS} = ${textFloor})보다 낮아 ${text} 을 씁니다.`);
  }
  const hostDir = getRawEnvValue('MEMENTO_ATTACHMENT_INBOX_HOST_DIR')?.trim();
  const storeDir = getRawEnvValue('MEMENTO_ATTACHMENT_STORE_DIR')?.trim();
  return {
    attachmentsEnabled: resolveBoolean('MEMENTO_ATTACHMENTS_ENABLED', { defaultValue: false }),
    attachmentInboxDir: resolvePath('MEMENTO_ATTACHMENT_INBOX_DIR', path.join(os.homedir(), '.memento', 'inbox')),
    attachmentInboxHostDir: hostDir ? expandHomeDirPath(hostDir) : undefined,
    attachmentMaxBytes: resolveMaxBytes(),
    attachmentMaxPerCall: perCall,
    attachmentTextMaxChars: text,
    attachmentModulesDir: resolvePath('MEMENTO_ATTACHMENT_MODULES_DIR', path.join(os.homedir(), '.memento', 'attachment-modules')),
    attachmentPdfOcrMaxPages: resolveClampedInt('MEMENTO_ATTACHMENT_PDF_OCR_MAX_PAGES', 0, PDF_OCR_MAX_PAGES_RANGE),
    attachmentTextEgress: resolveBoolean('MEMENTO_ATTACHMENT_TEXT_EGRESS', { defaultValue: false }),
    sttCommand: resolveCommand('MEMENTO_STT_COMMAND', '소리 첨부를 받지 않습니다.'),
    sttMaxBytes: resolveClampedInt('MEMENTO_STT_MAX_BYTES', STT_DEFAULT_MAX_BYTES, STT_MAX_BYTES_RANGE),
    sttMaxSeconds: resolveClampedInt('MEMENTO_STT_MAX_SECONDS', STT_DEFAULT_MAX_SECONDS, STT_MAX_SECONDS_RANGE),
    sttTimeFactor: resolveClampedInt('MEMENTO_STT_TIME_FACTOR', STT_DEFAULT_TIME_FACTOR, STT_TIME_FACTOR_RANGE),
    imageDescribeCommand: resolveCommand('MEMENTO_IMAGE_DESCRIBE_COMMAND', '그림 설명을 쓰지 않습니다.'),
    attachmentStoreMaxBytes: resolveStoreMaxBytes(),
    attachmentStoreDir: storeDir ? resolvePath('MEMENTO_ATTACHMENT_STORE_DIR', storeDir) : undefined,
  };
}
