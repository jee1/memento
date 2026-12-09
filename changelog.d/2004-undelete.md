Added
- 관리자 API 로 유예 중인 소프트 삭제 기억을 보고(`GET /admin/forgetting/soft-deleted`) 한 건씩 되살린다(`POST /admin/forgetting/soft-deleted/{id}/undelete`). 되살릴 때 지금 임베딩 제공자로 다시 임베딩하고 되살린 시각을 쓰임으로 남겨 다음 망각 정리가 곧바로 다시 지우지 않는다. 영구 삭제된 기억은 410 `purged` 로 답한다 (#2004)
