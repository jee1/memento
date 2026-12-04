Added
- `memory_injection` 결과 끝에 주입한 기억 중 부분 대체 판정이 있는 것을 「## 일부 값이 바뀐 기억」 절로 「- 1번 기억은 일부 값이 바뀜: <새 기억 id>」 한 줄씩 붙인다. 연관 기억 절보다 먼저 `token_budget` 의 남은 몫을 쓰고, 다 못 들어가면 뒤 줄부터 빼되 첫 줄 하나는 남은 몫이 없어도 넣는다. 결과에 `partially_superseded_count` 가 생기고 `token_estimate` 에 들어간다 (#1943)
