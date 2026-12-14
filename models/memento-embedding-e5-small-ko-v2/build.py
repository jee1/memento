"""memento 로컬 임베딩 모델 파일을 원본 가중치에서 만들고 sha256.json 과 대조한다 (#1729).

dragonkue/multilingual-e5-small-ko-v2 를 고정한 revision 으로 받아 optimum 으로 ONNX 로 내보내고,
onnxruntime 동적 int8(QUInt8)로 양자화한다. 결과는 이 폴더의 multilingual-e5-small-ko-v2/ 에 쓴다.
fp32 ONNX(470MB)는 싣지 않는다. 대조가 하나라도 어긋나면 0 이 아닌 값으로 끝난다.

usage: python build.py           # 만들고 대조
       python build.py --verify  # 이미 만든 파일만 대조
"""
import hashlib
import json
import shutil
import sys
import tempfile
from pathlib import Path

# 전제: 아래 revision 의 config.json 과 tokenizer_config.json 은 사람이 읽고 확인한 것이다.
# REPO 나 REVISION 을 바꾸면 새 revision 의 두 파일을 다시 읽는다. input_problems() 가 막는 꼴이 생겼는지,
# 처음 보는 필드가 있는지 본 뒤에 올린다. 고정한 transformers 는 이 두 파일의 내용을 믿고 읽는다.
REPO = 'dragonkue/multilingual-e5-small-ko-v2'
REVISION = 'fcfc26bf355882620c48df58be112275bd756f50'
HERE = Path(__file__).resolve().parent
MODEL_DIR = 'multilingual-e5-small-ko-v2'


def input_problems(config: dict, tokenizer_config: dict) -> list[str]:
    """받은 설정 파일이 transformers 에 넘겨도 되는 꼴인지 본다. 문제 목록을 돌려준다."""
    # _name_or_path 는 저장 때 붙는 이름표라 둔다. 그 밖의 _ 필드는 사람이 읽기 전에는 넘기지 않는다
    problems = [f'config.json: 내부용 필드 {key}' for key in sorted(config) if key.startswith('_') and key != '_name_or_path']
    problems += [f'{name}: auto_map' for name, data in (('config.json', config), ('tokenizer_config.json', tokenizer_config)) if 'auto_map' in data]
    template = tokenizer_config.get('chat_template')
    if template is not None and not isinstance(template, str):
        problems.append(f'tokenizer_config.json: chat_template 이 문자열이 아니다({type(template).__name__})')
    return problems


assert input_problems({'model_type': 'bert', '_name_or_path': 'x'}, {'chat_template': 'x'}) == []
assert input_problems({'_attn_implementation_internal': 'x'}, {'chat_template': {'a': 'b'}, 'auto_map': {}}) == [
    'config.json: 내부용 필드 _attn_implementation_internal',
    'tokenizer_config.json: auto_map',
    'tokenizer_config.json: chat_template 이 문자열이 아니다(dict)',
]


def check_inputs() -> None:
    from huggingface_hub import hf_hub_download

    config, tokenizer_config = (
        json.loads(Path(hf_hub_download(REPO, name, revision=REVISION)).read_text(encoding='utf-8'))
        for name in ('config.json', 'tokenizer_config.json')
    )
    problems = input_problems(config, tokenizer_config)
    if problems:
        sys.exit('입력 검증 실패, 변환하지 않는다:\n' + '\n'.join(problems))


def build(out: Path) -> None:
    check_inputs()
    from onnxruntime.quantization import QuantType, quantize_dynamic
    from optimum.onnxruntime import ORTModelForFeatureExtraction
    from transformers import AutoTokenizer

    if out.exists():
        shutil.rmtree(out)
    (out / 'onnx').mkdir(parents=True)
    with tempfile.TemporaryDirectory() as tmp:
        exported = Path(tmp)
        ORTModelForFeatureExtraction.from_pretrained(REPO, revision=REVISION, export=True).save_pretrained(exported)
        AutoTokenizer.from_pretrained(REPO, revision=REVISION).save_pretrained(out)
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
