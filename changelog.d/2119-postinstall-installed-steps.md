Fixed
- npm 패키지를 npx 나 프로젝트 의존성으로 설치할 때 postinstall 이 패키지 폴더 안에서 `npm install` 을 다시 돌려 devDependencies 까지 약 395개, 1.3G 를 더 깔던 문제를 고쳤다. 설치본의 postinstall 은 Node 버전 확인, 네이티브 모듈(`better-sqlite3`, `sqlite-vec`) 확인과 재빌드, DB 초기화만 한다. 패키지 폴더 안에 `data/`, `start-*.sh` 를 만들지 않고, 쓰지 않던 `.env` 단계와 저장소용 안내(`npm run dev` 등)를 뺐다. 저장소 체크아웃의 `npm install`, `npm run setup` 은 그대로다 (#2119).
- 네이티브 모듈은 npm 이 끌어올린 자리에서 재빌드한다. 재빌드 뒤에도 `better-sqlite3` 가 로드되지 않으면 `cd <프로젝트> && npm rebuild better-sqlite3` 처럼 고칠 명령을 알리고 DB 초기화 전에 설치가 실패한다. `better-sqlite3` 를 아예 찾지 못하면 `npm install memento-mcp-server` 로 다시 설치하라고 알리고 설치가 실패한다(전에는 패키지 폴더 안에서 의존성을 다시 깔았다) (#2119).
- 이전 버전이 만든 중첩 `node_modules` 는 새 버전으로 올릴 때 npm 이 패키지 폴더를 바꾸면서 지운다. npx 캐시에 남은 이전 버전은 `npm cache clean --force` 나 npx 캐시 폴더(`~/.npm/_npx`)를 지워 정리한다 (#2119).
