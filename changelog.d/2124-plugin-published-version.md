Fixed
- 플러그인 `.mcp.json` 과 `plugin.json` 이 릴리스 사이 기간에도 npm 에 발행된 서버 버전을 가리키게 하고, `check:version-sync` 가 플러그인 버전이 발행된 태그 목록에 있는지 검사한다(태그를 못 읽은 얕은 체크아웃은 루트와만 비교) (#2124)
