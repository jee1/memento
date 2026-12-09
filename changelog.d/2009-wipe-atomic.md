Security
- `wipe_memory` 는 기억, 딸린 행, 감사 기록을 한 트랜잭션으로 처리한다. 한 단계라도 실패하면 아무것도 지우지 않고 오류로 답한다
- `wipe_memory` 결과의 `audit_hash` 는 지운 id 묶음의 SHA-256 요약값이다. 변조 확인은 감사 로그 해시 체인으로 한다
