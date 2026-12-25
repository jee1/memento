#!/usr/bin/env node
/**
 * MEMENTO_MEMORY_LINK=record 에서 남은 물음과 답을 짝마다 한 줄로 꺼낸다. 번호와 판정만 담고 기억 본문은 읽지 않는다.
 *
 * Usage:
 *   npm run memory:link-report
 *   npm run memory:link-report -- --out pairs.json
 */

import { chmodSync, writeFileSync } from 'node:fs';
import { mementoConfig, openReadonlyDatabase } from '@memento/core';
import { isMain, parseArgs as parseCliArgs } from './lib/cli.js';

export interface LinkEventRow {
  event_type: string;
  extra_data: string | null;
  created_at: string;
}

export interface LinkPair {
  memory_id: string;
  earlier_id: string;
  similarity: number;
  candidates: number;
  asked_at: string;
  judged_at: string | null;
  link: boolean | null;
}

export interface LinkReport {
  asked: number;
  answered: number;
  linked: number;
  answered_without_question: number;
  skipped_rows: number;
  pairs: LinkPair[];
}

interface LinkEventData {
  memory_id: string;
  earlier_id: string;
  similarity: number;
  candidates: number;
  link: boolean;
}

function parseData(json: string | null): Partial<LinkEventData> | null {
  try {
    const data: unknown = JSON.parse(json ?? '');
    return data && typeof data === 'object' ? (data as Partial<LinkEventData>) : null;
  } catch {
    return null;
  }
}

/** `rows` 는 시간순이다 */
export function summarizeLinkEvents(rows: LinkEventRow[]): LinkReport {
  const asked = new Map<string, LinkPair>();
  const judged = new Map<string, { judged_at: string; link: boolean }>();
  let skipped = 0;

  for (const row of rows) {
    const data = parseData(row.extra_data);
    if (!data?.memory_id || !data.earlier_id) {
      skipped += 1;
      continue;
    }
    const key = JSON.stringify([data.memory_id, data.earlier_id]);
    if (row.event_type === 'memory.link.judged') {
      judged.set(key, { judged_at: row.created_at, link: data.link === true });
    } else if (!asked.has(key)) {
      asked.set(key, {
        memory_id: data.memory_id,
        earlier_id: data.earlier_id,
        similarity: data.similarity!,
        candidates: data.candidates!,
        asked_at: row.created_at,
        judged_at: null,
        link: null,
      });
    }
  }

  const pairs = [...asked].map(([key, pair]) => ({ ...pair, ...judged.get(key) }));
  return {
    asked: pairs.length,
    answered: pairs.filter((pair) => pair.link !== null).length,
    linked: pairs.filter((pair) => pair.link === true).length,
    answered_without_question: [...judged.keys()].filter((key) => !asked.has(key)).length,
    skipped_rows: skipped,
    pairs,
  };
}

function printHelp(): void {
  console.log(`
Memory link question report

Usage:
  npm run memory:link-report
  npm run memory:link-report -- --out pairs.json

Options:
  --out <file>   Write the report to a file (mode 0600)
  --help, -h
`);
}

async function main(): Promise<void> {
  const args = parseCliArgs().args;
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    return;
  }

  let db = null;
  try {
    const outIndex = args.indexOf('--out');
    const out = outIndex >= 0 ? args[outIndex + 1] : undefined;
    if (outIndex >= 0 && !out) throw new Error('--out 에 파일 경로가 필요합니다');

    db = await openReadonlyDatabase(mementoConfig.dbPath);
    const rows = db
      .prepare(
        `SELECT event_type, extra_data, created_at FROM telemetry_events
         WHERE event_type IN ('memory.link.asked', 'memory.link.judged') ORDER BY created_at, rowid`,
      )
      .all() as LinkEventRow[];
    const report = summarizeLinkEvents(rows);
    const json = JSON.stringify({ ok: true, ...report }, null, 2);

    if (!out) {
      console.log(json);
      return;
    }
    writeFileSync(out, json, { mode: 0o600 });
    // mode 는 새로 만드는 파일에만 먹는다
    chmodSync(out, 0o600);
    const { asked, answered, linked } = report;
    console.log(JSON.stringify({ ok: true, out, asked, answered, linked }));
  } catch (error) {
    console.error(JSON.stringify({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }));
    process.exitCode = 1;
  } finally {
    db?.close();
  }
}

if (isMain(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
