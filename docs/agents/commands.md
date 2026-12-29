# 명령어·환경·운영

## 처음 시작하기 — 설정 및 빌드

저장소를 처음 클론했거나 의존성이 맞지 않을 때는 아래 순서로 초기화합니다. `npm install`로 의존성을 설치한 뒤 `npm run build`로 core → server → client 순서로 전체 빌드를 돌립니다. SQLite 스키마가 아직 없으면 `npm run db:init`으로 초기화하고, 보류 중인 마이그레이션은 `npm run db:migrate`로 적용합니다.

`npm run db:init` 은 루트 `.env` 의 `DB_PATH`(없으면 `~/.memento/memory.db`)에 초기화와 마이그레이션을 실제로 돌립니다. `.env` 가 쓰는 중인 DB(운영 컨테이너가 마운트한 파일 등)를 가리키는 체크아웃에서는 그 DB 를 고칠 의도가 있을 때만 실행합니다. `npm install` 과 `npm ci` 는 체크아웃에서 DB 를 만들지 않습니다 (#1861).

`npm run db:migrate` 는 같은 DB 에 보류 중인 번호 마이그레이션(`sqlite/migration/migrations/`)을 적용합니다. `db:init` 과 같은 경로지만, DB 파일이 없으면 빈 DB 를 만들지 않고 실패합니다. 새 DB 는 `npm run db:init` 으로 만듭니다. 서버 기동도 같은 마이그레이션을 돕니다 (#1864).

DB 스키마가 지금 코드로 새로 만든 DB 와 같은지는 `npx tsx scripts/compare-db-schema.ts <db 경로>` 로 본다. 대상은 읽기 전용으로 열고 스키마(표, 칸, 색인, CHECK/UNIQUE/FK 제약, 트리거 본문, 가상 표 정의의 빠진 것, 더 있는 것, 다른 것, #1882)와, 빠진 것을 만들었어야 할 마이그레이션의 버전 기록 줄(`record`: 버전, 체크섬, 적용 시각)만 출력한다. 행 데이터는 읽지 않는다. AUTOINCREMENT, WITHOUT ROWID, COLLATE, 생성 칸, view 같은 몇 가지는 보지 않는다(목록은 `scripts/lib/schema-diff.ts` 머리 주석). 차이가 없으면 exit 0 이다 (#1883).

```bash
npm install          # 의존성 설치
npm run build        # 전체 빌드 (core → server → client)
npm run db:init      # SQLite 스키마 초기화
npm run db:migrate   # 보류 중인 마이그레이션 실행
```

## 개발 서버 실행

개발 중에는 watch 모드로 서버를 띄워 두면 코드 수정이 바로 반영됩니다. `npm run dev`는 MCP stdio 서버를, `npm run dev:http`는 HTTP 관리 서버를 watch 모드로 실행합니다. 컴파일된 바이너리를 직접 실행할 때는 `npm run start`(MCP)와 `npm run start:http`(HTTP) 중 하나를 선택합니다.

```bash
npm run dev          # MCP 서버 (Watch)
npm run dev:http     # HTTP 관리 서버 (Watch)
npm run start        # 컴파일된 MCP 서버
npm run start:http   # 컴파일된 HTTP 서버
```

`npm i -g memento-mcp-server`로 설치하면 `memento-mcp-server`는 MCP stdio 서버를, `memento-dev`는 HTTP 서버를 실행합니다. 두 명령은 npm이 만든 symlink 경로로도 기동합니다. 발행 전 `npm run verify-bin`은 임시 symlink를 통해 MCP 서버 생존과 HTTP 포트 응답을 확인합니다.

### stdio와 HTTP 동시 기동 (#841)

로컬에서 MCP와 CLI·훅·대시보드를 함께 쓰려면 MCP 설치 환경에
`MEMENTO_HTTP_SIDECAR=1`을 추가합니다. 기본은 꺼짐이며, 같은 프로세스의 DB와 서비스를
공유합니다. 별도 HTTP 프로세스나 두 번째 core를 만들지 않습니다.

```json
{
  "mcpServers": {
    "memento": {
      "command": "npx",
      "args": ["memento-mcp-server@latest"],
      "env": {
        "MEMENTO_HTTP_SIDECAR": "1",
        "MCP_SERVER_PORT": "9001",
        "MEMENTO_API_TOKENS": "[{\"id\":\"local\",\"secret\":\"<ASCII 키>\",\"scopes\":[\"tools:invoke\"]}]",
        "MEMENTO_HTTP_DEFAULT_AGENT_ID": "local-agent"
      }
    }
  }
}
```

CLI와 훅을 실행하는 셸에는 그 secret 을 **`MEMENTO_API_KEY`** 로 설정해야 합니다(v2.0.0 부터 `ADMIN_API_KEY` 는 programmatic 인증에 쓰이지 않음, #1241). `MEMENTO_API_KEY` 가 없으면 CLI 와 훅이 `ADMIN_API_KEY` 값을 대신 보내지만(서버는 토큰 secret 과 같을 때만 받음) 3.0 에서 없어집니다.
MCP 클라이언트의 `env`는 별도 셸로 전파되지 않습니다. `MEMENTO_CONFIG_DIR`를 지정했다면
CLI·훅에도 같은 디렉터리를 지정하세요. HTTP 도구 호출은 Bearer 인증을 사용하며,
토큰이 없으면 `/tools`·`/mcp`는 loopback에서도 401을 반환하고 서버 로그에 안내됩니다.
`MEMENTO_HTTP_DEFAULT_AGENT_ID`는 owner scope의 기본 에이전트 식별자이므로,
여러 에이전트의 기억을 분리할 때는 각 클라이언트가 자신의 식별자를 보내야 합니다.

`9001` 포트를 이미 다른 프로그램이 쓰면 다른 고정 포트를 지정하세요. 포트는
`~/.memento/server.json`(또는 `MEMENTO_CONFIG_DIR/server.json`)에 기록되고 CLI·훅이 자동으로
찾습니다. `MCP_SERVER_PORT` 를 `0` 으로 두면 sidecar 가 빈 포트를 자동으로 고릅니다. 예시 설정의 대시보드는 `http://127.0.0.1:9001/dashboard`에서 로그인합니다.

같은 설정의 서버가 이미 살아 있으면 그 서버를 사용하고, 같은 DB의 사이드카 기동은
lock 획득자만 시도합니다. 포트가 이미 사용 중이면 HTTP를 건너뛰며 stdio MCP는 계속
동작합니다. 다른 HTTP 기동 오류도 stdio를 종료시키지 않습니다.
MCP 연결 종료·SIGINT·SIGTERM 시 소유한 HTTP 포트와 discovery 파일을 정리합니다.
강제 종료(SIGKILL) 뒤의 stale 파일은 다음 기동 시 생존 검사로 걸러집니다.
구버전의 PID lock 파일은 자동 삭제하지 않으므로 모든 관련 프로세스를 중지한 뒤
DB 디렉터리의 `memento-mcp.lock` 파일을 제거해야 합니다. 새 lock은 디렉터리이며,
stale 회수 때 남는 `.stale-*` 잔재도 모든 관련 프로세스가 중지된 상태에서만 정리하세요.

로컬 1대에서 에이전트 1~2개를 쓰는 경우에는 사이드카가 간편합니다. 여러 에이전트나
상시 대시보드가 필요하면 systemd·pm2·Docker로 HTTP 서버를 상시 기동하세요.
사이드카는 소유한 MCP 프로세스와 함께 종료되며, 다른 stdio 프로세스가 자동으로
인계받지는 않습니다. 상시 서버와 병용할 때는 같은 DB·설정 디렉터리를 사용합니다.

## 테스트 및 품질 검증

코드를 커밋하기 전에는 `lint`, `type-check`, `test` 세 가지가 모두 통과해야 합니다. 검색 관련 변경이 있다면 `npm run test:ci:core`로 core 검색 테스트를 별도로 돌려 봅니다.

테스트 병렬 수는 CI 에서 2개, 로컬에서는 코어 수의 1/4(2~6개)입니다. `VITEST_MAX_WORKERS=<n>` 으로 바꿉니다(다른 에이전트가 같은 기계를 쓰면 줄이세요). `*.nightly.spec.ts` 는 로컬에서도 기본 제외이고 `VITEST_INCLUDE_NIGHTLY=1` 로 포함합니다. 임시 경로를 만드는 테스트는 `process.pid` 나 `mkdtempSync` 로 이름을 구분해야 병렬에서 충돌하지 않습니다. 테스트 안에서 `npm run build` 로 `dist` 를 다시 쓰지 마세요. 다른 워커의 자식 프로세스가 반쯤 쓰인 `dist` 를 읽어 간헐로 실패합니다(#1788). `dist` 가 필요한 테스트는 `npm test` 의 `test:prepare` 나 CI 빌드 단계가 먼저 끝냅니다. `test:changed` 나 파일 하나만 돌릴 때는 코드를 고친 뒤 `npm run test:prepare` 를 먼저 하세요(없으면 「먼저 빌드하세요」 로 실패하고, 옛 `dist` 가 있으면 옛 코드를 시험합니다). 계약 시험이 이를 지킵니다.

```bash
npm test             # 전체 테스트 (로컬은 코어의 1/4 만큼 병렬, nightly 제외)
npm run test:changed # origin/main 과 달라진 파일에 닿는 테스트만 (전체는 CI 가 본다)
npm run lint         # 린트
npm run type-check   # 타입 체크
npm run test:ci:core # core 검색·메모리 테스트
```

대시보드 CSS 간격 패리티(#1660): `node scripts/css-spacing-parity.mjs capture --out .local/css-parity/after.json [--viewport 1440x1100|390x844]` 후 `diff --before … --after …` (Chrome은 `PLAYWRIGHT_CHROME`/`CHROME_PATH`, 없으면 Playwright 기본 브라우저).

커밋 전 `lint`, `type-check`, `test` 통과는 필수입니다.

PR 을 열기 전에는 CI 의 정적 검사를 로컬에서 한 번에 돌립니다. `npm run ci:local` 은 `.github/workflows/ci.yml` 의 `lint-typecheck` 잡(`npm ci` 제외)과 `security-check.yml` 의 `scripts/check-*.ts` 정적 검사를 워크플로에서 읽어 차례로 돌리고, 지운 이름의 남은 언급 검사(`scripts/check-removed-names.ts`)를 끝에 붙입니다. 실패한 명령은 줄마다 표시하고 0 이 아닌 값으로 끝납니다. 워크플로에 처리하지 못하는 여러 줄 단계가 생기면 스크립트가 실패해 `scripts/ci-local.sh` 를 고치게 합니다. 테스트는 들어 있지 않으니 바꾼 범위의 테스트를 따로 돌립니다.

```bash
npm run ci:local                      # PR 전 정적 검사 전부 (origin/main 과 HEAD 의 merge-base 기준)
bash scripts/ci-local.sh --list       # 돌릴 명령만 출력
npx tsx scripts/check-removed-names.ts [--base=<ref>] [--allow=<이름,이름>]
```

`check-removed-names` 는 diff 에서 지운 export 와 클래스 메서드 이름 중 6자 이상 camelCase, PascalCase, snake_case 인 이름을 뽑아 코드(`*.ts`, `*.js` 등)와 문서(`*.md`)에 남은 언급을 `git grep` 으로 찾습니다. diff 에서 다시 추가한 이름은 무시하고, 같은 이름의 정의가 다른 곳에 있으면 문서의 언급만 봅니다. `CHANGELOG.md` 와 `docs/adr/` 는 이력이라 보지 않습니다. 이력으로 남겨야 하는 언급은 `--allow` 로 두고 PR 본문에 「남긴 언급과 이유」를 적습니다.

CHANGELOG 조각(#1780): PR 은 `changelog.d/` 에 조각을 더하고, 릴리스 준비 PR 에서 합친다. 형식은 `changelog.d/README.md`.

```bash
npm run release:changelog -- --check                      # 조각 형식만 검사 (쓰지 않음)
npm run release:changelog -- --version 2.4.0 --dry-run    # 합칠 항목 미리 보기
npm run release:changelog -- --version 2.4.0              # CHANGELOG.md 에 새 버전 절을 만들고 조각 삭제
```

benchmark-v3 macro_category 정의는 [benchmark-macro-categories.md](../reference/ko/benchmark-macro-categories.md)에 정리되어 있습니다.

테스트 모킹 경로도 CI `lint-typecheck` 잡에서 검사합니다. 존재하지 않는 모듈을 가리키는 상대 경로 `vi.mock` 은 같은 경로의 동적 import 까지 함께 가로채기 때문에 실행 중에는 드러나지 않고 스펙이 조용히 전량 통과합니다(#821). 정적 스캔이라야 잡힙니다.

```bash
npm run check:vi-mock-paths   # 상대 경로 vi.mock 의 대상 모듈 실재 여부 검사
```

`--ci` 를 붙이면 새 위반에서 종료 코드 1로 차단합니다. 이번 범위 밖의 기존 위반은 `scripts/vi-mock-path-baseline.json` 에 사유와 후속 추적 이슈를 붙여 등재해 두었고, 항목이 해소되면 검사가 `정리 대상` 으로 보고하니 목록에서 지우면 됩니다. 범위 한계(`vi.doMock`·템플릿 리터럴)는 #826 에서 다룹니다.

### 리뷰 파이프라인 — 차단은 결정론 도구만

AI 가 짠 코드를 사람이 다 읽지 못하는 만큼, 리뷰를 두 단계로 나누고 머지 차단권은 결정론적 검사에만 둡니다.

1. **Pre-PR (로컬)** — git `pre-push` 훅이 `lint`·`type-check` 를 돌립니다. Claude Code 훅과 달리 Codex·Cursor·수동 push 에도 걸립니다. 저장소마다 한 번 설치하면 모든 worktree 가 공유합니다. 우회는 `git push --no-verify`.
2. **Post-PR (CI)** — main 보호 규칙의 required check(`lint-typecheck`·`test-*`·`Security Check`)가 통과해야 머지됩니다. `PR Risk` 워크플로는 0–100 리스크 점수(보안 30·범위 20·파괴적 변경 20·테스트 누락 15·DB 마이그레이션 15)로 `risk:low|medium|high` 라벨과 코멘트를 답니다. 검색 경로(`domains/search/` 전체, `shared/utils/memory-filter-sql.ts`)의 동작 코드 변경은 점수와 무관하게 최소 medium 입니다. 사람이 `risk:*` 라벨을 달거나 떼면(`labeled`/`unlabeled`) 워크플로가 다시 돌아, 점수 등급보다 높은 라벨은 유지하고 낮은 라벨은 뗍니다. 낮추려면 높은 라벨을 직접 뗍니다. 정리 전 짧은 틈에 라벨이 둘 이상이면 머지 게이트는 가장 높은 등급을 씁니다. 점수 자체는 CI 를 막지 않습니다. 대신 에이전트의 머지는 아래 머지 게이트가 결정합니다.
3. **머지 게이트 (에이전트)** — 에이전트는 머지 API 를 직접 부르지 않고 `node scripts/pr-merge-gate.ts <PR> --merge` 로만 머지합니다. `.claude/settings.json` 의 `scripts/claude-hooks/merge-guard.sh` 는 **Claude Code 세션의 Bash 도구만** 검사합니다(Cursor·Codex 세션은 막지 않음). 훅이 `gh pr merge`·`pulls/<N>/merge` 직접 호출, `approved:human` 라벨 조작, `--allow-review-overflow` 실행을 막습니다. 명령 문자열에 `--allow-review-overflow` 가 들어가기만 해도 훅이 막는다. 훅은 명령 문자열에 라벨 이름이 있기만 해도 막으므로 `grep` 에도 그 문자열을 쓰지 않습니다. 훅이 명령 문자열을 읽지 못하면(깨진 JSON, 빈 입력, `tool_input.command` 없음, jq 없음) 종료 2 로 Bash 명령을 모두 막습니다. 게이트 규칙:
   - 공통 — 저장소 소유자가 PR 코멘트 **첫 줄**에 남긴 `agent-review` 마커만 센다(코멘트당 1개, 인용·코드 블록·들여쓰기 예시 제외). 현재 head sha 에 대해 리뷰어 `model` 별 **마지막** 마커가 `verdict=approve` 여야 머지합니다. 마커·코멘트 본문에는 건수와 판정만(지적 상세 금지). 마커가 4개면 3회 초과로 멈춥니다(사용자가 직접 `! node scripts/pr-merge-gate.ts <PR> --merge --allow-review-overflow`). 리뷰 남기기: `node scripts/pr-merge-gate.ts <PR> --post-review approve --findings I/N/P --model <리뷰 모델>`.
   - `risk:low` — 필수 체크 + 현재 head agent-review approve.
   - `risk:medium` — low 조건 + PR 본문 `## 동작 설명` 절.
   - `risk:high` — 현재 head 에 작성자와 다른 Claude 단계(opus, sonnet, haiku, fable)의 agent-review approve, head 에 남은 changes 리뷰 없음, 사용자가 직접 단 승인 라벨. 작성 모델은 PR 본문 `<!-- author-model=... -->`, 리뷰 모델은 `--post-review --model` 로 적고, 둘 다 `claude-<단계>` 나 `<단계>` 뒤에 숫자 버전(`-5-5`, `-4.5`)만 붙은 꼴이어야 한다. 버전만 다른 같은 단계와 다른 꼴의 id 는 거절한다. risk:high PR 에서 `--post-review` 는 이 꼴이 아닌 `--model` 을 받지 않는다.
   - 종료 코드: 0 머지 가능(머지함) · 2 조치 필요 · 3 대기.

같은 리뷰 지적이 반복되면 코멘트로 남기지 말고 `scripts/check-*.ts --ci` 같은 정적 검사로 승격해 CI 에 붙입니다.

과거 사고 부류는 `tests/` 의 시험으로도 막습니다(#1794, CI `test-root`).

- `tests/embedding-blob-readers-pinned.spec.ts`: `embeddingColumnToNumbers` 를 부르는 비테스트 파일 목록을 고정합니다. 목록 밖 파일이 생기면 창 행을 통째로 읽지 않는지 확인하라고 실패합니다.
- `tests/benchmark-cli-clock.spec.ts`: `scripts/` 에서 `benchmark-search-database` 로 시드하는 CLI 가 `benchmark-clock` 의 `withBenchmarkClock` 도 쓰는지 봅니다. 시계가 없는 기존 CLI 여섯 개는 시험 안 목록으로 예외입니다.
- `quality-assurance-service.spec.ts`: 측정을 기록하면 `QUALITY_NAMESPACES` 밖 `quality_metrics` 행이 지워지는지 봅니다(`removeRetiredNamespaces`).

```bash
npm run hooks:install                      # core.hooksPath → scripts/git-hooks
npm run pr:risk -- --title "<PR 제목>"     # 현재 브랜치의 리스크 점수 미리 보기 (origin/main 기준)
npm run pr:gate -- <PR> [--merge]          # risk 라벨별 머지 판정·머지
npm run knip                               # core·server 미사용 파일·export·타입·의존성, CI lint-typecheck 가 0 을 강제 (knip.json — 마이그레이션은 동적 import 라 entry 로 둔다)
```

## 배포 tarball 점검

루트 패키지 tarball 은 `@memento/core` · `@memento/agent-integration` 을 `dist/node_modules/` 아래로 복사해 담습니다. 루트 `node_modules` 의 워크스페이스 링크는 건드리지 않으므로 pack 이 중간에 실패해도 복구할 것이 없습니다.

```bash
npm pack --dry-run
npm run verify-pack-bundle
```

## Git worktree — 이슈 격리 작업

여러 이슈를 동시에 작업할 때는 git worktree로 각각을 독립된 디렉터리에서 처리합니다. 정본 경로는 [AGENTS.md](../../AGENTS.md)와 같이 `~/git/memento-worktrees/issue-<num>-<slug>`입니다. worktree를 만든 뒤에는 반드시 그 경로에서 `npm install`을 실행해 의존성을 맞춰야 합니다. 작업이 끝나면(PR 머지 또는 닫힘) 강제 옵션 없이 `git worktree remove`로 정리합니다. 브랜치를 삭제하기 **전에** 먼저 연결을 끊어야 합니다. 순서가 바뀌면 로컬 브랜치 삭제에 실패합니다.

```bash
git worktree add -b issue-123-feature-name ~/git/memento-worktrees/issue-123-feature-name origin/main
cd ~/git/memento-worktrees/issue-123-feature-name && npm install
git worktree list
git worktree remove ~/git/memento-worktrees/issue-123-feature-name   # 브랜치 삭제 전 필수
```

## Docker 및 DB 운영

DB 백업과 복구, Docker 배포는 자주 쓰는 운영 명령입니다. 운영 배포는 `npm run deploy:docker` 한 명령으로 합니다. main 에 머지되면 바로 배포하고, 머지가 몰리면 묶어서 한 번 합니다. 릴리스는 따로 매주 월요일에 냅니다([릴리스 워크플로우](../operations/ko/github-release-workflow.md)). 떠 있는 서버에 recall 을 한 번 불러 토큰과 포트를 확인한 뒤 build, 원본 integrity_check(서버가 도는 동안 읽기 전용), 정지, 복사, `up -d`, `/health`(사본 integrity_check 를 나란히), 첫 recall 을 차례로 돌고 단계가 실패하면 멈춥니다. 정지 구간에는 복사만 둡니다 (#1802). 복사가 실패하면 새 이미지로 바꾸지 않고 정지했던 컨테이너를 다시 띄웁니다. 사본 검사가 실패하면 직전 백업 경로를 찍고 실패로 끝납니다. 정지 전 검사와 정지 사이에 생긴 손상은 기동 전에 못 잡는다는 비용이 있습니다([배포 절차](../operations/ko/docker-deploy-procedure.md)). 끝에 끊긴 시간과 `memory_item`, `quick_check`, 버전을 한 줄로 찍습니다. 손으로 배포할 때도 `npm run db:pre-docker-deploy`는 **반드시** 정지 뒤, 기동 전에 돌립니다. 이 단계를 건너뛰면 손상된 DB가 컨테이너로 올라가기도 합니다.

```bash
npm run deploy:docker             # 운영 배포 (build -> 원본 검사 -> stop -> 복사 -> up + 사본 검사 -> 첫 recall 확인)
npm run deploy:docker -- --skip-build  # 이미 빌드한 이미지로 배포
npm run db:backup                 # 메모리 DB 백업
npm run db:backup:cleanup         # 백업 backlog 정리 preview (기본, 삭제 없음)
npm run db:backup:cleanup -- --apply # preview와 같은 선택자를 실제 삭제에 적용
npm run db:restore-from-corrupt   # 손상 DB 복구
npm run db:pre-docker-deploy      # Docker 배포 전 무결성 점검
npm run db:residue -- report      # DB 잔재 진단 (임베딩 갭·중복·dimensions=0)
npm run db:residue -- cleanup-embeddings              # dimensions=0 preview
npm run db:residue -- cleanup-embeddings --apply      # dimensions=0 삭제
npm run db:residue -- cleanup-rule-relations          # metadata.method='rule' 관계 preview
npm run db:residue -- cleanup-rule-relations --apply  # metadata.method='rule' 관계 삭제
npm run db:backfill-relations-jev                     # typesafe 제공자(jev 모델) 관계 백필 preview (5건)
npm run db:backfill-relations-jev -- --apply          # 관계 없는 기억 전체 백필 (재실행 시 처리분 건너뜀)
npm run db:vacuum                 # DELETE 후 VACUUM (before/after/reclaimed JSON)
npm run docker:build              # 이미지 빌드
npm run docker:up                 # 컨테이너 기동
npm run docker:logs               # 컨테이너 로그 추적
npm run docker:down               # 컨테이너 삭제 — 아래 주의 참고
```

> **`docker:down` 주의.** 네 `docker:*` 스크립트는 저장소 루트의 `docker-compose.yml` 에 작용합니다. 이 파일은 운영 배포 설정이고 Compose 프로젝트 이름은 디렉터리명인 `memento` 입니다. 즉 `npm run docker:down` 은 **운영 컨테이너를 정지가 아니라 삭제**합니다. 정식 배포 절차(`npm run deploy:docker`)는 `down` 대신 `docker compose stop memento-mcp-server` 를 씁니다. DB 와 로그는 호스트 바인드 마운트(`$HOME/.memento/data`, `$HOME/.memento/logs`)라 삭제해도 남지만, 재기동 전까지 서비스는 내려갑니다.

`db:backup`의 무인자 JSON 성공 출력은 기존 계약을 유지합니다. `db:backup:cleanup`은 기본이 preview라 파일을 지우지 않고, `-- --apply`를 명시해야 삭제합니다. Apply 전에는 MCP 서버, restore 명령, 다른 cleanup/backup 작업을 모두 중지하세요. `DB_PATH`는 프로덕션에서 절대 경로를 쓰고, 환경 변수 안의 `~`는 확장되지 않습니다. Cleanup은 operator 백업도 최근 10개만 남기고 초과분을 지우며, 실패 보고에는 절대 DB 경로나 백업 디렉터리를 싣지 않습니다.

전체 배포 절차는 [docker-deploy-procedure.md](../operations/ko/docker-deploy-procedure.md)에 정리되어 있습니다.

DB 부가 테이블의 보존 기간과 정리 잡은 [db-retention-policy.md](../operations/ko/db-retention-policy.md)에 정리되어 있습니다.

### 컨테이너에서 운영 명령 돌리기 (#2091)

이미지에는 `tsx` 와 TypeScript 원본이 없어 `tsx` 로 도는 npm 명령은 이미지 안에서 돌지 않습니다. `db:check-migration`, `reindex-embeddings`, `telemetry`, `ops-report`, `db:check-trigger`, `db:fix-trigger`, `db:residue`, `db:vacuum`, `db:record-old-schema-baseline` 은 빌드된 진입점을 부르므로 이미지 안에서 돕니다(`node` 로 도는 `db:backup` 등도 같습니다). 아직 `tsx` 를 쓰는 운영 명령은 저장소에서 돌립니다.

조회 명령은 떠 있는 컨테이너에서 돌립니다.

```bash
docker compose exec memento-mcp-server npm run --silent db:check-migration
docker compose exec memento-mcp-server npm run --silent telemetry
docker compose exec memento-mcp-server npm run --silent reindex-embeddings -- --dry-run
docker compose exec memento-mcp-server npm run --silent db:check-trigger
docker compose exec memento-mcp-server npm run --silent db:residue -- report
```

DB 를 쓰는 명령은 서버를 멈추고 백업한 뒤 일회용 컨테이너에서 돌립니다. 같은 DB 를 서버와 함께 쓰지 않게 하기 위해서입니다.

```bash
docker compose stop memento-mcp-server
npm run db:backup:docker
docker compose run --rm --no-deps -T memento-mcp-server npm run --silent reindex-embeddings
docker compose up -d memento-mcp-server
```

`db:fix-trigger`, `db:vacuum`, `db:residue -- <하위 명령> --apply`, `db:record-old-schema-baseline -- /app/data/memory.db --apply`(저장소 1.19.3~1.22.0 판으로 만든 DB 를 볼륨에 옮겨 쓰는 경우만, 해당 없으면 아무것도 쓰지 않고 1 로 끝납니다)도 같은 순서로 `reindex-embeddings` 자리에 넣어 돌립니다.

`exec` 와 `run` 으로 띄운 명령은 `start-container.sh` 를 거치지 않아 `*_FILE` secret 이 주입되지 않습니다. 로컬 임베딩 모델에는 상관없고, 원격 제공자 키를 `*_FILE` 로만 주는 설치는 호스트 환경 변수를 `-e 키이름` 처럼 이름만 넘깁니다(값을 명령줄에 쓰면 셸 기록에 남습니다). 각 명령의 인자는 `-- --help` 로 봅니다. 저장소에서 빌드하지 않고 부르면 `먼저 npm run build 를 실행하세요.` 가, 소스를 고친 뒤 다시 빌드하지 않았으면 빌드가 오래됐다는 경고가 나옵니다.

## 핵심 환경 변수

자주 쓰는 환경 변수 네 가지를 정리합니다. `DB_PATH`는 SQLite 파일 경로로, 프로덕션에서는 반드시 절대 경로를 써야 합니다(`~`는 확장되지 않음). `ADMIN_API_KEY`는 브라우저 대시보드 로그인 키로 프로덕션에서는 필수이고, programmatic HTTP 는 `MEMENTO_API_TOKENS` 로 인증합니다. `MEMENTO_HTTP_BIND_HOST`는 HTTP 서버의 바인드 주소로 기본값은 `127.0.0.1`입니다.

| 변수 | 용도 |
|------|------|
| `DB_PATH` | SQLite 경로 (프로덕션은 절대 경로; `~` 미확장) |
| `ADMIN_API_KEY` | 대시보드 로그인 키 (프로덕션 필수) |
| `MEMENTO_API_TOKENS` | programmatic HTTP 토큰 (#1241) |
| `MEMENTO_HTTP_BIND_HOST` | HTTP 바인드 (기본 `127.0.0.1`) |

### 첨부 설정 (#1937 단계 2)

기본은 꺼져 있고, 꺼진 설치는 기동과 디스크가 그대로다(`remember` 의 도구 설명과 스키마도 글자 그대로 같다). 켜면 `remember` 가 `attachments: [{ path, description? }]` 를 받아, 받는 폴더의 그림(PNG, JPEG, WebP)과 PDF 를 서버에서 글로 바꿔 본문에 넣는다. 설계는 `specs/682-1937-attachment-memory/spec.md`.

켜는 순서:

1. 변환 패키지를 따로 설치한다(Memento 와 함께 설치되지 않는다, 약 178MB): `npm install --prefix ~/.memento/attachment-modules --ignore-scripts tesseract.js@7.0.0 @tesseract.js-data/kor@1.0.0 @tesseract.js-data/eng@1.0.0 pdfjs-dist@6.5.438 @hyzyla/pdfium@3.0.1 sharp@0.35.6`. `MEMENTO_ATTACHMENT_MODULES_DIR` 를 바꿨으면 `--prefix` 를 그 폴더로. docker 는 `--build-arg MEMENTO_ATTACHMENT_MODULES=1` 로 이미지를 다시 빌드한다(디스크 약 129MB, 압축 약 56MB).
2. 받는 폴더를 만들고 `MEMENTO_ATTACHMENTS_ENABLED=true`. docker 는 `docker-compose.override.example.yml` 주석 블록(`:ro` bind, `group_add`, `MEMENTO_ATTACHMENT_INBOX_HOST_DIR`).
3. docker 는 `mem_limit` 을 1.5g 이상으로 올린다(PDF 쪽 글자 읽기를 켜면 1.75g 이상). 변환 자식이 최대 약 474MB 를 써서 서버(평소 620~820MiB)와 합치면 1g 를 넘는다. 쪽 글자 읽기는 자식 456MiB, 서버를 약 850MiB 로 채웠을 때 컨테이너 최대 1,420MiB 였다. 넘으면 커널이 자식만 죽이고(`oom_score_adj` 1000) 호출자는 메모리 부족 오류를 받는다. `memory.oom.group=1` 인 실행 환경(systemd `OOMPolicy=stop`, cgroup v2 의 Kubernetes 1.28 이상)에서는 cgroup 전체가 죽어 서버도 함께 죽는다.

알아 둘 것:

- Memento 는 원본을 보관하지 않는다(복사본 보관을 켠 설치는 아래 「복사본 보관」). 기억을 지워도 원본 파일은 받는 폴더에 남는다. 받는 폴더에서 파일을 옮기거나 지우면 기억의 경로가 깨진다.
- 첨부가 붙은 기억은 본문째 검색 게이트, 관계 추출, 군집 판정과 요약, 대체 판정, 절차 추출, 개인 지식 Agent 의 모델로 보내지 않는다(로컬 모델이어도 같다). 그래서 관계 연결, 묶기, 대체 후보, 개인 지식 Agent 의 답에서 빠진다. 게이트를 켠 설치는 첨부 기억을 판정 대신 로컬 검색 점수로 남긴다. 검색 질의에 첨부 덩어리 줄이 있으면 게이트에 묻지 않고 상위 10건 가운데 로컬 검색 점수가 기준을 넘는 기억만 남긴다(0건이 되기도 한다). 개인 지식 Agent 에 직접 입력한 질문은 그 모델로 그대로 간다. 머리 줄 없이 옮겨 적은 글은 질의든 본문이든 알아보지 못해 그대로 간다. 보내려면 `MEMENTO_ATTACHMENT_TEXT_EGRESS=true`. 원격 임베딩을 고른 설치에서는 본문과 검색 질의가 그 제공자로 간다. 켜도 개인 지식 Agent 에는 첨부에서 읽은 글을 빼고 첨부 표시와 함께 적은 본문만 보낸다(`memory_id` 로 고친 첨부 기억은 표시만). 원본 바이트는 이 기계 밖으로 나가지 않는다.
- 그림을 볼 수 있는 클라이언트는 `description` 에 보이는 것, 도표의 값과 축, 화면 상태를 적는다. 글자도 설명도 없는 그림은 거절한다.
- 서버 글자 인식만 쓸 때의 한계(1단계 측정): 화면 정답 사실 비율 약 0.82. 표(7/12), 두 단(8/12), 이슈 화면(8/12)이 약하고 단위가 붙은 숫자와 짧은 영문을 일부 틀린다. 사진 속 글자는 약 0.42, 도표의 값은 읽지 못한다(제목, 축, 범례만). 그림에 신뢰도 90 이상인 낱말이 하나도 없고 모든 글자 줄이 90 이상도 아니면 읽은 글을 모두 버린다. 「3F」, 「7」 처럼 아주 짧은 표지나 사진 속 흐린 간판만 있는 그림은 글자가 보여도 거절되기도 하니 `description` 을 함께 넣는다. 글 층이 없는 스캔 PDF 는 아래 쪽 글자 읽기를 켜야 글이 나온다.
- 그림 하나 60초, PDF 글 층 120초, PDF 쪽 글자 읽기 120초, 한 호출 300초(대기 포함) 상한. 3840×2160 화소를 넘는 그림은 줄여 읽는다. 파일 10MB, PDF 50쪽. 그림의 글자 인식 줄을 버리고 저장하면 `remember` 응답의 `image_dropped_lines` 에 버린 줄 수가 나오고, `description` 이 없으면 `image_dropped_notice` 안내가 붙는다(그림 설명을 서버에 맡기는 그림은 빼고).
- 스캔형 PDF 의 쪽 글자 읽기(단계 5)는 기본 꺼짐이다. `MEMENTO_ATTACHMENT_PDF_OCR_MAX_PAGES` 를 1~12 로 두면 PDF 하나에서 글 층이 없거나 짧은 그림 쪽(화면 인쇄본, 슬라이드처럼 제목만 글 층이고 본문이 그림인 쪽)을 앞에서부터 그만큼 글자 인식으로 읽어 그 쪽 자리에 넣는다. 사진에서 나온 기호 줄과 글 층과 겹치는 줄은 버린다. `remember` 가 그 자리에서 기다려 12쪽에 약 65초(CPU 4개) 걸린다. 권하는 값은 12, 요청 제한이 60초인 클라이언트(MCP SDK 기본값)가 있으면 8 이다. 120초 안에 못 읽은 쪽과 글자 예산 뒤의 쪽은 빠지고, 본문 끝 줄과 응답의 `ocr_pages: { read, missing }` 에 수가 나온다. 줄 규칙이 버린 줄 수는 응답의 `ocr_dropped_lines` 에 나온다. 스캔형 PDF 여럿을 한 호출에 붙이면 300초를 넘어 호출이 실패하기도 하니 하나씩 붙인다. 쪽 상한 때문에 빠진 쪽은 나중에 값을 올려도 다시 읽지 않는다. 클라이언트가 먼저 끊어도 서버는 변환과 저장을 계속하므로, 다시 보내기 전에 `recall` 로 확인한다.
- 변환하는 동안 `<DB 폴더>/tmp/attachments/` 에 원본 바이트 사본이 있다(끝나면 지우고, 서버가 도중에 죽으면 최대 1시간). DB 폴더째 복사하는 백업이면 그 사본이 백업에 실리기도 한다.

| 변수 | 기본값 | 설명 |
|------|--------|------|
| `MEMENTO_ATTACHMENTS_ENABLED` | `false` | 첨부 기능 전체. 켜면 기동 때 받는 폴더 검사와 임시 폴더 정리를 한다 |
| `MEMENTO_ATTACHMENT_INBOX_DIR` | `~/.memento/inbox` (docker 는 compose 가 `/app/inbox`) | 첨부 받는 폴더. 서버는 읽기만 한다. DB 파일, `DIAGNOSTICS_LOG_DIR`, `MEMENTO_STATIC_ROOT` 를 품거나 정적 경로 안에 두면 기동이 멈춘다. 없는 폴더는 기동 때 허용하고 첫 첨부 때 `attachment_inbox_missing` |
| `MEMENTO_ATTACHMENT_INBOX_HOST_DIR` | 없음 | 조회 결과 `host_path` 를 만들 호스트 쪽 받는 폴더 |
| `MEMENTO_ATTACHMENT_MAX_BYTES` | `10485760` | 파일 하나의 크기 상한 |
| `MEMENTO_ATTACHMENT_MAX_PER_CALL` | `5` | 한 호출의 첨부 수. 1~5 로 자르고 밖이면 `[CONFIG WARN]` |
| `MEMENTO_ATTACHMENT_TEXT_MAX_CHARS` | `15000` | 기억 하나에 붙는 첨부 글 합계. 하한은 2000 x `MEMENTO_ATTACHMENT_MAX_PER_CALL` + 5000 이고 낮으면 `[CONFIG WARN]` 과 하한 |
| `MEMENTO_ATTACHMENT_TEXT_EGRESS` | `false` | 첨부가 붙은 기억도 보통 기억처럼 모델에 보낸다(개인 지식 Agent 에는 첨부에서 읽은 글을 보내지 않는다). 끄면 첨부 표시가 있거나 본문에 첨부 덩어리 줄이 든 기억, 첨부 기억을 근거로 만든 요약을 보내지 않는다. 덩어리 줄이 든 검색 질의는 검색 게이트에 묻지 않는다. 바꾸면 재기동한다 |
| `MEMENTO_ATTACHMENT_MODULES_DIR` | `~/.memento/attachment-modules` | 변환 패키지를 따로 설치하는 폴더 |
| `MEMENTO_ATTACHMENT_PDF_OCR_MAX_PAGES` | `0` | PDF 하나에서 글 층이 없거나 짧은 그림 쪽을 글자 인식으로 읽는 최대 쪽 수. 0 은 꺼짐, 0~12 로 자르고 밖이면 `[CONFIG WARN]`. 켰는데 `@hyzyla/pdfium` 3.0.x 나 그림 변환 패키지가 없으면 기동 때 `[CONFIG WARN]` 을 내고 글 층만 읽는다 |
| `MEMENTO_STT_COMMAND` | 없음 | 소리 받아쓰기 명령(#1937 단계 4). JSON 문자열 배열이나 실행 파일 절대 경로 하나, 첫 칸은 절대 경로. 서버가 뜬 사본 경로를 맨 끝 인자로 받아 받아쓴 글을 표준 출력에 쓴다. 없거나 틀리면 소리 첨부를 받지 않는다(`attachment_type_unsupported`) |
| `MEMENTO_STT_MAX_BYTES` | `209715200` | 소리 파일 크기 상한. 1~1,024MB 로 자른다. 소리는 흘려 읽어 사본에 써서 서버 메모리와 무관하다 |
| `MEMENTO_STT_MAX_SECONDS` | `1800` | 소리 길이 상한(초). 60~14,400 으로 자른다. 올리면 받아쓴 글 뒤가 글자 예산에서 잘린다 |
| `MEMENTO_STT_TIME_FACTOR` | `3` | 받아쓰기 시간 상한 배수. 상한은 소리 길이 × 배수 + 120초, 1~20 으로 자른다. 넘으면 명령 묶음을 끝내고 `attachment_conversion_timeout` |
| `MEMENTO_IMAGE_DESCRIBE_COMMAND` | 없음 | 그림 설명 명령(#1937 단계 9). 모양은 `MEMENTO_STT_COMMAND` 와 같다. 줄인 그림 사본 경로를 맨 끝 인자로 받아 설명 글을 표준 출력에 쓴다. 그림은 이 명령에만 넘기고 실패해도 다른 제공자로 넘기지 않는다. 없거나 틀리면 설명을 쓰지 않는다 |
| `MEMENTO_ATTACHMENT_STORE_MAX_BYTES` | `0` | 복사본을 만드는 파일 크기 상한(#1937 단계 3). 0 은 보관하지 않음, 켜면 1MiB~1GiB 로 자르고 밖이면 `[CONFIG WARN]`. 권하는 값은 `209715200`(200MB). 넘는 파일은 복사본 없이 저장한다. 아래 「복사본 보관」 |
| `MEMENTO_ATTACHMENT_STORE_DIR` | DB 파일 옆 `attachments/` | 복사본 보관 폴더. 그 아래에 DB 마다 하위 폴더가 생긴다. 받는 폴더나 DB 폴더의 `tmp`, `backups`, `logs`, `quarantine` 을 품거나 그 안에 두면, 또는 정적 경로 안에 두면 기동이 멈춘다. 표지와 경고는 [운영 문서](../operations/ko/attachment-store.md) |

소리(WAV, FLAC, OGG, MP3, M4A)는 받아쓰기 명령이 있고 받아쓰기 일꾼이 떠 있을 때만 받는다. 기동 때 명령 첫 칸이 일반 파일이 아니거나 실행 권한이 없으면 `[CONFIG WARN]` 을 내고 일꾼을 띄우지 않아 `attachment_type_unsupported` 다. 명령 예시와 설치는 [docs/examples/stt/README.md](../examples/stt/README.md). docker 설치는 같은 문서 「docker」 절의 받아쓰기 사이드카(`docker-compose.stt.example.yml`)를 함께 띄운다. 길이가 머리에 없는 파일(조각 MP4, 표본 수 0 인 FLAC)도 받지 않는다. 길이 표 없는 MP3 는 첫 프레임 비트율로 길이를 어림해 가변 비트율이면 틀리기도 한다. `remember` 는 기억을 바로 만들고 본문에 「받아쓰기: 받아쓰는 중」 줄을 둔다. 받아쓴 글은 몇 분 뒤 그 자리에 들어가고, 상태는 `recall` 결과 `attachments` 칸의 `transcription` 과 주입 첨부 줄에 보인다. 같은 owner, 프로젝트의 같은 소리를 다시 보내면 새 기억 없이 그 기억 id 와 `deduplicated` 를 돌려준다. 받아쓰기를 기다리는 동안 원본 바이트 사본이 `<DB 폴더>/tmp/stt-spool/` 에 있다(대기열 10개, 최대 약 2GB).

그림 설명 명령을 정하면 `description` 없이 붙인 그림마다 설명을 나중에 채운다. `remember` 는 기억을 바로 만들고 본문에 「그림 설명: 쓰는 중」 줄을 둔다. 글자가 없는 사진도 받는다. 상태는 `recall` 결과 `attachments` 칸의 `described` 와 주입 첨부 줄에 보인다. 모델 서버가 꺼져 있으면 14일까지 다시 시도한다. `episodic`, `semantic` 은 같은 호출을 다시 보내면 새 기억 없이 `reconfirmed` 를 돌려준다. `procedural`, `working` 은 다시 보내면 기억과 설명 작업이 하나씩 더 생긴다. 기다리는 동안 줄인 사본이 `<DB 폴더>/tmp/describe-spool/<DB 파일 이름>/` 에 있다(대기열 1,000개). DB 파일의 이름을 바꾸거나 옮기면 이 폴더도 함께 옮긴다. 켜는 법, 명령 계약, 그림이 가는 곳은 [docs/examples/describe/README.md](../examples/describe/README.md).

복사본 보관(`MEMENTO_ATTACHMENT_STORE_MAX_BYTES`)을 켜면 `remember` 가 첨부마다 복사본을 만들고 그 기억에 묶는다.

- 응답의 첨부 칸에 `stored` 가 나온다. 보관 상한보다 큰 파일은 `stored: false` 와 `stored_notice` 안내를 싣고 기억은 만든다. 같은 소리를 다시 보낸 응답은 `deduplicated.stored` 에 앞 기억의 복사본이 있는지를 적는다.
- 복사본은 기억과 수명이 같다. 그 파일을 쓰는 기억이 모두 지워지면 함께 지우고, 자동 정리로 지워질 때도 같다. 오래 안 쓰인 기억의 자동 정리 기본 기한은 `working` 48시간, `episodic` 30일, `procedural` 90일, `semantic` 180일이다. 핀으로 고정한 기억은 자동 정리에서 빠진다. 오래 둘 파일은 받는 폴더에 둔다.
- 저장하고 남는 디스크 여유가 512MiB 와 DB 파일 크기 중 큰 값보다 작으면 `attachment_storage_full` 로 거절하고, 기억도 복사본도 만들지 않는다. 쓰는 중에 디스크가 차도 같다.
- 파일 DB 에서만 보관한다. `:memory:` 와 `file:` 로 연 DB 는 켜도 보관하지 않는다.
- 이미 저장된 첨부 기억의 파일을 거슬러 올라가 복사하지 않는다.
- `recall` 결과 `attachments` 칸의 `copy.state` 가 복사본의 상태다. `stored` 는 파일이 저장한 크기 그대로 있다. `missing` 은 보관했는데 지금 없다. `not_stored` 는 보관하지 않았다. `stored` 면 stdio 서버는 복사본의 절대 경로 `path` 를, HTTP 서버는 내려받기 주소 `download` 를 함께 준다. 보관을 끄면 보관한 적이 있는 기억에만 이 칸이 나온다. 보관 폴더나 파일을 읽지 못해(권한 포함) 상태를 모르면 이 칸이 없다. stdio 서버를 컨테이너 안에서 돌리면 `path` 는 컨테이너 안의 경로라 호스트에서 열리지 않는다.
- `memory_injection` 의 첨부 줄은 받는 폴더의 원본이 없거나 바뀌었고 복사본이 있으면 「복사본 있음」 과 복사본의 자리를 적는다. 첨부 기능을 꺼 원본의 상태를 모르면 원본의 위치를 그대로 적는다.
- HTTP 서버의 복사본은 대시보드에 로그인해 「기억 찾기」 에서 기억을 열고 「복사본 내려받기」 로 받는다(`GET /admin/attachments/:id`). API 토큰과 MCP 도구로는 받지 못한다.
- 지웠던 기억을 되살려도 이미 지운 복사본은 돌아오지 않는다. 받는 폴더에 원본이 있으면 다시 `remember` 한다.

서버 임시 파일은 `<DB 폴더>/tmp/attachments/` 에 0700 으로 두고, 1시간 지난 것은 기동 때 지운다. 이 폴더와 `tmp/stt-spool/` 이 서버 사용자의 폴더이고 남이 쓸 수 없는 넓은 권한(예: 0755)이면 0700 으로 되돌려 쓴다. 링크, 남의 폴더, 그룹이나 남이 쓸 수 있는 폴더는 쓰지 않는다(#2109). 서버를 띄우는 사용자를 바꾸면(예: root 와 uid 1001 사이) 두 폴더만이 아니라 DB, `-wal`, `-shm` 도 앞 사용자 것으로 남아 첨부가 `attachment_conversion_failed` 이거나 서버가 `readonly database` 로 뜨지 않는다. 기동 로그의 경고를 보고 서버를 멈춘 뒤 데이터 폴더 전체의 주인을 새 사용자로 맞춘다(명령은 [docker-deploy-procedure.md](../operations/ko/docker-deploy-procedure.md) 백업 디렉터리 절, #2111). 재시작 뒤까지 확인하려면 변환 패키지를 넣은 이미지로 `scripts/docker-attachment-restart-smoke.sh <이미지>` 를 돌린다. docker 에서 받는 폴더를 켜는 법은 `docker-compose.override.example.yml` 의 주석 블록을 따른다. 받는 폴더 볼륨은 base compose 에 없다.

### 대체 후보 판정 비용 상한 (#1957)

대체 후보 스캔(`SUPERSEDE_CANDIDATE_SCAN_ENABLED`)은 기본으로 하루 한 번 `SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS`(기본 20)쌍만 판정합니다. `SUPERSEDE_DAILY_BUDGET_USD` 를 설정하면(기본 비어 있음. 바꾼 값은 스캔 주기와 같이 기동 때 한 번 읽어 다음 기동부터 적용되고, 설정 탭에서 바꾸거나 비워도 같다) 스캔이 한 시간마다 돌고 한 번에 최대 45쌍을, 지난 24시간 지출이 상한에 닿을 때까지 판정합니다. `claude-haiku-5-5` 에만 달러로 세고 다른 모델은 24시간 `SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS` 쌍입니다. 운영 사본으로 재생해 보려면 `npx tsx scripts/replay-supersede-scan-budget.ts --db <복사한 DB> [--budget 0.25] [--forward]`(운영 DB 는 거부합니다).

| 상한 | 하루 최대 판정 | 한 달 최대 비용 | 평소 한 달 비용 |
|---|---|---|---|
| 0.10달러 | 약 190쌍(새 쌍의 약 절반) | 3.00달러 | 3.00달러(상한에 늘 닿음) |
| 0.25달러 | 약 480쌍 | 7.50달러 | 약 5.5달러 |
| 0.50달러 | 약 960쌍 | 15.00달러 | 약 5.5달러(상한이 평소 필요보다 커서 쌓인 것을 빨리 비울 때만 쓴다) |

가정: 하루 새 쌍 약 350쌍(새 기억 하루 약 120건, 운영 사본 최근 7일 평균 354쌍), 쌍당 약 0.0005달러(`claude-haiku-5-5`, 입력 100만 토큰 0.10달러, 출력 0.50달러, 쌍당 입력 약 2,700 출력 약 500 토큰), 한 달 30일. 새 기억이 하루 60건이면 쌍도 반으로 줄고 비용도 줄어든다.

### remember near-duplicate (#730)

| 변수 | 기본값 | 설명 |
|------|--------|------|
| `MEMENTO_REMEMBER_DEDUP_THRESHOLD` | `0.794` | 유사도 임계값 `(0, 1]`; invalid → 기본값 + stderr. 기본값은 `LOCAL_EMBEDDING_MODEL.memorySimilarity.rememberDedup`(raw 코사인, 질의 점수 사상 없음, #1729) |
| `MEMENTO_REMEMBER_DEDUP_MODE` | `warn` | `warn`(저장+경고) \| `strict`(거절) \| `off`(검색 스킵) |
| `MEMENTO_REMEMBER_DEDUP_LEXICAL_FLOOR` | `0.3` | 어휘 겹침 후보 필터 `[0, 1]`; `0`이면 게이트 비활성 |
| `MEMENTO_REMEMBER_MERGE_FACT_FLOOR` | `1` | `incremental` 자동 병합: 옛 글의 사실 토큰(단위와 부호가 붙은 수, 한자어 수사, 날짜, 번호, 해시, 영문 식별자) 중 새 글에 있어야 하는 비율 하한 `[0, 1]`. 수와 항목 이름의 자리 바꿈은 하한과 상관없이 거절한다(#1928). 병합 판정은 이 값과 아래 낱말 하한을 모두 넘어야 한다(벡터와 어휘 겹침은 병합을 정하지 않는다) (#1923) |
| `MEMENTO_REMEMBER_MERGE_WORD_FLOOR` | `1` | `incremental` 자동 병합: 옛 글의 낱말 중 새 글에 있어야 하는 비율 하한 `[0, 1]`. 기본 `1`은 옛 글 낱말을 하나도 잃지 않을 때만 병합한다. 근거는 `docs/agents/agent-workflow.md` remember 절(#1923) |
| `MEMENTO_REMEMBER_RELATED_MAX` | `3` | 응답 `related_memories` 최대 건수, 정수 `[0, 10]`; `0`이면 끔 |
| `MEMENTO_REMEMBER_RELATED_SUMMARY_CHARS` | `120` | `related_memories` 요약 최대 글자 수, 정수 `[20, 400]`. recall, memory_injection 연관 기억도 이 길이를 쓴다 |
| `MEMENTO_RELATED_MEMORIES_MAX` | `0` | recall, memory_injection 응답 연관 기억 최대 건수, 정수 `[0, 10]`; `0`이면 끔(조회도 하지 않음) |
| `MEMENTO_MEMORY_LINK` | `off` | `record` 면 같은 번호를 적은 앞 기록이 있는 새 episodic 저장의 응답에 `link_question` 을 붙이고 `link_memory` 도구를 연다. 답은 `telemetry_events` 에 기억 번호와 판정만 남고 검색과 기억은 바뀌지 않는다. 모르는 값은 `off` 로 보고 시작할 때 `[CONFIG WARN]` 을 낸다. 끄려면 값을 지우거나 `off` 로 두고 서버를 다시 시작한다. 읽는 법은 [agent-workflow.md](./agent-workflow.md#앞-기록에-잇기-기록만) |

에이전트 습관(warn → `update_mode=incremental` 재호출): [agent-workflow.md](./agent-workflow.md#remember-near-duplicate-write-path-730)

전체 환경 변수 목록과 거버넌스 정책은 [environment-variable-governance.md](../guides/ko/environment-variable-governance.md)에서, 배포 체크리스트는 [env-deployment-checklist.md](../operations/ko/env-deployment-checklist.md)에서 확인하세요.

## 손상된 triple 문장 복구 (#768) — 제거됨 (#1237)

> **제거됨 (#1237, 2026-10-03)** — `memory:repair-triple-sentences`·`memory:kg-triple-predicate-quality` 스크립트와 triple 추출 런타임을 제거했습니다. **업그레이드 DB**는 마이그레이션 `049-repair-triple-sentence-memories`(문장 복구)와 `050-drop-triple-schema`(`kg_triple`·`triple_extracted*` DROP)가 순서대로 적용됩니다. 신규 설치(`schema.sql`)에는 triple 스키마가 없습니다.

**049 도 임베딩을 다시 만들지 않습니다.** 048 과 같은 이유입니다 — 아래 「배포판 사용자 —
마이그레이션 048·049」 절의 재색인 절차를 따르세요(050 적용 후 triple 컬럼은 없음).

## 중복 본문 semantic 기억 정리 (#1137)

재조립에 실패한 triple 이 원본 episodic 본문을 content 로 공유해 **같은 본문의 semantic 행이 여러 개**
생긴 부채를 정리합니다. content 가 다른 semantic 행과 중복인 행만 골라 triple 컬럼으로 다시 렌더하고,
재렌더 후에도 `(subject, predicate, object, owner, project)` 가 같은 행만 confidence 최대 1건을 남겨
soft-delete 합니다.

> **제거됨 (#1237, 2026-10-03)** — `memory:repair-duplicate-semantic` standalone 스크립트를
> 제거했습니다. 정리는 마이그레이션 `048-repair-duplicate-semantic-content` 만 수행합니다.

triple 컬럼이 없는 중복 행은 재렌더할 근거가 없어 대상에서 빠집니다 — 주입 시점에는
`memory_injection` 이 content 기준으로 중복을 제거하므로 프롬프트 예산은 사본에 소모되지 않습니다.

### 배포판·저장소 공통 — 마이그레이션 048·049 (#1139, #1156)

마이그레이션 `048-repair-duplicate-semantic-content` 가 서버 시작(배포판은 postinstall 에서도)에서 자동으로
돌고, 판정 로직은 `migration-repair-helpers.buildDuplicatePlan` 이 단일 출처입니다.

**048 은 임베딩을 다시 만들지 않습니다.** 임베딩 모델을 마이그레이션 트랜잭션 안에서 로드하면
서버 시작이 블록되고 쓰기 락이 길게 잡힙니다. FTS 인덱스는 `memory_item_fts_update` 트리거가
같은 트랜잭션에서 갱신하므로 키워드 검색은 정확하지만, **벡터 임베딩은 바뀌기 전 본문 기준으로
남습니다** — 그 행은 옛 본문으로 검색에 걸립니다.

저장소 체크아웃에서는 이렇게 갱신합니다:

```bash
DB_PATH=./data/memory.db npm run reindex-embeddings
```

서버가 떠 있으면 서버의 모델 이주 반복, CLI 가 띄운 코어 스케줄러의 기동 `embedding_reconciliation` 실행과 같은 기억을 겹쳐 계산하니, 같은 DB 를 쓰는 서버를 멈춘 뒤에만 돌립니다(#1729). 모델만 바뀐 경우는 서버가 기동 뒤 저절로 이주하므로 돌릴 필요가 없습니다.

배포판 사용자는 설치 디렉터리에서 이렇게 갱신합니다 (#1155):

```bash
cd node_modules/memento-mcp-server
DB_PATH=/절대/경로/memory.db node dist/scripts/reindex-embeddings.js --dry-run
DB_PATH=/절대/경로/memory.db node dist/scripts/reindex-embeddings.js
```

이 진입점은 `packages/memento-server/src/scripts/reindex-embeddings.ts` 가 빌드된 것이고, `dist` 는
`files` 에 들어가므로 설치본에 그대로 실립니다. 저장소의 `npm run reindex-embeddings` 도 이 진입점을 부르므로 먼저 빌드합니다(#2091).

컨테이너에서는 [컨테이너에서 운영 명령 돌리기](#컨테이너에서-운영-명령-돌리기-2091) 절차를 따릅니다.

**서버를 멈추고 돌리세요.** 재색인은 임베딩 모델을 로드하고 `memory_embedding` 을 다시 씁니다.
마이그레이션이 이 일을 하지 않는 이유도 같습니다 — 시작 경로에서 돌면 서버 기동이 블록되고
쓰기 락이 길게 잡힙니다(`tests/shipped-embedding-reindex.spec.ts` 가 고정).

### 지운 임베딩 명령을 돌렸던 DB (#1890)

`regenerate:embeddings`, `fix:vector-dimensions`, `fix:tfidf-dimensions` 가 쓴 행은 위 재색인 한 번으로 지금 설정의 제공자 행으로 다시 만들어집니다. 옛 명령이 벡터 표에 남긴 주인 없는 행도 이 재색인이 지웁니다(`--owner-id` 를 줘도 DB 전체가 대상입니다).

재색인은 결과 JSON 을 출력한 뒤 스스로 종료합니다 (#1165). 임베딩 런타임이 JS 에서 해제할 수 없는
libuv 핸들을 남겨 서비스를 다 내리고도 프로세스가 끝나지 않던 문제를, 결과를 다 흘려보낸 뒤
명시적으로 종료하는 것으로 막았습니다. 파이프로 받아도 결과 JSON 은 잘리지 않습니다.

048 적용 후 content 가 바뀐 행은 아래 재색인 절차로 임베딩을 갱신합니다.

## 조회 명령은 DB 를 고치지 않습니다 (#1874)

아래 명령은 DB 를 읽기 전용으로 엽니다. 파일을 만들지 않고 마이그레이션도 돌리지 않습니다. DB 가 없거나 대기 중인 마이그레이션이 있으면 안내하고 exit 1 로 끝납니다. 새 버전 서버를 기동한 뒤 다시 실행합니다. 저장소 체크아웃에서는 서버를 멈추고 `npm run db:migrate` 를 실행해도 됩니다.

- `npm run telemetry`, `npm run forgetting:events`, `npm run debug:embeddings`, `npm run memory:export`
- `npm run memory:link-report -- --out pairs.json`: `MEMENTO_MEMORY_LINK=record` 에서 남은 물음과 답을 짝마다 한 줄로 꺼낸다(기억 번호, 유사도, 판정). 파일은 소유자만 읽는다
- `npm run db:check-trigger` (`db:fix-trigger` 는 씁니다. 트리거가 정상이어도 vec 표를 비우고 다시 채우며 표마다 잠깐 다른 쓰기를 막습니다. 벡터 길이가 맞지 않는 행은 건너뛰고 id 를 알린 뒤 exit 1 입니다)
- `npm run db:residue -- report`, `cleanup-embeddings`, `cleanup-rule-relations` (`--apply` 는 씁니다. 대기 중인 마이그레이션을 먼저 적용하므로, 서버 기동처럼 `dimensions` 0 행에 값이 채워지면 preview 보다 적게 지웁니다)
- `DB_PATH` 는 환경 변수, 없으면 현재 폴더의 `.env` 를 씁니다. 저장소 `scripts/` 의 쓰기 명령은 여는 DB 경로를 stderr 에 먼저 냅니다. 둘 다 없으면 명령에 따라 기본 경로가 `~/.memento/memory.db` 또는 `~/.memento/data/memory.db` 로 다르니 `DB_PATH` 를 적어 두세요.
- `npm run quality:thresholds list`, `get` / `npm run quality:report -- --skip-measure`
- `npm run quality -- benchmark export`, `benchmark candidates`
- `npm run quality:ground-truth:generate`
- `reindex-embeddings` 의 `--dry-run` (저장소용과 배포판 모두)

WAL DB 는 `-wal`, `-shm` 파일이 없고 폴더가 읽기 전용이면 열리지 않습니다.

## 파이프라인 템플릿 semantic 격리 (#804)

triple 추출 파이프라인이 만든 템플릿 문장 semantic 기억을 `npm run memory:quarantine-065`로
기존 `forget` 도구를 통해 격리합니다.
`report`·`export-relations`는 대상 DB를 **읽기만** 하고, `rehearse`는 사본에서만 동작하며
(프로덕션 경로를 지정하면 종료 코드 12로 거부), `execute`는 12개 중단 게이트를 전부 통과해야
삭제를 시작합니다. `DB_PATH`는 절대 경로여야 합니다.

```bash
# dry-run 리포트 + 관계 내보내기 (라이브 읽기 전용)
DB_PATH=$HOME/.memento/data/memory.db npm run memory:quarantine-065 -- report
DB_PATH=$HOME/.memento/data/memory.db npm run memory:quarantine-065 -- export-relations

# 사본에서 전량 리허설 — 소요 시간 실측용
DB_PATH=/tmp/quarantine-copy-b.db npm run memory:quarantine-065 -- rehearse
```

라이브 실행(`execute` → `cleanup` → `vacuum`)은 서버 정지가 전제이며 되돌릴 수 없습니다.
백업·사본 구동 검증·리허설을 마친 뒤 전체 절차와 게이트별 종료 코드를
[specs/065-804-triple-semantic-quarantine/quickstart.md](../../specs/065-804-triple-semantic-quarantine/quickstart.md)와
[contracts/runner-cli.md](../../specs/065-804-triple-semantic-quarantine/contracts/runner-cli.md)에서 확인하세요.

## Introspection 치유 (#728)

`meta_memory_introspection` 스캔이 찾은 저신뢰·고실패 메모리를 re-embed/demote/soft-delete/review로
분류·처리합니다. **먼저 dry-run으로 분류 결과를 확인한 뒤 apply(`dry_run: false`)를 실행하세요.**

`/admin`은 브라우저 세션 쿠키(`memento_admin_session`)만 통과합니다. heal URL에 `ADMIN_API_KEY` Bearer를 직접 붙여도 통과하지 않습니다. 먼저 `/auth/session`에 같은 키를 `Authorization: Bearer` 또는 `X-API-Key`로 보내 쿠키를 발급하세요.

```bash
# 세션 발급 (Set-Cookie → memento_admin_session)
curl -c /tmp/memento-admin.cookie -X POST http://localhost:9001/auth/session \
  -H "Authorization: Bearer $ADMIN_API_KEY"

# dry-run (기본값, DB 변경 없음)
curl -b /tmp/memento-admin.cookie -X POST http://localhost:9001/admin/introspection/heal \
  -H "Content-Type: application/json" -d '{}'

# apply
curl -b /tmp/memento-admin.cookie -X POST http://localhost:9001/admin/introspection/heal \
  -H "Content-Type: application/json" \
  -d '{"dry_run": false}'
```

| 변수 | 기본값 | 설명 |
|------|--------|------|
| `INTROSPECTION_HEAL_DEMOTE_FACTOR` | `0.8` | demote 시 importance 곱셈 계수 |
| `INTROSPECTION_HEAL_MIN_IMPORTANCE` | `0.1` | demote 하한선 |
| `INTROSPECTION_HEAL_SOFT_DELETE_IMPORTANCE_THRESHOLD` | `0.3` | soft-delete 판단 importance 상한 |

soft-delete는 기존 `ForgettingPolicyService`와 동일한 가역적 메커니즘을 재사용합니다
(`SOFT_DELETE_GRACE_PERIOD_DAYS` 유예 기간 후 물리 삭제). pinned 메모리는 자동 조치 대상에서
완전히 제외되고 review로 분류됩니다.

망각 정리(`cleanup` 잡, `cleanup_memory`, 관리자 정리 라우트)는 한 번에 `FORGETTING_MAX_SOFT_DELETES_PER_RUN`(기본 100)건까지만
소프트 삭제합니다(working TTL 삭제 제외). 남은 후보 수는 결과 `summary.remainingCandidates` 와 `job_run` 상세에 남습니다(관리자 정리 라우트는 응답의 `remaining_candidates`).
`cleanup` 잡의 첫 실행은 마지막 성공 + 주기(기본 24시간)로 미뤄 재기동만으로는 돌지 않습니다. 성공 기록이 없으면 기동 때 돌고, 마지막 성공은 기동 때만 읽습니다. 그때 배치 잡 수동 실행(`POST /admin/batch/run`)은 마지막 성공으로 세고, `cleanup_memory` 와 `POST /admin/memory/cleanup` 은 세지 않습니다. 상한은 실행마다 적용하므로 하루 삭제 수는 상한보다 크기도 합니다. 배치 주기와 타임아웃의 ms 환경 변수는 타이머 상한 2147483647(약 24.8일)을 넘으면 경고하고 상한으로 맞춥니다.
