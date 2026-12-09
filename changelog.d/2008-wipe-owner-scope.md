Security
- 묶인 API 토큰의 owner 범위 검사를 `wipe_memory` 에서 보강한다
- agent 나 project 에 묶인 API 토큰은 `admin:destructive` 스코프가 있어도 `/api/v1/quality`, `/api/v1/maintenance`, `/api/v1/audit` 에서 403 을 받는다. 이 경로는 묶이지 않은 운영자 토큰으로 부른다
