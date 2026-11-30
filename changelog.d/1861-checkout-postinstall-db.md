Fixed
- 설치: 저장소 체크아웃의 `npm install`, `npm ci`, `npm run setup` 이 DB 를 초기화하지 않는다. 전에는 postinstall 이 `.env` 의 `DB_PATH`(없으면 `~/.memento/memory.db`)에 초기화와 마이그레이션을 돌려 쓰는 중인 DB 를 건드렸다. 체크아웃의 DB 는 `npm run db:init` 이나 서버 기동이 만든다. npm 패키지 설치는 전과 같이 postinstall 이 DB 를 만든다 (#1861)
- DB: `npm run db:init` 이 실제로 DB 를 초기화한다. 전에는 빌드된 `init.js` 가 진입 조건(`init.ts` 로 끝나는 경로)에 걸리지 않아 아무 일 없이 exit 0 으로 끝났다. 루트에서 실행하므로 루트 `.env` 의 `DB_PATH` 를 따른다. 워크스페이스 스크립트 `npm run db:init -w @memento/core` 는 지운다. cwd 가 패키지 폴더라 루트 `.env` 를 읽지 못하고 기본 DB 로 갔다 (#1861)
