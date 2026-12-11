import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * #1937 단계 4 PR 4: 받아쓰기 사이드카 예시(docs/examples/stt/stt_sidecar.py, spec 19.6).
 * 실제 모델 대신 가짜 받아쓰기 명령(STT_COMMAND)으로 돌린다. 클라이언트(scripts/stt-http-client.mjs)와 끝에서 끝까지도 본다.
 */
const SIDECAR = join(process.cwd(), 'docs/examples/stt/stt_sidecar.py');
const CLIENT = join(process.cwd(), 'scripts/stt-http-client.mjs');
const SECRET_TEXT = '비밀 회의 내용 받아쓴 글';
const hasPython = spawnSync('python3', ['--version']).status === 0;

// 가짜 받아쓰기 명령. FAKE_MODE 로 동작을 고른다. 받은 경로와 pid 를 FAKE_LOG 폴더에 남긴다
const FAKE = String.raw`
import os, sys, time
mode, log, path = os.environ["FAKE_MODE"], os.environ["FAKE_LOG"], sys.argv[-1]
open(os.path.join(log, "path"), "w").write(path)
open(os.path.join(log, "pid"), "w").write(str(os.getpid()))
open(os.path.join(log, "spawns"), "a").write("x")
data = open(path, "rb").read()
if mode == "echo":
    sys.stdout.write("글 %d바이트 %s\n" % (len(data), data.decode("utf-8", "replace")))
elif mode == "fail":
    sys.stderr.write("${SECRET_TEXT}\n"); sys.exit(3)
elif mode == "argv":
    print(" ".join(sys.argv[1:-1]) or "(없음)")
elif mode == "oom":
    os.kill(os.getpid(), 9)
elif mode == "hang":
    time.sleep(60)
elif mode == "exclusive":
    fd = os.open(os.path.join(log, "running"), os.O_CREAT | os.O_EXCL)
    time.sleep(0.5); os.unlink(os.path.join(log, "running")); print("하나씩")
`;

let dir: string;
let log: string;
let sidecar: ChildProcess | null = null;
let sidecarOutput = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stt-sidecar-'));
  log = join(dir, 'log');
  mkdirSync(log);
  writeFileSync(join(dir, 'fake.py'), FAKE);
});

afterEach(() => {
  sidecar?.kill('SIGKILL');
  sidecar = null;
  sidecarOutput = '';
  rmSync(dir, { recursive: true, force: true });
});

async function startSidecar(mode: string, env: Record<string, string> = {}): Promise<number> {
  sidecar = spawn('python3', [SIDECAR], {
    env: {
      ...process.env,
      TMPDIR: dir,
      STT_PORT: '0',
      STT_COMMAND: JSON.stringify(['python3', join(dir, 'fake.py')]),
      FAKE_MODE: mode,
      FAKE_LOG: log,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  sidecar.stderr!.on('data', (c: Buffer) => (sidecarOutput += c.toString()));
  return new Promise((resolve, reject) => {
    sidecar!.stdout!.on('data', (c: Buffer) => {
      sidecarOutput += c.toString();
      const port = /listening on (\d+)/.exec(sidecarOutput);
      if (port) resolve(Number(port[1]));
    });
    sidecar!.on('exit', () => reject(new Error(`sidecar exited: ${sidecarOutput}`)));
  });
}

function post(
  port: number,
  body: Buffer,
  headers: Record<string, string | number> = { 'content-length': body.length },
  path = '/transcribe',
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers }, (res) => {
      let text = '';
      res.on('data', (c: Buffer) => (text += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode!, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// 머리와 짧은 본문을 보내고 소켓을 돌려준다(응답은 읽지 않는다)
function rawPost(port: number, body: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`POST /transcribe HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
      resolve(socket);
    });
    socket.on('error', reject);
  });
}

// 본문 없이 머리만 보낸다. 사이드카는 본문을 읽기 전에 413 을 돌려주므로 본문을 쓰는 클라이언트는 응답 대신 EPIPE 를 보기도 한다
function headOnlyStatus(port: number, contentLength: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`POST /transcribe HTTP/1.1\r\nHost: x\r\nContent-Length: ${contentLength}\r\n\r\n`);
    });
    let head = '';
    socket.on('data', (c: Buffer) => {
      head += c.toString('latin1');
      const status = /^HTTP\/1\.\d (\d{3})/.exec(head);
      if (status) {
        socket.destroy();
        resolve(Number(status[1]));
      }
    });
    socket.on('error', reject);
  });
}

function runClient(port: number, audio: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLIENT, `http://127.0.0.1:${port}/transcribe`, audio], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasPython)('stt_sidecar.py', () => {
  it('클라이언트가 보낸 소리를 받아쓴 글로 돌려주고 받은 소리를 지운다', async () => {
    const port = await startSidecar('echo');
    const audio = join(dir, 'job-1234.wav');
    writeFileSync(audio, '녹음 바이트');
    const run = await runClient(port, audio);
    expect(run).toMatchObject({ code: 0, stdout: `글 ${Buffer.byteLength('녹음 바이트')}바이트 녹음 바이트\n`, stderr: '' });
    const spooled = readFileSync(join(log, 'path'), 'utf8');
    expect(spooled).not.toContain('job-1234');
    expect(existsSync(spooled)).toBe(false);
    expect(readdirSync(join(dir, 'stt-sidecar'))).toEqual([]);
  });

  it('명령이 실패하면 500 이고 자식의 표준 오류와 받아쓴 글이 사이드카 출력에 없다', async () => {
    const port = await startSidecar('fail');
    expect(await post(port, Buffer.from('x'))).toEqual({ status: 500, text: '' });
    expect(sidecarOutput).not.toContain(SECRET_TEXT);
    expect(sidecarOutput).not.toContain('POST');
  });

  it('Content-Length 가 없으면 411, 상한을 넘으면 받지 않고 413 이다', async () => {
    const port = await startSidecar('echo', { STT_MAX_BYTES: '1048576' });
    expect((await post(port, Buffer.from('x'), { 'transfer-encoding': 'chunked' })).status).toBe(411);
    expect(await headOnlyStatus(port, 1024 * 1024 + 1)).toBe(413);
    expect(existsSync(join(log, 'pid'))).toBe(false);
  });

  it('받아쓰는 중 클라이언트가 끊기면 받아쓰는 자식을 끝내고 소리를 지운다', async () => {
    const port = await startSidecar('hang');
    const audio = join(dir, 'a.wav');
    writeFileSync(audio, 'x');
    const client = spawn(process.execPath, [CLIENT, `http://127.0.0.1:${port}/transcribe`, audio], { stdio: 'ignore' });
    await expect.poll(() => existsSync(join(log, 'pid')), { timeout: 10_000 }).toBe(true);
    const pid = Number(readFileSync(join(log, 'pid'), 'utf8'));
    client.kill('SIGTERM');
    await expect.poll(() => processAlive(pid), { timeout: 10_000 }).toBe(false);
    await expect.poll(() => readdirSync(join(dir, 'stt-sidecar')), { timeout: 5_000 }).toEqual([]);
  });

  it('?light=1 이면 명령에 --light 를 붙이고, 없으면 붙이지 않는다', async () => {
    const port = await startSidecar('argv');
    expect(await post(port, Buffer.from('x'))).toEqual({ status: 200, text: '(없음)\n' });
    expect(await post(port, Buffer.from('x'), undefined, '/transcribe?light=1')).toEqual({ status: 200, text: '--light\n' });
    expect((await post(port, Buffer.from('x'), undefined, '/other')).status).toBe(404);
  });

  it('명령이 SIGKILL 로 끝나면(메모리 부족) 507 이고 사이드카 로그에 한 줄을 남긴다', async () => {
    const port = await startSidecar('oom');
    expect(await post(port, Buffer.from('x'))).toEqual({ status: 507, text: '' });
    await expect.poll(() => sidecarOutput, { timeout: 5_000 }).toContain('SIGKILL');
  });

  it('상한 설정은 Memento 와 같은 1~1,024MB 로 자른다', async () => {
    const port = await startSidecar('echo', { STT_MAX_BYTES: '10' });
    expect((await post(port, Buffer.alloc(11))).status).toBe(200);
    expect(await headOnlyStatus(port, 1024 * 1024 + 1)).toBe(413);
  });

  it('정수가 아닌 상한 설정은 경고 뒤 기본값으로 뜬다', async () => {
    const port = await startSidecar('echo', { STT_MAX_BYTES: '200MB' });
    expect((await post(port, Buffer.from('x'))).status).toBe(200);
    await expect.poll(() => sidecarOutput, { timeout: 5_000 }).toContain('[CONFIG WARN] STT_MAX_BYTES');
  });

  it('light=1 밖의 쿼리는 400 이고 명령이 돌지 않는다', async () => {
    const port = await startSidecar('argv');
    expect((await post(port, Buffer.from('x'), undefined, '/transcribe?light=true')).status).toBe(400);
    expect((await post(port, Buffer.from('x'), undefined, '/transcribe?model=x')).status).toBe(400);
    expect(existsSync(join(log, 'pid'))).toBe(false);
  });

  it('받아쓰는 중 SIGTERM 을 받으면 자식을 끝내고 받은 소리를 지운 뒤 끝난다', async () => {
    const port = await startSidecar('hang');
    void post(port, Buffer.from('x')).catch(() => {});
    await expect.poll(() => existsSync(join(log, 'pid')), { timeout: 10_000 }).toBe(true);
    const pid = Number(readFileSync(join(log, 'pid'), 'utf8'));
    const exited = new Promise((r) => sidecar!.once('exit', r));
    sidecar!.kill('SIGTERM');
    await exited;
    await expect.poll(() => processAlive(pid), { timeout: 5_000 }).toBe(false);
    expect(existsSync(join(dir, 'stt-sidecar'))).toBe(false);
  });

  it('틀린 STT_COMMAND 는 기동을 멈춘다', async () => {
    await expect(startSidecar('echo', { STT_COMMAND: '"/usr/bin/python3"' })).rejects.toThrow(/CONFIG ERROR/);
  });

  it('락을 기다리다 끊긴 요청은 본문이 버퍼에 남아 있어도 받아쓰지 않는다', async () => {
    const port = await startSidecar('hang');
    const first = await rawPost(port, 'a');
    await expect.poll(() => existsSync(join(log, 'pid')), { timeout: 10_000 }).toBe(true);
    // 사이드카의 읽기 버퍼(8KB)를 넘기되 커널 수신 버퍼 안에 들게 해, 본문 뒤의 FIN 이 사이드카에 닿게 한다
    const waiting = await rawPost(port, 'b'.repeat(64_000));
    await new Promise((r) => setTimeout(r, 300));
    waiting.destroy();
    await new Promise((r) => setTimeout(r, 1_500));
    first.destroy();
    await new Promise((r) => setTimeout(r, 2_500));
    expect(readFileSync(join(log, 'spawns'), 'utf8')).toBe('x');
  });

  it('동시에 온 요청은 하나씩 받아쓴다', async () => {
    const port = await startSidecar('exclusive');
    const results = await Promise.all([post(port, Buffer.from('a')), post(port, Buffer.from('b'))]);
    expect(results).toEqual([
      { status: 200, text: '하나씩\n' },
      { status: 200, text: '하나씩\n' },
    ]);
  });
});
