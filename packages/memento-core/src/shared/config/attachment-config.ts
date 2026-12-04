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
>;

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_PER_CALL = 5;
const DEFAULT_TEXT_MAX_CHARS = 15_000;
const MAX_PER_CALL_LIMIT = 5;
/** 호출자 설명은 하나에 2,000자까지라, 글 합계가 이보다 낮으면 설명만으로 예산을 넘는다(spec 4.3). 변환 글 몫은 최소 5,000자. */
const DESCRIPTION_MAX_CHARS = 2_000;
const CONVERTED_TEXT_MIN_CHARS = 5_000;

/** 양의 정수만 받는다. 아니면 경고 한 줄을 남기고 기본값으로 떨어진다(첨부 설정 오류가 기동을 막지 않게). */
function resolvePositiveInt(key: string, fallback: number): number {
  const raw = getRawEnvValue(key)?.trim();
  if (!raw) return fallback;
  if (/^[1-9]\d{0,15}$/.test(raw)) return Number(raw);
  warn(key, `="${raw.slice(0, 32)}" 은 양의 정수가 아니어서 기본값 ${fallback} 을 씁니다.`);
  return fallback;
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
  const perCall = Math.min(perCallRaw, MAX_PER_CALL_LIMIT);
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
  return {
    attachmentsEnabled: resolveBoolean('MEMENTO_ATTACHMENTS_ENABLED', { defaultValue: false }),
    attachmentInboxDir: resolvePath('MEMENTO_ATTACHMENT_INBOX_DIR', path.join(os.homedir(), '.memento', 'inbox')),
    attachmentInboxHostDir: hostDir ? expandHomeDirPath(hostDir) : undefined,
    attachmentMaxBytes: resolvePositiveInt('MEMENTO_ATTACHMENT_MAX_BYTES', DEFAULT_MAX_BYTES),
    attachmentMaxPerCall: perCall,
    attachmentTextMaxChars: text,
    attachmentModulesDir: resolvePath('MEMENTO_ATTACHMENT_MODULES_DIR', path.join(os.homedir(), '.memento', 'attachment-modules')),
  };
}
