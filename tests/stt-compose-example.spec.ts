import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * #1937 단계 4 PR 4: 받아쓰기 사이드카 compose 예시(spec 19.6). docker compose 가 읽은 결과로 본다.
 * 사이드카는 인증이 없어 호스트 포트가 없고 internal 망에만 있어야 한다.
 */
// 바깥 env(.env 보간용 MEMENTO_*)가 결과에 섞이지 않게 최소 env 로 돌린다. 건너뛸지도 같은 env 로 정한다
const composeEnv = { PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_CONFIG: process.env.DOCKER_CONFIG };
const hasCompose = spawnSync('docker', ['compose', 'version'], { env: composeEnv }).status === 0;

function renderConfig(): {
  services: Record<string, { ports?: unknown; networks?: Record<string, { ipv4_address?: string } | null>; mem_limit?: string; environment?: Record<string, string> }>;
  networks: Record<string, { internal?: boolean; ipam?: { config?: { subnet?: string; ip_range?: string }[] } }>;
} {
  const dir = mkdtempSync(join(tmpdir(), 'stt-compose-'));
  try {
    const emptyEnv = join(dir, 'empty.env');
    writeFileSync(emptyEnv, '');
    const result = spawnSync(
      'docker',
      ['compose', '--env-file', emptyEnv, '-f', 'docker-compose.yml', '-f', 'docker-compose.stt.example.yml', 'config', '--format', 'json'],
      { env: composeEnv, encoding: 'utf8' },
    );
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!hasCompose)('docker-compose.stt.example.yml', () => {
  it('사이드카는 호스트 포트 없이 internal 망에만 있고 mem_limit 은 7g 다', () => {
    const config = renderConfig();
    const stt = config.services.stt!;
    expect(stt.ports).toBeUndefined();
    expect(Object.keys(stt.networks ?? {})).toEqual(['stt']);
    expect(config.networks.stt!.internal).toBe(true);
    expect(stt.mem_limit).toBe(String(7 * 1024 ** 3));
  });

  it('Memento 의 받아쓰기 명령은 패키지의 클라이언트로 사이드카 서비스를 부른다', () => {
    const config = renderConfig();
    const memento = config.services['memento-mcp-server']!;
    expect(Object.keys(memento.networks ?? {})).toEqual(expect.arrayContaining(['default', 'stt']));
    const argv = JSON.parse(memento.environment!.MEMENTO_STT_COMMAND!) as string[];
    expect(argv[0]).toBe('/usr/local/bin/node');
    expect(argv[1]).toBe('/app/scripts/stt-http-client.mjs');
    expect(existsSync(join(process.cwd(), 'scripts/stt-http-client.mjs'))).toBe(true);
    // 이름을 쓰면 사이드카가 내려가 있을 때 호스트 DNS 로 조회가 나간다
    expect(new URL(argv[2]!).hostname).toBe(config.services.stt!.networks!.stt!.ipv4_address);
    expect(argv[2]).toMatch(/^http:\/\/10\.237\.37\.2:8000\//);
    expect(argv).toHaveLength(3);
  });

  it('사이드카 고정 IP 는 서브넷 안, 저절로 나눠 주는 ip_range 밖에 있다', () => {
    const config = renderConfig();
    const ip = config.services.stt!.networks!.stt!.ipv4_address!;
    const ipam = config.networks.stt!.ipam!.config![0]!;
    const toInt = (a: string) => a.split('.').reduce((n, part) => n * 256 + Number(part), 0);
    const inCidr = (a: string, cidr: string) => {
      const [base, bits] = cidr.split('/');
      const size = 2 ** (32 - Number(bits));
      return Math.floor(toInt(a) / size) === Math.floor(toInt(base!) / size);
    };
    expect(inCidr(ip, ipam.subnet!)).toBe(true);
    expect(inCidr(ip, ipam.ip_range!)).toBe(false);
  });
});
