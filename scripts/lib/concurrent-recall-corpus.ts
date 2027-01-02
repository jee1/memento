/** 동시 recall 측정용 지어낸 기억과 질문. 같은 seed 는 같은 글을 만든다. */

export interface FakeMemory {
  benchmark_id: string;
  source_memory_id: string;
  type: 'episodic' | 'semantic' | 'procedural';
  content: string;
  tags: string[];
  created_at: string;
}

const MIN_CHARS = 200;
const MAX_CHARS = 680;
const BASE_TIME = Date.parse('2026-12-01T00:00:00.000Z');

const PARTS = (
  'scheduler cache 큐 인덱서 worker gateway 세션저장소 parser exporter router 인증모듈 webhook ' +
  'migration 로그수집기 알림기 pipeline 토큰발급기 search reporter uploader 결제어댑터 replica ' +
  'proxy 설정로더 batch collector'
).split(' ');
const ACTIONS = (
  '배포 재시작 rollback 확장 이관 점검 분리 병합 교체 재색인 측정 정리 업그레이드 차단 ' +
  '복구 검증 예열 압축 재시도 동기화 격리 전환 등록 갱신 삭제'
).split(' ');
const SYMPTOMS = (
  'timeout 지연 누수 deadlock 중복 누락 깨짐 폭주 멈춤 불일치 OOM 경합 재전송 ' +
  '손상 거절 역전 포화 오탐 단절 적체 crash 초과 유실 순환 편중'
).split(' ');
const CAUSES = (
  'lock 범위, 잘못된_기본값, stale_snapshot, 연결_고갈, 시간대_차이, 버전_불일치, 작은_buffer, ' +
  '누락된_index, 중복_구독, 순서_가정, 권한_변경, DNS_캐시, 디스크_부족, 재귀_호출, 큰_payload, ' +
  '느린_의존성, race_condition, 인코딩_차이, 만료된_인증서, 설정_덮어쓰기, 잘못된_retry, ' +
  '공유_상태, 메모리_상한, 스레드_부족, clock_drift'
).split(', ');
const REMEDIES = (
  'backoff 분할 index추가 상한설정 캐시무효화 멱등키 pool확대 streaming pagination 잠금축소 ' +
  '타임아웃조정 재정렬 검증추가 feature_flag circuit_breaker 압축해제 버전고정 격리실행 ' +
  '비동기화 batch처리 watchdog 알림추가 schema수정 권한축소 문서화'
).split(' ');

export function mulberry32(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(words: readonly T[], rand: () => number): T => words[Math.floor(rand() * words.length)]!;

function sentence(rand: () => number): string {
  return (
    `${pick(PARTS, rand)} ${pick(ACTIONS, rand)} 중 ${pick(SYMPTOMS, rand)} 현상이 나왔고 ` +
    `원인은 ${pick(CAUSES, rand)} 였다. ${pick(REMEDIES, rand)} 적용 뒤 다시 확인했다. `
  );
}

export function generateMemories(count: number, seed: number): FakeMemory[] {
  const rand = mulberry32(seed);
  return Array.from({ length: count }, (_, i) => {
    const length = MIN_CHARS + Math.floor(rand() * (MAX_CHARS - MIN_CHARS + 1));
    const draw = rand();
    let content = `작업 기록 ${i}. `;
    while (content.length < length) content += sentence(rand);
    return {
      benchmark_id: `bench_${i}`,
      source_memory_id: `bench_${i}`,
      type: draw < 0.6 ? 'episodic' : draw < 0.9 ? 'semantic' : 'procedural',
      content: content.slice(0, length),
      tags: [pick(PARTS, rand)],
      created_at: new Date(BASE_TIME - Math.floor(rand() * 365) * 86400_000).toISOString(),
    };
  });
}

export function generateQueries(count: number, seed: number): string[] {
  const combinations = PARTS.length * SYMPTOMS.length * REMEDIES.length;
  if (count > combinations) throw new Error(`질문은 ${combinations}개까지 만들 수 있습니다: ${count}`);
  const rand = mulberry32(seed);
  const queries = new Set<string>();
  while (queries.size < count) {
    queries.add(`${pick(PARTS, rand)} ${pick(SYMPTOMS, rand)} ${pick(REMEDIES, rand)}`);
  }
  return [...queries];
}

/** 질문을 돌려 써서 requests 개로 채우고 섞는다. 질문마다 횟수 차이는 1 이하다. */
export function buildWorkload(queries: readonly string[], requests: number, seed: number): string[] {
  const workload = Array.from({ length: requests }, (_, i) => queries[i % queries.length]!);
  const rand = mulberry32(seed);
  for (let i = workload.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [workload[i], workload[j]] = [workload[j]!, workload[i]!];
  }
  return workload;
}
