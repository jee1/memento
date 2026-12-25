/**
 * 도구마다 호출자에게 저장된 자료를 돌려주는지(reads), 저장된 자료를 바꾸는지(writes, deletes) 명시한다.
 * API 토큰 스코프 검사와 감사 기록의 action 이 이 표 하나를 따른다. 도구 이름으로 짐작하지 않는다.
 * 등록된 도구는 모두 여기 있어야 한다(tool-access.spec.ts). 선언이 없는 이름은 가장 엄한 쪽(읽기와 쓰기 둘 다 필요)이다.
 */
import { mementoConfig } from '../shared/config/index.js';

export interface ToolAccess {
  /** 응답에 저장된 자료(기억 본문, 요약, 발췌, 앵커, 관계, 통계)를 담는다. 자기가 방금 쓴 값의 되돌림과 id 만의 확인은 읽기가 아니다. */
  readonly reads: boolean;
  /** 저장된 자료를 만들거나 바꾼다. 검색 통계, 앵커 자동 기록 같은 부수 기록은 넣지 않는다. */
  readonly writes: boolean;
  /** 지운다. 감사 기록의 action 을 delete 로 남긴다. */
  readonly deletes: boolean;
}

// 보안 검사의 근거라 실행 중에 바뀌지 않게 얼린다.
const NONE: ToolAccess = Object.freeze({ reads: false, writes: false, deletes: false });
const READ: ToolAccess = Object.freeze({ reads: true, writes: false, deletes: false });
const WRITE: ToolAccess = Object.freeze({ reads: false, writes: true, deletes: false });
const READ_WRITE: ToolAccess = Object.freeze({ reads: true, writes: true, deletes: false });
const DELETE: ToolAccess = Object.freeze({ reads: false, writes: true, deletes: true });

/** 도구 밖 경로(HTTP 라우트 등)가 같은 선언을 쓰도록 내보낸다. NONE 은 저장된 자료를 읽지도 바꾸지도 않는 경로다. */
export const ACCESS = Object.freeze({ NONE, READ, WRITE, READ_WRITE, DELETE });

export const TOOL_ACCESS = {
  remember: WRITE,
  recall: READ,
  feedback: WRITE,
  forget: DELETE,
  pin: WRITE,
  unpin: WRITE,
  memory_injection: READ,
  get_memory_neighbors: READ,
  set_anchor: WRITE,
  get_anchor: READ,
  search_local: READ,
  clear_anchor: WRITE,
  procedural_diff: READ,
  procedural_rollback: WRITE,
  remember_procedure: WRITE,
  get_introspection_summary: READ,
  get_telemetry_summary: READ,
  add_relation: WRITE,
  get_relations: READ,
  remove_relation: DELETE,
  export: READ,
  wipe_memory: DELETE,
  ...(mementoConfig.memoryLink === 'record' ? { link_memory: READ_WRITE } : {}),
} as const satisfies Readonly<Record<string, ToolAccess>>;
Object.freeze(TOOL_ACCESS);

export const UNDECLARED_TOOL_ACCESS: ToolAccess = READ_WRITE;

export function toolAccess(name: string): ToolAccess {
  const access = Object.hasOwn(TOOL_ACCESS, name) ? TOOL_ACCESS[name as keyof typeof TOOL_ACCESS] : undefined;
  return access ?? UNDECLARED_TOOL_ACCESS;
}
