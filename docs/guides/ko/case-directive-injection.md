# Case 지침 주입 가이드

에이전트에게 준 지침을 파일 하나에 쌓으면 파일이 계속 길어집니다. 훅이 앞부분만 주입하면 뒤쪽 지침은 조용히 빠지고, 지침을 지우면 예전 실수가 다시 나옵니다. Case 지침 주입은 지침을 한 줄씩 `case` 기억으로 저장해 두고, 프롬프트마다 관련 있는 것만 골라 넣습니다. 지침이 늘어도 주입 크기는 일정합니다.

영문 문서: [case-directive-injection.md (EN)](../en/case-directive-injection.md). 설계 배경은 [ADR](../../adr/2026-10-25-issue-1486-case-directive-injection.md)에 있습니다.

## 동작

1. 호스트가 프롬프트를 보내면 훅이 `memento hook claude-code` / `memento hook codex` / `memento hook cursor` 를 실행합니다.
2. 훅은 프롬프트(`MEMENTO_DIRECTIVES_STRIP_BLOCKS` 로 떼어 낼 묶음을 정했다면 그 묶음을 뗀 글) 앞 500자로 후보를 고릅니다(최대 15개). 후보는 memento 서버 `case` 기억이거나, `MEMENTO_DIRECTIVES_CASES_DIR` 마크다운 폴더입니다.
   `<task-notification>` 으로 시작하는 백그라운드 작업 알림과 주제가 없는 발화(`진행해줘`, `네 좋아`, 링크만 붙인 글, 로그만 붙인 글)는 후보를 찾지 않습니다. 주제가 있다는 것은 이슈 번호, 파일이나 경로, 식별자 중 하나가 있거나, 인사와 말투 낱말을 뺀 낱말이 둘 이상이라는 뜻입니다. LLM 은 부르지 않고, UUID 와 해시 조각은 낱말로 세지 않습니다. pinned 지침과 로그 한 줄은 그대로 남습니다. 도구가 사람 발화 앞뒤에 붙이는 안내 묶음(안내문, 전달 메일 틀, 그림 표시)은 `MEMENTO_DIRECTIVES_STRIP_BLOCKS` 로 떼어 낼 수 있고, 떼고 남은 글로 사례를 찾습니다. 남은 글이 없을 때만 건너뜁니다. 건너뛴 이유는 로그 줄의 `case_search`(`searched`, `skipped:no-topic`, `skipped:task-notification`, `skipped:skip-prefix`, `skipped:bundle-only`)에 남습니다.
3. 300자를 넘는 case 는 건너뛰고, 이 세션에서 이미 넣은 case 도 뺍니다. 남은 것을 순위대로 최대 5개, 본문 합계 4,500 bytes 까지 고릅니다.
4. 고정 지침 파일(pinned)이 있으면 맨 앞에 붙입니다.
5. `live` 모드면 호스트 스키마로 컨텍스트를 넘깁니다. Claude Code와 Codex는 `hookSpecificOutput.additionalContext`, Cursor(`beforeSubmitPrompt`)는 `additional_context` + `continue: true` 입니다. `shadow` 모드면 넘기지 않고 로그만 씁니다.
6. Claude Code와 Codex의 `PreCompact` 에서 세션 중복 기록을 초기화합니다. compact 로 사라진 지침이 다시 들어갈 수 있게 합니다.

후보 소스가 없거나 recall 이 1.5초 안에 끝나지 않으면 출력은 비고, 로그에 `fallback:true` 한 줄이 남습니다. 훅은 항상 exit 0 이라 호스트를 막지 않습니다. 세 호스트는 같은 선택·중복 제거·로그 계약을 쓰고, stdout 래퍼만 다릅니다.

관련도 하한은 `DIRECTIVE_POLICY.minFinalScore`의 `0.5 − 0.10·ln2/10`(≈ 0.4931)입니다. 융합 점수에서 usage 상수항(0.10·ln2/10)이 빠지면서(#1694) 같은 후보가 같은 선택을 받도록 초기값 0.5 를 그만큼 내렸습니다. `final_score`가 이 값 이상인 후보만 고릅니다. 점수가 없거나 유한한 숫자가 아니면 제외합니다. 기존 중복 제거·300자·5개·4,500 bytes 제한은 그대로 적용합니다.

기존 shadow 로그 61줄(case 51건)에는 점수가 없어 분포로 하한을 보정하지 못했습니다. 하한은 측정으로 고른 값이 아니라 초기값이며, 새 로그의 `candidates[{id, final_score}]`로 하한 미만을 포함한 전체 유효 후보의 분포를 확인해 조정합니다.

## 준비

두 경로 중 하나만 있으면 됩니다.

- **마크다운 폴더(서버 불필요, 권장 입문 경로):** 아래 «서버 없이 마크다운 폴더» 절.
- **memento 서버:** 실행 중인 HTTP 서버(`~/.memento/server.json`), `MEMENTO_API_TOKENS` 에 등록한 토큰을 `MEMENTO_API_KEY` 로 전달.

공통: 전역 설치한 memento CLI. `npx` 는 첫 기동이 수십 초라 훅에 쓰지 않습니다.

## 서버 없이 마크다운 폴더

서버를 띄우지 않고 지침 파일만으로 같은 주입·로그 계약을 씁니다.

1. 폴더를 만듭니다. 예: `mkdir -p ~/memento-cases`
2. `.md` 파일을 넣고, **지침 한 줄 = case 하나**로 적습니다. `#` 제목 줄과 빈 줄은 무시합니다. 파일 맨 앞 YAML frontmatter(`---`)도 무시합니다.

```text
# git.md
risk:low PR 은 CI 통과 후 직접 머지한다
medium/high risk PR 은 사용자에게 묻는다
```

3. 래퍼에 한 줄을 추가합니다.

```bash
export MEMENTO_DIRECTIVES_CASES_DIR="$HOME/memento-cases"
```

`MEMENTO_DIRECTIVES_CASES_DIR` 이 있으면 서버 recall 보다 폴더를 먼저 씁니다. API 키와 서버는 필요 없습니다. lifecycle 캡처까지 끄려면 `MEMENTO_CAPTURE=0` 도 함께 둡니다.

4. 확인: `MEMENTO_DIRECTIVES_MODE=shadow` 로 하루 쓰고 로그를 봅니다.

```bash
jq -c 'select(.inj_id) | {ts, n: (.cases | length), fallback, ids: [.cases[].id]}' \
  ~/.claude/state/directive-log/injections-*.jsonl
```

`cases` 에 기대한 줄이 보이면 `live` 로 올립니다. 폴더 매칭은 지침 단어가 프롬프트에 얼마나 등장하는지로 점수를 매깁니다. 관련 단어가 절반 이상 겹치면 후보에 남습니다.

## 1. 지침을 case 로 저장 (서버 경로)

지침 한 줄을 semantic 기억 하나로 저장하고 `case` 태그를 붙입니다. 300자를 넘는 지침은 둘로 나눠 저장합니다.

```javascript
remember({
  type: "semantic",
  content: "risk:low PR 은 CI 통과 후 직접 머지한다. medium/high 는 사용자에게 묻는다.",
  tags: ["case"]
});
```

항상 지켜야 하는 소수 지침(1KB 이하)은 case 대신 pinned 파일에 둡니다. 예: `~/.claude/pinned-directives.md`.

## 2. 훅 등록

래퍼 스크립트에서 환경 변수를 정하고 CLI 를 실행합니다. API 키를 `settings.json` 의 `env` 에 넣으면 Claude Code 가 띄우는 모든 프로세스에 키가 퍼지므로, 래퍼 안에서 읽는 편이 안전합니다.

```bash
#!/usr/bin/env bash
# ~/.claude/hooks/memento-directives.sh  (Codex·Cursor 도 HOST 만 바꿔 재사용)
HOST="${1:-claude-code}"   # claude-code | codex | cursor
export MEMENTO_DIRECTIVES=1
export MEMENTO_DIRECTIVES_MODE=shadow
export MEMENTO_DIRECTIVES_PINNED_FILE="$HOME/.claude/pinned-directives.md"
# your-token-read-command 는 MEMENTO_API_TOKENS 에 등록한 토큰을 읽어 오는 명령으로 바꾼다
export MEMENTO_API_KEY="$(your-token-read-command)"
exec memento hook "$HOST"
```

전역 설치에 `memento` 명령이 없으면([#1492](https://github.com/jee1/memento/issues/1492)) 마지막 줄을 `exec node "$(npm root -g)/memento-mcp-server/dist/cli.js" hook "$HOST"` 로 바꿉니다.

**Claude Code** — `~/.claude/settings.json` 의 `UserPromptSubmit` 과 `PreCompact`:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "~/.claude/hooks/memento-directives.sh claude-code", "timeout": 5 }] }
    ],
    "PreCompact": [
      { "hooks": [{ "type": "command", "command": "~/.claude/hooks/memento-directives.sh claude-code", "timeout": 5 }] }
    ]
  }
}
```

**Codex** — `~/.codex/hooks.json` 의 `UserPromptSubmit` 과 `PreCompact` 에 `memento hook codex` 래퍼를 등록합니다 (`memento connect codex` 가 lifecycle 핸들러를 넣을 때와 같은 파일).

**Cursor** — `~/.cursor/hooks.json` 의 `beforeSubmitPrompt` 에 `memento hook cursor` 래퍼를 등록합니다. Cursor 경로는 lifecycle 캡처 없이 지침 주입만 합니다.

Claude Code와 Codex 훅은 lifecycle 캡처도 함께 실행합니다. 프롬프트 원문이 로컬 서버에 observation 으로 저장됩니다. lifecycle 캡처를 끄고 지침 주입만 쓰려면 `MEMENTO_CAPTURE=0`으로 설정합니다 (#1494).

## 3. shadow 로그 확인

`shadow` 는 에이전트 출력을 바꾸지 않고 "주입했다면 무엇을 골랐을지"만 기록합니다. 며칠 돌린 뒤 로그를 봅니다.

```bash
jq -c 'select(.inj_id) | {ts, n: (.cases | length), fallback, ids: [.cases[].id]}' \
  ~/.claude/state/directive-log/injections-*.jsonl
```

확인할 것:

- 에이전트가 지침을 어겼을 때 그 지침이 해당 프롬프트의 `cases` 에 있었는지.
- 관련 없는 case 가 자주 끼는지([#1493](https://github.com/jee1/memento/issues/1493)).
- `cases[].final_score`와 `candidates[].final_score`를 비교해 관련도 하한 아래 후보가 제외됐는지.
- `fallback:true` 가 잦은지. 잦으면 서버 상태와 토큰을 봅니다.

로그 한 줄의 필드는 `inj_id`, `ts`, `session_id`, `cwd`, `mode`, `prompt_sha1`, `cases[{id, sha1, text}]`, `skipped`, `fallback`, `context_text` 입니다. 초기화 줄은 `{session_id, reset: true, ts}` 입니다.

새 주입 로그는 `cases[].final_score`와 `candidates[{id, final_score}]`도 기록합니다. 기존 로그의 중복 판정은 점수 필드 없이도 그대로 동작합니다.

## 4. live 로 전환

래퍼의 `MEMENTO_DIRECTIVES_MODE` 를 `live` 로 바꿉니다. 이후 프롬프트에는 아래 모양의 컨텍스트가 붙습니다.

```text
[inj:<session 앞 8자>-<epoch ms>-<prompt sha1 앞 6자>]
<pinned 지침>
- <case 본문>
[cases-in-context: <이 세션에서 넣은 case id>]
```

`inj_id` 로 "그때 어떤 지침이 컨텍스트에 있었는지"를 로그에서 찾을 수 있습니다.

## 환경 변수

| 변수 | 뜻 |
|------|----|
| `MEMENTO_DIRECTIVES` | `1` 또는 `true` 일 때만 켭니다 |
| `MEMENTO_DIRECTIVES_MODE` | `shadow`(기본) 또는 `live` |
| `MEMENTO_DIRECTIVES_PINNED_FILE` | 매번 앞에 붙일 고정 지침 파일(1KB 이하) |
| `MEMENTO_DIRECTIVES_SKIP_PREFIXES` | `\|` 로 나눈 글 목록. 이 글로 시작하는 발화(도구가 자동으로 붙이는 안내문 등)는 case 검색을 건너뜁니다. 고정 지침과 로그는 그대로입니다. 기본은 비어 있어 아무것도 건너뛰지 않습니다 |
| `MEMENTO_DIRECTIVES_STRIP_BLOCKS` | `\|` 로 나눈 규칙 목록. 규칙은 `시작글` 또는 `시작글=>끝글` 입니다. 줄 머리(앞 공백 제외)가 시작글인 곳부터 끝글까지(끝글 포함), 끝글이 없으면 그 문단(빈 줄 앞)까지를 도구 안내 묶음으로 보고 발화에서 떼어 냅니다. 안내 묶음 뒤에 사람이 쓴 글이 이어지는 발화는 그 글로 case 를 찾습니다. 남은 글이 없으면 건너뛰고 로그에 `skipped:bundle-only` 를 남깁니다. 끝글은 시작한 줄 안에 있거나, 뒷줄 300줄 안에서 그 글로 끝나는 줄에 있어야 하고 못 찾으면 시작한 줄만 뗍니다(끝글이 없는 규칙은 시작한 문단까지). 그래서 끝글이 300줄 밖에 있는 긴 묶음은 시작 줄만 빠지고 나머지 묶음 글이 질의에 남습니다. 같은 규칙의 묶음이 안에 다시 열리면 짝을 맞춘 끝글까지 뗍니다(시작글과 끝글이 같은 규칙은 짝을 세지 않습니다). 규칙의 앞뒤 공백은 지워지고 `|` 와 `=>` 는 글에 쓸 수 없습니다. 묶음을 뗀 발화는 로그 줄에 `case_query_stripped: true` 가 남습니다. 예: `[Image #=>]`(그림 표시), `[Tool notice:=>────────────`(여러 줄 안내). 같은 발화가 `MEMENTO_DIRECTIVES_SKIP_PREFIXES` 에도 걸리면 건너뛰기가 먼저입니다. 기본 규칙은 따로 있습니다(아래 `MEMENTO_DIRECTIVES_DEFAULT_STRIP`). 설정한 규칙이 먼저 걸리고 기본 규칙은 그 뒤에 더해집니다. 예를 들어 Orca 를 쓰는 사람은 `[Orca: =>]` 를 넣습니다 |
| `MEMENTO_DIRECTIVES_DEFAULT_STRIP` | `0`, `false`, `off`, `no`, `disabled` 이면 기본 규칙을 끕니다. 기본 규칙은 Claude Code 가 사람 글 앞에 붙이는 그림 표시 `[Image #N]` 하나입니다. 줄머리에서 `[Image #` 뒤에 숫자만 있고 `]` 로 닫히며 그 뒤가 공백, 줄 끝, 다음 그림 표시인 것만 뗍니다. 줄 가운데 언급, `>` 인용, 닫지 않은 줄, `[Image #1 에서 arr[0]` 처럼 숫자 아닌 글이 끼는 줄, `[Image #2](url)` 나 `[Image #3]의` 처럼 표시 뒤에 글자가 붙은 줄, 코드 울타리(````` 나 `~~~`) 안의 줄은 사용자 글로 둡니다. 사용자가 줄머리에 직접 `[Image #1] ` 처럼 쓴 글은 Claude Code 가 붙인 표시와 구분할 수 없어 뗍니다. `<task-notification>` 알림은 사람 글이 없어 이미 통째로 건너뜁니다. `[Pasted text #N]` 은 훅 문서상 펼친 글로 오고, IDE 선택, 시스템 알림 같은 다른 표시는 이 훅의 입력에 들어오는지 확인하지 못해 기본 규칙에 넣지 않았습니다 |
| `MEMENTO_DIRECTIVES_LOG_DIR` | 로그 폴더. 기본 `~/.claude/state/directive-log` |
| `MEMENTO_DIRECTIVES_CASES_DIR` | 서버 없이 읽을 마크다운 case 폴더. 설정 시 서버 recall 보다 우선 |
| `MEMENTO_CONFIG_DIR` | `server.json` 이 있는 폴더. 기본 `~/.memento` |
| `MEMENTO_API_KEY` | 서버 API 토큰(폴더 경로에서는 불필요) |

## 한계

- 마크다운 폴더는 로컬 단어 겹침으로만 고릅니다. 서버 임베딩 recall 만큼 의미 매칭은 하지 않습니다.
- Cursor 는 `beforeSubmitPrompt` 만 지원합니다. compact 후 중복 초기화는 Claude Code/Codex `PreCompact` 경로에만 있습니다.
