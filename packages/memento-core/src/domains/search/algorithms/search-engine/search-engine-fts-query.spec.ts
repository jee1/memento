import Database from 'better-sqlite3';
import { describe, it, expect } from 'vitest';
import { buildFTSQuery } from './search-engine-fts-query.js';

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
