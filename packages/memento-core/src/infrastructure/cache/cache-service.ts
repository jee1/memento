/**
 * 메모리 캐싱 서비스
 * 검색 결과 및 자주 사용되는 데이터 캐싱
 */

/** Filters object serialized into search cache keys. */
type SearchCacheFilters = Record<string, unknown>;

interface CacheEntry<T> {
  data: T;
  timestamp: number;
  ttl: number;
  accessCount: number;
  lastAccessed: number;
}

export interface CacheStats {
  hits: number;
  misses: number;
  totalRequests: number;
  hitRate: number;
  size: number;
  memoryUsage: number;
}

export class CacheService<T = unknown> {
  private cache: Map<string, CacheEntry<T>> = new Map();
  private hits: number = 0;
  private misses: number = 0;
  private maxSize: number;
  private defaultTTL: number;

  constructor(maxSize: number = 1000, defaultTTL: number = 300000) { // 5분 기본 TTL
    this.maxSize = maxSize;
    this.defaultTTL = defaultTTL;
  }

  /**
   * 캐시에서 데이터 가져오기
   */
  get(key: string): T | null {
    const entry = this.cache.get(key);
    
    if (!entry) {
      this.misses++;
      return null;
    }

    // TTL 확인
    if (Date.now() - entry.timestamp > entry.ttl) {
      this.cache.delete(key);
      this.misses++;
      return null;
    }

    // 접근 통계 업데이트
    entry.accessCount++;
    entry.lastAccessed = Date.now();
    this.hits++;

    this.cache.delete(key);
    this.cache.set(key, entry);

    return entry.data;
  }

  /**
   * 캐시에 데이터 저장
   */
  set(key: string, data: T, ttl?: number): void {
    const existingEntry = this.cache.get(key);

    // 기존 키가 아닌 경우에만 크기 제한 확인
    if (!existingEntry && this.cache.size >= this.maxSize) {
      this.evictLeastRecentlyUsed();
    }

    // 기존 항목이 있으면 접근 통계 업데이트
    const now = Date.now();
    
    const entry: CacheEntry<T> = {
      data,
      timestamp: now,
      ttl: ttl || this.defaultTTL,
      accessCount: existingEntry ? existingEntry.accessCount + 1 : 0,
      lastAccessed: now // set() 호출 시 lastAccessed를 현재 시간으로 업데이트 (LRU 정확성 보장)
    };

    if (existingEntry) {
      this.cache.delete(key);
    }
    this.cache.set(key, entry);
  }

  /**
   * 캐시에서 데이터 삭제
   */
  delete(key: string): boolean {
    return this.cache.delete(key);
  }

  /**
   * 캐시 비우기
   */
  clear(): void {
    this.cache.clear();
    this.hits = 0;
    this.misses = 0;
  }

  /**
   * 캐시에 데이터가 있는지 확인
   */
  has(key: string): boolean {
    const entry = this.cache.get(key);
    if (!entry) return false;
    
    // TTL 확인
    if (Date.now() - entry.timestamp > entry.ttl) {
      this.cache.delete(key);
      return false;
    }
    
    return true;
  }

  /**
   * 캐시 통계 반환
   */
  getStats(): CacheStats {
    const totalRequests = this.hits + this.misses;
    const hitRate = totalRequests > 0 ? this.hits / totalRequests : 0;
    
    // 메모리 사용량 추정 (간단한 구현)
    let memoryUsage = 0;
    for (const [key, entry] of this.cache) {
      memoryUsage += key.length * 2; // 문자열 크기 (UTF-16)
      memoryUsage += JSON.stringify(entry.data).length * 2;
      memoryUsage += 100; // 메타데이터 오버헤드
    }

    return {
      hits: this.hits,
      misses: this.misses,
      totalRequests,
      hitRate,
      size: this.cache.size,
      memoryUsage
    };
  }

  /**
   * LRU 방식으로 오래된 항목 제거
   */
  private evictLeastRecentlyUsed(): void {
    const oldestKey = this.cache.keys().next().value;
    if (oldestKey !== undefined) {
      this.cache.delete(oldestKey);
    }
  }

  /**
   * 만료된 항목 정리
   */
  cleanup(): number {
    const now = Date.now();
    let cleanedCount = 0;

    for (const [key, entry] of this.cache) {
      if (now - entry.timestamp > entry.ttl) {
        this.cache.delete(key);
        cleanedCount++;
      }
    }

    return cleanedCount;
  }

  /**
   * 캐시 키 생성 (검색용)
   */
  generateSearchKey(query: string, filters?: SearchCacheFilters, limit?: number): string {
    const filterStr = filters ? JSON.stringify(filters) : '';
    return `search:${query}:${filterStr}:${limit || 10}`;
  }

  /**
   * 캐시 키 생성 (메모리용)
   */
  generateMemoryKey(memoryId: string): string {
    return `memory:${memoryId}`;
  }

  /**
   * 캐시 키 생성 (통계용)
   */
  generateStatsKey(type: string): string {
    return `stats:${type}`;
  }

  /**
   * 모든 키 반환
   */
  keys(): string[] {
    return Array.from(this.cache.keys());
  }

  /**
   * 모든 값 반환
   */
  values(): T[] {
    return Array.from(this.cache.values()).map(entry => entry.data);
  }

  /**
   * 모든 키-값 쌍 반환
   */
  entries(): [string, T][] {
    return Array.from(this.cache.entries()).map(([key, entry]) => [key, entry.data]);
  }

  /**
   * 각 항목에 대해 콜백 실행
   */
  forEach(callback: (value: T, key: string) => void): void {
    for (const [key, entry] of this.cache) {
      callback(entry.data, key);
    }
  }

  /**
   * 가장 오래된 항목 반환 (LRU)
   */
  getLeastRecentlyUsed(): T | null {
    const oldestKey = this.cache.keys().next().value;
    return oldestKey === undefined ? null : this.cache.get(oldestKey)?.data ?? null;
  }

  /**
   * 캐시 크기 반환
   */
  size(): number {
    return this.cache.size;
  }

  /**
   * 메모리 사용량 반환
   */
  getMemoryUsage(): number {
    let memoryUsage = 0;
    for (const [key, entry] of this.cache) {
      memoryUsage += key.length * 2; // 문자열 크기 (UTF-16)
      memoryUsage += JSON.stringify(entry.data).length * 2;
      memoryUsage += 100; // 메타데이터 오버헤드
    }
    return memoryUsage;
  }

  /**
   * 가장 오래된 항목 반환 (타임스탬프 기준)
   */
  getOldestEntry(): T | null {
    let oldestKey = '';
    let oldestTime = Date.now();

    for (const [key, entry] of this.cache) {
      if (entry.timestamp < oldestTime) {
        oldestTime = entry.timestamp;
        oldestKey = key;
      }
    }

    return oldestKey ? this.cache.get(oldestKey)?.data || null : null;
  }
}
