# npx 사용자 문제 해결 가이드

`npx memento-mcp-server@latest`로 서버를 띄울 때는 **매 실행마다 임시 캐시**를 쓰기 때문에, Node 버전·네이티브 모듈·경로 문제가 로컬 클론과 다르게 나타날 수 있습니다. 이 가이드는 그때 흔한 증상과 복구 순서를 정리합니다. 반복 사용이면 글로벌 설치나 소스 클론을 검토하세요.

## 🚨 일반적인 문제들

### 1. SQLite 모듈 오류 (Node.js 버전 문제)

**증상:**
```
Error: Cannot find module 'better-sqlite3'
또는
Error: The module 'better-sqlite3' was compiled against a different Node.js version
```

**원인:** Node.js 버전이 높거나 낮아서 네이티브 모듈이 빌드되지 않음

**해결 방법:**

#### 방법 1: 자동 재빌드 (권장)

npx 실행 시 자동으로 재빌드를 시도합니다. 만약 실패하면:

```bash
# npx 캐시 위치 찾기 (Windows)
# 보통: C:\Users\YOUR_USERNAME\AppData\Local\npm-cache\_npx\

# npx 캐시 위치 찾기 (Linux/macOS)
# 보통: ~/.npm/_npx/

# 캐시 삭제 후 재시도
npx --yes memento-mcp-server@latest
```

#### 방법 2: Node.js 버전 확인 및 변경

```bash
# 현재 버전 확인
node --version

# Node.js 20.x 권장 (LTS)
# nvm 사용 (Linux/macOS)
nvm install 20
nvm use 20

# nvm-windows 사용 (Windows)
# https://github.com/coreybutler/nvm-windows/releases
nvm install 20.18.0
nvm use 20.18.0
```

#### 방법 3: 전역 설치 후 사용

```bash
# 전역 설치
npm install -g memento-mcp-server

# 사용
memento-mcp-server

# 또는 재빌드 후 사용
npm rebuild -g better-sqlite3 sqlite-vec
memento-mcp-server
```

### 2. npx 실행 시 "could not determine executable to run"

**증상:**
```
npm error could not determine executable to run
```

**해결 방법:**
```bash
# 명령어를 명시적으로 지정
npx memento-mcp-server@latest dev
npx memento-mcp-server@latest setup

# 또는 간단하게
npx memento-mcp-server@latest
```

### 3. 개발 도구 누락 오류

**증상:**
```
gyp ERR! stack Error: node-gyp failed
또는
Error: missing required build tools
```

**해결 방법:**

#### Windows
```powershell
# Windows Build Tools 설치
npm install --global windows-build-tools

# 또는 Visual Studio Build Tools 설치
# https://visualstudio.microsoft.com/downloads/
```

#### Linux (Ubuntu/Debian)
```bash
sudo apt-get update
sudo apt-get install -y \
    python3 \
    make \
    g++ \
    sqlite3 \
    libsqlite3-dev \
    build-essential
```

#### macOS
```bash
# Xcode Command Line Tools 설치
xcode-select --install

# 또는 Homebrew로
brew install python3 sqlite3
```

### 4. CI 빌드/npx 실행 시 initializing에서 "Connection closed" / "Client closed"

**증상 (Cursor MCP 로그):**
```
Starting new stdio process with command: npx -y memento-mcp-server@next
Server creation in progress, waiting for completion
[V1] initializing -> error: Client closed
Pending server creation failed: MCP error -32000: Connection closed
```

**근본 원인:**  
서버가 MCP transport를 먼저 연결한 뒤, DB·서비스 초기화(`runHeavyInit`)를 백그라운드에서 수행합니다. 이 초기화가 실패하면(DB 경로·권한, 설정 검증, better-sqlite3 등) 기존에는 `process.exit(1)`로 프로세스가 종료되어, 이미 연결된 클라이언트 입장에서 연결이 끊긴 것처럼 보입니다. 이전 버전은 무거운 초기화를 먼저 했기 때문에 실패 시 connect 전에 종료되어 증상이 다르게 나타났습니다.

**해결 방법:**

1. **초기화 실패 원인 확인**  
   터미널에서 직접 실행해 stderr 메시지를 확인하세요.
   ```bash
   npx -y memento-mcp-server@latest
   ```
   `[ERROR] MCP Server Initialization Failed` 다음에 나오는 `Error:` / `Stack:` 내용을 확인하면, DB_PATH·설정·네이티브 모듈 등 실패 원인을 알 수 있습니다.

2. **서버 동작 변경 (v1.17.0 이후)**  
   초기화 실패 시에도 프로세스는 종료하지 않고, MCP 연결은 유지됩니다. 도구 호출 시 초기화 실패 에러가 반환되므로, 위 1번으로 원인을 해결한 뒤 다시 시도하면 됩니다.

3. **환경 점검**  
   - `DB_PATH`(또는 기본값 `./data/memory.db`)에 대한 쓰기 권한  
   - `validateConfig` 실패 시: 환경 변수·설정 검증 메시지 확인  
   - better-sqlite3: Node 버전·플랫폼 일치 여부 ([일반적인 문제](#1-sqlite-모듈-오류-nodejs-버전-문제) 참고)

### 5. 업그레이드 뒤 `(v48.0): no such column: s.subject` 나 `(v49.0): no such column: subject` 로 기동하지 못함

**증상**: 서버가 뜨지만 도구 호출이 모두 `repair-duplicate-semantic-content (v48.0): no such column: s.subject` 또는 `repair-triple-sentence-memories (v49.0): no such column: subject` 로 실패하고, 다시 시작해도 같습니다. 2.3.13 이하에서 같은 DB 를 쓰는 서버 둘(예: MCP 클라이언트 두 개)이 함께 뜰 때, 늦게 뜬 쪽이 먼저 끝난 쪽의 마이그레이션 기록(`48.0` 이나 `49.0`)을 지운 상태입니다(#1905). 기억은 남아 있고 `integrity_check` 는 정상입니다. 2.3.14 부터는 이 상태가 새로 생기지 않지만, 이미 생긴 DB 는 아래처럼 한 번 고칩니다. backups 폴더의 백업으로 되돌리면 업그레이드 뒤에 저장한 기억을 잃으니 이 절차를 먼저 씁니다.

1. 이 DB 를 쓰는 Memento 서버를 모두 멈춥니다(MCP 클라이언트를 모두 끄고, 도커면 `docker compose stop`).
2. DB 경로를 정합니다. 기본은 `~/.memento/memory.db`, `DB_PATH` 를 설정했으면 그 값입니다.
   ```bash
   DB=~/.memento/memory.db
   ```
3. 상태를 확인합니다. `missing:` 에 `48.0` 이나 `49.0` 이 나오고 `highest:` 가 49 보다 크면 이 문제입니다. 그렇지 않으면 아래를 하지 말고 이슈로 알려 주세요.
   ```bash
   sqlite3 "$DB" "SELECT 'missing: ' || v FROM (SELECT '48.0' AS v UNION ALL SELECT '49.0') WHERE v NOT IN (SELECT version FROM memento_schema_version); SELECT 'highest: ' || MAX(CAST(version AS REAL)) FROM memento_schema_version;"
   ```
   `sqlite3` 가 없으면(Node.js 24 이상 내장 `node:sqlite` 사용):
   ```bash
   node -e "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1],{readOnly:true});const have=new Set(db.prepare('SELECT version FROM memento_schema_version').all().map(r=>r.version));console.log('missing:',['48.0','49.0'].filter(v=>have.has(v)===false).join(' ')||'none','highest:',db.prepare('SELECT MAX(CAST(version AS REAL)) AS v FROM memento_schema_version').get().v)" "$DB"
   ```
4. DB 를 백업합니다.
   ```bash
   for f in "$DB" "$DB-wal" "$DB-shm"; do [ -f "$f" ] && cp "$f" "$f.before-1905"; done
   ```
5. 빠진 기록을 되돌립니다. 이미 있는 기록은 바꾸지 않습니다(`INSERT OR IGNORE`).
   ```bash
   sqlite3 "$DB" "INSERT OR IGNORE INTO memento_schema_version (version, migration_name, applied_by, description) VALUES ('48.0', 'repair-duplicate-semantic-content', 'manual-1905', 'record restored after concurrent start (#1905)'), ('49.0', 'repair-triple-sentence-memories', 'manual-1905', 'record restored after concurrent start (#1905)');"
   ```
   `sqlite3` 가 없으면:
   ```bash
   node -e "const {DatabaseSync}=require('node:sqlite');new DatabaseSync(process.argv[1]).exec(\"INSERT OR IGNORE INTO memento_schema_version (version, migration_name, applied_by, description) VALUES ('48.0', 'repair-duplicate-semantic-content', 'manual-1905', 'record restored after concurrent start (#1905)'), ('49.0', 'repair-triple-sentence-memories', 'manual-1905', 'record restored after concurrent start (#1905)')\");console.log('restored')" "$DB"
   ```
6. 서버를 **하나만** 기동합니다(MCP 클라이언트 하나만 켭니다). 남은 마이그레이션이 이어서 적용됩니다.
7. 확인: 3번 명령을 다시 실행해 `missing:` 이 없고(`node` 는 `missing: none`), 도구 호출(예: `recall`)이 오류 없이 되는지 봅니다. 그다음 다른 클라이언트를 켭니다.

### 6. 기동할 때마다 `mirix-schema-expansion (v2.0): duplicate column name: origin_source` 나 「표는 있지만 마이그레이션 기록이 없습니다」로 실패함

**증상**: 서버가 뜰 때마다 같은 오류로 멈추고, 다시 시작해도 같습니다. 2.3.15 이하에서 처음 DB 를 만들던 서버가 표를 만든 뒤 마이그레이션 기록을 쓰기 전에 끝난 DB 입니다. 빈 폴더에서 MCP 클라이언트 둘이 함께 뜨거나, 첫 기동 중에 프로세스가 강제로 끝났을 때 생깁니다(#1976, #1986).

**2.3.16 부터**: 그 DB 가 비어 있으면 서버가 DB 옆 `backups` 폴더에 `memory-backup-half-initialized-*.db` 를 남긴 뒤 새 DB 로 다시 만듭니다. 할 일은 없습니다.

**「자동으로 고치지 않았습니다」가 나오면**: 표에 행이 있거나 기록이 일부만 있어 서버가 손대지 않은 경우입니다. 이 상태의 DB 는 첫 기동부터 계속 실패했으므로 보통 Memento 로 저장한 기억은 없습니다.

1. 이 DB 를 쓰는 Memento 서버를 모두 끕니다(MCP 클라이언트를 모두 닫습니다).
2. 기억이 필요 없으면 DB 파일과 같은 이름의 `-wal`, `-shm` 파일을 다른 폴더로 옮깁니다. 기본 경로는 `~/.memento/memory.db` 이고, `DB_PATH` 를 정했으면 그 값입니다.
   ```bash
   DB=~/.memento/memory.db
   mkdir -p ~/memento-half-initialized && for f in "$DB" "$DB-wal" "$DB-shm"; do [ -f "$f" ] && mv "$f" ~/memento-half-initialized/; done
   ```
3. 서버를 하나만 기동합니다. 새 DB 로 시작합니다.
4. 기억이 필요하면 파일을 그대로 두고 `memento doctor --report` 로 이슈 초안을 만들어 보고합니다.

### 7. 업그레이드 뒤 `anchor-table (v4.0): anchor table already exists` 로 기동하지 못함

**해당**: 저장소를 받아 1.19.3 ~ 1.22.0 (시험판 포함) 으로 돌리며 만든 DB 입니다. 그 판은 새 DB 에 표를 한 번에 만들고 마이그레이션 기록은 `2.0` 한 줄만 남겨, 그 뒤 판이 004 부터 「이미 있음」으로 멈춥니다(#1881). npm 이나 Docker 로 설치한 그 판의 DB 는 해당하지 않습니다.

**푸는 법**: 저장소를 지금 판으로 받아 `npm run build` 한 뒤, 그 DB 를 쓰는 서버를 모두 끄고 한 번 실행합니다.

```bash
npm run db:record-old-schema-baseline -- <DB 경로>           # 확인만 한다
npm run db:record-old-schema-baseline -- <DB 경로> --apply   # 백업 뒤 기록을 적는다
```

DB 옆 `backups` 폴더에 `memory-backup-old-schema-baseline-*.db` 를 남기고, 그 판의 schema.sql 에 이미 든 마이그레이션(004, 005, 007, 008, 013, 015~018, 020)의 기록만 적습니다. 자료는 바꾸지 않습니다. 그 뒤 서버를 기동하면 나머지 마이그레이션이 평소대로 돕니다.

- 「해당하지 않아 아무것도 쓰지 않았습니다」: 표나 칸이 일부만 있거나 다른 판의 DB 입니다. 파일을 그대로 두고 `memento doctor --report` 로 보고합니다.
- 「다른 프로세스가 이 DB 를 열고 있습니다」: MCP 클라이언트를 모두 닫아 서버를 끈 뒤 다시 실행합니다.
- 되돌리기: 서버를 끄고 위 백업 파일을 DB 자리에 되돌립니다(같은 이름의 `-wal`, `-shm` 파일은 치웁니다).

## 🔍 문제 진단

### 1. Node.js 버전 확인
```bash
node --version  # 20.x 이상 권장
npm --version
```

### 2. npx 캐시 확인
```bash
# 캐시 위치 확인
npm config get cache

# 캐시 삭제 (필요시)
npm cache clean --force
```

### 3. 네이티브 모듈 테스트
```bash
# 임시 디렉토리에서 테스트
cd /tmp  # 또는 임시 디렉토리
npx --yes memento-mcp-server@latest

# 또는 직접 테스트
node -e "require('better-sqlite3')"
```

## ✅ 빠른 해결 체크리스트

1. ✅ Node.js 버전 확인 (20.x 권장)
2. ✅ 개발 도구 설치 확인
3. ✅ npx 캐시 삭제 후 재시도
4. ✅ 전역 설치 시도
5. ✅ 상세 오류 로그 확인

## 💡 npx 사용 팁

### 캐시 사용 안 함 (항상 최신 버전)
```bash
npx --yes memento-mcp-server@latest
```

### 특정 버전 사용
```bash
npx memento-mcp-server@1.6.0
```

### 캐시 삭제 후 실행
```bash
# Windows PowerShell
Remove-Item -Recurse -Force "$env:APPDATA\npm-cache\_npx"

# Linux/macOS
rm -rf ~/.npm/_npx

# 그 후 재시도
npx --yes memento-mcp-server@latest
```

## 🆘 추가 도움

문제가 지속되면:
1. GitHub Issues에 보고
2. 다음 정보 포함:
   - Node.js 버전 (`node --version`)
   - npm 버전 (`npm --version`)
   - OS 정보
   - 전체 오류 로그
   - npx 실행 명령어

## 📋 Node.js 버전별 호환성

| Node.js 버전 | npx 지원 | 권장 |
|-------------|----------|------|
| 18.x | ⚠️ 제한적 | 권장하지 않음 |
| **20.x LTS** | ✅ 완전 지원 | **권장** |
| 22.x | ✅ 지원 | 지원 |
| 23.x+ | ⚠️ 테스트 필요 | 확인 필요 |

