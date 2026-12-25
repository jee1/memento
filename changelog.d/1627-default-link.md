Changed
- `CONSOLIDATION_MODE` 를 정하지 않았을 때의 기본값을 `summarize` 에서 `link` 로 바꾼다. 수면 정리가 비슷한 일화 기억을 요약하지 않고 `REFERENCES` 관계로 잇기만 한다. 이 값을 정하지 않은 기존 설치도 새 버전으로 올리면 바뀐다. 이미 만든 요약은 그대로 남는다. 요약을 계속 만들려면 새 버전으로 올리기 전에 `CONSOLIDATION_MODE=summarize` 로 정한다. 나중에 정해도 요약을 다시 만들지만, 그 사이 `link` 가 이은 일화 기억은 요약하지 않는다 (#1627)
- `CONSOLIDATION_MODE` 에 잘못된 값을 적으면 `summarize` 대신 `link` 로 동작한다. 경고는 전처럼 한 번 남긴다 (#1627)
