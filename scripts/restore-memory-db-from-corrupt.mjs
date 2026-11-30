#!/usr/bin/env node
import { parseArgs as parseCliArgs, openDb } from './lib/cli-runtime.js';
/**
 * Copy readable rows from a corrupt-but-queryable memory.db into a clean schema shell.
 *
 * The shell must already exist and be made by the same memento version as the source
 * (`DB_PATH=<target> npm run db:init` from that version). Before anything is written the script
 * refuses, with a non-zero exit, when (#1886):
 * - (full restore only) the source and the shell do not record the same migration versions. Rows of an older source
 *   would skip the shell's newer data migrations, and copying the source's version records made
 *   the next start rerun migrations on a schema that already had them (048 failed);
 * - the source has a table or column the shell lacks. Those used to be dropped without a word,
 *   which is how production lost `core_memory.version` while keeping its 10.0 record (#1883).
 * With --only-tables only the selected tables' columns are checked, so a table can be merged into a
 * live DB that has migrated further. The shell keeps its own version records. After `memory_embedding` is copied, the vec tables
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
  repopulateVecTable,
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
  console.error(['restore refused, nothing was written:', ...lines.map((line) => `  ${line}`)].join('\n'));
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
      return refuse([`cannot read ${schema}.memento_schema_version: ${error instanceof Error ? error.message : String(error)}`]);
    }
  };
  const problems = [];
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

const results = [];
const tablesToCopy = tableNames(tgt).filter((table) => {
  if (shouldSkipTable(table) || !srcTables.has(table)) return false;
  if (onlyTableSet) return onlyTableSet.has(table);
  return true;
});

for (const table of tablesToCopy) {
  const sourceColumns = columns(tgt, table, 'src');
  const common = columns(tgt, table).filter((col) => hasColumn(sourceColumns, col));
  if (common.length === 0) continue;
  const targetInfo = columnInfo(tgt, table);
  const colList = common.map((col) => `"${col}"`).join(', ');
  const selectList = common.map((col) => selectExpr(col, targetInfo)).join(', ');
  try {
    dropVecTriggers(tgt, table);
    // One transaction per table: a failed INSERT leaves the table's old rows in place (the live DB with --only-tables).
    const info = tgt.transaction(() => {
      tgt.exec(`DELETE FROM "${table}"`);
      return tgt.prepare(`INSERT INTO "${table}" (${colList}) SELECT ${selectList} FROM src."${table}"`).run();
    })();
    results.push({ table, status: 'ok', rows: info.changes });
  } catch (error) {
    results.push({
      table,
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

tgt.exec('DETACH src');

// The vec triggers were dropped for the bulk copy and nothing at startup recreates them (#1886).
// Refill the vec tables from memory_embedding and rebuild the triggers.
if (tablesToCopy.includes('memory_embedding')) {
  try {
    sqliteVec.load(tgt);
    const vecTables = listExistingVecTables(tgt);
    // memory_embedding ids may now point at other vectors (a merge into a live DB), so rebuild each vec table whole.
    for (const table of vecTables) {
      tgt.exec(`DELETE FROM ${table.name}`);
      repopulateVecTable(tgt, table);
    }
    recreateVecTriggers(tgt, vecTables);
    results.push({ table: 'vec(refill, triggers)', status: 'ok', tables: vecTables.map((t) => t.name) });
  } catch (error) {
    results.push({
      table: 'vec(refill, triggers)',
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// Rebuild FTS shadow index from memory_item rows.
if (!onlyTableSet || onlyTableSet.has('memory_item')) {
try {
  tgt.exec('DELETE FROM memory_item_fts');
  tgt.exec(`
    INSERT INTO memory_item_fts(rowid, content, tags, source, reflection_notes)
    SELECT rowid, content, tags, source, normalize_reflection_notes(reflection_notes)
    FROM memory_item
  `);
  results.push({ table: 'memory_item_fts(rebuild)', status: 'ok' });
} catch (error) {
  results.push({
    table: 'memory_item_fts(rebuild)',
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
if (results.some((r) => r.status === 'error') || summary.quick_check !== 'ok') process.exitCode = 1;
