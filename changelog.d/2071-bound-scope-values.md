Fixed
- 세션 주입(세션 시작, pre-compact)이 owner 없이 시작한 세션에서 owner 없는 private 기억을 빼던 문제를 고친다. `project_id` 에만 묶인 토큰은 자기가 저장한 기억을 묶인 project 안에서 받는다. owner 를 주지 않은 묶이지 않은 세션도 같은 세션, process, project 의 owner 없는 기억을 받는다. owner 없는 세션의 검색은 owner 없는 기억만 찾아, 같은 project 에 다른 owner 의 기억이 많아도 자기 기억이 빠지지 않고 다른 owner 의 private 기억은 제외 목록에도 싣지 않는다 (#2071)
- 묶인 토큰의 도구 호출은 처리기가 받는 꼴(펼치고 NFC 로 맞춘 인자)의 owner, project 값을 묶인 범위와 대조한다. 묶인 project 와 다른 project 값은 400 이고, 묶인 project 는 NFC, NFD 어느 꼴로 줘도 같다. `/tools` 의 owner scope 도구는 최상위에 채운 토큰의 agent 를 쓴다 (#2071)
- 묶인 토큰 호출의 감사 기록은 토큰의 바인딩만 적는다. 인증 단계에서 거절된 요청도 같고, `target_uri` 의 owner 칸은 그 행의 `owner_id` 와 같은 값(owner 가 없으면 `default`)이다. wipe 의 감사 actor 도 묶인 범위를 따른다. 토큰을 확인한 뒤 거절한 요청의 감사 actor 는 토큰 id 다. 묶이지 않은 호출의 도구 감사 행은 펼친 인자의 owner 를 적는다 (#2071)
