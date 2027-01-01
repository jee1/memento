# @memento/agent-integration

에이전트 lifecycle hook을 위한 공통 capture runtime이다.

- v1 envelope 검증과 정규화
- 저장·로그·telemetry 이전 fail-closed redaction
- event 32KiB, batch 50건/512KiB 제한
- 종료·실패 이벤트 우선 bounded queue
- 최대 2회 transient retry와 1~5000ms timeout
- hook 경로에 예외를 전파하지 않는 capture result

`capture()`는 로컬 처리와 enqueue만 수행한다. 네트워크 전송은 `drain()`으로 분리되어
에이전트 hook 반환을 차단하지 않는다.

## 저장 전 마스킹

규칙은 `src/text-redaction.ts` 에, 이름이 붙은 값의 자리는 `src/assigned-ranges.ts` 에, 전화번호와 주민등록번호의 모양은 `src/number-patterns.ts` 에, 다음 이름이 시작하는 자리는 `src/next-names.ts` 에, 문장에 적은 값은 `src/sentence-values.ts` 에, 한글 이름의 칸은 `src/korean-fields.ts` 에, 가린 자리를 받은 글의 자리로 찾는 방법은 `src/masked-ranges.ts` 에, 그대로 두는 값의 판정은 `src/text-redaction-exemptions.ts` 에 있다. 훅 수집, 서버 수집, 세션 요약, 판정기로 보내는 글이 함께 쓴다. 가린 자리는 `[REDACTED:<RULE>]` 로 바뀐다.

이름과 값을 이어 적은 글은 두 번 읽는다. 그대로 한 번, 다음 이름 앞에서 줄을 나눠 한 번 읽고 가릴 자리를 합친다. 나눠 읽은 글은 자리를 찾는 데만 쓰고 결과에는 남기지 않는다. 번호의 끝을 정하는 방법을 한 곳에 모았다.

판정기로 보내는 글에는 여기에 `src/outbound-patterns.ts` 의 번호 모양을 더해 쓴다. 저장된 글을 바꾸지 않는 자리라 앞뒤에 글자나 기호가 붙은 모양까지 넓게 본다. 날짜, 커밋, 기억 ID 처럼 번호와 구별되는 숫자는 그대로 둔다. 한 요청에 여러 글을 실을 때는 `prepareRedaction` 과 `combineRedactions` 가 서로 다른 값에 `[REDACTED:<RULE>#1]`, `[REDACTED:<RULE>#2]` 처럼 번호를 붙인다. 뒤에 붙은 문장 부호만 다른 값이 함께 있으면 같은 번호를 쓰고 부호는 글에 남긴다.

- 이름이 붙은 값: `password=`, `token:`, `"api_key": "..."`, `DB_SECRET=`, `REDIS_PASS=`, `pass: "..."`, `--password <값>`, 숫자가 든 `--token <값>` 과 `--api-key <값>`, `curl -u user:<값>`, `scheme://user:<값>@host`, `Authorization` 과 `Bearer` 뒤의 값. `credential` 은 앞에 다른 낱말이 붙으면(`db_credential=`) 보지 않는다
- 여러 겹으로 적은 값: `credentials:` 아래 줄의 `password:`, `password: |` 아래 들여 쓴 글, `APP_SECRETS={"이름":"<값>"}`, `"$(echo <값>)"` 처럼 글자 값이 든 명령 치환, `process.env.DB_PASSWORD || "<값>"` 처럼 이름이 비밀을 가리키는 환경 변수의 기본값
- 문장 속 값: 「비밀번호는 <값>」, 「API 키: <값>」, 「시크릿 키: <값>」, `password is <값>`. 값은 영문, 숫자, 기호로 된 것만 본다
- 한글 이름의 칸: `"비밀번호": "<값>"`, `{'토큰': '<값>'}`. `Password` 처럼 이름을 옮긴 화면 문구, 규칙 설명, `password_hash` 처럼 흔한 코드 낱말로 이은 이름과 호출, 변수, 코드 파일의 줄, 참/거짓, 천 단위로 떨어지거나 앞에 「최대」 같은 말이 붙은 토큰 개수는 그대로 둔다. 그 밖의 번역 문구와 이름, 모델 이름, 여섯 자리부터의 개수는 가리기도 한다
- 모양으로 아는 값: AWS, GitHub, GitLab, npm, Hugging Face, Slack, Google, `sk-`/`pk-` 계열 키, JWT, PEM 개인 키, 32자 이상 16진수, 대소문자와 숫자가 섞인 32자 이상 문자열
- 개인정보: 이메일, 전화번호, 주민등록번호

JSON 의 이름과 식별자 칸(`*_id`, `*_hash`, `*_sha256`)에는 모양으로 아는 토큰, PEM 개인 키, 이름을 함께 적은 값만 본다. 이 자리에서 보는 이름은 `api_key`, `token`, `password`, `passwd`, `pwd`, `secret`, `credential`, `authorization` 으로 끝나는 것이고, `password=<값>` 과 `token: <값>` 모양을 가린다. `user:password:reset` 처럼 `:` 로 마디를 이은 글은 그대로 두고, 빈칸 없는 `:` 뒤에는 영문과 숫자가 섞인 8자 이상만 값으로 본다. 그 8자 안에 `/` 가 있으면 경로로 보고, `arn:aws:secretsmanager:…` 자원 이름 하나만 적은 글도 그대로 둔다.

이름이 붙은 자리에 온 글이 값인지 참조인지 애매하면 가린다. 아래처럼 모양이 확실한 글만 그대로 둔다.

- 타입과 리터럴, `:` 와 빈칸 뒤에 상태를 적은 한글: `token: string`, `password: null`, `"authorization": "required"`, `password: 없음`. 그 밖의 한글은 값으로 본다
- 빈칸을 두고 `key` 를 글과 비교하는 코드: `event.key === 'Enter'`
- 이름이 비밀을 가리키거나 `_` 로 나뉜 변수 참조: `$DB_PASSWORD`, `${TOKEN}`, `process.env.DB_PASSWORD`, `{{ secrets.TOKEN }}`. 작은따옴표 안의 `$이름` 은 값으로 본다
- 따옴표로 싼, 비밀을 꺼내는 명령: `"$(cat ~/.token)"`, `"$(op read op://vault/item)"`. 그 밖의 명령 치환은 가린다
- 선언이나 인자처럼 코드 안에 있는 호출과 멤버 참조: `const password = readPassword()`, `login(password=form.password)`. 숫자나 대문자로 시작하는 낱말이 섞이면 가리고, `이름=값` 만 있는 줄에서도 가린다
- 아래나 옆에 값이 따로 이어지는 이름: `credentials:` 다음 줄의 `password:`. 이름으로 읽기 애매한 `db2.password:` 는 이름과 값을 함께 가린다
- 개수와 결과: `--max-token 4096`, `E2E_PASS=1`, `"pass": "approved"`
- `pass` 로 끝나는 이름에 적은, `/` 와 확장자가 있는 파일 경로: `"pass": "tests/<이름>.spec.ts"`
- 「비밀번호:」 뒤에 온, 마디가 소문자 낱말인 주소: `https://example.test/reset`
- 개수나 순서를 뜻하는 이름에 숫자 없이 적은 낱말: `"nextToken": "abc"`
- 커밋이나 커밋 주소라고 적힌 40자 sha

## Codex

Codex CLI 0.137.0의 SessionStart, UserPromptSubmit, PostToolUse, PreCompact,
Stop command hook payload를 공통 envelope로 변환한다.

`memento connect codex`는 기존 `~/.codex/hooks.json`의 알 수 없는 필드와 trust state를
보존하며 handler를 idempotent하게 추가한다. 변경 시 원본 backup을 만든 뒤 temp file
rename으로 교체한다. `memento hook codex`는 stdin payload를 처리하고 서버 장애나
잘못된 입력에서도 Codex lifecycle을 막지 않도록 exit code 0을 반환한다.

## Claude Code

Claude Code 2.1.153의 SessionStart, UserPromptSubmit, PostToolUse, PreCompact,
Stop command hook payload를 공통 envelope로 변환한다.

`memento connect claude-code`는 기존 `~/.claude/settings.json`을 보존하며 handler를
idempotent하게 추가한다. 변경 시 원본 backup을 만든 뒤 temp file rename으로 교체한다.
`memento hook claude-code`는 stdin payload를 처리하고 서버 장애나 잘못된 입력에서도
Claude Code lifecycle을 막지 않도록 exit code 0을 반환한다.
두 명령은 `npm i -g memento-mcp-server` 가 설치하는 `memento` bin 으로 실행한다.

### Case 지침 주입 (UserPromptSubmit / beforeSubmitPrompt)

`case` 태그 기억을 프롬프트마다 recall해 호스트 스키마로 붙인다. Claude Code와 Codex는
`hookSpecificOutput.additionalContext`, Cursor는 `additional_context`이다. 선택·중복 제거·로그는
세 호스트가 같다. 기본은 꺼짐이다. 설정, 래퍼 스크립트, shadow 로그 검토, live 전환은
[case 지침 주입 가이드](../../docs/guides/ko/case-directive-injection.md)에 있다.

| 변수 | 뜻 |
|------|----|
| `MEMENTO_DIRECTIVES` | `1`/`true`일 때만 켠다 |
| `MEMENTO_DIRECTIVES_MODE` | `shadow`(기본, 로그만 남기고 주입 안 함) 또는 `live` |
| `MEMENTO_DIRECTIVES_PINNED_FILE` | 매번 앞에 붙일 고정 지침 파일(1KB 이하) |
| `MEMENTO_DIRECTIVES_SKIP_PREFIXES` | `\|` 로 나눈 글 목록. 이 글로 시작하는 발화는 case 검색을 건너뜀(고정 지침은 그대로). 기본 비어 있음 |
| `MEMENTO_DIRECTIVES_DEFAULT_STRIP` | `0`/`false`/`off` 이면 기본 묶음 규칙(그림 표시 `[Image #N]`)을 끈다. 설정한 STRIP_BLOCKS 규칙이 먼저 걸리고 기본 규칙이 뒤에 더해진다. `no`, `disabled` 도 끈다 |
| `MEMENTO_DIRECTIVES_STRIP_BLOCKS` | `\|` 로 나눈 규칙 목록. 규칙은 `시작글` 또는 `시작글=>끝글`. 줄 머리가 시작글인 곳부터 끝글(포함)까지, 끝글이 없으면 그 문단 끝까지를 도구 안내 묶음으로 보고 떼어 낸 남은 글로 case 를 검색함(끝글은 시작한 줄 안이나 뒷줄 300줄 안의 그 글로 끝나는 줄, 못 찾으면 시작한 줄만). 남은 글이 없으면 `skipped:bundle-only`. `SKIP_PREFIXES` 에도 걸리면 건너뛰기가 먼저. 설정한 규칙이 먼저 걸리고 기본 규칙(`DEFAULT_STRIP`)이 뒤에 더해진다 |
| `MEMENTO_DIRECTIVES_LOG_DIR` | 주입 로그 폴더. 기본 `~/.claude/state/directive-log` |
| `MEMENTO_DIRECTIVES_CASES_DIR` | 서버 없이 읽을 마크다운 case 폴더(설정 시 서버 recall보다 우선) |
| `MEMENTO_CAPTURE` | `0`이면 lifecycle 캡처를 끈다 (기본: 1) |

- case 는 `case` 태그를 단 semantic 기억이거나, 마크다운 폴더의 한 줄이다. 본문은 300자 이하로 둔다.
- 유한한 숫자 `final_score`가 `0.5 − 0.10·ln2/10`(≈ 0.4931, #1694) 이상인 후보만 고른다. 점수가 없거나 잘못된 후보는 제외한다.
  로그의 `cases[].final_score`와 `candidates[{id, final_score}]`로 선택 결과와 전체 유효 후보의 점수를 확인한다.
- `MEMENTO_DIRECTIVES_CASES_DIR` 이 있으면 로컬 `.md` 줄을 읽고, 없으면 `server.json` 포트로 `/mcp` `tools/call` recall 을 한 번 보낸다.
  서버 경로의 `MEMENTO_API_KEY`는 `MEMENTO_API_TOKENS`에 있는 토큰이어야 한다.
- 훅은 전역 설치한 CLI로 실행한다. `npx`는 기동이 느려 3.5초 마감을 넘긴다. 전역 설치에
  `memento` 명령이 없으면 `node "$(npm root -g)/memento-mcp-server/dist/cli.js" hook <claude-code|codex|cursor>`로
  실행한다([#1492](https://github.com/jee1/memento/issues/1492)).
- Claude Code와 Codex 훅은 lifecycle 캡처도 함께 실행한다. Cursor `hook cursor`는 지침 주입만 한다.
- lifecycle 캡처를 끄고 지침 주입만 쓰려면 `MEMENTO_CAPTURE=0`으로 둔다 (#1494).
- 한 세션에서 같은 case는 한 번만 주입하고 Claude Code/Codex PreCompact에서 초기화한다. 서버 장애나
  마감 초과는 빈 출력과 fallback 로그 한 줄로 끝난다.
