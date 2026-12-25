/**
 * 검색 랭킹 가중치 설정 로더 테스트
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs, { readFileSync, writeFileSync, unlinkSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createHash, randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import * as configLoaderUtils from './config-loader-utils.js';
import { SearchRanking } from '../../domains/search/algorithms/search-ranking.js';
import { LOCAL_EMBEDDING_MODEL } from './embedding-models.js';
import {
  loadRankingWeights,
  getRankingWeights,
  getRankingVersion,
  getRankingVersionPayload,
  resetRankingWeightsCache,
  type RankingWeightsConfig
} from './ranking-weights-loader.js';

describe('#806 벡터 점수 척도와 랭킹 버전', () => {
  it('랭킹 버전 payload가 점수 척도 규정을 포함한다', () => {
    const payload = getRankingVersionPayload();
    expect(payload).toHaveProperty('vector_score_scale');
    expect(payload.vector_score_scale).toBe('mapped-cosine-v3');
  });

  it('로컬 임베딩 모델과 질의 점수 사상 계수가 랭킹 버전에 든다 (#1729)', () => {
    const payload = getRankingVersionPayload();
    expect(payload.local_embedding_model).toBe(LOCAL_EMBEDDING_MODEL.storedName);
    expect(payload.query_score_mapping).toEqual(LOCAL_EMBEDDING_MODEL.queryScoreMapping);
  });
});

describe('ranking-weights-loader', () => {
  let tempDir: string;
  let tempConfigPath: string;

  beforeEach(() => {
    tempDir = tmpdir();
    tempConfigPath = join(tempDir, `ranking-weights-${randomUUID()}.toml`);
    resetRankingWeightsCache();
  });

  afterEach(() => {
    if (existsSync(tempConfigPath)) {
      unlinkSync(tempConfigPath);
    }
    resetRankingWeightsCache();
  });

  describe('loadRankingWeights', () => {
    it('should load valid TOML config file', () => {
      // Given: 유효한 TOML 설정 파일
      const validConfig = `[ranking_weights]
alpha = 0.45
beta = 0.20
gamma = 0.20
`;
      writeFileSync(tempConfigPath, validConfig, 'utf-8');

      // When: 설정 파일을 로드
      const config = loadRankingWeights(tempConfigPath);

      // Then: 올바른 값이 로드되어야 함
      expect(config.ranking_weights.alpha).toBe(0.45);
      expect(config.ranking_weights.beta).toBe(0.20);
      expect(config.ranking_weights.gamma).toBe(0.20);
    });

    it('should use default values when config file does not exist', () => {
      // Given: 존재하지 않는 설정 파일 경로
      const nonExistentPath = join(tempDir, 'non-existent.toml');

      // When: 설정 파일을 로드
      const config = loadRankingWeights(nonExistentPath);

      // Then: 기본값이 반환되어야 함
      expect(config.ranking_weights.alpha).toBe(0.45);
      expect(config.ranking_weights.beta).toBe(0.20);
      expect(config.ranking_weights.gamma).toBe(0.20);
    });

    it('should merge partial config with defaults', () => {
      // Given: 일부 값만 포함된 TOML 설정 파일
      const partialConfig = `[ranking_weights]
alpha = 0.50
`;
      writeFileSync(tempConfigPath, partialConfig, 'utf-8');

      // When: 설정 파일을 로드
      const config = loadRankingWeights(tempConfigPath);

      // Then: 지정된 값은 사용하고 나머지는 기본값 사용
      expect(config.ranking_weights.alpha).toBe(0.50);
      expect(config.ranking_weights.beta).toBe(0.20); // 기본값
      expect(config.ranking_weights.gamma).toBe(0.20); // 기본값
      expect(config.ranking_weights.theta).toBe(0.1); // 기본값
    });

    it('should throw error when weight value is out of range', () => {
      // Given: 범위를 벗어난 가중치 값을 가진 TOML 파일
      const invalidConfig = `[ranking_weights]
alpha = 1.5
beta = 0.20
gamma = 0.20
zeta = 0.15
`;
      writeFileSync(tempConfigPath, invalidConfig, 'utf-8');

      // When/Then: 에러가 발생해야 함
      expect(() => loadRankingWeights(tempConfigPath)).toThrow(/alpha.*최대값.*1/);
    });

    it('should throw error when weight value is negative', () => {
      // Given: 음수 가중치 값을 가진 TOML 파일
      const invalidConfig = `[ranking_weights]
alpha = -0.1
beta = 0.20
gamma = 0.20
zeta = 0.15
`;
      writeFileSync(tempConfigPath, invalidConfig, 'utf-8');

      // When/Then: 에러가 발생해야 함 (음수이므로 최소값 에러)
      expect(() => loadRankingWeights(tempConfigPath)).toThrow(/alpha.*최소값.*0/);
    });

    describe('남은 delta, epsilon 과 옛 키 (#1694, #1245, #1244)', () => {
      const LEGACY_SECTION = `[ranking_weights]
alpha = 0.45
beta = 0.20
gamma = 0.20
`;
      const LEGACY_VALUES: Array<[string, string]> = [
        ['정상 값', '0.10'],
        ['범위 밖 값', '5'],
        ['숫자가 아닌 값', '"x"'],
      ];
      let warnSpy: ReturnType<typeof vi.spyOn>;

      beforeEach(() => {
        warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      });

      afterEach(() => {
        warnSpy.mockRestore();
        delete process.env.MEMENTO_RANKING_WEIGHTS_PATH;
      });

      function writeLegacy(value: string): void {
        writeFileSync(
          tempConfigPath,
          `${LEGACY_SECTION}delta = ${value}\nepsilon = ${value}\nzeta = 0.15\nconsolidation = 0.35

[relation_weights]
max_relations = 5
`,
          'utf-8'
        );
      }

      it.each(LEGACY_VALUES)('경로를 직접 줘도 %s 의 delta, epsilon 으로 로드가 성공하고 알려진 키만 남는다', (_label, value) => {
        writeLegacy(value);

        const config = loadRankingWeights(tempConfigPath);

        expect(Object.keys(config.ranking_weights).sort()).toEqual(['alpha', 'beta', 'gamma', 'theta', 'zeta_fb']);
        expect(config.ranking_weights.alpha).toBe(0.45);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(String(warnSpy.mock.calls[0]?.[0])).toContain('delta, epsilon, zeta, consolidation');
      });

      it.each(LEGACY_VALUES)('MEMENTO_RANKING_WEIGHTS_PATH 경로에서 %s 의 delta, epsilon 으로 기동이 깨지지 않는다', (_label, value) => {
        writeLegacy(value);
        process.env.MEMENTO_RANKING_WEIGHTS_PATH = tempConfigPath;
        resetRankingWeightsCache();

        const config = getRankingWeights();

        expect(config.ranking_weights.alpha).toBe(0.45);
        expect(config.ranking_weights).not.toHaveProperty('delta');
        expect(config.ranking_weights).not.toHaveProperty('epsilon');
      });

      it.each(LEGACY_VALUES)('저장소 기본 경로 config/ranking-weights.toml 에서 %s 의 delta, epsilon 으로 로드가 성공한다', (_label, value) => {
        const root = join(tempDir, `ranking-root-${randomUUID()}`);
        fs.mkdirSync(join(root, 'config'), { recursive: true });
        const defaultPath = join(root, 'config', 'ranking-weights.toml');
        writeLegacy(value);
        fs.renameSync(tempConfigPath, defaultPath);
        const findRootSpy = vi.spyOn(configLoaderUtils, 'findProjectRoot').mockReturnValue(root);
        try {
          const config = loadRankingWeights();
          expect(config.ranking_weights).not.toHaveProperty('delta');
          expect(config.ranking_weights.beta).toBe(0.20);
        } finally {
          findRootSpy.mockRestore();
          fs.rmSync(root, { recursive: true, force: true });
        }
      });

      it('ranking_weights 에 남은 키는 ranking_version 해시에 섞이지 않는다', () => {
        writeFileSync(
          tempConfigPath,
          `${LEGACY_SECTION}delta = 0.10\nepsilon = 0.10\nzeta = 0.15\nconsolidation = 0.35\n`,
          'utf-8'
        );
        const legacyVersion = getRankingVersion(tempConfigPath);
        writeFileSync(tempConfigPath, LEGACY_SECTION, 'utf-8');
        resetRankingWeightsCache();

        expect(getRankingVersion(tempConfigPath)).toBe(legacyVersion);
      });

      it('알려진 키만 있으면 경고하지 않는다', () => {
        writeFileSync(tempConfigPath, LEGACY_SECTION, 'utf-8');

        loadRankingWeights(tempConfigPath);

        expect(warnSpy).not.toHaveBeenCalled();
      });
    });

    it('should throw error when config file is invalid TOML', () => {
      // Given: 잘못된 TOML 형식의 파일
      const invalidToml = `[ranking_weights
alpha = 0.45
`;
      writeFileSync(tempConfigPath, invalidToml, 'utf-8');

      // When/Then: 에러가 발생해야 함
      expect(() => loadRankingWeights(tempConfigPath)).toThrow(/설정 로드 실패/);
    });
  });

  describe('getRankingWeights', () => {
    it('custom ranking config는 내용 기반의 안정적인 식별자를 가진다', () => {
      writeFileSync(tempConfigPath, `[ranking_weights]\nalpha = 0.51\n`, 'utf-8');
      const first = getRankingVersion(tempConfigPath);
      resetRankingWeightsCache();
      const second = getRankingVersion(tempConfigPath);
      expect(first).toMatch(/^ranking-sha256:[a-f0-9]{12}$/);
      expect(second).toBe(first);
      expect(first).not.toBe(getRankingVersion());
    });

    it('includes hybrid vector threshold, prefetch, under-fill, and length decay (#789/#921)', () => {
      const payload = getRankingVersionPayload();
      expect(payload.hybrid_vector_threshold).toBe(0.38);
      expect(payload.vector_prefetch_multiplier).toBe(2);
      expect(payload.vector_underfill_fill).toBe(true);
      expect(payload.vector_length_decay_enabled).toBe(true);
      expect(payload.vector_length_decay_characteristic_length).toBe(40);
      expect(payload.weights.vector_length_decay.enabled).toBe(true);
      expect(payload.weights.vector_length_decay.characteristic_length).toBe(40);
      expect(getRankingVersion()).toMatch(/^ranking-sha256:[a-f0-9]{12}$/);
    });

    it('includes text_lane_score relevance_only in ranking version payload (#1393)', () => {
      const payload = getRankingVersionPayload();
      expect(payload.text_lane_score).toBe('relevance_only');
      const withMode = createHash('sha256')
        .update(JSON.stringify(payload))
        .digest('hex')
        .slice(0, 12);
      const withoutMode = createHash('sha256')
        .update(JSON.stringify({ ...payload, text_lane_score: undefined }))
        .digest('hex')
        .slice(0, 12);
      expect(withMode).not.toBe(withoutMode);
      expect(getRankingVersion()).toBe(`ranking-sha256:${withMode}`);
    });

    it('includes lane_backfill text_and_vector and hash is sensitive to it (#1816)', () => {
      const payload = getRankingVersionPayload();
      expect(payload.lane_backfill).toBe('text_and_vector');
      const withKey = createHash('sha256')
        .update(JSON.stringify(payload))
        .digest('hex')
        .slice(0, 12);
      const withoutKey = createHash('sha256')
        .update(JSON.stringify({ ...payload, lane_backfill: undefined }))
        .digest('hex')
        .slice(0, 12);
      expect(withKey).not.toBe(withoutKey);
      expect(getRankingVersion()).toBe(`ranking-sha256:${withKey}`);
    });

    it('includes fts_query_particles original_or_stripped and hash is sensitive to it (#1821)', () => {
      const payload = getRankingVersionPayload();
      expect(payload.fts_query_particles).toBe('original_or_stripped');
      const withKey = createHash('sha256')
        .update(JSON.stringify(payload))
        .digest('hex')
        .slice(0, 12);
      const withoutKey = createHash('sha256')
        .update(JSON.stringify({ ...payload, fts_query_particles: undefined }))
        .digest('hex')
        .slice(0, 12);
      expect(withKey).not.toBe(withoutKey);
      expect(getRankingVersion()).toBe(`ranking-sha256:${withKey}`);
    });

    it('includes fts_query_scripts all_letters_with_segments and hash is sensitive to it (#2165)', () => {
      const payload = getRankingVersionPayload();
      expect(payload.fts_query_scripts).toBe('all_letters_with_segments');
      const versionOf = (value: unknown) => `ranking-sha256:${createHash('sha256')
        .update(JSON.stringify({ ...payload, fts_query_scripts: value }))
        .digest('hex')
        .slice(0, 12)}`;
      expect(getRankingVersion()).toBe(versionOf('all_letters_with_segments'));
      expect(getRankingVersion()).not.toBe(versionOf(undefined));
    });

    it('includes fts_query_unicode_forms nfc_only so the hash differs from before #2026 and from #2026 (#2028)', () => {
      const payload = getRankingVersionPayload();
      expect(payload.fts_query_unicode_forms).toBe('nfc_only');
      const versionOf = (value: unknown) => `ranking-sha256:${createHash('sha256')
        .update(JSON.stringify({ ...payload, fts_query_unicode_forms: value }))
        .digest('hex')
        .slice(0, 12)}`;
      expect(getRankingVersion()).not.toBe(versionOf(undefined));
      expect(getRankingVersion()).not.toBe(versionOf('nfc_and_nfd'));
    });

    it('defaults importance_signal.scale when section is absent (#1082)', () => {
      const toml = `[ranking_weights]
alpha = 0.45
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 5
`;
      writeFileSync(tempConfigPath, toml, 'utf-8');
      const config = loadRankingWeights(tempConfigPath);
      expect(config.importance_signal.scale).toBe(0.35);
    });

    it('rejects importance_signal.scale outside [0, 1] (#1082)', () => {
      const toml = `[ranking_weights]
alpha = 0.45
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 5

[importance_signal]
scale = 1.5
`;
      writeFileSync(tempConfigPath, toml, 'utf-8');
      expect(() => loadRankingWeights(tempConfigPath)).toThrow(/importance_signal\.scale/);
    });

    it('loads [importance_signal] from TOML (#1082)', () => {
      const toml = `[ranking_weights]
alpha = 0.45
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 5

[importance_signal]
scale = 0.42
`;
      writeFileSync(tempConfigPath, toml, 'utf-8');
      const config = loadRankingWeights(tempConfigPath);
      expect(config.importance_signal.scale).toBe(0.42);
    });

    it('defaults recency_signal.scale when section is absent (#1175)', () => {
      const toml = `[ranking_weights]
alpha = 0.45
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 5
`;
      writeFileSync(tempConfigPath, toml, 'utf-8');
      const config = loadRankingWeights(tempConfigPath);
      expect(config.recency_signal.scale).toBe(0.30);
    });

    it('rejects recency_signal.scale outside [0, 1] (#1175)', () => {
      const toml = `[ranking_weights]
alpha = 0.45
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 5

[recency_signal]
scale = 1.5
`;
      writeFileSync(tempConfigPath, toml, 'utf-8');
      expect(() => loadRankingWeights(tempConfigPath)).toThrow(/recency_signal\.scale/);
    });

    it('loads [recency_signal] from TOML (#1175)', () => {
      const toml = `[ranking_weights]
alpha = 0.45
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 5

[recency_signal]
scale = 0.77
`;
      writeFileSync(tempConfigPath, toml, 'utf-8');
      const config = loadRankingWeights(tempConfigPath);
      expect(config.recency_signal.scale).toBe(0.77);
    });

    it('defaults relevance_signal.scale to the shipped toml value when section is absent (#1180, #1759)', () => {
      const toml = `[ranking_weights]
alpha = 0.45
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 5
`;
      writeFileSync(tempConfigPath, toml, 'utf-8');
      const config = loadRankingWeights(tempConfigPath);
      expect(config.relevance_signal.scale).toBe(1.5);
    });

    it('rejects relevance_signal.scale outside [0, 5] (#1180)', () => {
      const toml = `[ranking_weights]
alpha = 0.45
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 5

[relevance_signal]
scale = 9
`;
      writeFileSync(tempConfigPath, toml, 'utf-8');
      expect(() => loadRankingWeights(tempConfigPath)).toThrow(/relevance_signal\.scale/);
    });

    it('rejects non-numeric relevance_signal.scale (#1180)', () => {
      const toml = `[ranking_weights]
alpha = 0.45
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 5

[relevance_signal]
scale = "abc"
`;
      writeFileSync(tempConfigPath, toml, 'utf-8');
      expect(() => loadRankingWeights(tempConfigPath)).toThrow(/relevance_signal\.scale/);
    });

    it('loads [relevance_signal] from TOML (#1180)', () => {
      const toml = `[ranking_weights]
alpha = 0.45
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 5

[relevance_signal]
scale = 3.5
`;
      writeFileSync(tempConfigPath, toml, 'utf-8');
      const config = loadRankingWeights(tempConfigPath);
      expect(config.relevance_signal.scale).toBe(3.5);
    });

    it('loads shipped config/ranking-weights.toml', () => {
      const shipped = fileURLToPath(new URL('../../../../../config/ranking-weights.toml', import.meta.url));
      expect(existsSync(shipped)).toBe(true);
      const config = loadRankingWeights(shipped);
      expect(config.ranking_weights.alpha).toBe(0.45);
      expect(config.ranking_weights.zeta_fb).toBe(0.05);
    });

    it('loads [vector_length_decay] from TOML (#921)', () => {
      const toml = `[ranking_weights]
alpha = 0.45
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 5

[vector_length_decay]
enabled = false
characteristic_length = 55
saturation_length = 123
`;
      writeFileSync(tempConfigPath, toml, 'utf-8');
      const config = loadRankingWeights(tempConfigPath);
      expect(config.vector_length_decay.enabled).toBe(false);
      expect(config.vector_length_decay.characteristic_length).toBe(55);
      expect(config.vector_length_decay.saturation_length).toBe(123);
    });

    it('loads [vector_window_blend] from TOML and defaults it when absent (#1827)', () => {
      writeFileSync(tempConfigPath, `[ranking_weights]
alpha = 0.45
beta = 0.20
gamma = 0.20

[vector_window_blend]
enabled = false
lambda = 0.3
min_windows = 4
`, 'utf-8');
      expect(loadRankingWeights(tempConfigPath).vector_window_blend).toEqual({ enabled: false, lambda: 0.3, min_windows: 4 });

      writeFileSync(tempConfigPath, `[ranking_weights]
alpha = 0.45
beta = 0.20
gamma = 0.20
`, 'utf-8');
      resetRankingWeightsCache();
      expect(loadRankingWeights(tempConfigPath).vector_window_blend).toEqual({ enabled: true, lambda: 0.15, min_windows: 6 });
    });

    it('should cache loaded config', () => {
      // Given: 유효한 TOML 설정 파일
      const validConfig = `[ranking_weights]
alpha = 0.50
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 10
`;
      writeFileSync(tempConfigPath, validConfig, 'utf-8');

      // When: 첫 번째 호출
      const config1 = getRankingWeights(tempConfigPath);

      // Then: 올바른 값이 반환되어야 함
      expect(config1.ranking_weights.alpha).toBe(0.50);

      // When: 파일을 변경하고 두 번째 호출
      const modifiedConfig = `[ranking_weights]
alpha = 0.60
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 15
`;
      writeFileSync(tempConfigPath, modifiedConfig, 'utf-8');
      const config2 = getRankingWeights(tempConfigPath);

      // Then: 캐시된 값이 반환되어야 함 (변경되지 않음)
      expect(config2.ranking_weights.alpha).toBe(0.50);
    });

    it('should reload config after cache reset', () => {
      // Given: 유효한 TOML 설정 파일
      const validConfig = `[ranking_weights]
alpha = 0.50
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 10
`;
      writeFileSync(tempConfigPath, validConfig, 'utf-8');

      // When: 첫 번째 호출
      const config1 = getRankingWeights(tempConfigPath);
      expect(config1.ranking_weights.alpha).toBe(0.50);

      // When: 캐시 초기화 후 파일 변경
      resetRankingWeightsCache();
      const modifiedConfig = `[ranking_weights]
alpha = 0.60
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 15
`;
      writeFileSync(tempConfigPath, modifiedConfig, 'utf-8');
      const config2 = getRankingWeights(tempConfigPath);

      // Then: 새로운 값이 로드되어야 함
      expect(config2.ranking_weights.alpha).toBe(0.60);
    });

    it('should cache per config path (multi-profile)', () => {
      const pathA = join(tempDir, `profile-a-${randomUUID()}.toml`);
      const pathB = join(tempDir, `profile-b-${randomUUID()}.toml`);
      writeFileSync(
        pathA,
        `[ranking_weights]
alpha = 0.11
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 10
`,
        'utf-8'
      );
      writeFileSync(
        pathB,
        `[ranking_weights]
alpha = 0.46
beta = 0.20
gamma = 0.20
zeta = 0.15

[relation_weights]
max_relations = 10
`,
        'utf-8'
      );

      const a = getRankingWeights(pathA);
      const b = getRankingWeights(pathB);
      expect(a.ranking_weights.alpha).toBe(0.11);
      expect(b.ranking_weights.alpha).toBe(0.46);
    });

    it('워밍업 후 기본 설정 조회와 SearchRanking 핫루프에서 파일시스템 stat이나 경로 탐색을 수행하지 않는다 (#1476)', () => {
      const initial = getRankingWeights();
      const ranking = new SearchRanking();

      const existsSpy = vi.spyOn(fs, 'existsSync');
      const findRootSpy = vi.spyOn(configLoaderUtils, 'findProjectRoot');
      try {
        for (let i = 0; i < 40; i += 1) {
          expect(getRankingWeights()).toBe(initial);
          ranking.calculateRecency(new Date());
          ranking.calculateImportance(0.7, false, 'episodic');
        }
        expect(existsSpy).not.toHaveBeenCalled();
        expect(findRootSpy).not.toHaveBeenCalled();
      } finally {
        existsSpy.mockRestore();
        findRootSpy.mockRestore();
      }
    });
  });
});
