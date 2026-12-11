#!/usr/bin/env python3
"""Memento 받아쓰기 사이드카 예시(#1937 단계 4, spec 19.6). 표준 라이브러리만 쓴다.

POST /transcribe 로 소리 바이트(Content-Length 필수)를 받아 임시 파일에 쓰고, 같은 폴더의 stt.py 를 자식으로 돌려
받아쓴 글을 text/plain 으로 돌려준다. 받아쓰기 옵션은 stt.py 한 곳에만 있다. POST /transcribe?light=1 은 stt.py --light 다.
설정을 주소에 두는 까닭: Memento 는 받아쓰기 명령 인자(사이드카 주소 포함)로 기억의 converter 값을 만든다.

- 인증이 없다. compose 내부 망에만 붙이고 호스트에 포트를 열지 않는다(docker-compose.stt.example.yml).
- 받아쓰기는 한 번에 하나다. 다음 요청은 앞 요청이 끝날 때까지 본문을 받지 않고 기다린다(기다리는 요청이 디스크를 쓰지 않는다).
- 클라이언트가 끊기면(Memento 서버의 시간 상한, 기억 삭제) 받아쓰는 자식을 끝낸다.
- 받은 소리는 받아쓴 뒤 바로 지운다. 받아쓴 글, 요청, 자식의 표준 오류를 로그에 남기지 않는다.
- 자식이 SIGKILL 로 끝나면(메모리 부족) 507 을 주고 표준 오류에 한 줄을 쓴다. 다른 실패는 500 이다.

설정(env): STT_COMMAND(JSON 배열, 기본 stt.py. 끝에 소리 경로가 붙는다), STT_MAX_BYTES(기본 200MB,
Memento 의 MEMENTO_STT_MAX_BYTES 보다 작으면 큰 소리가 413 으로 실패한다), STT_PORT(기본 8000).
"""
import json
import os
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit


def int_env(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if raw.isascii() and raw.isdigit():
        return int(raw)
    if raw:
        print(f"[CONFIG WARN] {name} 는 정수여야 합니다. 기본값 {default} 를 씁니다", file=sys.stderr, flush=True)
    return default


def command_env() -> list:
    raw = os.environ.get("STT_COMMAND", "").strip()
    if not raw:
        return [sys.executable, str(Path(__file__).with_name("stt.py"))]
    try:
        value = json.loads(raw)
    except ValueError:
        value = None
    if not (isinstance(value, list) and value and all(isinstance(item, str) and item for item in value)):
        sys.exit("[CONFIG ERROR] STT_COMMAND 는 비어 있지 않은 JSON 문자열 배열이어야 합니다")
    return value


COMMAND = command_env()
# Memento 의 MEMENTO_STT_MAX_BYTES 와 같은 범위(1~1,024MB)로 잘라 같은 값을 주면 같은 상한이 되게 한다
MAX_BYTES = min(max(int_env("STT_MAX_BYTES", 200 * 1024 * 1024), 1024 * 1024), 1024 * 1024 * 1024)
PORT = int_env("STT_PORT", 8000)
MAX_OUTPUT = 1024 * 1024
CHUNK = 1024 * 1024
SPOOL = Path(tempfile.gettempdir()) / "stt-sidecar"  # 컨테이너 하나에 사이드카 하나라 고정 이름이다. 기동 때 통째로 지운다

job_lock = threading.Lock()
running: list = []  # 받아쓰는 자식(락 때문에 많아야 하나)


def kill_group(proc: subprocess.Popen) -> None:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, _request, _client_address) -> None:
        # 기본 처리는 클라이언트 주소와 traceback 을 쓴다. 요청을 로그에 남기지 않으므로 예외 종류만 쓴다
        print(f"요청 처리 중 오류: {type(sys.exc_info()[1]).__name__}", file=sys.stderr, flush=True)


class Handler(BaseHTTPRequestHandler):
    timeout = 60  # 올리는 도중 멈춘 연결이 스레드를 붙잡지 않게

    def log_message(self, *_args) -> None:
        pass

    def reply(self, status: int, body: bytes = b"") -> None:
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def client_gone(self) -> bool:
        # POLLRDHUP 은 아직 읽지 않은 본문이 버퍼에 남아 있어도 상대가 닫은 것을 본다(락을 기다리는 요청).
        # shortcut: 수신 창이 찬 채 끊긴 큰 본문은 FIN 이 닿지 않아 락을 얻은 뒤 본문 읽기에서 끝난다, 기다리는 요청이 흔해지면 대기 시간 상한을 둔다
        poller = select.poll()
        poller.register(self.connection, getattr(select, "POLLRDHUP", 0) | select.POLLHUP | select.POLLERR)
        return bool(poller.poll(0))

    def do_POST(self) -> None:
        url = urlsplit(self.path)
        if url.path != "/transcribe":
            return self.reply(404)
        query = parse_qs(url.query, keep_blank_values=True)
        if query not in ({}, {"light": ["1"]}):
            return self.reply(400)
        length = self.headers.get("Content-Length", "")
        if not (length.isascii() and length.isdigit()):
            return self.reply(411)
        if len(length) > 12 or int(length) > MAX_BYTES:
            return self.reply(413)
        while not job_lock.acquire(timeout=1):
            if self.client_gone():
                return
        if self.client_gone():  # 기다린 마지막 1초 안에 끊긴 요청
            job_lock.release()
            return
        try:
            result = self.receive_and_transcribe(int(length), "light" in query)
        finally:
            job_lock.release()
        if result is not None:
            self.reply(*result)

    def receive_and_transcribe(self, length: int, light: bool):
        fd, path = tempfile.mkstemp(dir=SPOOL)
        try:
            with os.fdopen(fd, "wb") as out:
                remaining = length
                while remaining:
                    chunk = self.rfile.read(min(CHUNK, remaining))
                    if not chunk:
                        return None
                    out.write(chunk)
                    remaining -= len(chunk)
            return self.transcribe(path, light)
        finally:
            Path(path).unlink(missing_ok=True)

    def transcribe(self, path: str, light: bool):
        try:
            proc = subprocess.Popen(
                [*COMMAND, *(["--light"] if light else []), path],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
        except OSError:
            return 500, b""
        running.append(proc)
        output = bytearray()

        def drain() -> None:
            while chunk := proc.stdout.read1(65536):
                output.extend(chunk)
                if len(output) > MAX_OUTPUT:
                    kill_group(proc)
                    return

        reader = threading.Thread(target=drain, daemon=True)
        reader.start()
        try:
            while True:
                try:
                    proc.wait(timeout=1)
                    break
                except subprocess.TimeoutExpired:
                    if self.client_gone():
                        return None
        finally:
            kill_group(proc)
            proc.wait()
            reader.join()
            running.remove(proc)
        if proc.returncode == -signal.SIGKILL and len(output) <= MAX_OUTPUT:
            print("받아쓰기 자식이 SIGKILL 로 끝났습니다. 메모리 부족이면 mem_limit 과 기계 여유를 늘립니다", file=sys.stderr, flush=True)
            return 507, b""
        if proc.returncode != 0 or len(output) > MAX_OUTPUT:
            return 500, b""
        return 200, bytes(output)


def stop(*_args) -> None:
    # 요청 스레드의 finally 를 기다리지 않고 끝나므로 받던 소리와 받아쓰던 자식을 여기서 치운다
    for proc in list(running):
        kill_group(proc)
    shutil.rmtree(SPOOL, ignore_errors=True)
    os._exit(0)


def main() -> None:
    # 받아쓰는 도중 메모리 부족으로 죽었다 다시 뜬 컨테이너에 남은 소리를 지운다
    shutil.rmtree(SPOOL, ignore_errors=True)
    SPOOL.mkdir(mode=0o700, parents=True)
    signal.signal(signal.SIGTERM, stop)
    server = Server(("0.0.0.0", PORT), Handler)
    print(f"stt sidecar listening on {server.server_address[1]}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
