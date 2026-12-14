Added
- 운영자가 `POST /api/v1/maintenance/rejection-gate-baseline` 로 임계값을 바꾸지 않고 기각률 드리프트 기준을 다시 잡는다. 판정기 입력이나 모델이 바뀐 뒤 옛 참조가 맞지 않을 때 쓴다. 참조는 7일 창 뒤 채워지고 그 전 판정은 `reference_pending` 이다. 규모 알림 기준은 바뀌지 않는다 (#2054)
