Fixed
- CLI `memento remember` 가 `--attachments` 를 `remember` 도구로 넘긴다. `memory_id`, `update_mode`, `record`, `project_id` 처럼 도구 입력에 있는데 CLI 가 버리던 옵션도 넘긴다 (#2150)
- CLI 의 여러 값 옵션에 값 하나만 주어도(`--tags docker`) 적용하고, 쉼표나 숫자만 든 `--content`, `--query` 를 글 그대로 보낸다 (#2150)
- CLI 가 `--` 로 시작해도 옵션 이름 꼴이 아닌 값(`--- 제목`, `-- 메모`)을 값으로 받는다 (#2150)
- `--record`, `--attachments`, `--type core --key --value` 만 준 `remember` 와 `--query` 없는 core, vault `recall` 을 CLI 가 받는다. 첨부가 있는 호출은 30초에 끊지 않고 340초까지 기다린다 (#2150)
- `--attachments` 로 첨부를 넣은 명령줄도 세션 요약의 `from_attachment` 표시 대상으로 본다 (#2150)
