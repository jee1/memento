# npx troubleshooting

Running `npx memento-mcp-server@latest` uses a **fresh cache each time**, so Node version mismatches and native module errors show up differently than with a local clone. This page summarizes common symptoms and recovery order. For repeated use, prefer a global install or a source checkout.

Full step-by-step fixes (Korean): [npx-troubleshooting.md (KO)](../ko/npx-troubleshooting.md).

## Common issues

### SQLite module errors (Node version)

**Symptoms:** `Cannot find module 'better-sqlite3'` or “compiled against a different Node.js version”.

**Cause:** Native modules were built for a different Node major.

**Fix:** Use Node **24+**, then rebuild in the npx cache or switch to a local install. See the Korean guide for cache paths on Windows vs Linux/macOS.

### After an upgrade the server fails with `repair-duplicate-semantic-content (v48.0): no such column: s.subject`

**Symptom:** the server starts, but every tool call fails with the error above, and a restart does not help. With 2.3.13 or older, two servers on the same DB (for example two MCP clients) started together, and the later one deleted the earlier one's migration record `48.0` (#1905). Your memories are still there and `integrity_check` is ok. From 2.3.14 this state is no longer created, but a DB that already has it needs this one-time fix.

1. Stop every Memento server that uses this DB (close all MCP clients; for Docker, `docker compose stop`).
2. Set the DB path. The default is `~/.memento/memory.db`; if you set `DB_PATH`, use that value.
   ```bash
   DB=~/.memento/memory.db
   ```
3. Check the state. This is the problem when `48.0` is 0 and the highest version is above 48. Otherwise do not continue; open an issue instead.
   ```bash
   sqlite3 "$DB" "SELECT COUNT(*) FROM memento_schema_version WHERE version='48.0'; SELECT MAX(CAST(version AS REAL)) FROM memento_schema_version;"
   ```
   Without `sqlite3` (uses `node:sqlite`, built into Node.js 24 and later):
   ```bash
   node -e "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1],{readOnly:true});console.log('48.0:',db.prepare(\"SELECT COUNT(*) AS n FROM memento_schema_version WHERE version='48.0'\").get().n,'highest:',db.prepare('SELECT MAX(CAST(version AS REAL)) AS v FROM memento_schema_version').get().v)" "$DB"
   ```
4. Back up the DB.
   ```bash
   for f in "$DB" "$DB-wal" "$DB-shm"; do [ -f "$f" ] && cp "$f" "$f.before-1905"; done
   ```
5. Restore the missing record.
   ```bash
   sqlite3 "$DB" "INSERT INTO memento_schema_version (version, migration_name, applied_by, description) VALUES ('48.0', 'repair-duplicate-semantic-content', 'manual-1905', 'record restored after concurrent start (#1905)');"
   ```
   Without `sqlite3`:
   ```bash
   node -e "const {DatabaseSync}=require('node:sqlite');new DatabaseSync(process.argv[1]).prepare(\"INSERT INTO memento_schema_version (version, migration_name, applied_by, description) VALUES ('48.0', 'repair-duplicate-semantic-content', 'manual-1905', 'record restored after concurrent start (#1905)')\").run();console.log('48.0 restored')" "$DB"
   ```
6. Start **one** server only (open one MCP client). The remaining migrations then apply.
7. Verify: run the step 3 command again, check that `48.0` is 1 and that a tool call (for example `recall`) works. Then open the other clients.
