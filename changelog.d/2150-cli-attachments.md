Fixed
- CLI `memento remember` 가 `--attachments` 를 `remember` 도구로 넘긴다. `memory_id`, `update_mode`, `record`, `project_id` 처럼 도구 입력에 있는데 CLI 가 버리던 옵션도 넘긴다 (#2150)
- CLI 의 여러 값 옵션에 값 하나만 주어도(`--tags docker`) 적용하고, 쉼표나 숫자만 든 `--content`, `--query` 를 글 그대로 보낸다 (#2150)
