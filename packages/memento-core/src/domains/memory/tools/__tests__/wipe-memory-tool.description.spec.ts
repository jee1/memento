/**
 * wipe_memory 가 지운 사진 기억의 그림 설명 흔적 (#1937 spec 7절 표, 21.3, 16절 단계 9 「지우기」).
 * 대기와 진행 각각: 작업 행, 그림 사본, 작업 폴더가 남지 않고 다른 기억의 것은 그대로다. 기능이 꺼진 설치(시험 기본값)에서도 돈다.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applySchema } from '../../../../infrastructure/database/sqlite/apply-schema.js';
import { configureSqliteSession } from '../../../../infrastructure/database/sqlite/init-sqlite-session.js';
import { mementoConfig } from '../../../../shared/config/index.js';
import { createTestMemory } from '../../../../test/helpers/test-database.js';
import type { ToolContext } from '../../../../tools/types.js';
import { claimNextDescriptionJob, descriptionLease, insertDescriptionJob } from '../../attachment/attachment-description-job.js';
import { createWorkDir, describeSpoolRoot, ensureSpoolRoot, hasSpoolFile, spoolPathFor, workDirFor } from '../../attachment/attachment-stt-spool.js';
import { WipeMemoryTool } from '../wipe-memory-tool.js';

describe.skipIf(process.platform === 'win32')('wipe_memory removes image description traces of the wiped memory', () => {
  let dir: string;
  let root: string;
  let db: Database.Database;
  let context: ToolContext;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'wipe-describe-'));
    const dbPath = join(dir, 'memory.db');
    root = describeSpoolRoot(dbPath)!;
    db = new Database(dbPath);
    await configureSqliteSession(db);
    applySchema(db);
    context = { db, services: {} as any, agentId: 'admin-agent' };
    ensureSpoolRoot(root);
  });

  afterEach(() => {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function photo(jobId: string, createdAt: string): string {
    const memoryId = createTestMemory(db, { content: `사진 기억 ${jobId}`, type: 'episodic' });
    insertDescriptionJob(db, { id: jobId, memoryId, createdAt });
    writeFileSync(spoolPathFor(root, jobId, 'jpg'), 'jpeg', { mode: 0o600 });
    return memoryId;
  }

  for (const state of ['queued', 'running'] as const) {
    it(`${state}: 작업 행, 사본, 작업 폴더가 남지 않고 다른 기억의 것은 그대로다`, async () => {
      expect(mementoConfig.attachmentsEnabled).toBe(false);
      const target = photo('target', '2026-12-01T00:00:00.000Z');
      photo('keep', '2026-12-02T00:00:00.000Z');
      if (state === 'running') {
        // 다른 boot 의 주인과 자식 기록: 정리가 그 자식은 이미 없다고 본다
        const mark = JSON.stringify({ bootId: 'other-boot', pidNs: 'other-ns', pid: 999_999, startTime: '1' });
        expect(claimNextDescriptionJob(db, mark, Date.now())?.id).toBe('target');
        descriptionLease.recordChild(db, 'target', mark, mark);
        createWorkDir(root, 'target');
      }

      await new WipeMemoryTool().handle({ id: target, zero_fill: true }, context);

      expect(descriptionLease.read(db, 'target')).toBeNull();
      expect(hasSpoolFile(root, 'target', 'jpg')).toBe(false);
      expect(existsSync(workDirFor(root, 'target'))).toBe(false);
      expect(descriptionLease.read(db, 'keep')?.state).toBe('queued');
      expect(hasSpoolFile(root, 'keep', 'jpg')).toBe(true);
    });
  }
});
