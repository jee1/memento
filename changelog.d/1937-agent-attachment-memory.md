Security
- 개인 지식 Agent(`memento agent ask`, `/api/v1/agent` 의 run)의 답 재료에서 첨부가 붙은 기억을 뺀다. 검색 게이트, 관계 추출과 같은 규칙이라 로컬 모델에서도 빠지고, 빠진 자리는 검색 상위 100건 안의 보통 기억이 채운다. 쓰려면 `MEMENTO_ATTACHMENT_TEXT_EGRESS=true` 로 켠다. 그때도 첨부에서 읽은 글은 보내지 않는다. 지침 훅의 첨부 위치 줄은 「기억 <memory_id> 첨부 N (있음): "<경로>"」 모양으로 바뀐다 (#1937)
