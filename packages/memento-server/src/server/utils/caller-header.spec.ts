import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { readCallerHeader } from './caller-header.js';

const req = (value?: string): Request => ({ get: (name: string) => (name.toLowerCase() === 'x-memento-caller' ? value : undefined) }) as Request;

describe('readCallerHeader', () => {
  it('허용 값만 받는다', () => {
    expect(readCallerHeader(req('hook'))).toBe('hook');
    expect(readCallerHeader(req('model'))).toBe('model');
  });

  it('헤더가 없거나 허용 목록 밖이면 undefined', () => {
    expect(readCallerHeader(req())).toBeUndefined();
    expect(readCallerHeader(req('cursor'))).toBeUndefined();
    expect(readCallerHeader(req('hook,model'))).toBeUndefined();
  });
});
