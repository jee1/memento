/**
 * 소리 머리 시험용 합성 바이트. 실제 녹음은 쓰지 않는다.
 */
import type { ByteSource } from '../attachment-audio-format.js';

const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function le(width: 2 | 4 | 8, value: number | bigint): Uint8Array {
  const b = new Uint8Array(width);
  const v = new DataView(b.buffer);
  if (width === 2) v.setUint16(0, Number(value), true);
  else if (width === 4) v.setUint32(0, Number(value), true);
  else v.setBigInt64(0, BigInt(value), true);
  return b;
}

function be(width: 4 | 8, value: number | bigint): Uint8Array {
  const b = new Uint8Array(width);
  const v = new DataView(b.buffer);
  if (width === 4) v.setUint32(0, Number(value));
  else v.setBigUint64(0, BigInt(value));
  return b;
}

/** 읽기 횟수와 요청 바이트를 센다. 돌려주는 조각은 0 이 아닌 byteOffset 의 subarray 다 */
export interface CountingSource extends ByteSource {
  reads: number;
  requested: number;
}

/** size 바이트 파일. parts 밖은 0 으로 채운 듯 읽힌다. 큰 파일을 버퍼 없이 흉내 낸다 */
export function sparseSource(size: number, parts: Array<[offset: number, bytes: Uint8Array]>, claimedSize = size): CountingSource {
  return {
    size: claimedSize,
    reads: 0,
    requested: 0,
    async read(position, length) {
      this.reads++;
      this.requested += length;
      const end = Math.min(position + length, size);
      const backing = new Uint8Array(Math.max(0, end - position) + 3);
      const out = backing.subarray(3);
      for (const [off, bytes] of parts) {
        const from = Math.max(off, position);
        const to = Math.min(off + bytes.length, end);
        if (from < to) out.set(bytes.subarray(from - off, to - off), from - position);
      }
      return out;
    },
  };
}

export const bytesSource = (bytes: Uint8Array): CountingSource => sparseSource(bytes.length, [[0, bytes]]);

export function wavHeader(o: { byteRate: number; dataSize: number; riffSize?: number }): Uint8Array {
  const fmt = concat(le(2, 1), le(2, 1), le(4, o.byteRate / 2), le(4, o.byteRate), le(2, 2), le(2, 16));
  return concat(
    ascii('RIFF'), le(4, o.riffSize ?? 36 + o.dataSize), ascii('WAVE'),
    ascii('LIST'), le(4, 3), ascii('abc'), new Uint8Array(1),
    ascii('fmt '), le(4, fmt.length), fmt,
    ascii('data'), le(4, o.dataSize),
  );
}

export function flacFile(o: { sampleRate: number; totalSamples: number }): Uint8Array {
  const si = new Uint8Array(34);
  si[10] = o.sampleRate >>> 12;
  si[11] = (o.sampleRate >>> 4) & 0xff;
  si[12] = (o.sampleRate & 0x0f) << 4; // 채널 1, 표본 비트 최상위 0
  si[13] = (15 << 4) | Math.floor(o.totalSamples / 2 ** 32); // 표본 비트 16 하위 4비트, 표본 수 상위 4비트
  new DataView(si.buffer).setUint32(14, o.totalSamples % 2 ** 32);
  return concat(ascii('fLaC'), Uint8Array.of(0x80, 0, 0, 34), si);
}

export function oggPage(o: { granule: bigint; serial: number; seq: number; packet: Uint8Array; type?: number }): Uint8Array {
  const lacing: number[] = [];
  for (let left = o.packet.length; ; left -= 255) {
    lacing.push(Math.min(left, 255));
    if (left < 255) break;
  }
  return concat(
    ascii('OggS'), Uint8Array.of(0, o.type ?? 0), le(8, o.granule), le(4, o.serial), le(4, o.seq), le(4, 0),
    Uint8Array.of(lacing.length, ...lacing), o.packet,
  );
}

export const vorbisId = (rate: number) =>
  concat(ascii('\x01vorbis'), le(4, 0), Uint8Array.of(1), le(4, rate), new Uint8Array(12), Uint8Array.of(0xb8, 1));

export const opusHead = (preSkip: number) =>
  concat(ascii('OpusHead'), Uint8Array.of(1, 1), le(2, preSkip), le(4, 48_000), le(2, 0), Uint8Array.of(0));

export function oggFile(head: Uint8Array, granules: bigint[], serial = 0x1234): Uint8Array {
  return concat(
    oggPage({ granule: 0n, serial, seq: 0, packet: head, type: 2 }),
    // 다른 흐름의 쪽은 끝 granule 로 고르지 않는다
    oggPage({ granule: 999_999_999n, serial: serial + 1, seq: 0, packet: new Uint8Array(5) }),
    ...granules.map((granule, i) => oggPage({ granule, serial, seq: i + 1, packet: new Uint8Array(40) })),
  );
}

export const id3 = (size: number) =>
  Uint8Array.of(0x49, 0x44, 0x33, 4, 0, 0, (size >>> 21) & 0x7f, (size >>> 14) & 0x7f, (size >>> 7) & 0x7f, size & 0x7f);

/** MPEG1 Layer III 128kbps 48kHz 스테레오 */
export const MPEG1_L3_48K = Uint8Array.of(0xff, 0xfb, 0x94, 0x00);
/** MPEG2 Layer III 64kbps 24kHz 모노 */
export const MPEG2_L3_24K_MONO = Uint8Array.of(0xff, 0xf3, 0x84, 0xc0);

/** 첫 프레임 머리와 sideInfo 자리의 Xing(flags, frames, bytes) */
export function xingFrame(header: Uint8Array, at: number, frames: number, flags = 0x1 | 0x2): Uint8Array {
  const f = new Uint8Array(at + 16 + 20);
  f.set(header);
  f.set(concat(ascii('Xing'), be(4, flags), be(4, frames), be(4, 123_456)), at);
  return f;
}

export function vbriFrame(frames: number): Uint8Array {
  const f = new Uint8Array(36 + 26);
  f.set(MPEG1_L3_48K);
  f.set(ascii('VBRI'), 36);
  new DataView(f.buffer).setUint32(36 + 14, frames);
  return f;
}

export function box(type: string, ...children: Uint8Array[]): Uint8Array {
  const body = concat(...children);
  return concat(be(4, 8 + body.length), ascii(type), body);
}

export const ftyp = () => box('ftyp', ascii('M4A '), be(4, 0), ascii('isomM4A '));

export function mvhd(o: { timescale: number; duration: number | bigint; version?: 0 | 1 }): Uint8Array {
  return o.version === 1
    ? box('mvhd', Uint8Array.of(1, 0, 0, 0), new Uint8Array(16), be(4, o.timescale), be(8, o.duration), new Uint8Array(80))
    : box('mvhd', new Uint8Array(4), new Uint8Array(8), be(4, o.timescale), be(4, o.duration), new Uint8Array(80));
}

export const trak = (handler: string) =>
  box('trak', box('tkhd', new Uint8Array(84)), box('mdia', box('mdhd', new Uint8Array(24)),
    box('hdlr', new Uint8Array(8), ascii(handler), new Uint8Array(13)), box('minf')));

export const moov = (...children: Uint8Array[]) => box('moov', ...children);
