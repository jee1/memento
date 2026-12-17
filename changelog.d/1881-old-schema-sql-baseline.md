Added
- 저장소 코드 1.19.3 ~ 1.22.0 으로 만든 DB 가 업그레이드 때 마이그레이션 004 (`anchor table already exists`) 에서 멈추던 것을 푸는 `npm run db:record-old-schema-baseline` 을 더한다. 기본은 확인만 하고 `--apply` 일 때 백업 뒤 그 판의 schema.sql 에 이미 든 마이그레이션의 기록만 적는다. 표나 칸이 일부만 있거나 다른 판의 DB 에는 아무것도 쓰지 않는다 (#1881)
