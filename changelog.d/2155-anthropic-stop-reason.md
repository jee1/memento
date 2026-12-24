Fixed
- Anthropic 응답은 `stop_reason` 이 `end_turn` 일 때만 성공으로 센다. 다른 값은 그 값을 `failureReason` 에
  남기고 오류로 끝낸다 (#2155)
