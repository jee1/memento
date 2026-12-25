import Database from 'better-sqlite3';
import { describe, it, expect, vi } from 'vitest';
import { buildFTSQuery, preprocessQuery, orderForCap } from './search-engine-fts-query.js';

describe('buildFTSQuery 조사 떼기 (#1821)', () => {
  it('붙은 조사 낱말은 원래 꼴과 뗀 꼴을 모두 OR 로 넣는다', () => {
    expect(buildFTSQuery('불필요한 객체를 만들 필요가 없다며 등록한 이슈 번호는')).toBe(
      '불필요한* OR 객체를* OR 객체* OR 만들* OR 필요가* OR 필요* OR 없다며* OR 등록한* OR 이슈* OR 번호는* OR 번호*',
    );
  });

  it('긴 조사부터 보되 어간이 1자가 되면 건너뛰고 다음 조사를 본다', () => {
    expect(buildFTSQuery('건으로')).toBe('건으로* OR 건으*');
  });

  it('어간이 1자뿐이면 원래 꼴만 쓴다', () => {
    expect(buildFTSQuery('책을')).toBe('책을*');
  });

  it('한글로 끝나지 않는 낱말은 하나만, 한글로 끝나는 영숫자 낱말은 뗀 꼴을 더한다', () => {
    expect(buildFTSQuery('memento 1729 머슴6은')).toBe('memento* OR 1729* OR 머슴6은* OR 머슴6*');
  });

  it('상한 8개 뒤 낱말은 버리고 결과는 최대 16개다', () => {
    const q = buildFTSQuery('객체를 서버를 데이터를 파일을 모듈을 함수를 변수를 클래스를 인자를');
    const terms = q.split(' OR ');
    expect(terms).toHaveLength(16);
    expect(q).not.toContain('인자');
  });

  it('같은 FTS 낱말은 처음 나온 자리에 한 번만 둔다', () => {
    expect(buildFTSQuery('객체를 객체를')).toBe('객체를* OR 객체*');
  });
});

/** 색인과 같은 기본 토크나이저(unicode61)로 만든 표에서 검색어가 찾은 행 */
function matched(rows: string[], query: string): string[] {
  const db = new Database(':memory:');
  db.exec('CREATE VIRTUAL TABLE f USING fts5(content)');
  const insert = db.prepare('INSERT INTO f(content) VALUES (?)');
  for (const row of rows) insert.run(row);
  const found = db.prepare('SELECT content FROM f WHERE f MATCH ?').all(buildFTSQuery(query)) as Array<{ content: string }>;
  db.close();
  return found.map((r) => r.content);
}

describe('buildFTSQuery 모든 언어의 글자 (#2165)', () => {
  const OTHER = '배포 기록 deploy note';

  it.each([
    ['일본어', '来週の予定: 東京タワー を見学する', '東京タワー'],
    ['중국어', '合并请求: 周五 之前完成', '周五'],
    ['러시아어', 'Сервер перезапустили ночью', 'сервер'],
    ['독일어 Köln', 'Treffen in Köln am Freitag', 'Köln'],
    ['독일어 über', 'Der Ausfall kam über Nacht', 'über'],
    ['힌디어(결합 문자)', 'हिन्दी दस्तावेज़ तैयार है', 'हिन्दी'],
    ['태국어(결합 문자)', 'ประชุมวันศุกร์ ตอนบ่าย', 'ประชุมวันศุกร์'],
    ['아랍어(하라카트)', 'اجتمع مُحَمَّد غدا', 'مُحَمَّد'],
  ])('%s 검색어가 그 낱말이 든 기억만 찾는다', (_language, content, query) => {
    expect(matched([content, OTHER], query)).toEqual([content]);
  });

  it.each([
    ...'!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~',
    '＂＊（：＾）－',
    'deploy AND NOT OR NEAR(server, 5)',
    '"content:deploy" -server ^bar a*b',
    '\u0301 \u093F \u200C',
    '좋아 ❤️ 1️⃣',
  ])('FTS5 문법 글자가 새지 않는다: %j', (query) => {
    expect(() => matched([OTHER], query)).not.toThrow();
  });

  it('글자에 붙지 않은 결합 문자(이모지의 변형 선택자)는 검색어가 되지 않는다', () => {
    expect(buildFTSQuery('좋아 ❤️ 1️⃣')).toBe(buildFTSQuery('좋아 1'));
  });

  it('결합 문자를 뺀 글자가 하나인 낱말은 접두 검색을 하지 않는다', () => {
    // 색인이 모음 부호에서 낱말을 끊어 की* 는 क 로 시작하는 모든 낱말에 걸린다
    expect(matched(['कमरा साफ', 'की बात'], 'की')).toEqual(['की बात']);
  });

  it('한글 낱자(ㅋㅋ, ㅠㅠ)는 전처럼 검색어에서 뺀다', () => {
    expect(buildFTSQuery('배포 ㅋㅋ ㅠㅠ')).toBe('배포*');
  });
});

describe('orderForCap 상한 순서', () => {
  it('rank 0 낱말을 앞, rank 1, rank 2 낱말을 뒤, 각각 원래 순서대로 limit 개 둔다', () => {
    const words = ['a1', 'b2', 'c3', 'd4', 'e5', 'f6'];
    const rankOf = (w: string): 0 | 1 | 2 => (w.startsWith('m') ? 2 : 0);
    expect(orderForCap(words, 3, rankOf)).toEqual(['a1', 'b2', 'c3']);
    expect(orderForCap(['m1', 'a', 'm2', 'b', 'c', 'd'], 4, (w) => (w.startsWith('m') ? 2 : 0)))
      .toEqual(['a', 'b', 'c', 'd']);
    expect(orderForCap(['a', 'm1', 'b', 'm2', 'c'], 4, (w) => (w.startsWith('m') ? 2 : 0)))
      .toEqual(['a', 'b', 'c', 'm1']);
  });

  it('rankOf 는 낱말마다 많아야 한 번 부르고 다른 낱말은 두 번 부르지 않는다', () => {
    const words = ['a', 'b', 'c', 'd', 'e'];
    const rankOf = vi.fn((w: string): 0 | 1 | 2 => (w === 'c' || w === 'e' ? 2 : 0));
    orderForCap(words, 3, rankOf);
    expect(rankOf.mock.calls.length).toBeLessThanOrEqual(words.length);
    const called = rankOf.mock.calls.map((args) => args[0]);
    expect(new Set(called).size).toBe(called.length);
  });

  it('rank 0 낱말로 limit 이 차면 뒤 낱말은 부르지 않는다', () => {
    const words = ['a', 'b', 'c', 'm1', 'm2'];
    const rankOf = vi.fn((w: string): 0 | 1 | 2 => (w.startsWith('m') ? 2 : 0));
    expect(orderForCap(words, 3, rankOf)).toEqual(['a', 'b', 'c']);
    expect(rankOf).not.toHaveBeenCalledWith('m1');
    expect(rankOf).not.toHaveBeenCalledWith('m2');
  });
});

describe('buildFTSQuery 다른 글자와 붙여 쓴 낱말 (#2165)', () => {
  const OTHER = '배포 기록 deploy note';

  it.each([
    ['일본어', 'Docker の再起動は systemd が맡는다', 'Dockerの再起動方法'],
    ['중국어', 'Redis 키의 만료 시간 설정', 'Redis的过期时间是多少'],
    ['태국어', 'Docker 재시작 절차', 'วิธีรีสตาร์ทDockerใหม่'],
  ])('%s 글에 붙여 쓴 영문 낱말로도 찾는다', (_language, content, query) => {
    expect(matched([content, OTHER], query)).toEqual([content]);
  });

  it('토막은 섞인 낱말 바로 뒤에 더하고 한 글자 토막과 불용어는 뺀다', () => {
    expect(preprocessQuery('Dockerを再起動 第3回 theの')).toBe('Dockerを再起動 Docker 第3回 theの');
  });

  it('토막이 한글로 끝나면 조사를 뗀 꼴도 함께 넣는다', () => {
    expect(buildFTSQuery('서버를再起動').split(' OR ')).toEqual(expect.arrayContaining(['서버를*', '서버*']));
  });

  it('상한에 걸리면 토막이 원래 낱말의 자리를 밀어내지 않는다', () => {
    const terms = buildFTSQuery('Dockerを Redisの nginxで kubeletの 設定 backup').split(' OR ');
    expect(terms).toEqual(expect.arrayContaining(['Docker*', 'Redis*', 'nginx*', 'kubelet*', '設定*', 'backup*']));
  });

  it('다른 글자에 붙은 조사만으로 된 토막은 검색어로 넣지 않는다', () => {
    expect(preprocessQuery('東京에서는 東京처럼')).toBe('東京에서는 東京처럼');
  });

  it('겹쳐 붙은 조사만으로 된 토막도 넣지 않는다', () => {
    expect(preprocessQuery('東京에서의 東京으로의 東京에도 東京와의 東京로도 東京에만 東京로만 東京와도 東京과도 東京만은 東京만을 東京만이')).toBe('東京에서의 東京으로의 東京에도 東京와의 東京로도 東京에만 東京로만 東京와도 東京과도 東京만은 東京만을 東京만이');
  });

  it.each(['日OR를本', '日NOT는本 배포', '東京AND를'])('토막에서 조사를 떼면 연산자가 되는 검색어 %s 는 FTS5 오류를 내지 않는다', (query) => {
    expect(buildFTSQuery(query)).not.toMatch(/(^| OR )(AND|OR|NOT)\*/);
  });

  it('라틴, 한글 밖의 글자가 없는 낱말은 나누지 않는다', () => {
    expect(preprocessQuery('Docker를 10m² 버전① x²y')).toBe('Docker를 10m² 버전① x²y');
  });

  it('검색어 하나에 더하는 토막 수에 상한이 있다', () => {
    const many = Array.from({ length: 300 }, (_, i) => `日w${i}x`).join(' ');
    expect(preprocessQuery(many).split(' ')).toHaveLength(300 + 256);
    expect(preprocessQuery(many)).toContain('日w0x w0x 日w1x w1x');
    const one = Array.from({ length: 300 }, (_, i) => `日w${i}x`).join('');
    expect(preprocessQuery(one).split(' ')).toHaveLength(1 + 256);
  });

  it('상한에 걸려도 뒤쪽 영문 낱말은 남는다', () => {
    const q = buildFTSQuery('東京 大阪 京都 奈良 神戸 札幌 仙台 広島 deploy');
    expect(q).toContain('deploy*');
    expect(q).not.toContain('広島');
  });

  it('같은 토막은 한 번만 더한다', () => {
    expect(preprocessQuery('Dockerの設定 Dockerの削除')).toBe('Dockerの設定 Docker Dockerの削除');
    expect(preprocessQuery('Docker Dockerの設定')).toBe('Docker Dockerの設定');
  });

  it('대소문자만 다른 토막은 더하지 않는다', () => {
    expect(preprocessQuery('docker Dockerの設定')).toBe('docker Dockerの設定');
  });

  it('불용어뿐인 토막은 뒤로 밀지 않는다', () => {
    expect(buildFTSQuery('theの 大阪 京都 奈良 神戸 札幌 仙台 広島 名古屋 deploy')).toContain('theの*');
  });

  it('숫자 토막만 있는 낱말은 맨 뒤로 밀지 않는다', () => {
    expect(buildFTSQuery('10月の売上 大阪 京都 奈良 神戸 札幌 仙台 広島 deploy')).toContain('10月の売上*');
  });
});

// tests/query-normalize-parity.spec.ts 와 같은 표
describe('preprocessQuery 와 client normalizeQuery 가 같은 표를 쓴다', () => {
  it.each([
    ['x!\u0301', 'x'],
    ['x \u314B\u0301', 'x'],
    ['1!\u20E3b', '1b'],
    ['책-\u0301상', '책상'],
    ['#\uFE0Fx', 'x'],
    ['e\u0301!', 'e\u0301'],
    ['\u0915\u093F, ok', '\u0915\u093Fok'],
  ])('서버 검색어 정리와 남는 글자가 같다: %j', (input, expected) => {
    expect(preprocessQuery(input).replace(/\s/g, '').toLowerCase()).toBe(expected);
  });
});

describe('buildFTSQuery 낱말 하나가 만드는 색인 조각 수 (#2165)', () => {
  /** 색인 토크나이저가 글 하나를 몇 조각으로 나누는지 */
  const pieces = (texts: string[]): number[] => {
    const db = new Database(':memory:');
    db.exec("CREATE VIRTUAL TABLE f USING fts5(c); CREATE VIRTUAL TABLE v USING fts5vocab(f, 'instance')");
    const insert = db.prepare('INSERT INTO f(rowid, c) VALUES (?, ?)');
    db.transaction(() => texts.forEach((text, i) => insert.run(i + 1, text)))();
    const counts = new Array<number>(texts.length).fill(0);
    for (const row of db.prepare('SELECT doc, count(*) AS n FROM v GROUP BY doc').all() as { doc: number; n: number }[]) {
      counts[row.doc - 1] = row.n;
    }
    db.close();
    return counts;
  };

  it.each([
    ['이모지 변형 선택자', 'a\uFE0F'.repeat(100)],
    ['감싸는 결합 문자', 'a\u20E3'.repeat(100)],
    ['데바나가리 모음 기호', 'कि'.repeat(100)],
    ['색인이 끊는 글자', 'q\u19B0'.repeat(100)],
    ['끊는 글자로 시작', '\u19B0q'.repeat(100)],
    ['조사가 붙은 긴 낱말', `${'कि'.repeat(100)}서버는`],
    ['흡수되는 결합 문자와 끊는 결합 문자가 번갈아', `a${'\u07FD\u20E3'.repeat(100)}`],
    ['끊는 글자 뒤에 번갈아', `\u19B0${'\u07FD\u20E3'.repeat(32)}`],
  ])('%s: 검색어 항 하나는 8조각 이하다', (_name, query) => {
    const terms = buildFTSQuery(query).split(' OR ');
    expect(Math.max(...pieces(terms))).toBeLessThanOrEqual(8);
  });

  it('색인이 끊는 글자는 모두 조각으로 센다', () => {
    const kept: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      const ch = String.fromCodePoint(cp);
      if (/[\p{L}\p{N}\p{M}]/u.test(ch)) kept.push(ch);
    }
    const splitting = pieces(kept.map(ch => `xx${ch}yy`)).flatMap((n, i) => (n > 1 ? [kept[i]!] : []));
    expect(splitting.length).toBeGreaterThan(1000);
    const uncounted = splitting.filter(ch => {
      const word = `xx${`${ch}xx`.repeat(20)}`;
      return buildFTSQuery(word).includes(word);
    });
    expect(uncounted).toEqual([]);
  });

  it('끊는 글자가 든 낱말은 16자까지 그대로 두고 넘으면 앞 16자만 쓴다', () => {
    const piece = 'a\u20E3';
    expect(buildFTSQuery(piece.repeat(8))).toBe(`${piece.repeat(8)}*`);
    expect(buildFTSQuery(piece.repeat(9))).toBe(`${piece.repeat(8)}*`);
  });

  it('16자는 코드 포인트로 세어 서로게이트 쌍을 반으로 자르지 않는다', () => {
    const terms = buildFTSQuery(`ab\u20E3${'𠮷'.repeat(20)}`).split(' OR ');
    expect(terms).toContain(`ab\u20E3${'𠮷'.repeat(13)}*`);
  });

  it('결합 문자가 없는 긴 낱말은 자르지 않는다', () => {
    const word = 'ab'.repeat(100);
    expect(buildFTSQuery(word)).toBe(`${word}*`);
  });
});

describe('buildFTSQuery 「이란」 (#2165)', () => {
  it('「이란」은 나라 이름이라 토막으로 남긴다', () => {
    const terms = buildFTSQuery('對이란 제재').split(' OR ');
    expect(terms).toContain('이란*');
    expect(terms).toContain('제재*');
  });
});

describe('preprocessQuery 토막 상한이 낱말들에 걸쳐 합산된다', () => {
  it('낱말 120개 × 서로 다른 토막 3개에서 추가된 토막은 256개다', () => {
    const words = Array.from({ length: 120 }, (_, i) => `日aa${i}日bb${i}日cc${i}`).join(' ');
    const parts = preprocessQuery(words).split(' ');
    expect(parts.length - 120).toBe(256);
  });
});
