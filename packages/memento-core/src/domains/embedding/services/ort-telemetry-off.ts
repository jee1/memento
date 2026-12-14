/**
 * onnxruntime 1.29 부터 Linux, macOS 빌드가 사용 통계를 Microsoft 로 보낸다(기본 켜짐).
 * onnxruntime 은 이 값을 처음 초기화할 때 한 번만 읽는다. 그래서 onnxruntime 을 싣는 모듈보다
 * 먼저 import 해야 한다. `@huggingface/transformers` 4.3 의 node 백엔드도 같은 값을 세운다.
 * 여기서는 그 줄이 빠지는 판에 대비해 한 번 더 둔다. 이 모듈은 이미 있는 값을 건드리지 않지만,
 * transformers 4.3 은 `=` 로 덮어쓰므로 지금 서버 길에서는 사용자가 0 을 줘도 1 이 된다.
 */
process.env.ORT_DISABLE_TELEMETRY ??= '1';
