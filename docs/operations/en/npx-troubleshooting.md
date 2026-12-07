# npx troubleshooting

Running `npx memento-mcp-server@latest` uses a **fresh cache each time**, so Node version mismatches and native module errors show up differently than with a local clone. This page summarizes common symptoms and recovery order. For repeated use, prefer a global install or a source checkout.

Full step-by-step fixes (Korean): [npx-troubleshooting.md (KO)](../ko/npx-troubleshooting.md).

## Common issues

### SQLite module errors (Node version)

**Symptoms:** `Cannot find module 'better-sqlite3'` or “compiled against a different Node.js version”.

**Cause:** Native modules were built for a different Node major.

**Fix:** Use Node **24+**, then rebuild in the npx cache or switch to a local install. See the Korean guide for cache paths on Windows vs Linux/macOS.

### After an upgrade the server fails with `(v48.0): no such column: s.subject` or `(v49.0): no such column: subject`

**Symptom:** the server starts, but every tool call fails with `repair-duplicate-semantic-content (v48.0): no such column: s.subject` or `repair-triple-sentence-memories (v49.0): no such column: subject`, and a restart does not help. With 2.3.13 or older, two servers on the same DB (for example two MCP clients) started together, and the later one deleted the earlier one's migration record (`48.0` or `49.0`) (#1905). Your memories are still there and `integrity_check` is ok. From 2.3.14 this state is no longer created, but a DB that already has it needs this one-time fix. Restoring a file from the backups folder loses memories saved after the upgrade, so use this procedure first.

1. Stop every Memento server that uses this DB (close all MCP clients; for Docker, `docker compose stop`).
2. Set the DB path. The default is `~/.memento/memory.db`; if you set `DB_PATH`, use that value.
   ```bash
   DB=~/.memento/memory.db
   ```
3. Check the state. This is the problem when `missing:` shows `48.0` or `49.0` and `highest:` is above 49. Otherwise do not continue; open an issue instead.
   ```bash
   sqlite3 "$DB" "SELECT 'missing: ' || v FROM (SELECT '48.0' AS v UNION ALL SELECT '49.0') WHERE v NOT IN (SELECT version FROM memento_schema_version); SELECT 'highest: ' || MAX(CAST(version AS REAL)) FROM memento_schema_version;"
   ```
   Without `sqlite3` (uses `node:sqlite`, built into Node.js 24 and later):
   ```bash
   node -e "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1],{readOnly:true});const have=new Set(db.prepare('SELECT version FROM memento_schema_version').all().map(r=>r.version));console.log('missing:',['48.0','49.0'].filter(v=>have.has(v)===false).join(' ')||'none','highest:',db.prepare('SELECT MAX(CAST(version AS REAL)) AS v FROM memento_schema_version').get().v)" "$DB"
   ```
4. Back up the DB.
   ```bash
   for f in "$DB" "$DB-wal" "$DB-shm"; do [ -f "$f" ] && cp "$f" "$f.before-1905"; done
   ```
5. Restore the missing records. Records that already exist stay unchanged (`INSERT OR IGNORE`).
   ```bash
   sqlite3 "$DB" "INSERT OR IGNORE INTO memento_schema_version (version, migration_name, applied_by, description) VALUES ('48.0', 'repair-duplicate-semantic-content', 'manual-1905', 'record restored after concurrent start (#1905)'), ('49.0', 'repair-triple-sentence-memories', 'manual-1905', 'record restored after concurrent start (#1905)');"
   ```
   Without `sqlite3`:
   ```bash
   node -e "const {DatabaseSync}=require('node:sqlite');new DatabaseSync(process.argv[1]).exec(\"INSERT OR IGNORE INTO memento_schema_version (version, migration_name, applied_by, description) VALUES ('48.0', 'repair-duplicate-semantic-content', 'manual-1905', 'record restored after concurrent start (#1905)'), ('49.0', 'repair-triple-sentence-memories', 'manual-1905', 'record restored after concurrent start (#1905)')\");console.log('restored')" "$DB"
   ```
6. Start **one** server only (open one MCP client). The remaining migrations then apply.
7. Verify: run the step 3 command again, check that nothing is `missing:` (`missing: none` with `node`) and that a tool call (for example `recall`) works. Then open the other clients.

### Every start fails with `mirix-schema-expansion (v2.0): duplicate column name: origin_source` or the message `DB 에 표는 있지만 마이그레이션 기록이 없습니다`

**Symptom:** the server stops with the same error on every start, and a restart does not help. With 2.3.15 or older, the server that first created the DB created the tables and then ended before it wrote the migration records. This happens when two MCP clients start together on an empty folder, or when the first start is killed (#1976, #1986).

**From 2.3.16:** if that DB is empty, the server writes `memory-backup-half-initialized-*.db` to the `backups` folder next to the DB and then creates the DB again as a new one. You do not need to do anything.

**If the error contains `자동으로 고치지 않았습니다` (did not fix automatically):** a table has rows or only some records exist, so the server left the DB alone. A DB in this state failed from its first start, so it usually holds no memories saved through Memento.

1. Stop every Memento server that uses this DB (close all MCP clients).
2. If you do not need its memories, move the DB file and the `-wal` and `-shm` files with the same name to another folder. The default path is `~/.memento/memory.db`; if you set `DB_PATH`, use that value.
   ```bash
   DB=~/.memento/memory.db
   mkdir -p ~/memento-half-initialized && for f in "$DB" "$DB-wal" "$DB-shm"; do [ -f "$f" ] && mv "$f" ~/memento-half-initialized/; done
   ```
3. Start one server only. It starts with a new DB.
4. If you need the memories, keep the files and report the problem with an issue draft from `memento doctor --report`.
