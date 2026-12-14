# @jee1/memento-embedding-e5-small-ko-v2

memento 의 로컬 임베딩 모델 파일만 담은 npm 패키지다. `memento-mcp-server` 가 정확한 버전으로 의존하고, 런타임은 원격 내려받기를 끈 채 이 패키지 안 폴더에서 모델을 읽는다(#1729).

- 원본 모델: [dragonkue/multilingual-e5-small-ko-v2](https://huggingface.co/dragonkue/multilingual-e5-small-ko-v2), revision `fcfc26bf355882620c48df58be112275bd756f50`, apache-2.0
- 기반 모델: [intfloat/multilingual-e5-small](https://huggingface.co/intfloat/multilingual-e5-small), MIT
- 변경: optimum 으로 ONNX 내보내기, onnxruntime 동적 int8(QUInt8) 양자화. fp32 모델은 싣지 않는다. 자세한 내용은 `NOTICE`.

## 싣는 파일

```
multilingual-e5-small-ko-v2/
  config.json
  special_tokens_map.json
  tokenizer.json
  tokenizer_config.json
  onnx/model_quantized.onnx
LICENSE  NOTICE  README.md
```

모델 폴더 이름(`multilingual-e5-small-ko-v2`)이 transformers.js 의 모델 id 이고 `memory_embedding.model` 에 저장되는 이름과 같다. 다섯 파일의 sha256 은 `sha256.json` 에 있다. 측정에 쓴 파일과 같은 값이다.

## 만들기와 게시 (주인만)

```bash
./publish.sh --dry-run   # 가상환경 준비, 변환, sha256 대조, npm publish --dry-run 크기 확인까지
./publish.sh             # 위와 같고, 확인을 받은 뒤 npm publish --access public
```

- 변환 도구 버전은 `requirements.txt` 로 고정한다(측정에 쓴 환경의 목록에서 보안 갱신만 올렸고, 올린 목록으로 다시 만든 파일도 `sha256.json` 과 같았다. python 3.12).
- `requirements.txt` 의 판마다 배포 파일 sha256 을 붙여 두고 `pip` 이 그 파일만 설치한다(`--require-hashes`). 소스 빌드는 하지 않는다(`--only-binary :all:`). `publish.sh` 는 python 3.12 가상환경을 매번 비우고 다시 만든다(`PYTHON=` 을 주면 이 설치를 건너뛰며 `--dry-run` 에서만 받는다. 게시는 hash 를 검사한 가상환경으로만 한다). 판을 바꾸면 `python lock_hashes.py` 로 hash 를 다시 붙인다. torch 처럼 판에 `+cpu` 가 붙은 패키지는 PyTorch CPU 색인에서, 나머지는 PyPI 에서만 hash 를 받는다.
- `build.py` 는 원본을 고정한 revision 으로 받아 변환하고 `sha256.json` 과 대조한다. sha256 이 하나라도 어긋나면 멈춘다. 받는 파일은 `INPUT_FILES` 뿐이고 변환은 받은 폴더에서만 읽는다. 변환 전에 `config.json` 은 확인한 키 집합에 없는 필드가 있으면, `tokenizer_config.json` 은 `auto_map` 이 있거나 `added_tokens_decoder` 가 없거나 `chat_template` 이 문자열이 아니면 멈춘다. revision 을 바꿀 때는 `build.py` 맨 위 주석의 순서를 따른다. 같은 기계, 같은 도구 버전에서는 비트 단위로 같았다. 다른 기계에서 같은지는 모른다. 어긋나면 게시하지 않는다.
- 처음 게시는 주인의 npm 로그인으로 한다. npm OIDC trusted publishing 은 이미 있는 패키지에만 붙고 새 패키지를 만들지 못한다.
- 게시 워크플로는 없다. 모델 파일이 바뀔 때만 다시 게시한다.

## 버전 규칙

- 모델 파일 바이트가 그대로이고 README, NOTICE, `package.json` 만 바뀌면 patch 를 올린다.
- 모델 파일 바이트가 바뀌면(다시 변환) major 를 올리고 memento 의 저장 이름(`storedName`)도 바꾼다. 같은 저장 이름에 다른 벡터가 섞이지 않게 한다.
- 다른 모델은 새 패키지 이름이다.
