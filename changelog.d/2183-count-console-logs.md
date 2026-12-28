Fixed
- CI 의 console 호출 검사가 `packages/*/src` 를 읽고, 검사한 파일이 0개면 실패한다. `--target 0` 이 0 으로 동작한다 (#2183)
