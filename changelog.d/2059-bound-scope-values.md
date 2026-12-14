Security
- 묶인 API 토큰의 범위 인자 처리와 세션 주입 응답의 범위 검사를 정리했다
- 묶인 API 토큰의 세션 주입은 토큰 범위 안에서 고른다. agent 에만 묶인 토큰은 자기 기억을, project 에 묶인 토큰은 그 project 의 기억과 project 없는 자기 기억을 받는다(project 에만 묶인 토큰은 project 없는 기억을 받지 않는다). 주입 건수가 전보다 줄기도 한다
