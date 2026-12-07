"""requirements.txt 의 고정 판마다 배포 파일 sha256 을 붙여 고쳐 쓴다. 판을 바꾼 뒤 다시 돌린다.

판에 로컬 표시(+cpu)가 붙은 패키지는 PyTorch CPU 색인에서, 나머지는 PyPI 에서만 hash 를 받는다.
python 3.12 에 설치될 수 있는 wheel(cp312, abi3, py3)만 싣고 소스 빌드는 막는다(--only-binary :all:).
요구사항 줄은 `이름==판` 만 받는다. extras, 환경 표시, 줄 끝 주석이 있거나 hash 를 하나도 못 찾으면 쓰지 않고 멈춘다.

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
PIN = re.compile(r'^([A-Za-z0-9][A-Za-z0-9_.\-]*)==([0-9][0-9A-Za-z.!+_\-]*)$')
PY312_TAGS = ('-cp312-', '-abi3-', '-py3-', '-py2.py3-')
ADDED_OPTIONS = ['--require-hashes', '--only-binary :all:']


def fits_py312(filename: str) -> bool:
    return filename.endswith('.whl') and any(tag in filename for tag in PY312_TAGS)


def get(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=60) as response:
        return response.read()


def pypi_hashes(name: str, version: str) -> list[str]:
    release = json.loads(get(f'https://pypi.org/pypi/{urllib.parse.quote(name)}/{urllib.parse.quote(version)}/json'))
    return sorted({f['digests']['sha256'] for f in release['urls'] if fits_py312(f['filename'])})


def torch_index_hashes(name: str, version: str) -> list[str]:
    page = get(f'{TORCH_INDEX}/{re.sub(r"[-_.]+", "-", name).lower()}/').decode('utf-8')
    prefix = f'{re.sub(r"[-_.]+", "_", name)}-{version}-'.lower()
    links = re.findall(r'href="[^"]*/([^"/#]+)#sha256=([0-9a-f]{64})"', page)
    return sorted(
        {digest for link, digest in links if (f := urllib.parse.unquote(link).lower()).startswith(prefix) and fits_py312(f)}
    )


def requirement_lines(text: str) -> list[str]:
    """hash 줄을 떼고 논리 줄만 남긴다. 이어진 hash 줄은 들여 쓰여 있다."""
    return [line.split(' \\')[0].strip() for line in text.splitlines() if line.strip() and not line.startswith(' ')]


def main() -> int:
    options: list[str] = []
    pins: list[tuple[str, str]] = []
    rejected: list[str] = []
    for line in requirement_lines(REQ.read_text(encoding='utf-8')):
        if line.startswith('#'):
            continue
        if line.startswith('-'):
            if line not in options and line not in ADDED_OPTIONS:
                options.append(line)
            continue
        match = PIN.match(line)
        if match:
            pins.append((match.group(1), match.group(2)))
        else:
            rejected.append(line)
    if rejected:
        print(f'`이름==판` 꼴이 아닌 줄(extras, 환경 표시, 줄 끝 주석은 받지 않는다): {rejected}', file=sys.stderr)
        return 1

    out = options + ADDED_OPTIONS
    missing = []
    for name, version in pins:
        hashes = torch_index_hashes(name, version) if '+' in version else pypi_hashes(name, version)
        if not hashes:
            missing.append(f'{name}=={version}')
        out.append(' \\\n'.join([f'{name}=={version}'] + [f'    --hash=sha256:{digest}' for digest in hashes]))
    if missing:
        print(f'python 3.12 wheel hash 를 찾지 못한 판: {", ".join(missing)}', file=sys.stderr)
        return 1
    REQ.write_text('\n'.join(out) + '\n', encoding='utf-8')
    print(f'{REQ.name}: 패키지 {len(pins)}개에 hash 를 붙였다')
    return 0


if __name__ == '__main__':
    sys.exit(main())
