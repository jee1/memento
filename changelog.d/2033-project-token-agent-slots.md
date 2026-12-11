Changed
- project 에만 묶인 API 토큰은 앵커와 core, vault 기억을 다루지 않는다. 이 기억은 agent 기준이라 project 칸이 없다
- agent 에 묶인 API 토큰의 memory_injection 자동 앵커는 그 agent 의 슬롯을 쓴다. 앵커 조회는 토큰 범위 안 기억을 가리키는 슬롯만 보인다
