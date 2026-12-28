Fixed
- CI 의 console 호출 검사가 `packages/*/src` 를 읽고, 검사한 파일이 0개면 실패한다. `--target 0` 이 0 으로 동작한다 (#2183)
- 핵심 영역(`src/server/`, `src/domains/`) 중 하나라도 검사한 파일이 0개면 `--core-only --ci` 가 그 폴더를 적고 실패한다. `global.console` 과 `globalThis.console` 호출도 세고, `--target=0` 형태를 읽으며, 모르는 인자는 오류다 (#2183)
