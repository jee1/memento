Fixed
- ground truth 생성과 검색 후보 생성이 잘못된 옵션(모르는 옵션, 빈 값, 숫자 아닌 값, 질의 없는 `--strategy search`)과 검색 실패에 exit 1 로 끝나고 파일을 쓰지 않는다.
- ground truth 생성이 삭제되거나 대체된 기억을 정답 후보와 자동 질의에서 뺀다.
- 검색 후보 생성은 `corpus.jsonl` 이 없거나 검색 결과가 corpus 와 하나도 맞지 않으면 실패한다 (#2107)
