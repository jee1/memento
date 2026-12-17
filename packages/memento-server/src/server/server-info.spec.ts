import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  writeServerInfo,
  readServerInfo,
  deleteServerInfo,
  resolveServerInfoConfigDir,
  callToolViaHttp,
} from './server-info.js';

describe('server-info', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'memento-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('writeServerInfo는 server.json을 생성한다', async () => {
    await writeServerInfo(tmpDir, 51764);
    const info = await readServerInfo(tmpDir);
    expect(info).not.toBeNull();
    expect(info!.port).toBe(51764);
    expect(info!.pid).toBe(process.pid);
    expect(info!.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('readServerInfo는 파일이 없으면 null을 반환한다', async () => {
    const info = await readServerInfo(tmpDir);
    expect(info).toBeNull();
  });

  it('deleteServerInfo는 server.json을 삭제한다', async () => {
    await writeServerInfo(tmpDir, 51764);
    await deleteServerInfo(tmpDir);
    const info = await readServerInfo(tmpDir);
    expect(info).toBeNull();
  });

  it('deleteServerInfo는 파일이 없어도 에러를 던지지 않는다', async () => {
    await expect(deleteServerInfo(tmpDir)).resolves.not.toThrow();
  });

  it('resolveServerInfoConfigDir는 명시적 env를 우선 사용한다', () => {
    expect(
      resolveServerInfoConfigDir({
        env: { MEMENTO_CONFIG_DIR: '/custom/config', DOCKER: 'true' },
        homedirPath: '/home/memento',
      })
    ).toBe('/custom/config');
  });

  it('resolveServerInfoConfigDir는 docker 환경에서 /app/.memento를 기본값으로 사용한다', () => {
    expect(
      resolveServerInfoConfigDir({
        env: { DOCKER: 'true' },
        homedirPath: '/home/memento',
      })
    ).toBe('/app/.memento');
  });

  it('resolveServerInfoConfigDir는 일반 환경에서 홈 디렉터리 하위를 사용한다', () => {
    expect(
      resolveServerInfoConfigDir({
        env: {},
        homedirPath: '/Users/tester',
      })
    ).toBe('/Users/tester/.memento');
  });
});

describe('callToolViaHttp', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('MEMENTO_API_KEY가 ADMIN_API_KEY보다 우선한다 (#1241)', async () => {
    vi.stubEnv('MEMENTO_API_KEY', 'k-memento');
    vi.stubEnv('ADMIN_API_KEY', 'k-admin');
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ result: { id: 'memory-1' } }));
    vi.stubGlobal('fetch', fetchMock);

    await callToolViaHttp(51764, 'remember', { content: 'test', type: 'episodic' });

    expect(fetchMock).toHaveBeenCalledWith('http://localhost:51764/tools/remember', expect.objectContaining({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k-memento' },
    }));
  });

  it('ADMIN_API_KEY를 trim한 Bearer 인증 헤더로 전송한다', async () => {
    vi.stubEnv('ADMIN_API_KEY', '  test-admin-key  ');
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ result: { id: 'memory-1' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(callToolViaHttp(51764, 'remember', { content: 'test', type: 'episodic' }))
      .resolves.toEqual({ id: 'memory-1' });
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:51764/tools/remember', expect.objectContaining({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-admin-key' },
      body: JSON.stringify({ content: 'test', type: 'episodic' }),
    }));
  });

  it.each([undefined, '', '   '])('ADMIN_API_KEY가 %s이면 인증 헤더를 생략한다', async (apiKey) => {
    vi.stubEnv('ADMIN_API_KEY', apiKey);
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ result: [] }));
    vi.stubGlobal('fetch', fetchMock);

    await callToolViaHttp(51764, 'recall', { query: 'test', type: 'episodic' });

    expect(fetchMock).toHaveBeenCalledWith('http://localhost:51764/tools/recall', expect.objectContaining({
      headers: { 'Content-Type': 'application/json' },
    }));
  });

  it.each([
    ['', 'API key 를 보내지 않았습니다'],
    ['wrong-key-value', 'MEMENTO_API_TOKENS 에 없습니다'],
  ])('401 은 키 "%s" 에 맞는 안내를 붙이고 키 값은 싣지 않는다', async (apiKey, hint) => {
    vi.stubEnv('MEMENTO_API_KEY', apiKey);
    vi.stubEnv('ADMIN_API_KEY', '');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      Response.json({ message: 'Unauthorized' }, { status: 401 }),
    ));

    const error = await callToolViaHttp(51764, 'recall', {}).catch((e: Error) => e.message);

    expect(error).toContain(hint);
    expect(error).not.toContain('wrong-key-value');
  });

  it.each([401, 403])('다른 프로그램의 %i(JSON 아님)은 port 를 확인하라고 한다', async (status) => {
    vi.stubEnv('MEMENTO_API_KEY', 'key-value');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>denied</html>', { status })));

    const error = await callToolViaHttp(51764, 'recall', {}).catch((e: Error) => e.message);

    expect(error).toContain('server.json 의 port');
    expect(error).not.toContain('토큰');
  });
});
