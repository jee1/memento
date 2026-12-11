Changed
- 실패에서 배운 절차 기억(reflexion)의 조회에 owner, project 범위를 건다. reflexion 이 만든 절차 기억은 호출한 owner, project 로 저장하고, 자동 병합은 같은 범위에서 reflexion 이 만든 절차 기억에만 한다. remember 로 저장한 절차 기억은 자동 병합하지 않는다. 이 변경 전에 reflexion 이 만든 절차 기억은 표시가 없어 자동 병합 대상에서 빠지고, 같은 작업의 다음 실패는 새 절차 기억으로 시작한다
