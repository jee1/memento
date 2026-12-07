"""requirements.txt 의 고정 판마다 배포 파일 sha256 을 붙여 고쳐 쓴다. 판을 바꾼 뒤 다시 돌린다.

판에 로컬 표시(+cpu)가 붙은 패키지는 PyTorch CPU 색인에서, 나머지는 PyPI 에서만 hash 를 받는다.
python 3.12 에 설치될 수 있는 파일(cp312, abi3, py3 wheel 과 sdist)만 싣는다. 하나라도 hash 가 없으면 멈춘다.

usage: python lock_hashes.py
"""
import json
import re
import sys
import urllib.parse
import urllib.request
from pathlib import Path

REQ = Path(__file__).resolve().parent / 'requirements.txt'
TORCH_INDEX = 'https://download.pytorch.org/whl/cpu'
PIN = re.compile(r'^([A-Za-z0-9_.\-]+)==(\S+)')
PY312_TAGS = ('-cp312-', '-abi3-', '-py3-', '-py2.py3-')


def fits_py312(filename: str) -> bool:
    return filename.endswith(('.tar.gz', '.zip')) or any(tag in filename for tag in PY312_TAGS)


def get(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=60) as response:
        return response.read()


def pypi_hashes(name: str, version: str) -> list[str]:
    release = json.loads(get(f'https://pypi.org/pypi/{name}/{version}/json'))
    return sorted({f['digests']['sha256'] for f in release['urls'] if fits_py312(f['filename'])})


def torch_index_hashes(name: str, version: str) -> list[str]:
    page = get(f'{TORCH_INDEX}/{name.lower()}/').decode('utf-8')
    prefix = f'{name.lower().replace("-", "_")}-{urllib.parse.quote(version)}-'
    links = re.findall(r'href="[^"]*/([^"/#]+)#sha256=([0-9a-f]{64})"', page)
    return sorted({digest for filename, digest in links if filename.startswith(prefix) and fits_py312(filename)})


def main() -> int:
    lines = [line.split(' \\')[0] for line in REQ.read_text(encoding='utf-8').splitlines() if not line.startswith(' ')]
    out = [line for line in lines if line.startswith('--extra-index-url')] + ['--require-hashes']
    missing = []
    for line in lines:
        match = PIN.match(line)
        if not match:
            continue
        name, version = match.groups()
        hashes = torch_index_hashes(name, version) if '+' in version else pypi_hashes(name, version)
        if not hashes:
            missing.append(line)
        out.append(' \\\n'.join([line] + [f'    --hash=sha256:{digest}' for digest in hashes]))
    if missing:
        print(f'hash 를 찾지 못한 판: {", ".join(missing)}', file=sys.stderr)
        return 1
    REQ.write_text('\n'.join(out) + '\n', encoding='utf-8')
    print(f'{REQ.name}: 패키지 {len(out) - 2}개에 hash 를 붙였다')
    return 0


if __name__ == '__main__':
    sys.exit(main())
