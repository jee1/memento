Added
- `remember` 에 설명 없이 붙인 그림을 운영자가 정한 명령(`MEMENTO_IMAGE_DESCRIBE_COMMAND`)이 보고 쓴 글을 기억 본문에 나중에 채운다. 글자가 없는 사진도 저장하고 말로 찾는다. 기본은 꺼짐이고, 그림은 그 명령에만 넘긴다. 상태는 `recall` 의 `attachments[].described` 에 보인다. 켜는 법은 `docs/examples/describe/README.md` (#1937)
