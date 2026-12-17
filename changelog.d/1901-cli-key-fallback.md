Changed
- `MEMENTO_API_KEY` 가 없을 때 CLI 와 훅이 `ADMIN_API_KEY` 를 대신 보내는 방식은 3.0 에서 없어진다. 지금은 그대로 동작하고 stderr 에 한 줄로
  알린다. v2.0.0 업그레이드 1단계대로 같은 값을 토큰 secret 으로 쓰는 설치는 그 값을 `MEMENTO_API_KEY` 에도 넣고 `memento doctor` 로 확인한다 (#1901)
