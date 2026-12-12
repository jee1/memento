Security
- 묶인 토큰의 core, vault 저장 칸을 바로잡는다. 이 버전 전에는 묶인 토큰의 core, vault 가 기본 칸에 저장됐다. agent 를 묶은 토큰을 써 온 운영자는 기본 칸의 항목을 훑어보고 모르는 항목은 정리한다(읽기 전용):
  `sqlite3 -readonly "${DB_PATH:-$HOME/.memento/memory.db}" "SELECT 'core', key, updated_at FROM core_memory WHERE agent_id = 'default' UNION ALL SELECT 'vault', key, created_at FROM knowledge_vault WHERE agent_id = 'default' AND deleted_at IS NULL ORDER BY 3 DESC"`
