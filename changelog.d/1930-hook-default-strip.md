Changed
- 지침 훅이 설정 없이도 Claude Code 가 사람 글 앞에 붙이는 그림 표시 `[Image #N]` 을 떼고 남은 글로 사례를 검색한다. 기본 규칙은 이것 하나이고 줄머리 `[Image #숫자]` 꼴만 뗀다(줄 가운데 언급, `>` 인용, 닫지 않은 줄, 숫자 아닌 글이 낀 줄, 표시 뒤에 글자가 붙은 줄, 코드 울타리 안의 줄은 그대로). `MEMENTO_DIRECTIVES_DEFAULT_STRIP=0` 으로 끈다. `MEMENTO_DIRECTIVES_STRIP_BLOCKS` 로 설정한 규칙은 기본 규칙보다 먼저 걸리고 기본 규칙에 더해진다. 지침 훅(`MEMENTO_DIRECTIVES=1`)을 쓰는 사용자에게만 영향이 있다 (#1930)
