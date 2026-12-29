# Docker 배포 절차 (권장)

Memento MCP/HTTP 서버를 Docker로 **재배포·재시작**할 때 따르는 공식 절차입니다.  
`memory.db`는 호스트 `~/.memento/data/`에 마운트되므로, 컨테이너 재기동만으로도 DB 무결성 검사(`quick_check`)가 실행됩니다. 손상된 DB는 서버가 **의도적으로 기동을 거부**합니다.

메인 `Dockerfile` 베이스는 **Node 24.24.0**입니다 (`node:24.24.0-alpine` builder / `node:24.24.0-slim` production). `package.json` `engines.node`·CI와 동일 major입니다. 플로팅 `node:24-*` 태그는 쓰지 않습니다. 배포 전 무결성 점검은 아래 `npm run db:pre-docker-deploy`를 따릅니다.

관련 문서:

- [배포 전 환경변수 점검](env-deployment-checklist.md)
- [Docker 설정 가이드](docker-setup-guide.md)
- [scripts/ 스크립트 인덱스](scripts-index.md)

---

## 언제 이 절차를 따르나

다음 작업 **전·후**에 적용합니다.

- `docker compose build` 후 `up -d` (이미지 재빌드·배포)
- `docker compose up -d`로 컨테이너 재생성
- Dockerfile·서버 코드·정적 대시보드 변경을 운영 인스턴스에 반영할 때

로컬에서 `npm run dev`만 쓰는 경우에는 **Docker와 동시에 같은 `memory.db`를 쓰지 마세요** (writer는 한 프로세스만).

**배포 시점.** main 에 PR 이 머지되면 운영 docker 에 바로 배포합니다. 머지가 몰리면 묶어서 한 번 배포합니다. 명령은 아래 `npm run deploy:docker` 하나입니다. 릴리스는 배포와 따로, 매주 월요일에 운영에서 돈 커밋으로 냅니다([GitHub Release 워크플로우](github-release-workflow.md)).

---

## 사전 조건

| 항목 | 내용 |
|------|------|
| DB 경로 (호스트) | `~/.memento/data/memory.db` |
| DB 경로 (컨테이너) | `/app/data/memory.db` (`DB_PATH`) |
| 백업 출력 | `~/.memento/backups/memory-backup-<timestamp>.db` (`MEMENTO_BACKUP_DIR` 로 변경 가능) |
| 저장소 루트 | `git clone`된 memento 디렉터리에서 명령 실행 |

---

## 표준 배포: `npm run deploy:docker`

```bash
cd /path/to/memento
npm run deploy:docker                  # build 부터
npm run deploy:docker -- --skip-build  # 이미 빌드한 이미지로
npm run deploy:docker -- --skip-preflight  # 서버가 이미 내려가 있을 때
```

아래 손 절차와 같은 일을 정지 구간이 짧아지게 순서를 바꿔 한 번에 돌린다 (#1798, #1802). 정지 구간에는 복사만 남긴다.

1. `.env` 의 `MEMENTO_API_TOKENS` 에서 recall 을 부를 수 있는 `tools:invoke` 나 `tools:read` 토큰을 고른다. agent 에 묶이지 않은 토큰을 먼저 쓴다. `ADMIN_API_KEY` 는 #1241 부터 `/tools` 를 열지 않아 쓰지 않는다. 쓸 토큰이 없으면 서버를 건드리지 않고 끝난다.
2. 떠 있는 서버에 `/tools/recall` 을 한 번 부른다. 토큰, 포트(`MCP_SERVER_PORT`), 게시 주소(`MCP_PUBLISH_HOST`)가 틀리면 여기서 서버를 건드리지 않고 끝난다.
3. `docker compose build` (서버가 떠 있는 동안). 실패하면 서버를 건드리지 않고 끝난다.
4. 서비스 컨테이너가 이 compose 프로젝트에서 돌고 있는지 `docker compose ps` 로 본다. worktree 처럼 프로젝트 이름이 다른 곳에서 돌리면 `stop` 이 운영 서버를 세우지 못하므로 여기서 끝난다. 배포는 메인 체크아웃에서 한다. 이때 도는 컨테이너의 이미지 id 를 적어 둔다. 8단계가 실패하면 되돌리는 명령에 쓴다.
5. 백업 컨테이너를 띄운다(`docker compose run -d`, 새 이미지, `npm run db:backup:docker` 와 같은 uid, gid, 마운트). 이미지가 #1802 이후인지(`backup-memory-db.mjs --skip-integrity-check` 가 있는지) 먼저 본다. `--skip-build` 로 옛 이미지를 쓰면 여기서 끝난다. 그 안에서 원본 DB 에 읽기 전용으로 `integrity_check` 를 돌린다. 서버는 그대로 돈다. 실패하면 서버를 건드리지 않고 끝난다.
6. `docker compose stop` 뒤 백업 컨테이너에서 복사만 한다(`backup-memory-db.mjs --skip-integrity-check`, 오래된 백업 정리도 미룬다). 컨테이너는 5단계에서 만들어 두었으므로 `docker exec` 만 든다. 복사가 실패하면 새 이미지로 바꾸지 않고 `docker compose start` 로 정지했던 컨테이너를 다시 띄우고 `/health` 가 200 이 될 때까지 기다린 뒤 실패로 끝난다. `--skip-preflight` 로 이미 내려가 있던 서버는 다시 띄우지 않는다. 다시 띄우기도 실패하면 서버가 내려가 있다고 알린다.
7. `docker compose up -d --no-build`. 이와 나란히 백업 컨테이너에서 사본에 `integrity_check` 를 돌린다.
8. `/health` 가 200 이 될 때까지 기다린다. 끝내 안 되면 새 컨테이너가 떠 있지만 응답하지 않는다고 알리고, 로그를 보는 명령과 4단계 이미지로 되돌리는 명령(`docker tag <옛 이미지 id> <이미지 이름> && docker compose up -d --no-build memento-mcp-server`)을 찍는다.
9. `/tools/recall` 을 한 번 부른다. 임베딩 모델은 첫 기억 호출 때 올라온다. `/health` 200 만으로는 기억 호출이 된다고 보장하지 못한다. recall 은 5xx, 429, 연결 오류에만 다시 묻고(최대 5회), 그 밖의 4xx 는 바로 실패로 끝난다. `/tools` 는 15분에 100회 rate limit 이다. 확인 recall 은 앵커를 바꾸지 않는다(`auto_set_anchor: false`).
10. 사본 검사 결과를 기다린다. 서비스 컨테이너 안에서 `quick_check` 와 `memory_item` 건수를 읽고 한 줄로 찍는다. 사본 검사가 실패하면 눈에 띄는 경고 블록에 사본 경로와 직전 백업 경로를 찍고 종료 코드 1 로 끝난다. 이때 오래된 백업은 지우지 않는다. 통과하면 오래된 백업을 정리한다(`--cleanup --apply`, 운영자 백업 10개 유지). 검사를 통과하지 못했거나 검사 전에 배포가 실패한 사본은 이름 뒤에 `.unverified` 를 붙여 정리와 직전 백업 선택에서 뺀다. 이 파일은 자동으로 지우지 않는다. `up` 뒤의 모든 실패 메시지에는 4단계 이미지로 되돌리는 명령이 붙는다.

```text
[deploy] downtime=4.1s recall_ready=5.5s (stop=0.5s copy=0.6s start=3.1s first_recall=1.4s) copy_check=ok memory_item=13914 quick_check=ok version=2.3.12
```

운영 실측은 2026-11-20 17:55 에 3.9초([#1802 코멘트](https://github.com/jee1/memento/issues/1802#issuecomment-7034978235)), 19:32 에 4.1초(위 줄, [#1802 코멘트](https://github.com/jee1/memento/issues/1802#issuecomment-7038828366))였다. #1802 이전에는 11.4초였다. 남은 시간의 대부분은 새 서버 기동 `start` 다. 같은 기계에서 시험이나 변이 검사가 돌면 `start` 가 길어진다(16:53 배포 13.3초, 같은 코멘트 스레드).

- `downtime`: 정지 명령부터 `/health` 200 까지.
- `recall_ready`: 정지 명령부터 첫 recall 성공까지. 에이전트가 실제로 기억을 못 쓰는 시간이다.
- 괄호 안은 단계별 시간이다. `stop` 은 실행 중인 배치 작업을 최대 5초 기다린 뒤 DB 를 닫는다(#1941). 그보다 훨씬 걸리면 서비스 정지가 15초 상한에 걸린 것이니 로그의 「서비스 정지 가」 줄을 본다.
- `copy_check`: 사본 `integrity_check` 결과. `ok` 가 아니면 배포는 실패로 끝난다.

**이 순서의 비용.** 원본 검사(5단계)와 정지(6단계) 사이 몇 초 동안 생긴 손상은 새 서버 기동 전에 못 잡는다. 사본 검사(7단계)가 그 손상을 잡지만, 그때 새 서버는 이미 그 DB 로 떠 있다. 정지 뒤에 검사하면 이 틈이 없는 대신 매 배포 정지 구간이 약 3초 길어진다. 사본 검사가 실패하면 서버를 다시 세우고 직전 백업으로 되돌릴지 판단한다(아래 「복원」).

백업 컨테이너는 배포가 끝나면 지운다. 스크립트가 강제로 죽어도 `sleep 3600` 이 끝나면 `--rm` 으로 사라진다.

시험은 `COMPOSE_PROJECT_NAME`, `COMPOSE_FILE`, `MCP_SERVER_PORT`, `MEMENTO_BACKUP_DIR`, `HOME`(바인드 마운트 `$HOME/.memento/data`) 을 바꿔 별도 compose 프로젝트로 한다. 운영 컨테이너에는 영향이 없다.

## 손 절차

`npm run deploy:docker` 를 쓸 수 없을 때 손으로 한다. 손 절차는 검사도 정지 구간 안에서 한다. 정지가 약 3초 길어지는 대신 정지 전 검사와 정지 사이의 틈이 없다. 이미지 빌드는 정지 전에 끝낸다. 정지 뒤에 빌드하면 빌드 시간만큼 더 끊긴다.

```bash
docker compose build memento-mcp-server
```

### 1. 서버 중지

DB에 대한 **유일한 writer**를 제거합니다. 이 단계를 건너뛰면 백업이 실패합니다 — SQLite online backup 은 복사 도중 원본이 수정되면 처음부터 다시 복사하므로, writer 가 살아 있으면 재시작이 끝나지 않습니다 (#1041).

재시작이 임계치를 넘으면 백업은 `backup-source-busy` 로 즉시 중단됩니다. 실측: writer 가 있으면 30초에 14,768회 재시작하고 전체의 3%도 복사하지 못합니다. writer 가 없으면 276MB 기준 **0.3초**에 끝납니다.

```bash
cd /path/to/memento
docker compose stop memento-mcp-server
```

### 2. 배포 전 DB 검사 및 백업

```bash
npm run db:pre-docker-deploy
```

이 명령은 다음을 수행합니다.

1. `npm run db:backup` — SQLite **online backup API**로 일관된 스냅샷 생성 (`copy` / `copyFileSync` 사용 안 함)
2. `~/.memento/data` 가 컨테이너 소유(uid 1001)라 호스트가 DB 디렉터리와 `-shm` 에 쓸 수 없으면 호스트 백업을 시도하지 않고 바로 컨테이너 안에서 백업한다 (#1001, #1798). 운영에서는 매번 이 경로다. 전에는 실패하는 호스트 시도가 정지 구간에 1.1~1.6초를 더했다. 그 밖의 이유로 호스트 백업이 `source-dir-unwritable` 로 실패해도 컨테이너 안에서 다시 한다. 독립 실행 등가물: `npm run db:backup:docker`
3. 백업 파일에 대해 `PRAGMA integrity_check` 실행 (256MB 기준 중앙값 3.21초, 2026-11-20 측정). `npm run deploy:docker` 는 이 검사를 정지 구간 밖으로 옮긴다(위 표준 배포 5, 7단계).
4. 실패 시 **종료 코드 1** (배포 중단)

성공 시 JSON 예시:

```json
{
  "ok": true,
  "dbPath": "/home/<user>/.memento/data/memory.db",
  "backupPath": "/home/<user>/.memento/backups/memory-backup-....db",
  "integrity_check": "ok",
  "memory_item": 26474
}
```

> **주의:** 컨테이너가 DB를 잡고 있는 상태에서 백업하면 0바이트 파일이 생길 수 있습니다. 반드시 **1단계 중지 후** 실행하세요.

백업 backlog를 정리해야 하면 먼저 preview를 확인합니다. Preview는 기본값이라 삭제하지 않습니다.

```bash
npm run db:backup:cleanup
npm run db:backup:cleanup -- --apply
```

`-- --apply` 전에는 MCP 서버, restore 명령, 다른 backup/cleanup 프로세스를 모두 중지해야 합니다. Cleanup은 동일 선택자를 preview와 apply에 사용합니다. 무엇이 선택되는지는 아래 [백업 보존 정책](#백업-보존-정책) 절을 보십시오 — operator가 만든 백업도 상한을 넘으면 지워집니다.

### 3. (선택) 코드 품질 게이트

```bash
npm run lint && npm run type-check && npm test
```

### 4. 기동

```bash
docker compose up -d --no-build memento-mcp-server
```

`docker-compose.base.yml`에는 `stop_grace_period: 30s`가 설정되어 있어, 정상 `stop` 시 WAL flush 시간을 확보합니다. 컨테이너 기동 시 `scripts/start-container.sh`가 `PRAGMA wal_checkpoint(PASSIVE)`를 시도합니다.

### 5. 배포 후 확인

```bash
docker compose ps memento-mcp-server
docker compose logs --tail=50 memento-mcp-server
curl -sf http://localhost:9001/health
sqlite3 ~/.memento/data/memory.db "PRAGMA quick_check; SELECT count(*) FROM memory_item;"
```

`health` 응답에 `"database":"connected"`가 포함되고, `quick_check`가 `ok`이면 정상입니다.

FTS 색인 점검에 `INSERT INTO memory_item_fts(memory_item_fts, rank) VALUES('integrity-check', 1)` 은 쓰지 않습니다. 트리거가 `reflection_notes` 를 `normalize_reflection_notes()` 로 바꾼 글을 색인하는데, 이 검사는 `memory_item` 의 원래 JSON 과 비교하므로 노트가 있는 기억이 하나라도 있으면 늘 `database disk image is malformed` 로 실패합니다. 대신 rank 없는 검사로 색인 구조를 봅니다: `sqlite3 ~/.memento/data/memory.db "INSERT INTO memory_item_fts(memory_item_fts) VALUES('integrity-check');"`(호스트 CLI 3.45, 서버의 better-sqlite3 3.53 에서 확인). 같은 이유로 `'rebuild'` 와 `DELETE FROM memory_item_fts` 도 쓰지 않습니다. 색인을 다시 채울 때는 `'delete-all'` 뒤 정규화 값으로 다시 넣습니다. `normalize_reflection_notes` 함수가 등록된 연결이 필요해 `sqlite3` CLI 로는 못 하고, `scripts/restore-memory-db-from-corrupt.mjs` 의 마지막 단계와 같은 방식으로 합니다.

---

## 한 줄 요약 (체크리스트)

```bash
npm run deploy:docker
```

손으로 할 때:

```bash
docker compose build memento-mcp-server
docker compose stop memento-mcp-server
npm run db:pre-docker-deploy
docker compose up -d --no-build memento-mcp-server
curl -sf http://localhost:9001/health
```

---

## npm 스크립트 참고

| 명령 | 용도 |
|------|------|
| `npm run deploy:docker` | build, 원본 `integrity_check`, 정지, 복사, 기동과 사본 `integrity_check`, 첫 recall 확인을 한 번에; 끊긴 시간을 한 줄로 출력 |
| `npm run db:backup` | online backup만 수행 (서버 중지 후 권장) |
| `npm run db:backup:docker` | 컨테이너 안에서 online backup; 출력은 호스트 소유 `~/.memento/backups` (#1001) |
| `npm run db:backup:cleanup` | 기존 backup directory 정리 preview; 삭제 없음 |
| `npm run db:backup:cleanup -- --apply` | preview와 같은 선택자를 실제 삭제에 적용; MCP/restore/cleanup 중지 후 실행 |
| `npm run db:pre-docker-deploy` | 백업 + `integrity_check`; 실패 시 배포 중단 |
| `npm run db:pre-docker-deploy -- --force` | 검사 실패해도 계속 (**위험**, 손상 DB 확인 후에만) |
| `npm run db:restore-from-corrupt` | 손상 DB에서 테이블별 복구 (아래 복구 절 참고) |

### 백업 디렉터리

백업은 `~/.memento/backups` 에 생성됩니다. `MEMENTO_BACKUP_DIR` 로 바꿀 수 있습니다
(`~` 는 `DB_PATH` 와 같은 규칙으로 확장됩니다).

DB 옆(`~/.memento/data/backups`)이 아닌 이유: `~/.memento/data` 는 컨테이너에
바인드 마운트돼 컨테이너 사용자(uid 1001)가 소유하고, 보통 그룹 쓰기 권한이 없습니다
(`stat -c '%a %u' ~/.memento/data` 로 확인합니다). 그러면 호스트 사용자(uid 1000)는 그 안에
백업을 만들 수 없습니다 (#963).
`start-container.sh` 는 데이터 폴더 안의 권한과 주인을 바꾸지 않습니다(서버 사용자 것인 DB, `-wal`, `-shm` 에 빠진 주인 쓰기 비트만 되돌립니다). 첨부 변환과 받아쓰기 폴더는
서버 사용자만 여는 0700 이어야 하기 때문입니다 (#2109).

서버를 띄우는 사용자를 바꾸면(예: `user: root` 로 띄우다 기본 uid 1001 로) 앞 사용자가 만든 DB, `-wal`, `-shm`,
임시 폴더가 남습니다. DB 를 쓸 수 없으면 서버가 `readonly database` 로 뜨지 않고, 남의 임시 폴더에서는 첨부가
실패합니다. 기동 로그에 「주인이 다른 파일이 데이터 폴더에 있습니다」 경고가 나오면 서버를 멈춘 뒤 데이터 폴더 전체의 주인을
새 사용자로 한 번 맞춥니다. 이름 볼륨과 바인드 마운트 모두 같은 명령입니다 (#2111).

```bash
docker compose stop memento-mcp-server
docker compose run --rm --no-deps --user 0 --entrypoint chown memento-mcp-server -R 1001:1001 /app/data
docker compose up -d memento-mcp-server
```

root 로 계속 띄울 설치라면 `1001:1001` 대신 `0:0` 입니다.

**root 로 띄워 쓰던 설치를 올릴 때**: 사용자를 바꾸지 않았어도 위 절차를 `0:0` 으로 한 번 실행해야 첨부가 됩니다.
예전 `start-container.sh` 가 기동마다 데이터 폴더의 주인을 uid 1001 로 바꿔 놓았기 때문입니다 (#2109).

WAL 모드에서는 SQLite 가 원본 DB 디렉터리에 `-shm` 사이드카를 만들어야 합니다.
출력 백업 디렉터리가 아니라 **원본 디렉터리** 쓰기가 막히면 `source-dir-unwritable` 로
실패합니다. `npm run db:backup:docker` 는 컨테이너 uid 1001 로 원본에 쓰고, 호스트 사용자
gid 로 `~/.memento/backups` 에 출력합니다. 서버를 중지해도 이 오류는 해결되지 않습니다.

컨테이너가 마이그레이션 중 자동 생성하는 백업은 여전히
`~/.memento/data/backups` 에 쌓이며 컨테이너 소유입니다. 호스트의
`npm run db:backup:cleanup` 은 그쪽을 정리하지 않습니다.

서버가 만드는 백업은 마이그레이션 전용이고, 정기 백업은 호스트가 맡는다
(`GET /admin/ops/summary` `zones.system_ok` 의 `migration_backup` 이 가리키는 것도
이 마이그레이션 백업뿐이다).

환경 변수 `DB_PATH`로 대상 DB를 바꿀 수 있습니다 (기본: `~/.memento/data/memory.db`). `~` 로 시작하는 경로는 홈 디렉터리로 확장됩니다(#962). 그래도 프로덕션에서는 절대 경로를 권장합니다 — 컨테이너·`sudo` 처럼 `HOME` 이 달라지는 환경에서는 `~` 가 다른 홈을 가리킵니다.

`db:pre-docker-deploy` 는 검사 대상 경로와 `memory_item` 행 수를 `[pre-docker-deploy] target=... memory_item=...` 한 줄로 먼저 출력합니다. **행 수가 예상과 다르면 배포를 중단하십시오.**

```bash
DB_PATH=/custom/path/memory.db npm run db:backup
```
`db:backup` 무인자 실행의 성공 JSON 필드는 기존 계약을 유지합니다. Operator가 복구에 써야 하는 성공 출력에는 경로가 포함될 수 있지만, 오류와 cleanup report는 안전한 basename 중심으로 보고하고 DB 절대 경로나 backup directory 경로를 노출하지 않습니다.

---

## 롤백

배포 후 문제가 있으면 **가장 최근 성공 백업**으로 되돌립니다.

```bash
docker compose stop memento-mcp-server

BACKUP=~/.memento/backups/memory-backup-<timestamp>.db   # pre-docker-deploy 출력 경로

# ~/.memento/data 는 컨테이너 사용자(uid 1001) 소유라 sudo 가 필요하고,
# 복사본의 소유권을 1001 로 맞춰 줘야 컨테이너가 쓸 수 있다 (#963).
sudo cp ~/.memento/data/memory.db \
        ~/.memento/data/memory.db.before-rollback-$(date -u +%Y%m%dT%H%M%SZ).db
sudo cp "$BACKUP" ~/.memento/data/memory.db
sudo chown 1001:1001 ~/.memento/data/memory.db
sudo rm -f ~/.memento/data/memory.db-wal ~/.memento/data/memory.db-shm

sqlite3 ~/.memento/data/memory.db "PRAGMA quick_check;"

docker compose up -d memento-mcp-server
```

> `sudo chown 1001:1001` 을 빠뜨리면 컨테이너가 `attempt to write a readonly database` 로 크래시 루프에 빠집니다.

이전 Docker 이미지로 되돌리려면 해당 태그/이미지 ID로 `docker compose up` 전에 이미지를 지정합니다.

---

## DB 손상 시 복구 (배포 실패·crash loop)

### 증상

- 컨테이너가 `database disk image is malformed` 등으로 **재시작 반복**
- `npm run db:pre-docker-deploy`에서 `quick_check` 실패

### 하지 말 것

| 방법 | 이유 |
|------|------|
| `sqlite3 .recover` 결과를 곧바로 `memory.db`로 교체 | 대부분 행이 누락될 수 있음 (실제 사례: 2만+건 → 10건) |
| 실행 중 DB를 `cp` / `copyFileSync`로 복사 | WAL 미반영·불완전 복사 위험 |
| 손상 파일을 그대로 production에 사용 | `quick_check` 실패; 추가 손상 가능 |

### 권장 복구

1. 손상본을 **이름 변경으로 보존** (`memory.db.pre-recover-<timestamp>.db`)
2. 손상본과 **같은 memento 버전**으로 빈 셸 DB 를 만든다. 셸 스키마에 원본의 컬럼이 없으면(셸을 만든 schema.sql 이 마이그레이션에 뒤처졌거나 셸이 옛 버전) 그 컬럼이 사라지고 기록만 남는다(#1883). 스크립트는 원본과 셸의 마이그레이션 버전이 다르거나 원본에만 있는 표, 컬럼이 있으면 행을 바꾸지 않고 exit 2 로 멈춘다(#1886). 다른 연결 없이 `-wal` 이 남은 원본이나 대상은 스크립트가 닫을 때 checkpoint 되어 파일 바이트가 바뀌기도 한다(내용은 같다). 원본의 버전 표를 못 읽으면 마지막으로 돈 버전(이미지 태그, 배포 기록)을 찾아 그 버전으로 셸을 만들고 `--only-tables` 로 표를 골라 옮긴다. 이 길은 버전 검사를 건너뛰니 결과를 `compare-db-schema.ts` 로 대조한다.
3. `scripts/restore-memory-db-from-corrupt.mjs`로 셸에 **테이블별 복사**. vec 표와 vec 트리거도 다시 맞춘다.
4. 교체 전에 `npx tsx scripts/compare-db-schema.ts <복구본>` 으로 새 DB 와 스키마를 대조한다(차이 0, 또는 [허용 차이](../../../tests/upgrade-from-releases.spec.ts)만).

```bash
docker compose stop memento-mcp-server

# 같은 경로에 남은 memory-restored.db-wal, -shm 이 있으면 먼저 치운다(새 셸에 옛 WAL 이 덮인다)
DB_PATH=~/.memento/data/memory-restored.db npm run db:init   # 손상본과 같은 버전의 코드에서

node scripts/restore-memory-db-from-corrupt.mjs \
  --source ~/.memento/data/memory.db.pre-recover-<timestamp>.db \
  --target ~/.memento/data/memory-restored.db

sqlite3 ~/.memento/data/memory-restored.db "PRAGMA quick_check;"
npx tsx scripts/compare-db-schema.ts ~/.memento/data/memory-restored.db

# 확인 후 교체
cp ~/.memento/data/memory.db ~/.memento/data/memory.db.before-restore-$(date -u +%Y%m%dT%H%M%SZ).db
mv ~/.memento/data/memory-restored.db ~/.memento/data/memory.db

docker compose up -d memento-mcp-server
```

특정 테이블만 다시 합칠 때 (`memory_embedding` 등). 고른 표는 원본 행으로 통째로 바뀐다. vec 표를 다시 채우는 동안 vec 트리거가 없으니 서버를 먼저 멈춘다:

```bash
docker compose stop memento-mcp-server

node scripts/restore-memory-db-from-corrupt.mjs \
  --source ~/.memento/data/memory.db.pre-recover-<timestamp>.db \
  --target ~/.memento/data/memory.db \
  --only-tables memory_embedding

docker compose up -d memento-mcp-server
```

`memory_embedding` 을 복사할 때 스크립트는 vec 트리거를 지우고 복사한 뒤, vec 표를 `memory_embedding` 으로 다시 채우고 트리거를 다시 만든다. vec 표마다 한 트랜잭션이라 실패한 표는 이전 행을 지키고, 길이가 맞지 않는 벡터 행은 건너뛰어 `skipped_wrong_length` 로 센다(그 표는 `partial`, exit 1). 트리거는 늘 다시 만든다. 서버 기동은 vec 트리거를 다시 만들지 않으니 출력의 `vec(triggers)` 가 `ok` 인지 본다. 스크립트는 셸의 `-wal` 을 지우지 않는다(셸이나 운영 DB 의 커밋된 행이 들어 있다). `--only-tables` 합치기는 고른 표의 컬럼만 대조하므로, 더 올라간 운영 DB 에도 합칠 수 있다. `memory_attachment` 는 `memory_item` 과 함께 적는다(혼자 적으면 exit 2, 까닭은 [attachment-store.md](attachment-store.md#끄기와-되돌리기)).

손상본은 `~/.memento/data/quarantine/`에도 복사될 수 있습니다. crash loop 시 **15분 내 동일 크기 파일은 한 번만** quarantine에 저장됩니다.

---

## 재발 방지 요약

1. **배포는** `npm run deploy:docker` (정지 전 원본 검사, 정지 뒤 복사, 기동과 나란히 사본 검사를 한다)
2. **Docker와 로컬 dev 동시 접근 금지** — 같은 `memory.db`에 writer 2개 금지
3. **정상 종료** — `docker compose stop` (kill -9 지양); `stop_grace_period: 30s` 활용
4. **백업 보관** — `~/.memento/backups/`에 타임스탬프 백업 유지; 오래된 quarantine 중복본은 정리 검토
5. **배포 전 환경변수** — [env-deployment-checklist.md](env-deployment-checklist.md)

이번 backup-retention 수정에서 재현된 원인은 세 가지입니다.

- Migration backup이 WAL snapshot이 아니라 live main file을 복사해 partial completed `.db`를 남길 수 있었습니다.
- Operator backup script가 validation 전에 sidecar를 먼저 정리해, 이후 검증 실패 시 sidecar residue가 공유 cleanup 경로를 지나지 못했습니다.
- 넓은 `mtime` 기반 cleanup helper는 production caller가 없어 반복 migration backup 누적을 줄이지 못했고, 직접 호출해도 operator backup까지 선택할 수 있었습니다.

---

## 백업 보존 정책

백업 디렉터리는 두 가지 이름 규칙으로 나뉘고, 각각 다른 상한이 걸린다.

| 이름 | 만드는 주체 | 상한 |
|---|---|---|
| `memory-backup-<버전>-<타임스탬프>.db` | 마이그레이션 러너 | 30일 또는 최근 200개 |
| `memory-backup-<타임스탬프>.db` | `npm run db:backup` · 배포 게이트 | 최근 10개 |

마이그레이션 백업을 만든 직후에는 바이트까지 같은 옛 자동 백업(같은 버전, 한 번에 최대 5개)을 지웁니다. 30일이 안 된 파일도 지워질 수 있습니다.

두 경로 모두 백업이 성공한 직후에 정리를 돌린다. 정리에 실패해도 백업은 성공으로 처리된다.

상한 외에 zero-byte 백업, 고아 sidecar, 중단된 백업 시도도 정리 대상이다. 선택 이유는 cleanup report의 `reason` 필드에 `expired-automatic` · `surplus-automatic` · `surplus-operator` · `zero-byte-backup` · `orphaned-sidecar` · `interrupted-attempt` 중 하나로 실린다.

영구 보관이 필요한 백업은 이 디렉터리 밖으로 옮기십시오. 상한에 걸리면 지워집니다.
정리를 건너뛰려면 `MEMENTO_BACKUP_PRUNE=0` 을 주면 됩니다.

미리 무엇이 지워질지 보려면:

```bash
npm run db:backup:cleanup           # preview
npm run db:backup:cleanup -- --apply
```

### 컨테이너 백업 디렉터리

`~/.memento/data/backups` 는 바인드 마운트 안이라 컨테이너 사용자(uid 1001) 소유입니다.
호스트에서 정리할 수 없으므로 컨테이너 안에서 실행하십시오.

```bash
docker compose exec -u 1001 -e MEMENTO_BACKUP_DIR=/app/data/backups \
  memento-mcp-server node scripts/backup-memory-db.mjs --cleanup
```

`wave2-` 접두사나 `-pre-redeploy` 접미사가 붙은 옛 이름은 어느 규칙에도 맞지 않아
정책이 건드리지 않습니다. 필요하면 같은 방식으로 직접 지우십시오.

## 문제 해결

| 현상 | 조치 |
|------|------|
| `db:backup`이 `backup-source-busy` | DB에 writer 가 살아 있습니다. `docker compose stop memento-mcp-server` 후 재실행 (#1041) |
| `db:backup`이 빈 파일(0바이트) | 위와 같은 원인입니다. 서버 중지 후 재실행 |
| `db:backup`이 `source-dir-unwritable` | `npm run db:backup:docker` (또는 `db:pre-docker-deploy`가 자동 폴백). 서버를 중지해도 해결되지 않음 |
| `quick_check` 실패 | 위 [DB 손상 시 복구](#db-손상-시-복구-배포-실패crash-loop) 절차 |
| health는 ok인데 검색 품질 저하 | `memory_embedding` 건수 확인; `--only-tables memory_embedding` 병합 검토 |
| quarantine 디스크 과다 | pre-recover·최신 backup 확인 후 중복 quarantine 파일 정리 |

추가 Docker 설정은 [docker-setup-guide.md](docker-setup-guide.md)를 참고하세요.
