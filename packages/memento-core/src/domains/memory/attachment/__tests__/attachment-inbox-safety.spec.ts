import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import { initAttachmentsAtBoot } from '../attachment-boot.js';
import { AttachmentInboxUnsafeError } from '../attachment-errors.js';
import { assertAttachmentInboxSafe } from '../attachment-path-guard.js';
import { createJobDir, resolveAttachmentTempRoot } from '../attachment-temp.js';
import { createSandbox, type Sandbox } from './test-attachment-fs.js';

let sb: Sandbox;
beforeEach(() => {
  sb = createSandbox();
});
afterEach(() => sb.cleanup());

const diag = () => path.join(sb.base, 'logs', 'diagnostics');

function check(overrides: Parameters<typeof assertAttachmentInboxSafe>[0] = {}) {
  return assertAttachmentInboxSafe({
    enabled: true,
    inboxDir: sb.inbox,
    dbPath: path.join(sb.base, 'data', 'memory.db'),
    diagnosticsLogDir: diag(),
    staticRoot: path.join(sb.base, 'static'),
    ...overrides,
  });
}

describe('assertAttachmentInboxSafe (spec 5.1)', () => {
  it('서로 떨어진 기본 모양은 통과한다', async () => {
    await expect(check()).resolves.toBeUndefined();
  });

  it('기본 설정값과 같은 모양(받는 폴더 <홈>/.memento/inbox, DB <홈>/.memento/memory.db)으로 켜도 기동한다', async () => {
    const dotMemento = path.join(sb.base, '.memento');
    await expect(
      assertAttachmentInboxSafe({
        enabled: true,
        inboxDir: path.join(dotMemento, 'inbox'),
        dbPath: path.join(dotMemento, 'memory.db'),
        diagnosticsLogDir: '/app/logs/diagnostics',
      }),
    ).resolves.toBeUndefined();
  });

  it('받는 폴더가 DB 파일을 품으면 실패한다(DB 가 아직 없어도)', async () => {
    await expect(check({ dbPath: path.join(sb.inbox, 'memory.db') })).rejects.toBeInstanceOf(AttachmentInboxUnsafeError);
    await expect(check({ dbPath: path.join(sb.inbox, 'deep', 'er', 'memory.db') })).rejects.toThrow(/DB 파일/);
  });

  it('받는 폴더가 DB 폴더 안에 드는 것은 괜찮다', async () => {
    const data = path.join(sb.base, 'data');
    mkdirSync(path.join(data, 'inbox'), { recursive: true });
    await expect(check({ inboxDir: path.join(data, 'inbox'), dbPath: path.join(data, 'memory.db') })).resolves.toBeUndefined();
  });

  it('받는 폴더가 진단 로그 폴더, 정적 경로를 품으면 실패한다', async () => {
    await expect(check({ diagnosticsLogDir: path.join(sb.inbox, 'diag') })).rejects.toThrow(/DIAGNOSTICS_LOG_DIR/);
    await expect(check({ staticRoot: path.join(sb.inbox, 'static') })).rejects.toThrow(/MEMENTO_STATIC_ROOT/);
    await expect(check({ staticRoot: sb.inbox })).rejects.toBeInstanceOf(AttachmentInboxUnsafeError);
  });

  it('받는 폴더가 정적 경로 안에 있으면 실패한다', async () => {
    const staticRoot = path.join(sb.base, 'static');
    mkdirSync(path.join(staticRoot, 'inbox'), { recursive: true });
    await expect(check({ inboxDir: path.join(staticRoot, 'inbox'), staticRoot })).rejects.toThrow(/정적 경로/);
  });

  it('링크로 우회한 포함도 realpath 로 잡는다', async () => {
    const elsewhere = path.join(sb.base, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(sb.inbox, path.join(elsewhere, 'link'));
    await expect(check({ dbPath: path.join(elsewhere, 'link', 'memory.db') })).rejects.toBeInstanceOf(AttachmentInboxUnsafeError);
  });

  describe('복사본 보관 폴더 (spec 10.3)', () => {
    const savedStore = { max: mementoConfig.attachmentStoreMaxBytes, dir: mementoConfig.attachmentStoreDir };
    afterEach(() => {
      mementoConfig.attachmentStoreMaxBytes = savedStore.max;
      mementoConfig.attachmentStoreDir = savedStore.dir;
    });

    it('받는 폴더와 같거나, 그 안이거나, 품거나, 링크로 겹치면 실패한다', async () => {
      const alias = path.join(sb.base, 'alias');
      symlinkSync(sb.inbox, alias);
      for (const storeDir of [sb.inbox, path.join(sb.inbox, 'copies'), sb.base, alias]) {
        await expect(check({ storeDir }), storeDir).rejects.toThrow(/MEMENTO_ATTACHMENT_STORE_DIR/);
      }
      await expect(check({ storeDir: path.join(sb.base, 'copies') })).resolves.toBeUndefined();
    });

    it('서버가 비우는 DB 폴더의 tmp, backups, logs, quarantine 안이거나 그것을 품으면 실패한다', async () => {
      const data = path.join(sb.base, 'data');
      for (const storeDir of [path.join(data, 'tmp', 'attachments'), path.join(data, 'tmp', 'stt-spool'), path.join(data, 'backups'), path.join(data, 'logs', 'x'), path.join(data, 'quarantine'), data]) {
        await expect(check({ storeDir }), storeDir).rejects.toThrow(/MEMENTO_ATTACHMENT_STORE_DIR/);
      }
      await expect(check({ storeDir: path.join(data, 'attachments') })).resolves.toBeUndefined();
    });

    it('정적 경로 안이면 실패하고, 받는 폴더와 나란히 DB 폴더 안에 있으면 통과한다', async () => {
      await expect(check({ storeDir: path.join(sb.base, 'static', 'copies') })).rejects.toThrow(/정적 경로/);
      mementoConfig.attachmentStoreMaxBytes = 1;
      await expect(check({ inboxDir: path.join(sb.base, 'data', 'inbox') })).resolves.toBeUndefined();
      await expect(check({ staticRoot: path.join(sb.base, 'data') })).rejects.toThrow(/MEMENTO_ATTACHMENT_STORE_DIR/);
    });

    it('보관을 켰을 때만 설정의 폴더를 본다', async () => {
      mementoConfig.attachmentStoreDir = path.join(sb.inbox, 'copies');
      mementoConfig.attachmentStoreMaxBytes = 0;
      await expect(check()).resolves.toBeUndefined();
      mementoConfig.attachmentStoreMaxBytes = 1;
      await expect(check()).rejects.toBeInstanceOf(AttachmentInboxUnsafeError);
      expect(existsSync(path.join(sb.inbox, 'copies'))).toBe(false);
    });
  });

  it('꺼져 있으면 어긋나도 검사하지 않는다', async () => {
    await expect(check({ enabled: false, dbPath: path.join(sb.inbox, 'memory.db') })).resolves.toBeUndefined();
  });

  it('기동 때 없는 받는 폴더는 허용하고, 폴더가 아니면 실패한다', async () => {
    await expect(check({ inboxDir: path.join(sb.base, 'later', 'inbox') })).resolves.toBeUndefined();
    writeFileSync(path.join(sb.base, 'afile'), 'x');
    await expect(check({ inboxDir: path.join(sb.base, 'afile') })).rejects.toThrow(/폴더가 아닙니다/);
  });

  it(':memory: 와 file: DB 는 건너뛴다', async () => {
    await expect(check({ dbPath: ':memory:' })).resolves.toBeUndefined();
    await expect(check({ dbPath: 'file:test?mode=memory' })).resolves.toBeUndefined();
  });
});

describe('initAttachmentsAtBoot', () => {
  const saved = {
    enabled: mementoConfig.attachmentsEnabled,
    inbox: mementoConfig.attachmentInboxDir,
    db: process.env.DB_PATH,
  };
  afterEach(() => {
    mementoConfig.attachmentsEnabled = saved.enabled;
    mementoConfig.attachmentInboxDir = saved.inbox;
    if (saved.db === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = saved.db;
  });

  function arm(dbPath: string) {
    mementoConfig.attachmentInboxDir = sb.inbox;
    process.env.DB_PATH = dbPath;
  }

  it('꺼져 있으면 검사도 임시 폴더 생성도 하지 않는다', async () => {
    arm(path.join(sb.inbox, 'memory.db'));
    mementoConfig.attachmentsEnabled = false;
    await expect(initAttachmentsAtBoot()).resolves.toBeUndefined();
    expect(existsSync(path.join(sb.inbox, 'tmp'))).toBe(false);
  });

  it('HTTP 와 stdio 서버 기동이 모두 initAttachmentsAtBoot 를 부른다', () => {
    const serverDir = fileURLToPath(new URL('../../../../../../memento-server/src/server/', import.meta.url));
    for (const file of ['http-server.ts', 'index.ts']) {
      expect(readFileSync(path.join(serverDir, file), 'utf8'), file).toMatch(/await initAttachmentsAtBoot\(\{ staticRoot: /);
    }
  });

  it('꺼져 있으면 정적 경로도 계산하지 않는다', async () => {
    mementoConfig.attachmentsEnabled = false;
    let called = false;
    await initAttachmentsAtBoot({ staticRoot: () => { called = true; return undefined; } });
    expect(called).toBe(false);
  });

  it('켜면 받는 폴더를 검사하고 어긋나면 던진다', async () => {
    arm(path.join(sb.inbox, 'memory.db'));
    mementoConfig.attachmentsEnabled = true;
    await expect(initAttachmentsAtBoot()).rejects.toBeInstanceOf(AttachmentInboxUnsafeError);
  });

  it('켜도 임시 폴더를 새로 만들지 않는다', async () => {
    const data = path.join(sb.base, 'data');
    arm(path.join(data, 'memory.db'));
    mementoConfig.attachmentsEnabled = true;
    await expect(initAttachmentsAtBoot()).resolves.toBeUndefined();
    expect(existsSync(path.join(data, 'tmp'))).toBe(false);
  });

  it('켜면 1시간 지난 임시 항목을 지운다', async () => {
    arm(path.join(sb.base, 'data', 'memory.db'));
    mementoConfig.attachmentsEnabled = true;
    const stale = await createJobDir();
    const fresh = await createJobDir();
    const old = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(stale, old, old);
    await initAttachmentsAtBoot();
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('임시 뿌리가 서버 사용자의 폴더인데 넓으면 경고 없이 0700 으로 되돌린다 (#2109)', async () => {
    arm(path.join(sb.base, 'data', 'memory.db'));
    mementoConfig.attachmentsEnabled = true;
    const tempRoot = resolveAttachmentTempRoot();
    mkdirSync(tempRoot, { recursive: true });
    chmodSync(tempRoot, 0o755);
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await expect(initAttachmentsAtBoot()).resolves.toBeUndefined();
    const lines = write.mock.calls.map(([line]) => String(line));
    write.mockRestore();
    expect(lines.some((line) => line.startsWith('[CONFIG WARN]'))).toBe(false);
    expect(statSync(tempRoot).mode & 0o777).toBe(0o700);
  });

  it('임시 뿌리를 쓸 수 없으면(링크) 경고만 남기고 기동은 막지 않는다', async () => {
    arm(path.join(sb.base, 'data', 'memory.db'));
    mementoConfig.attachmentsEnabled = true;
    const tempRoot = resolveAttachmentTempRoot();
    const elsewhere = path.join(sb.base, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true, mode: 0o700 });
    mkdirSync(path.dirname(tempRoot), { recursive: true });
    symlinkSync(elsewhere, tempRoot);
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await expect(initAttachmentsAtBoot()).resolves.toBeUndefined();
    const lines = write.mock.calls.map(([line]) => String(line));
    write.mockRestore();
    expect(lines.some((line) => line.startsWith('[CONFIG WARN]'))).toBe(true);
    expect(lines.join('')).not.toContain(sb.base);
  });
});
