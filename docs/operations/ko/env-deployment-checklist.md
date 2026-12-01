# 배포 전 환경변수 점검 체크리스트

프로덕션·스테이징에 올리기 직전, 환경 변수가 **의도한 보안 경계와 경로**를 가리키는지 한 번 더 확인합니다. 아래 항목은 빠르게 훑는 용도이며, Docker 재배포 시에는 [Docker 배포 절차](docker-deploy-procedure.md)의 DB 백업 단계와 함께 진행하세요.

## 보안

- [ ] `ADMIN_API_KEY`가 비어 있지 않고, 32자 이상 임의 값(`openssl rand -hex 32`)이며 ASCII-only(브라우저 대시보드 호환)인지 확인했는가? 32자 미만이거나 환경 변수 이름 모양이면 루프백 밖 바인드는 기동하지 않는다. 도커는 컨테이너 안이 `0.0.0.0` 이라 호스트에 127.0.0.1 로만 게시해도 해당한다.
- [ ] `MEMENTO_ALLOW_INSECURE_HTTP_ADMIN`이 프로덕션에서 `false`(또는 미설정)인지 확인했는가?
- [ ] `MEMENTO_HTTP_BIND_HOST`가 필요 최소 범위(가능하면 루프백)인지 확인했는가?

## 서버

- [ ] `DB_PATH`가 프로덕션에서 기대한 절대 경로인지 확인했는가? (틸드 `~`는 Node에서 자동 확장되지 않음)
- [ ] `PORT` / `MCP_SERVER_PORT`가 실제 리스닝 포트와 일치하는지 확인했는가?
- [ ] `CORS_ALLOWED_ORIGINS`가 필요한 오리진만 포함하는지 확인했는가?

## 검증

- [ ] `npm run lint`, `npm run type-check`, `npm test`가 통과했는가?
- [ ] Docker 재배포는 [Docker 배포 절차](docker-deploy-procedure.md)의 `npm run deploy:docker` 로 했는가? (손으로 하면 정지 뒤 `npm run db:pre-docker-deploy`)
