import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('onnxruntime 통계 전송 기본값', () => {
  it('값이 없으면 끄고, 이 모듈은 이미 있는 값을 그대로 둔다', async () => {
    delete process.env.ORT_DISABLE_TELEMETRY;
    await import('./ort-telemetry-off.js?unset');
    expect(process.env.ORT_DISABLE_TELEMETRY).toBe('1');

    process.env.ORT_DISABLE_TELEMETRY = '0';
    await import('./ort-telemetry-off.js?user');
    expect(process.env.ORT_DISABLE_TELEMETRY).toBe('0');
  });

  it('로컬 임베딩 서비스가 onnxruntime 을 싣는 import 보다 먼저 부른다', () => {
    const source = readFileSync(new URL('./local-embedding-service.ts', import.meta.url), 'utf8');
    const off = source.search(/^import '\.\/ort-telemetry-off\.js';$/m);
    expect(off).toBeGreaterThan(-1);
    expect(off).toBeLessThan(source.search(/^import .* from '@huggingface\/transformers';$/m));
  });
});
