"""memento 로컬 임베딩 모델 파일을 원본 가중치에서 만들고 sha256.json 과 대조한다 (#1729).

dragonkue/multilingual-e5-small-ko-v2 를 고정한 revision 으로 받아 optimum 으로 ONNX 로 내보내고,
onnxruntime 동적 int8(QUInt8)로 양자화한다. 결과는 이 폴더의 multilingual-e5-small-ko-v2/ 에 쓴다.
fp32 ONNX(470MB)는 싣지 않는다. 대조가 하나라도 어긋나면 0 이 아닌 값으로 끝난다.

usage: python build.py           # 만들고 대조
       python build.py --verify  # 이미 만든 파일만 대조
"""
import hashlib
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

# onnxruntime 1.29 부터 사용 통계를 Microsoft 로 보낸다(기본 켜짐). onnxruntime 을 싣기 전에 끈다.
os.environ.setdefault('ORT_DISABLE_TELEMETRY', '1')

# 전제: 아래 revision 의 INPUT_FILES 는 사람이 읽고 확인한 것이다. 고정한 transformers 는 이 파일들의 내용을 믿고 읽는다.
# REPO 나 REVISION 을 바꾸면 새 revision 의 INPUT_FILES 를 다시 읽고, input_problems() 가 멈추면 그 필드가
# 무엇인지 확인한 뒤에 CONFIG_KEYS 를 고친다. 변환은 받은 폴더에서만 읽는다. hub 이름을 넘기면 optimum 이
# 토크나이저를 revision 없이(main 에서) 다시 받는다.
REPO = 'dragonkue/multilingual-e5-small-ko-v2'
REVISION = 'fcfc26bf355882620c48df58be112275bd756f50'
INPUT_FILES = ['config.json', 'tokenizer_config.json', 'tokenizer.json', 'special_tokens_map.json', 'model.safetensors']
CONFIG_KEYS = {
    'architectures', 'attention_probs_dropout_prob', 'classifier_dropout', 'hidden_act', 'hidden_dropout_prob',
    'hidden_size', 'initializer_range', 'intermediate_size', 'layer_norm_eps', 'max_position_embeddings',
    'model_type', 'num_attention_heads', 'num_hidden_layers', 'pad_token_id', 'position_embedding_type',
    'tokenizer_class', 'torch_dtype', 'transformers_version', 'type_vocab_size', 'use_cache', 'vocab_size',
}
HERE = Path(__file__).resolve().parent
MODEL_DIR = 'multilingual-e5-small-ko-v2'


def input_problems(config: dict, tokenizer_config: dict) -> list[str]:
    """받은 설정 파일이 transformers 에 넘겨도 되는 꼴인지 본다. 문제 목록을 돌려준다."""
    problems = [f'config.json: 확인하지 않은 필드 {key}' for key in sorted(set(config) - CONFIG_KEYS)]
    if 'auto_map' in tokenizer_config:
        problems.append('tokenizer_config.json: auto_map')
    # 이 필드가 없으면 transformers 가 special_tokens_map.json 의 모든 키를 토크나이저 인자로 합친다
    if 'added_tokens_decoder' not in tokenizer_config:
        problems.append('tokenizer_config.json: added_tokens_decoder 가 없다')
    template = tokenizer_config.get('chat_template')
    if template is not None and not isinstance(template, str):
        problems.append(f'tokenizer_config.json: chat_template 이 문자열이 아니다({type(template).__name__})')
    return problems


assert input_problems({'model_type': 'bert'}, {'added_tokens_decoder': {}, 'chat_template': 'x'}) == []
assert input_problems({'_attn_implementation_internal': 'x', 'attribute_map': {}}, {'chat_template': {'a': 'b'}, 'auto_map': {}}) == [
    'config.json: 확인하지 않은 필드 _attn_implementation_internal',
    'config.json: 확인하지 않은 필드 attribute_map',
    'tokenizer_config.json: auto_map',
    'tokenizer_config.json: added_tokens_decoder 가 없다',
    'tokenizer_config.json: chat_template 이 문자열이 아니다(dict)',
]


def fetch_inputs(to: Path) -> Path:
    """고정 revision 의 INPUT_FILES 만 빈 폴더에 받아 검사하고 그 폴더를 돌려준다."""
    from huggingface_hub import snapshot_download

    source = Path(snapshot_download(REPO, revision=REVISION, allow_patterns=INPUT_FILES, local_dir=to))
    config, tokenizer_config = (
        json.loads((source / name).read_text(encoding='utf-8')) for name in ('config.json', 'tokenizer_config.json')
    )
    problems = input_problems(config, tokenizer_config)
    if problems:
        sys.exit('입력 검증 실패, 변환하지 않는다:\n' + '\n'.join(problems))
    return source


def build(out: Path) -> None:
    from onnxruntime.quantization import QuantType, quantize_dynamic
    from optimum.onnxruntime import ORTModelForFeatureExtraction
    from transformers import AutoTokenizer

    if out.exists():
        shutil.rmtree(out)
    (out / 'onnx').mkdir(parents=True)
    with tempfile.TemporaryDirectory() as tmp:
        source = fetch_inputs(Path(tmp) / 'source')
        exported = Path(tmp) / 'exported'
        ORTModelForFeatureExtraction.from_pretrained(source, export=True).save_pretrained(exported)
        AutoTokenizer.from_pretrained(source).save_pretrained(out)
        shutil.copy(exported / 'config.json', out / 'config.json')
        quantize_dynamic(
            str(exported / 'model.onnx'),
            str(out / 'onnx' / 'model_quantized.onnx'),
            weight_type=QuantType.QUInt8,
        )


def verify() -> list[str]:
    expected: dict[str, str] = json.loads((HERE / 'sha256.json').read_text(encoding='utf-8'))
    actual = {
        path.relative_to(HERE).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in (HERE / MODEL_DIR).rglob('*')
        if path.is_file()
    }
    problems = [f'{name}: 없음' for name in expected if name not in actual]
    problems += [f'{name}: 예상 밖 파일' for name in actual if name not in expected]
    problems += [
        f'{name}: sha256 {actual[name]} != {digest}'
        for name, digest in expected.items()
        if name in actual and actual[name] != digest
    ]
    return problems


if __name__ == '__main__':
    if '--verify' not in sys.argv[1:]:
        build(HERE / MODEL_DIR)
    problems = verify()
    for problem in problems:
        print(f'불일치 {problem}', file=sys.stderr)
    if problems:
        sys.exit(1)
    print(f'sha256 일치: {MODEL_DIR}/ 파일 {len(json.loads((HERE / "sha256.json").read_text(encoding="utf-8")))}개')
