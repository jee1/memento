#!/usr/bin/env node
import { parseArgs as parseCliArgs, openDb } from './lib/cli-runtime.js';
/**
 * Copy readable rows from a corrupt-but-queryable memory.db into a clean schema shell.
 *
 * The shell must already exist and be made by the same memento version as the source
 * (`DB_PATH=<target> npm run db:init` from that version). Before any row is changed the script
 * refuses, with a non-zero exit, when (#1886):
 * - (full restore only) the source and the shell do not record the same migration versions. Rows of an older source
 *   would skip the shell's newer data migrations, and copying the source's version records made
 *   the next start rerun migrations on a schema that already had them (048 failed);
 * - the source has a table or column the shell lacks. Those used to be dropped without a word,
 *   which is how production lost `core_memory.version` while keeping its 10.0 record (#1883).
 * With --only-tables only the selected tables' columns are checked, so a table can be merged into a
 * live DB that has migrated further. `memory_attachment` rows are copied last, only after `memory_item` was copied, and
 * only for memories that were copied: a row without its memory makes the server delete the stored copy (#1937). So
 * --only-tables with `memory_attachment` also needs `memory_item`. The shell keeps its own version records. After `memory_embedding` is copied, the vec tables
 * are refilled and the vec triggers are rebuilt, so vector search works on the next start.
 * Check the result with `npx tsx scripts/compare-db-schema.ts <target>` before swapping it in.
 *
 * Usage (host), with the image of the source's version:
 *   docker run --rm -v "$HOME/.memento/data:/data" -e DB_PATH=/data/memory-restored-final.db \
 *     memento-memento-mcp-server:latest npm run db:init
 *   docker run --rm -v "$HOME/.memento/data:/data" memento-memento-mcp-server:latest \
 *     node /app/scripts/restore-memory-db-from-corrupt.mjs \
 *     --source /data/memory.db.pre-recover-20260615T120932Z.db \
 *     --target /data/memory-restored-final.db
 */
import fs from 'fs';
import path from 'path';
import { normalizeReflectionNotes } from '../packages/memento-core/dist/shared/utils/reflection-notes-normalize.js';
import {
  listExistingVecTables,
  recreateVecTriggers,
} from '../packages/memento-core/dist/infrastructure/database/sqlite/vec-schema.js';
import * as sqliteVec from 'sqlite-vec';

function parseArgs(argv) {
  const out = { source: '', target: '', onlyTables: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--source') out.source = argv[++i] ?? '';
    if (argv[i] === '--target') out.target = argv[++i] ?? '';
    if (argv[i] === '--only-tables') {
      const raw = argv[++i] ?? '';
      out.onlyTables = raw.split(',').map((name) => name.trim()).filter(Boolean);
    }
  }
  if (!out.source || !out.target) {
    throw new Error('Usage: --source <corrupt.db> --target <output.db> [--only-tables table1,table2]');
  }
  return out;
}

function tableNames(db) {
  return db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all()
    .map((row) => row.name);
}

function columnInfo(db, table, schema = 'main') {
  if (schema === 'main') {
    return db.prepare(`PRAGMA table_info("${table}")`).all();
  }
  return db.prepare('SELECT * FROM pragma_table_info(?, ?)').all(table, schema);
}

function columns(db, table, schema = 'main') {
  return columnInfo(db, table, schema).map((row) => row.name);
}

// SQLite column names are case-insensitive.
function hasColumn(names, col) {
  const lower = col.toLowerCase();
  return names.some((name) => name.toLowerCase() === lower);
}

function selectExpr(targetCol, targetInfo) {
  const meta = targetInfo.find((row) => row.name === targetCol);
  const ref = `"${targetCol}"`;
  if (!meta || !meta.notnull) {
    return ref;
  }
  if (meta.dflt_value != null && meta.dflt_value !== '') {
    return `COALESCE(${ref}, ${meta.dflt_value})`;
  }
  if (meta.type.toUpperCase().includes('BOOL')) {
    return `COALESCE(${ref}, 0)`;
  }
  if (meta.type.toUpperCase().includes('INT')) {
    return `COALESCE(${ref}, 0)`;
  }
  if (meta.type.toUpperCase().includes('REAL')) {
    return `COALESCE(${ref}, 0.0)`;
  }
  return `COALESCE(${ref}, '')`;
}

function shouldSkipTable(name) {
  return (
    name.startsWith('memory_item_vec') ||
    name.startsWith('memory_item_fts') ||
    name === 'sqlite_sequence' ||
    // The shell keeps its own records; the preflight requires them to equal the source's.
    name === 'memento_schema_version'
  );
}

function refuse(lines) {
  console.error(['restore refused, no rows were changed:', ...lines.map((line) => `  ${line}`)].join('\n'));
  process.exit(2);
}

function versionsOf(db, schema) {
  const rows = db.prepare(`SELECT version FROM ${schema}.memento_schema_version`).all();
  return new Set(rows.map((row) => String(row.version)));
}

const { source, target, onlyTables } = parseArgs(parseCliArgs().args);
if (!fs.existsSync(source)) {
  throw new Error(`Source not found: ${source}`);
}
if (onlyTables && !fs.existsSync(target)) {
  throw new Error(`Merge target not found: ${target}`);
}

if (!fs.existsSync(target)) {
  throw new Error(
    `Target shell not found: ${target}. Create it with the source's memento version first: DB_PATH=<target> npm run db:init`
  );
}

const onlyTableSet = onlyTables ? new Set(onlyTables) : null;

// The target's -wal holds committed rows (a fresh shell, or the live DB with --only-tables), so it is never deleted.
const tgt = openDb(target, { fileMustExist: true });
tgt.function('normalize_reflection_notes', { deterministic: true }, (value) =>
  normalizeReflectionNotes(value)
);
tgt.pragma('foreign_keys = OFF');
tgt.exec(`ATTACH '${source.replace(/'/g, "''")}' AS src`);

const srcTables = new Set(
  tgt
    .prepare("SELECT name FROM src.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => row.name)
);

// Preflight (#1886): refuse before any DELETE when the shell cannot hold the source as it is.
{
  const shellTables = new Set(tableNames(tgt));
  if (shellTables.size === 0) refuse([`target has no tables; make the shell first: DB_PATH=${target} npm run db:init`]);
  const readVersions = (schema) => {
    try {
      return versionsOf(tgt, schema);
    } catch (error) {
      tgt.close();
      return refuse([
        `cannot read ${schema}.memento_schema_version: ${error instanceof Error ? error.message : String(error)}`,
        ...(schema === 'src'
          ? [
              'the source version cannot be checked. Find the version that last ran on it (image tag, deploy log), make the shell with that version,',
              'then copy chosen tables with --only-tables <t1,t2,...>. That route skips the version check; run compare-db-schema on the result.',
            ]
          : []),
      ]);
    }
  };
  const problems = [];
  if (onlyTableSet) {
    for (const name of [...onlyTableSet].sort()) {
      if (!srcTables.has(name) || !shellTables.has(name)) problems.push(`--only-tables names a table missing in ${srcTables.has(name) ? 'target' : 'source'}: ${name}`);
    }
  }
  if (onlyTableSet?.has('memory_attachment') && !onlyTableSet.has('memory_item')) {
    problems.push('--only-tables names memory_attachment without memory_item; the server deletes the stored copies of memories it cannot find. Name both.');
  }
  // A full restore copies every row into a shell of the source's version. A merge (--only-tables) into a live DB
  // that migrated further is allowed; only the selected tables' columns are checked below.
  const srcVersions = onlyTableSet ? new Set() : readVersions('src');
  const shellVersions = onlyTableSet ? new Set() : readVersions('main');
  const onlySource = [...srcVersions].filter((v) => !shellVersions.has(v)).sort((a, b) => Number(a) - Number(b));
  const onlyShell = [...shellVersions].filter((v) => !srcVersions.has(v)).sort((a, b) => Number(a) - Number(b));
  if (onlySource.length || onlyShell.length) {
    problems.push(
      `migration versions differ (source only: ${onlySource.join(', ') || '-'}; shell only: ${onlyShell.join(', ') || '-'}).`,
      'make the shell with the same memento version as the source, restore, then start the newer version to migrate.'
    );
  }
  for (const table of [...srcTables].sort()) {
    if (shouldSkipTable(table) || (onlyTableSet && !onlyTableSet.has(table))) continue;
    if (!shellTables.has(table)) {
      problems.push(`table only in source: ${table}`);
      continue;
    }
    const shellColumns = columns(tgt, table);
    for (const col of columns(tgt, table, 'src')) {
      if (!hasColumn(shellColumns, col)) problems.push(`column only in source: ${table}.${col}`);
    }
  }
  if (problems.length) {
    tgt.close();
    refuse(problems);
  }
}

/** Source rows left out of the copy. The copy is already committed, so a source that cannot be counted (a broken index) is 'unknown', not a failed copy. */
function skippedRows(db, table, copied) {
  try {
    return db.prepare(`SELECT count(*) AS c FROM src."${table}"`).get().c - copied;
  } catch {
    return 'unknown';
  }
}

function dropVecTriggers(db, table) {
  if (table !== 'memory_embedding') return;
  for (const name of [
    'memory_embedding_vec_insert',
    'memory_embedding_vec_update',
    'memory_embedding_vec_delete',
  ]) {
    db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  }
}

// The insert trigger is the one definition of what memory_item_fts indexes (columns and expressions such as
// normalize_reflection_notes). Refill with the target's own trigger so the two cannot drift apart.
function ftsRefillSql(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'memory_item_fts_insert'").get();
  // Only the plain form is accepted: no WHEN clause, one INSERT ... VALUES statement. Anything else is refused.
  const match = row?.sql.match(
    /\bAFTER\s+INSERT\s+ON\s+memory_item\s+(?:FOR\s+EACH\s+ROW\s+)?BEGIN\s+INSERT\s+INTO\s+memory_item_fts\s*\(([^)]*)\)\s*VALUES\s*\(([^;]*)\)\s*;\s*END\s*$/i,
  );
  if (!match) throw new Error('memory_item_fts_insert trigger is missing or not a single INSERT ... VALUES without WHEN');
  return `INSERT INTO memory_item_fts(${match[1]}) SELECT ${match[2].replace(/\bnew\./gi, '')} FROM memory_item`;
}

const results = [];
const tablesToCopy = tableNames(tgt).filter((table) => {
  if (shouldSkipTable(table) || !srcTables.has(table)) return false;
  if (onlyTableSet) return onlyTableSet.has(table);
  return true;
});
// Attachment rows depend on the outcome of memory_item, so they go last.
if (tablesToCopy.includes('memory_attachment')) tablesToCopy.push(...tablesToCopy.splice(tablesToCopy.indexOf('memory_attachment'), 1));

let droppedAttachments = 0;
for (const table of tablesToCopy) {
  const isAttachment = table === 'memory_attachment';
  // Covers a failed copy and a source without the table.
  if (isAttachment && !results.some((r) => r.table === 'memory_item' && r.status === 'ok')) {
    results.push({ table, status: 'error', error: 'not copied: memory_item was not copied, and rows without their memories make the server delete the stored copies' });
    continue;
  }
  const sourceColumns = columns(tgt, table, 'src');
  const common = columns(tgt, table).filter((col) => hasColumn(sourceColumns, col));
  if (common.length === 0) continue;
  const targetInfo = columnInfo(tgt, table);
  const colList = common.map((col) => `"${col}"`).join(', ');
  const selectList = common.map((col) => selectExpr(col, targetInfo)).join(', ');
  const onlyWithMemory = isAttachment ? ' WHERE memory_id IN (SELECT id FROM main.memory_item)' : '';
  // Replacing memory_item in a live DB leaves attachment rows whose memories are gone, and the server would delete their files.
  // Without the row the file stays, and startup reports it. Dropped even when memory_attachment is copied next: that copy can fail.
  const dropsAttachments = table === 'memory_item' && tableNames(tgt).includes('memory_attachment');
  try {
    dropVecTriggers(tgt, table);
    // One transaction per table: a failed INSERT leaves the table's old rows in place (the live DB with --only-tables).
    const info = tgt.transaction(() => {
      tgt.exec(`DELETE FROM "${table}"`);
      const inserted = tgt.prepare(`INSERT INTO "${table}" (${colList}) SELECT ${selectList} FROM src."${table}"${onlyWithMemory}`).run();
      if (dropsAttachments) droppedAttachments = tgt.prepare('DELETE FROM memory_attachment WHERE memory_id NOT IN (SELECT id FROM memory_item)').run().changes;
      return inserted;
    })();
    const missing = isAttachment ? skippedRows(tgt, table, info.changes) : 0;
    results.push({
      table,
      status: missing === 0 ? 'ok' : 'partial',
      rows: info.changes,
      ...(missing === 0 ? {} : { skipped_missing_memory: missing }),
    });
    if (droppedAttachments && dropsAttachments && !tablesToCopy.includes('memory_attachment')) results.push({ table: 'memory_attachment', status: 'partial', removed_missing_memory: droppedAttachments });
  } catch (error) {
    results.push({
      table,
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
      ...(isAttachment && droppedAttachments ? { removed_missing_memory: droppedAttachments } : {}),
    });
  }
}

tgt.exec('DETACH src');

// The vec triggers were dropped for the bulk copy and nothing at startup recreates them (#1886).
// Refill the vec tables from memory_embedding and rebuild the triggers.
if (tablesToCopy.includes('memory_embedding')) {
  let vecTables = [];
  try {
    sqliteVec.load(tgt);
    vecTables = listExistingVecTables(tgt); // names come from the VEC_TABLES allowlist
  } catch (error) {
    results.push({ table: 'vec(load)', status: 'error', error: error instanceof Error ? error.message : String(error) });
  }
  // memory_embedding ids may now point at other vectors (a merge into a live DB), so rebuild each vec table whole.
  // One transaction per vec table: a failure keeps that table's previous rows instead of leaving it empty.
  // A corrupt source can hold vectors of the wrong length; those rows are skipped and counted.
  for (const table of vecTables) {
    const fits = `${table.filter} AND length(embedding) = ${table.dimension * 4}`;
    try {
      const outcome = tgt.transaction(() => {
        tgt.exec(`DELETE FROM ${table.name}`);
        const inserted = tgt
          .prepare(`INSERT INTO ${table.name}(rowid, embedding) SELECT id, embedding FROM memory_embedding WHERE ${fits}`)
          .run().changes;
        const skipped = tgt
          .prepare(`SELECT count(*) AS c FROM memory_embedding WHERE ${table.filter} AND (length(embedding) = ${table.dimension * 4}) IS NOT TRUE`)
          .get().c;
        return { inserted, skipped };
      })();
      results.push({
        table: `vec ${table.name}`,
        status: outcome.skipped ? 'partial' : 'ok',
        rows: outcome.inserted,
        ...(outcome.skipped ? { skipped_wrong_length: outcome.skipped } : {}),
      });
    } catch (error) {
      results.push({
        table: `vec ${table.name}`,
        status: 'error',
        error: `${error instanceof Error ? error.message : String(error)} (previous rows kept)`,
      });
    }
  }
  // The triggers were dropped for the bulk copy. Recreate them whatever happened above.
  try {
    recreateVecTriggers(tgt, listExistingVecTables(tgt));
    results.push({ table: 'vec(triggers)', status: 'ok' });
  } catch (error) {
    results.push({ table: 'vec(triggers)', status: 'error', error: error instanceof Error ? error.message : String(error) });
  }
}

// Rebuild FTS shadow index from memory_item rows.
if (!onlyTableSet || onlyTableSet.has('memory_item')) {
try {
  // memory_item_fts is external-content and its triggers index normalize_reflection_notes(reflection_notes), not the
  // stored column. `DELETE FROM memory_item_fts` and 'rebuild' read the stored column, so empty it with 'delete-all'.
  const refill = ftsRefillSql(tgt);
  tgt.transaction(() => {
    tgt.exec(`INSERT INTO memory_item_fts(memory_item_fts) VALUES('delete-all')`);
    tgt.exec(refill);
  })();
  results.push({ table: 'memory_item_fts(refill)', status: 'ok' });
} catch (error) {
  results.push({
    table: 'memory_item_fts(refill)',
    status: 'error',
    error: error instanceof Error ? error.message : String(error),
  });
}
}

const summary = {
  memory_item: tgt.prepare('SELECT count(*) AS c FROM memory_item').get().c,
  memory_review_candidate: tgt.prepare('SELECT count(*) AS c FROM memory_review_candidate').get().c,
  memory_embedding: tgt.prepare('SELECT count(*) AS c FROM memory_embedding').get().c,
  quick_check: tgt.pragma('quick_check', { simple: true }),
};

console.log(JSON.stringify({ source, target, results, summary }, null, 2));
tgt.close();
// exit 1: a table failed or was only partly filled (see results), or quick_check is not ok.
if (results.some((r) => r.status !== 'ok') || summary.quick_check !== 'ok') process.exitCode = 1;
