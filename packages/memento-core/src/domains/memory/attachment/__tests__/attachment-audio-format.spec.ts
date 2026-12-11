/**
 * 소리 형식 판별과 머리 길이 읽기 (#1937 spec 19.4, 16절 단계 4 「길이 읽기」).
 */
import { describe, expect, it } from 'vitest';
import {
  AUDIO_HEADER_MAX_BYTES, AUDIO_HEADER_MAX_READS, detectAudioFormat, readAudioDurationMs, type ByteSource,
} from '../attachment-audio-format.js';
import { AttachmentError } from '../attachment-errors.js';
import type { SpoolExt } from '../attachment-transcription-job.js';
import {
  MPEG1_L3_48K, MPEG2_L3_24K_MONO, box, bytesSource, concat, flacFile, ftyp, id3, moov, mvhd, oggFile, oggPage, opusHead,
  sparseSource, trak, vbriFrame, vorbisId, wavHeader, xingFrame, type CountingSource,
} from './audio-fixtures.js';

const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const be32 = (n: number) => Uint8Array.of(n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);

async function expectUnreadable(format: SpoolExt, source: ByteSource) {
  const err = await readAudioDurationMs(format, source).then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(AttachmentError);
  expect((err as AttachmentError).code).toBe('attachment_type_unsupported');
  expect((err as AttachmentError).detail).toBe('소리 길이를 읽지 못했습니다');
}

describe('detectAudioFormat', () => {
  const head = (...parts: Uint8Array[]) => concat(...parts, new Uint8Array(16)).subarray(0, 16);

  it.each<[string, Uint8Array, SpoolExt]>([
    ['WAV', head(ascii('RIFF'), be32(100), ascii('WAVE')), 'wav'],
    ['FLAC', head(ascii('fLaC')), 'flac'],
    ['OGG', head(ascii('OggS')), 'ogg'],
    ['ID3 붙은 MP3', head(ascii('ID3')), 'mp3'],
    ['프레임 머리로 시작하는 MP3', head(MPEG1_L3_48K), 'mp3'],
    ['MPEG2 모노 프레임', head(MPEG2_L3_24K_MONO), 'mp3'],
    ['M4A', head(be32(32), ascii('ftypM4A ')), 'm4a'],
  ])('%s', (_, bytes, format) => {
    expect(detectAudioFormat(bytes)).toBe(format);
  });

  it.each<[string, Uint8Array]>([
    ['JPEG', head(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0))],
    ['PNG', head(Uint8Array.of(0x89), ascii('PNG\r\n\x1a\n'))],
    ['PDF', head(ascii('%PDF-1.7'))],
    ['WEBP', head(ascii('RIFF'), be32(100), ascii('WEBP'))],
    ['HEIC(ftyp heic)', head(be32(24), ascii('ftypheic'))],
    ['AVIF(ftyp avif)', head(be32(24), ascii('ftypavif'))],
    ['예약 판 MPEG(01)', head(Uint8Array.of(0xff, 0xeb, 0x94, 0))],
    ['예약 층(00)', head(Uint8Array.of(0xff, 0xf9, 0x94, 0))],
    ['비트율 0 (free)', head(Uint8Array.of(0xff, 0xfb, 0x04, 0))],
    ['비트율 15', head(Uint8Array.of(0xff, 0xfb, 0xf4, 0))],
    ['표본률 3', head(Uint8Array.of(0xff, 0xfb, 0x9c, 0))],
    ['무작위', Uint8Array.of(0x3a, 0x91, 0x07, 0xc4, 0x55, 0x12, 0xee, 0x80, 0x01, 0x7f, 0x42, 0x99, 0x10, 0x08, 0xab, 0xcd)],
    ['빈 머리', new Uint8Array(0)],
  ])('%s 는 null', (_, bytes) => {
    expect(detectAudioFormat(bytes)).toBeNull();
  });
});

describe('readAudioDurationMs 정답', () => {
  it('WAV 48kHz 모노 16비트 30분', async () => {
    const h = wavHeader({ byteRate: 96_000, dataSize: 1800 * 96_000 });
    expect(await readAudioDurationMs('wav', sparseSource(h.length + 1800 * 96_000, [[0, h]]))).toBe(1_800_000);
  });

  it('WAV data 크기가 0, 0xFFFFFFFF, 파일보다 큰 값이면 파일 끝까지로 센다', async () => {
    const lying = wavHeader({ byteRate: 96_000, dataSize: 0xffffffff, riffSize: 0xffffffff });
    expect(await readAudioDurationMs('wav', sparseSource(lying.length + 3 * 96_000, [[0, lying]]))).toBe(3000);
    const big = wavHeader({ byteRate: 96_000, dataSize: 10 * 96_000 });
    expect(await readAudioDurationMs('wav', sparseSource(big.length + 2 * 96_000, [[0, big]]))).toBe(2000);
    const streaming = wavHeader({ byteRate: 96_000, dataSize: 0 });
    expect(await readAudioDurationMs('wav', sparseSource(streaming.length + 4 * 96_000, [[0, streaming]]))).toBe(4000);
    await expectUnreadable('wav', bytesSource(streaming));
  });

  it('WAV fmt 앞에 data 가 오면 거절한다', async () => {
    const f = concat(ascii('RIFF'), be32(0), ascii('WAVE'), ascii('data'), Uint8Array.of(4, 0, 0, 0), new Uint8Array(4),
      wavHeader({ byteRate: 1000, dataSize: 0 }).subarray(24, 48));
    await expectUnreadable('wav', bytesSource(f));
  });

  it('FLAC STREAMINFO 의 표본 수와 표본률, 36비트 표본 수', async () => {
    expect(await readAudioDurationMs('flac', bytesSource(flacFile({ sampleRate: 44_100, totalSamples: 441_000 })))).toBe(10_000);
    expect(await readAudioDurationMs('flac', bytesSource(flacFile({ sampleRate: 96_000, totalSamples: 96_000 * 100_000 }))))
      .toBe(100_000_000);
  });

  it('FLAC 표본 수 0(모름)과 첫 블록이 STREAMINFO 가 아닌 것은 거절한다', async () => {
    await expectUnreadable('flac', bytesSource(flacFile({ sampleRate: 44_100, totalSamples: 0 })));
    const f = flacFile({ sampleRate: 44_100, totalSamples: 441_000 });
    f[4] = 0x84;
    await expectUnreadable('flac', bytesSource(f));
  });

  it('OGG Vorbis 는 끝 쪽 granule 을 표본률로 나눈다(granule -1 쪽과 다른 흐름 쪽은 건너뜀)', async () => {
    const f = oggFile(vorbisId(44_100), [220_500n, 441_000n, -1n]);
    expect(await readAudioDurationMs('ogg', bytesSource(f))).toBe(10_000);
  });

  it('OGG Opus 는 48kHz 에서 pre-skip 을 뺀다', async () => {
    expect(await readAudioDurationMs('ogg', bytesSource(oggFile(opusHead(312), [240_312n])))).toBe(5000);
  });

  it('OGG 머리 쪽만 있거나 모르는 코덱이면 거절한다', async () => {
    await expectUnreadable('ogg', bytesSource(oggFile(opusHead(312), [])));
    await expectUnreadable('ogg', bytesSource(oggFile(concat(ascii('\x80theora'), new Uint8Array(30)), [1000n])));
    await expectUnreadable('ogg', bytesSource(oggPage({ granule: 0n, serial: 1, seq: 0, packet: opusHead(0) })));
  });

  it('MP3 2MB ID3 를 건너뛰고 Xing 프레임 수를 쓴다(태그 뒤 빈 바이트는 앞으로 찾음)', async () => {
    const frameAt = 10 + 2_000_000 + 100;
    const src = sparseSource(frameAt + 500_000, [[0, id3(2_000_000)], [frameAt, xingFrame(MPEG1_L3_48K, 36, 1000)]]);
    expect(await readAudioDurationMs('mp3', src)).toBe(24_000);
    expect(src.requested).toBeLessThan(64 * 1024);
  });

  it('MP3 MPEG2 모노 Xing(자리 13, 프레임당 576)과 VBRI', async () => {
    expect(await readAudioDurationMs('mp3', bytesSource(xingFrame(MPEG2_L3_24K_MONO, 13, 500)))).toBe(12_000);
    expect(await readAudioDurationMs('mp3', bytesSource(concat(id3(0), vbriFrame(250))))).toBe(6000);
  });

  it('MP3 Xing 이 없으면 첫 프레임 비트율로 어림한다', async () => {
    expect(await readAudioDurationMs('mp3', sparseSource(160_000, [[0, MPEG1_L3_48K], [384, MPEG1_L3_48K]]))).toBe(10_000);
    const noFrames = xingFrame(MPEG1_L3_48K, 36, 1000, 0x2);
    expect(await readAudioDurationMs('mp3', sparseSource(16_000, [[0, noFrames], [384, MPEG1_L3_48K]]))).toBe(1000);
  });

  it('MP3 Xing 프레임 수 0, 길이 표 없이 프레임 하나뿐인 파일, UTF-16 글은 거절한다', async () => {
    await expectUnreadable('mp3', bytesSource(xingFrame(MPEG1_L3_48K, 36, 0)));
    // 길이 표 없는 MP3 는 다음 프레임 머리가 있어야 한다: UTF-16 LE 글(FF FE 61 00 ...)과 프레임 하나뿐인 파일
    const utf16 = Uint8Array.from(Buffer.from('\ufeff안녕하세요 회의 메모입니다'.repeat(40), 'utf16le'));
    expect(detectAudioFormat(utf16.subarray(0, 16))).toBeNull();
    await expectUnreadable('mp3', bytesSource(utf16));
    await expectUnreadable('mp3', bytesSource(concat(MPEG1_L3_48K, new Uint8Array(1000))));
  });

  it('M4A moov 가 큰 mdat 뒤에 있어도 상자 머리만 따라간다', async () => {
    const head = ftyp();
    const mdat = 50_000_000;
    const tail = moov(mvhd({ timescale: 44_100, duration: 44_100 * 600 }), trak('soun'));
    const src = sparseSource(head.length + mdat + tail.length, [
      [0, head], [head.length, concat(be32(mdat), ascii('mdat'))], [head.length + mdat, tail],
    ]);
    expect(await readAudioDurationMs('m4a', src)).toBe(600_000);
    expect(src.requested).toBeLessThan(4096);
  });

  it('M4A 4GB 넘는 mdat 의 largesize 와 mvhd version 1', async () => {
    const head = ftyp();
    const mdat = 5_000_000_000;
    const meta = box('udta', box('meta', new Uint8Array(4), box('hdlr', new Uint8Array(8), ascii('mdir'), new Uint8Array(13))));
    const tail = moov(mvhd({ timescale: 1000, duration: 3_600_000n, version: 1 }), trak('soun'), meta);
    const large = new Uint8Array(16);
    new DataView(large.buffer).setUint32(0, 1);
    large.set(ascii('mdat'), 4);
    new DataView(large.buffer).setBigUint64(8, BigInt(mdat));
    const src = sparseSource(head.length + mdat + tail.length, [[0, head], [head.length, large], [head.length + mdat, tail]]);
    expect(await readAudioDurationMs('m4a', src)).toBe(3_600_000);
  });

  it('M4A 마지막 상자 크기 0 은 파일 끝까지다', async () => {
    const last = moov(mvhd({ timescale: 1000, duration: 5000 }), trak('soun'));
    last.set(be32(0));
    expect(await readAudioDurationMs('m4a', bytesSource(concat(ftyp(), box('mdat', new Uint8Array(16)), last)))).toBe(5000);
  });

  it('M4A 동영상 트랙이 있거나 소리 트랙이 없거나 길이가 모름이면 거절한다', async () => {
    const m4a = (...c: Uint8Array[]) => bytesSource(concat(ftyp(), moov(...c)));
    await expectUnreadable('m4a', m4a(mvhd({ timescale: 1000, duration: 5000 }), trak('soun'), trak('vide')));
    await expectUnreadable('m4a', m4a(mvhd({ timescale: 1000, duration: 5000 }), trak('text')));
    await expectUnreadable('m4a', m4a(mvhd({ timescale: 1000, duration: 0xffffffff }), trak('soun')));
    await expectUnreadable('m4a', m4a(trak('soun')));
  });

  it('M4A 작은 상자 300개는 읽기 상한에 걸려 깔끔히 실패한다', async () => {
    const src = bytesSource(concat(ftyp(), ...Array.from({ length: 300 }, () => box('free')),
      moov(mvhd({ timescale: 1000, duration: 5000 }), trak('soun'))));
    await expectUnreadable('m4a', src);
    expect(src.reads).toBeLessThanOrEqual(AUDIO_HEADER_MAX_READS);
  });

  it('size 보다 짧게 돌려주는 원천과 읽다 던지는 원천도 같은 오류다', async () => {
    const f = flacFile({ sampleRate: 44_100, totalSamples: 441_000 });
    await expectUnreadable('flac', sparseSource(10, [[0, f]], f.length));
    await expectUnreadable('flac', { size: f.length, read: () => Promise.reject(new Error('EIO')) });
  });
});

/** 고정 씨앗 PRNG(mulberry32) */
function prng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FUZZ_BASES: Array<[label: string, format: SpoolExt, bytes: Uint8Array, ms: number]> = [
  ['wav', 'wav', concat(wavHeader({ byteRate: 1000, dataSize: 100 }), new Uint8Array(100)), 100],
  ['flac', 'flac', flacFile({ sampleRate: 44_100, totalSamples: 441_000 }), 10_000],
  ['ogg-vorbis', 'ogg', oggFile(vorbisId(44_100), [441_000n]), 10_000],
  ['ogg-opus', 'ogg', oggFile(opusHead(312), [240_312n]), 5000],
  ['mp3-xing', 'mp3', concat(id3(20), new Uint8Array(20), xingFrame(MPEG1_L3_48K, 36, 1000)), 24_000],
  ['mp3-cbr', 'mp3', concat(MPEG1_L3_48K, new Uint8Array(380), MPEG1_L3_48K, new Uint8Array(12)), 25],
  ['m4a', 'm4a', concat(ftyp(), box('mdat', new Uint8Array(16)), moov(mvhd({ timescale: 1000, duration: 5000 }), trak('soun'))), 5000],
];

const MAGIC: Record<SpoolExt, (r: () => number) => Uint8Array> = {
  wav: (r) => concat(ascii('RIFF'), be32((r() * 2 ** 32) >>> 0), ascii('WAVE')),
  flac: () => ascii('fLaC'),
  ogg: () => ascii('OggS'),
  mp3: (r) => (r() < 0.5 ? ascii('ID3') : MPEG1_L3_48K),
  m4a: (r) => concat(be32((r() * 2 ** 32) >>> 0), ascii('ftyp')),
};

/** 양의 safe integer 거나 attachment_type_unsupported, 읽기는 상한 안. 어긋나면 까닭 문자열 */
async function bounded(format: SpoolExt, bytes: Uint8Array): Promise<string | null> {
  const src: CountingSource = bytesSource(bytes);
  let why: string | null = null;
  try {
    const ms = await readAudioDurationMs(format, src);
    if (!Number.isSafeInteger(ms) || ms <= 0) why = `값 ${ms}`;
  } catch (e) {
    if (!(e instanceof AttachmentError && e.code === 'attachment_type_unsupported')) why = `오류 ${String(e)}`;
  }
  if (src.reads > AUDIO_HEADER_MAX_READS || src.requested > AUDIO_HEADER_MAX_BYTES) why = `읽기 ${src.reads}회 ${src.requested}B`;
  return why;
}

describe('readAudioDurationMs 퍼즈', () => {
  it.each(FUZZ_BASES)('%s: 잘림, 바이트 뒤집기, 길이 칸 0/0xFFFFFFFF/2^63', async (label, format, base, ms) => {
    expect(await readAudioDurationMs(format, bytesSource(base))).toBe(ms);
    const failures: string[] = [];
    const check = async (mutation: string, bytes: Uint8Array) => {
      const why = await bounded(format, bytes);
      if (why) failures.push(`${label} ${mutation}: ${why}`);
    };
    for (let n = 0; n < base.length; n++) await check(`잘림 ${n}`, base.subarray(0, n));
    const r = prng(label.length * 7919);
    for (let i = 0; i < 300; i++) {
      const f = base.slice();
      const flips = 1 + Math.floor(r() * 4);
      for (let k = 0; k < flips; k++) f[Math.floor(r() * f.length)] = Math.floor(r() * 256);
      await check(`뒤집기 #${i}`, f);
    }
    for (let at = 0; at < base.length; at++) {
      for (const [name, value] of [['0', new Uint8Array(4)], ['ff', Uint8Array.of(255, 255, 255, 255)],
        ['2^63 BE', Uint8Array.of(0x80, 0, 0, 0, 0, 0, 0, 0)], ['2^63 LE', Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0x80)]] as const) {
        const f = base.slice();
        f.set(value.subarray(0, f.length - at), at);
        await check(`${name} @${at}`, f);
      }
    }
    expect(failures).toEqual([]);
  });

  it.each(Object.keys(MAGIC) as SpoolExt[])('%s: 매직 뒤 무작위 바이트 500개', async (format) => {
    const r = prng(format.charCodeAt(0) * 104_729);
    const failures: string[] = [];
    for (let i = 0; i < 500; i++) {
      const tail = Uint8Array.from({ length: Math.floor(r() * 2048) }, () => Math.floor(r() * 256));
      const why = await bounded(format, concat(MAGIC[format](r), tail));
      if (why) failures.push(`#${i}: ${why}`);
    }
    expect(failures).toEqual([]);
  });
});
