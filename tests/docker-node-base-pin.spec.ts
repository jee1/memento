import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Node 24.24.0 is the pinned security-patched release.
 * A floating `node:24` tag satisfies a stale local cache of an older patch, so
 * the build must name the pinned tag.
 */
const PATCHED = '24.24.0';

function nodeFromImages(path: string): string[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('FROM node:'))
    .map((line) => line.split(/\s+/)[1] ?? '');
}

describe('Docker Node base is the pinned patched release', () => {
  it('builder and production name 24.24.0', () => {
    expect(nodeFromImages('Dockerfile')).toEqual([
      `node:${PATCHED}-alpine`,
      `node:${PATCHED}-slim`,
    ]);
  });

  it('deps and production share the runtime-base stage', () => {
    const dockerfile = readFileSync('Dockerfile', 'utf8');
    expect(dockerfile).toMatch(/^FROM runtime-base AS deps$/m);
    expect(dockerfile).toMatch(/^FROM runtime-base AS production$/m);
  });

  it('log-issue-monitor names 24.24.0-alpine', () => {
    expect(nodeFromImages('docker/log-issue-monitor/Dockerfile')).toEqual([
      `node:${PATCHED}-alpine`,
    ]);
  });
});
