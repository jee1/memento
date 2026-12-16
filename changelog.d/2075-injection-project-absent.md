Fixed
- 세션 주입(세션 시작, pre-compact)이 같은 owner 의 다른 project 기억이 많을 때 project 없는 자기 기억을 빼던 문제를 고친다. 주입 검색은 project 없는 기억을 따로 찾는다. 빈 문자열 project 도 project 없음으로 본다. 고를 수 없는 다른 project 의 private 기억은 검색하지 않으므로 주입 제외 목록에도 더는 나오지 않는다 (#2075)
