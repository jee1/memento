Added
- `remember` 가 첨부 받는 폴더의 그림과 PDF 를 받는다(`attachments: [{ path, description? }]`, 기본 꺼짐 `MEMENTO_ATTACHMENTS_ENABLED`). 서버가 글자를 읽어 본문에 넣고, 그림을 볼 수 있는 클라이언트는 `description` 으로 설명을 함께 넣는다. 원본은 보관하지 않고 sha256 과 받는 폴더 기준 경로를 기록한다. 켜는 법과 한계는 `docs/agents/commands.md` 「첨부 설정」 (#1937)
