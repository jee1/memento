import { createHash } from 'node:crypto';
import path from 'node:path';

/**
 * 명령 표시 '<명령 이름>#<12자>'(spec 19.1). 이름은 첫 칸의 파일 이름, 12자는 명령 배열 JSON 의 sha256 앞자리다.
 * 사용자 이름이 든 경로와 주소는 남기지 않고, 명령이나 인자를 바꾸면 값이 달라져 다시 돌릴 기억을 고르는 기준이 된다
 */
export function commandTagOf(argv: readonly string[]): string {
  const hash = createHash('sha256').update(JSON.stringify(argv)).digest('hex').slice(0, 12);
  return `${path.basename(argv[0] ?? '')}#${hash}`;
}

/** 받아쓰기 변환기 값 'stt:<명령 이름>#<12자>' */
export function sttConverterOf(argv: readonly string[]): string {
  return `stt:${commandTagOf(argv)}`;
}
