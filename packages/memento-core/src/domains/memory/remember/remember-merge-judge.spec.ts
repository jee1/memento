import { describe, expect, it } from 'vitest';

import { extractFactTokens, extractWords, judgeMerge } from './remember-merge-judge.js';

const T = { factFloor: 1, wordFloor: 0.8 };
const accepts = (oldText: string, newText: string): boolean => judgeMerge(oldText, newText, T).accept;

describe('judgeMerge: 다른 사실은 덮지 않는다 (지어낸 글, 유형별)', () => {
  it('A 같은 틀에 날짜나 회차만 다르다', () => {
    const old = '뉴스레터 요약 2026-11-15 호: 항목 세 건, 추천 도구 alpha 와 beta 소개, 다음 호 예고';
    const next = '뉴스레터 요약 2026-11-28 호: 항목 세 건, 추천 도구 alpha 와 beta 소개, 다음 호 예고';
    expect(accepts(old, next)).toBe(false);
    expect(judgeMerge(old, next, T).factContainment).toBeLessThan(1);
  });

  it('B 같은 틀에 이슈나 PR 번호 묶음이 다르다', () => {
    const old = '[2026-12-02] 위키 반영: 이슈 1909, 이슈 1910, PR 1911 을 log 에 옮겼다';
    const next = '[2026-12-02] 위키 반영: 이슈 1914, PR 1915, PR 1912 를 log 에 옮겼다';
    expect(accepts(old, next)).toBe(false);
  });

  it('C 같은 종류의 점검인데 대상 이름이 다르다', () => {
    const old = 'Threads 글 점검: SkillOpt 소개 글의 주장과 출처를 대조했다. 결과 이상 없음';
    const next = 'Threads 글 점검: ARIS 소개 글의 주장과 출처를 대조했다. 결과 이상 없음';
    expect(accepts(old, next)).toBe(false);
  });

  it('D 같은 건의 다른 단계다(이슈 등록과 그 구현)', () => {
    const old = '이슈 1857 등록: 카드 전환 실패 보고, 원인 조사 전';
    const next = 'PR 1858 구현: 카드 전환 수정, 시험 추가, 머지 대기';
    expect(accepts(old, next)).toBe(false);
  });

  it('E 한쪽에만 있던 사실이 사라진다', () => {
    const old = '땜질 금지 지시: 원인을 고친다. 정리 PR 은 담당이 머지하지 않고 오르카가 머지한다. 기한은 12월 3일';
    const next = '땜질 금지 지시: 원인을 고친다. 재발 방지까지 바꾼다';
    expect(accepts(old, next)).toBe(false);
  });
});

describe('judgeMerge: 같은 사실을 고쳐 쓴 글은 덮는다', () => {
  it('옛 글의 사실과 낱말이 모두 남고 새 내용이 더해진다', () => {
    const old = '검색 랭킹 지침: recency scale 은 0.30 으로 둔다. 근거는 1175 운영 5건 통과';
    const next = '검색 랭킹 지침: recency scale 은 0.30 으로 둔다. 근거는 1175 운영 5건 통과, 야간 4건도 통과';
    const j = judgeMerge(old, next, T);
    expect(j.accept).toBe(true);
    expect(j.factContainment).toBe(1);
  });

  it('놓침 꼴: 옛 글의 날짜와 메시지 번호가 새 글에서 빠지면 같은 사실이어도 거절한다(병합 안 하고 새 행으로 저장)', () => {
    const old = '주인 지시 2026-11-29 msg_7cb68049b336: 문제 수정은 땜질 말고 개선한다. 원인을 먼저 고친다';
    const next = '문제 수정은 땜질 말고 개선한다. 원인을 먼저 고치고 재발 방지까지 바꾼다';
    expect(accepts(old, next)).toBe(false);
  });

  it('비교할 것이 없는 옛 글은 덮지 않는다', () => {
    expect(accepts('', '아무 글')).toBe(false);
    expect(accepts('!!', '아무 글')).toBe(false);
  });
});

describe('judgeMerge: 한글, 영문 밖 글자에서도 사실과 낱말이 비지 않는다', () => {
  it('숫자는 글자 종류와 상관없이 사실 토큰이다', () => {
    expect([...extractFactTokens('デプロイは 2026-12-03 に 3 回実行した')].sort()).toEqual(['2026-12-03', '3']);
    expect([...extractFactTokens('版本 2.3.15 于 12 月发布')].sort()).toEqual(['12', '2.3.15']);
    expect([...extractFactTokens('Релиз 2.3.15 вышел 3 декабря')].sort()).toEqual(['2.3.15', '3']);
  });

  it('전각 숫자도 같은 사실로 본다', () => {
    expect([...extractFactTokens('回数は１２回')]).toEqual(['12回']);
  });

  it.each([
    ['일본어', 'デプロイの手順を教えてください', 'デプロイの手順を教えてください。ステージングでも確認する'],
    ['중국어', '请帮我检查这个部署问题', '请帮我检查这个部署问题，并补充回滚步骤'],
    ['러시아어', 'Как настроить деплой сервера', 'Как настроить деплой сервера и откат'],
    ['태국어', 'ช่วยตรวจสอบการติดตั้งเซิร์ฟเวอร์', 'ช่วยตรวจสอบการติดตั้งเซิร์ฟเวอร์ และขั้นตอนย้อนกลับ'],
  ])('%s 는 낱말이 비지 않고 덧붙인 글은 받는다', (_name, old, next) => {
    expect(extractWords(old).size).toBeGreaterThan(0);
    expect(accepts(old, next)).toBe(true);
  });

  it.each([
    ['일본어', '本番環境へのデプロイ手順と注意点を書いた', 'データベース移行のバックアップ方法を整理した'],
    ['중국어', '部署流程和注意事项已经写好', '数据库迁移的备份方法已经整理'],
    ['러시아어', 'Инструкция по деплою сервера в продакшен', 'Резервное копирование базы данных перед миграцией'],
  ])('%s 는 다른 내용이면 거절한다', (_name, old, next) => {
    expect(accepts(old, next)).toBe(false);
  });

  it('한 글자짜리 글자만 있는 글에서도 낱말 추출이 던지지 않는다', () => {
    expect(() => judgeMerge('あ', 'い', T)).not.toThrow();
    expect(() => judgeMerge('😀', '😀😀', T)).not.toThrow();
  });
});

describe('judgeMerge: 단위가 붙은 수는 단위까지 한 사실이다', () => {
  it.each([
    ['한글 단위', '타임아웃은 30초로 둔다', '타임아웃은 30분으로 둔다'],
    ['영문 단위', 'timeout is 30s', 'timeout is 30m'],
    ['용량 단위', '디스크 50MB 사용', '디스크 50GB 사용'],
    ['일본어 단위', '30秒でタイムアウト', '30分でタイムアウト'],
    ['러시아어 단위', 'таймаут 30 сек', 'таймаут 30 мин'],
    ['단위 붙은 수의 자리 바꿈', '파티션 12개 동시 40건', '파티션 40개 동시 12건'],
    ['부호', '온도 -5도', '온도 5도'],
    ['퍼센트', '성공률 95%', '성공률 59%'],
  ])('단위나 부호만 다른 글은 거절한다: %s', (_name, old, next) => {
    expect(accepts(old, next)).toBe(false);
  });

  it('같은 단위의 수에 새 내용이 더해진 글은 받는다', () => {
    expect(accepts('타임아웃은 30초로 둔다', '타임아웃은 30초로 둔다. 재시도는 3회')).toBe(true);
    expect([...extractFactTokens('디스크 50MB 와 12.5% 사용')].sort()).toEqual(['12.5%', '50mb']);
  });

  it('숫자가 식별자 안에 있으면 식별자는 그대로 사실이다', () => {
    expect([...extractFactTokens('k8s 클러스터 3sygjy1s')].sort()).toContain('3');
  });
});

describe('judgeMerge: 한글 수사와 수-항목 짝 (#1928)', () => {
  it('한글로 쓴 수가 바뀌면 낱말 문턱을 넘어도 덮지 않는다', () => {
    const old = '정기 점검은 삼일 뒤 다시 한다, 담당은 운영 팀';
    const next = '정기 점검은 사일 뒤 다시 한다, 담당은 운영 팀';
    expect(judgeMerge(old, next, T).wordContainment).toBeGreaterThanOrEqual(T.wordFloor);
    expect(accepts(old, next)).toBe(false);
  });

  it('수사는 숫자 꼴로 뽑고 일반 낱말은 뽑지 않는다', () => {
    expect([...extractFactTokens('삼일 뒤, 이십오일에, 육개월간, 삼십분')]).toEqual(['3일', '25일', '6개', '30분']);
    for (const text of ['사일 뒤', '구분한다', '천장 수리', '삼백명석 씨', '이번 건', '일일 입수', '십십일', '백천명']) {
      expect(extractFactTokens(text).size, text).toBe(0);
    }
  });

  it('단위 없는 수가 항목 사이에서 자리를 바꾸면 덮지 않는다', () => {
    expect(accepts('파티션 12 동시 40 으로 설정했다', '파티션 40 동시 12 으로 설정했다')).toBe(false);
  });

  it('단위가 같아도 항목이 바뀐 자리 바꿈은 덮지 않는다', () => {
    expect(accepts('읽기 12건 쓰기 40건 처리했다', '읽기 40건 쓰기 12건 처리했다')).toBe(false);
  });

  it('옛 값을 새 값으로 바꾸고 옛 값을 다른 말에 붙여 남긴 글도 덮지 않는다', () => {
    expect(accepts('파티션 12 로 설정했다', '파티션 40 으로 설정했다, 예전 12 는 느렸다')).toBe(false);
  });

  it('조사가 붙은 수사도 뽑는다', () => {
    expect([...extractFactTokens('삼일에서, 삼십분마다, 삼일쯤, 삼일간의')]).toEqual(['3일', '30분']);
  });

  it('한글 수사의 자리 바꿈과 숫자와 섞인 자리 바꿈도 덮지 않는다', () => {
    expect(accepts('읽기 삼십건 쓰기 사십건 처리했다', '읽기 사십건 쓰기 삼십건 처리했다')).toBe(false);
    expect(accepts('읽기 30건 쓰기 40건 처리했다', '읽기 사십건 쓰기 30건 처리했다')).toBe(false);
  });

  it('짧은 항목 이름의 자리 바꿈도 덮지 않는다', () => {
    expect(accepts('PR 12 와 PR 40 을 머지했다, A안 12 B안 40', 'PR 12 와 PR 40 을 머지했다, A안 40 B안 12')).toBe(false);
  });

  it('자리 바꿈으로 거절하면 판정 결과에 남는다', () => {
    expect(judgeMerge('파티션 12 동시 40 으로 설정했다', '파티션 40 동시 12 으로 설정했다', T)).toMatchObject({
      accept: false,
      factContainment: 1,
      wordContainment: 1,
      swappedBinding: true,
    });
  });

  it('한계: 같은 항목 이름에 새 수를 붙이고 옛 수를 다른 말 뒤로 옮긴 덧붙임도 거절한다(새 행으로 저장)', () => {
    expect(accepts('이슈 1928 을 고쳤다', '이슈 1939 를 열고, 앞서 1928 을 고쳤다')).toBe(false);
  });

  it('수와 항목 짝이 그대로이고 내용이 더해진 글은 받는다', () => {
    expect(accepts('파티션 12 동시 40 으로 설정했다', '파티션 12 동시 40 으로 설정했다, 재시도 3 회를 더했다')).toBe(true);
  });
});

describe('judgeMerge: 대소문자와 조사 차이로 거절하지 않는다', () => {
  it('옛 글의 대문자 영문 낱말이 새 글에 소문자로 있어도 사실이 남은 것으로 본다', () => {
    const old = 'Redis timeout fixed in v2';
    const next = 'redis timeout fixed in v2 and verified';
    expect(judgeMerge(old, next, T)).toMatchObject({ accept: true, factContainment: 1 });
  });

  it('조사만 바뀐 한글 낱말은 하나로 센다', () => {
    const old = '서버가 재시작됐다 그리고 로그를 확인했다';
    const next = '서버를 재시작됐다 그리고 로그가 확인했다 추가 내용';
    expect(judgeMerge(old, next, { factFloor: 1, wordFloor: 0.8 }).wordContainment).toBe(1);
  });
});

describe('judgeMerge: 문턱은 설정 값이다', () => {
  it('낱말 문턱을 낮추면 낱말이 일부 빠진 글도 받는다', () => {
    const old = '알파 베타 감마 델타 입실론';
    const next = '알파 베타 감마';
    expect(judgeMerge(old, next, { factFloor: 1, wordFloor: 0.8 }).accept).toBe(false);
    expect(judgeMerge(old, next, { factFloor: 1, wordFloor: 0.5 }).accept).toBe(true);
  });

  it('사실 문턱을 낮추면 사실이 일부 빠진 글도 받는다', () => {
    const old = '기록 2026-11-29 와 2026-11-30 두 날';
    const next = '기록 2026-11-29 한 날';
    expect(judgeMerge(old, next, { factFloor: 1, wordFloor: 0 }).accept).toBe(false);
    expect(judgeMerge(old, next, { factFloor: 0.5, wordFloor: 0 }).accept).toBe(true);
  });
});

describe('judgeMerge: 모든 언어의 수와 항목 이름 짝 (#2168)', () => {
  const swapped = (oldText: string, newText: string): boolean => judgeMerge(oldText, newText, T).swappedBinding;

  it.each([
    ['일본어 쉼표 뒤 항목', '分割数は12、同時数は40', '同時数は12、分割数は40'],
    ['일본어 조사가 바뀜', '分割数は12、同時数は40', '分割数を40、同時数を12に'],
    ['일본어 띄어 씀 없이 가타카나', 'ノード12台、ワーカー40台', 'ノード40台、ワーカー12台'],
    ['중국어', '分区是12，并发是40', '分区是40，并发是12'],
    ['러시아어', 'раздел 12, потоки 40', 'раздел 40, потоки 12'],
    ['힌디어', 'विभाजन 12 धागे 40', 'विभाजन 40 धागे 12'],
    ['태국어', 'พาร์ติชัน 12 เธรด 40', 'พาร์ติชัน 40 เธรด 12'],
    ['그리스 문자 항목', 'α 0.5, β 0.3', 'α 0.3, β 0.5'],
    ['라틴 이름 뒤 일본어 조사', 'workersを12、shardsを40', 'workersを40、shardsを12'],
    ['라틴 이름 뒤 중국어', 'workers设为12，shards设为40', 'workers设为40，shards设为12'],
    ['일본어 단위 뒤에 붙은 항목', 'ノード12台ワーカー40台', 'ワーカー12台ノード40台'],
    ['일본어 히라가나로 시작하는 항목', 'まとめ件数は12、しぼり件数は40', 'まとめ件数は40、しぼり件数は12'],
    ['그리스 문자 뒤 일본어 조사', 'αを0.5、βを0.3', 'αを0.3、βを0.5'],
    ['ZWNJ 가 든 페르시아어', 'کتاب\u200cها 12 قلم\u200cها 40', 'کتاب\u200cها 40 قلم\u200cها 12'],
    ['중국어 붙여 쓴 글', '分区12线程40', '线程12分区40'],
    ['일본어 앞말을 붙이며 바꿈', '分割数は12、同時数は40', 'では分割数は40、では同時数は12'],
    ['조사 글자로만 된 일본어 이름', 'とり12、かに40', 'とり40、かに12'],
    ['조사와 같은 글자로 끝나는 일본어 이름', 'ゆか12、ゆり40', 'ゆか40、ゆり12'],
    ['조사를 떼면 한 글자만 남는 일본어 이름', 'ひと12、ひも40', 'ひと40、ひも12'],
  ])('%s: 짝이 바뀌면 거절한다', (_, oldText, newText) => {
    expect(swapped(oldText, newText)).toBe(true);
  });

  it.each([
    ['일본어 순서만 바꿈', '再試行は3回、待ち時間は30秒', '待ち時間は30秒、再試行は3回'],
    ['일본어 조사만 바꿈', '分割数は12、同時数は40', '分割数が12、同時数が40'],
    ['중국어 앞에 말을 더함', '分区数量是12，并发数量是40', '目前分区数量是12，并发数量是40'],
    ['러시아어 순서만 바꿈', 'раздел 12, потоки 40', 'потоки 40, раздел 12'],
    ['일본어 단위가 붙은 글 순서만 바꿈', 'ノード12台ワーカー40台', 'ワーカー40台ノード12台'],
    ['라틴 이름 뒤 연결어를 바꿔 씀', 'workers设为12，shards设为40', 'workers设为12，shards改为40'],
    ['중국어 날짜 순서 바꿈', '计划3月12日和5日发布', '计划3月5日和12日发布'],
    ['일본어 날짜 순서 바꿈', '会議は3月12日と5日に開催', '会議は3月5日と12日に開催'],
    ['일본어 조사 둘을 겹쳐 씀', '分割数は12、同時数は40', '分割数からは12、同時数までに40'],
  ])('%s: 같은 사실은 짝이 바뀐 것으로 보지 않는다', (_, oldText, newText) => {
    expect(swapped(oldText, newText)).toBe(false);
  });
});
