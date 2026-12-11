import { describe, it, expect } from 'vitest';
import { buildFTSQuery as buildFullFTSQuery, nfcOnlyFtsQuery } from './search-engine-fts-query.js';

/** 끝에 붙는 옛 NFD 행용 꼴을 뺀 NFC 항만 본다 */
const buildFTSQuery = (query: string) =>
  buildFullFTSQuery(query).split(' OR ').filter((term) => term === term.normalize('NFC')).join(' OR ');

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

describe('buildFTSQuery 옛 NFD 행 찾기', () => {
  it('NFD 꼴까지 더한 전체 항은 최대 32개다', () => {
    const q = buildFullFTSQuery('객체를 서버를 데이터를 파일을 모듈을 함수를 변수를 클래스를 인자를');
    expect(q.split(' OR ')).toHaveLength(32);
  });

  it('한글 항마다 NFD 꼴을 NFC 항 뒤에 OR 로 붙인다', () => {
    expect(buildFullFTSQuery('객체를 memento')).toBe(
      ['객체를*', '객체*', 'memento*', '객체를*'.normalize('NFD'), '객체*'.normalize('NFD')].join(' OR '),
    );
  });

  it('NFD 꼴이 NFC 와 같은 낱말에는 붙이지 않는다', () => {
    expect(buildFullFTSQuery('memento 1729')).toBe('memento* OR 1729*');
  });
});

describe('nfcOnlyFtsQuery', () => {
  it('keeps only the NFC terms, or null when there is no NFD term', () => {
    expect(nfcOnlyFtsQuery(buildFullFTSQuery('검색 랭킹'))).toBe('검색* OR 랭킹*');
    expect(nfcOnlyFtsQuery(buildFullFTSQuery('ranking weights'))).toBeNull();
    expect(nfcOnlyFtsQuery('""')).toBeNull();
  });

  it('treats a compatibility ideograph term as an NFC term', () => {
    expect(nfcOnlyFtsQuery('\uF90A* OR 회의* OR ' + '회의*'.normalize('NFD'))).toBe('\uF90A* OR 회의*');
  });
});

