Fixed
- `memento connect project` 가 한글 같은 비 ASCII 폴더 이름을 깨진 `project_id` 로 보내던 문제를 고칩니다. 서버를 먼저
  업그레이드해 재시작한 다음 저장소에서 `memento connect project` 를 다시 실행하세요. 그때부터 새 `project_id` 를 쓰고,
  옛 값으로 저장된 기억은 그대로 남습니다. 헤더에 percent-encoding 한 비 ASCII 값을 직접 적어 쓰던 설정은 이제 풀린
  이름으로 읽힙니다. 토큰의 `project_id` 를 인코딩 문자열로 묶었다면 풀린 이름으로 바꾸세요 (#2037)
