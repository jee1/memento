Added
- 첨부 기억(`origin_source.attachments`)을 찾으면 `recall` 결과에 `attachments` 칸(번호, 종류, 받는 폴더 기준 경로, 호스트 경로, sha256, 파일 상태)을, `memory_injection` 에는 첨부마다 `<기억 번호>번 기억 첨부 N: <호스트 경로> (있음|없음|바뀜)` 줄을 저장 자료 경계 뒤의 서버 표시 경계(`<memento-server-<hex>>`) 안에 싣는다. 첨부 기능은 기본으로 꺼져 있고 꺼진 설치는 상태 낱말 없이 경로만 낸다. `recall` 의 `origin_source` 에서는 첨부 경로와 크기를 지운다. 첨부 기억이 낀 대체 후보는 자동 적용에서 빼고 후보로 남긴다 (#1937)
