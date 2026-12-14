Fixed
- `memento connect project` 가 한글 같은 비 ASCII 폴더 이름을 깨진 `project_id` 로 보내던 문제를 고칩니다. 업그레이드한 뒤
  저장소에서 `memento connect project` 를 다시 실행하세요. 그때부터 새 `project_id` 를 쓰고, 옛 값으로 저장된 기억은
  그대로 남습니다 (#2037)
