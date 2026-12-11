/**
 * 소리 형식 판별과 머리만 읽어 구하는 길이 (#1937 spec 19.4). 소리를 풀지 않고, 읽는 양은 정해진 상한 안이다.
 */
import { AttachmentError } from './attachment-errors.js';
import type { SpoolExt } from './attachment-transcription-job.js';

/** 위치를 지정해 읽는 파일. 파일 끝에서는 짧게 돌려줘도 된다 */
export interface ByteSource {
  readonly size: number;
  read(position: number, length: number): Promise<Uint8Array>;
}

export const AUDIO_HEADER_MAX_READS = 256;
export const AUDIO_HEADER_MAX_BYTES = 1024 * 1024;

const unreadable = () => new AttachmentError('attachment_type_unsupported', { detail: '소리 길이를 읽지 못했습니다' });

function need(ok: boolean): asserts ok {
  if (!ok) throw unreadable();
}

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

// [MPEG1, MPEG2/2.5] × [L1, L2, L3] 의 비트율(kbps), 색인 0 과 15 는 쓰지 않는다
const BITRATES = [
  [
    [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
    [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
    [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  ],
  [
    [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  ],
] as const;
// 판 비트 00=2.5, 10=2, 11=1 (01 은 예약)
const SAMPLE_RATES: Record<number, readonly number[]> = { 0: [11_025, 12_000, 8000], 2: [22_050, 24_000, 16_000], 3: [44_100, 48_000, 32_000] };

interface MpegFrame {
  mpeg1: boolean;
  layer: 1 | 2 | 3;
  kbps: number;
  sampleRate: number;
  mono: boolean;
  padding: boolean;
}

function mpegFrame(b: Uint8Array, at: number): MpegFrame | null {
  const [b0, b1, b2, b3] = [b[at], b[at + 1], b[at + 2], b[at + 3]];
  if (b0 !== 0xff || b1 === undefined || b2 === undefined || b3 === undefined || (b1 & 0xe0) !== 0xe0) return null;
  const rates = SAMPLE_RATES[(b1 >> 3) & 3];
  const layerBits = (b1 >> 1) & 3;
  const kbpsIndex = b2 >> 4;
  const rate = rates?.[(b2 >> 2) & 3];
  if (!rates || layerBits === 0 || kbpsIndex === 0 || kbpsIndex === 15 || rate === undefined) return null;
  const mpeg1 = ((b1 >> 3) & 3) === 3;
  const layer = (4 - layerBits) as 1 | 2 | 3;
  return { mpeg1, layer, kbps: BITRATES[mpeg1 ? 0 : 1][layer - 1]?.[kbpsIndex] ?? 0, sampleRate: rate, mono: b3 >> 6 === 3, padding: ((b2 >> 1) & 1) === 1 };
}

/** 프레임 하나의 바이트 수(머리 포함) */
function frameBytes(f: MpegFrame): number {
  const pad = f.padding ? 1 : 0;
  if (f.layer === 1) return (Math.floor((12_000 * f.kbps) / f.sampleRate) + pad) * 4;
  return Math.floor(((f.layer === 3 && !f.mpeg1 ? 72_000 : 144_000) * f.kbps) / f.sampleRate) + pad;
}

// HEIF, AVIF 그림도 ftyp 상자로 시작한다. 그림 brand 는 소리로 보지 않는다
const IMAGE_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1', 'avif', 'avis']);
const AUDIO_BRANDS = new Set(['M4A ', 'M4B ']);

/** 앞 16바이트로 소리 형식을 고른다. 그림과 PDF 판별(detectAttachmentKind)은 부르는 쪽이 먼저 한다 */
export function detectAudioFormat(head: Uint8Array): SpoolExt | null {
  if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 12) === 'WAVE') return 'wav';
  if (ascii(head, 0, 4) === 'fLaC') return 'flac';
  if (ascii(head, 0, 4) === 'OggS') return 'ogg';
  // 맨 앞 프레임만 볼 때 Layer I 은 뺀다: FF FE 로 시작하는 UTF-16 LE 글이 Layer I 머리로 읽힌다
  if (ascii(head, 0, 3) === 'ID3' || (mpegFrame(head, 0)?.layer ?? 1) !== 1) return 'mp3';
  if (ascii(head, 4, 8) === 'ftyp' && !IMAGE_BRANDS.has(ascii(head, 8, 12))) return 'm4a';
  return null;
}

/**
 * 받아쓰기 명령이 없는 설치에서 설정 안내를 붙일 만큼 소리임이 확실한 머리. ftyp 는 소리 brand(M4A, M4B)만 본다:
 * 동영상 MP4, MOV 도 ftyp 로 시작해 안내를 붙이면 소리가 아닌 파일에 받아쓰기 설정을 권하게 된다
 */
export function isCertainAudioHead(head: Uint8Array): boolean {
  const format = detectAudioFormat(head);
  return format !== null && (format !== 'm4a' || AUDIO_BRANDS.has(ascii(head, 8, 12)));
}

/** 읽기 횟수와 요청 합계를 상한으로 묶고, 정확히 len 바이트를 DataView 로 돌려준다 */
class Reader {
  private reads = 0;
  private bytes = 0;
  readonly size: number;

  constructor(private readonly source: ByteSource) {
    this.size = source.size;
    need(Number.isSafeInteger(this.size) && this.size >= 0);
  }

  async at(pos: number, len: number): Promise<DataView> {
    need(Number.isSafeInteger(pos) && pos >= 0 && len > 0 && pos + len <= this.size);
    this.reads += 1;
    this.bytes += len;
    need(this.reads <= AUDIO_HEADER_MAX_READS && this.bytes <= AUDIO_HEADER_MAX_BYTES);
    const b = await this.source.read(pos, len);
    need(b.length >= len);
    return new DataView(b.buffer, b.byteOffset, len);
  }
}

const bytesOf = (v: DataView) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
const tag = (v: DataView, at: number) => ascii(bytesOf(v), at, at + 4);

/** 단위 수 ÷ 초당 단위 수를 ms 로 올림한다(0 초과 길이는 1ms 이상) */
function toMs(units: bigint, perSecond: bigint): number {
  need(units > 0n && perSecond > 0n);
  const ms = (units * 1000n + perSecond - 1n) / perSecond;
  need(ms <= BigInt(Number.MAX_SAFE_INTEGER));
  return Number(ms);
}

function safe(n: bigint): number {
  need(n <= BigInt(Number.MAX_SAFE_INTEGER));
  return Number(n);
}

async function wavMs(r: Reader): Promise<number> {
  let byteRate = 0;
  for (let pos = 12; pos + 8 <= r.size; ) {
    const h = await r.at(pos, 8);
    const size = h.getUint32(4, true);
    const payload = pos + 8;
    if (tag(h, 0) === 'fmt ') {
      need(size >= 12);
      byteRate = (await r.at(payload + 8, 4)).getUint32(0, true);
    } else if (tag(h, 0) === 'data') {
      // data 가 fmt 보다 앞이면 표본률을 모른다. RIFF WAVE 는 fmt 를 먼저 둔다
      need(byteRate > 0);
      // 녹음 중 쓰는 WAV 는 data 크기를 0 으로 두기도 한다. 0 과 파일보다 큰 값은 파일 끝까지로 센다
      return toMs(BigInt(size === 0 ? r.size - payload : Math.min(size, r.size - payload)), BigInt(byteRate));
    }
    pos = payload + size + (size & 1);
  }
  throw unreadable();
}

async function flacMs(r: Reader): Promise<number> {
  const v = await r.at(4, 4 + 34);
  need((v.getUint8(0) & 0x7f) === 0 && (v.getUint32(0) & 0xffffff) >= 34);
  const sampleRate = v.getUint32(4 + 10) >>> 12;
  const total = (BigInt(v.getUint8(4 + 13) & 0x0f) << 32n) | BigInt(v.getUint32(4 + 14));
  return toMs(total, BigInt(sampleRate));
}

async function oggMs(r: Reader): Promise<number> {
  const page = await r.at(0, 27);
  const serial = page.getUint32(14, true);
  const segments = page.getUint8(26);
  need(segments > 0);
  const lacing = bytesOf(await r.at(27, segments));
  let packetLen = 0;
  for (const l of lacing) {
    packetLen += l;
    if (l < 255) break;
  }
  const head = await r.at(27 + segments, Math.min(packetLen, 30));
  const id = ascii(bytesOf(head), 0, 8);
  let rate: number;
  let preSkip = 0;
  if (head.byteLength >= 16 && id.startsWith('\x01vorbis')) {
    rate = head.getUint32(12, true);
  } else if (head.byteLength >= 12 && id === 'OpusHead') {
    rate = 48_000;
    preSkip = head.getUint16(10, true);
  } else {
    throw unreadable();
  }
  const tailLen = Math.min(64 * 1024, r.size);
  const tail = await r.at(r.size - tailLen, tailLen);
  for (let i = tailLen - 27; i >= 0; i--) {
    if (tag(tail, i) !== 'OggS' || tail.getUint32(i + 14, true) !== serial) continue;
    const granule = tail.getBigInt64(i + 6, true);
    if (granule === -1n) continue;
    return toMs(granule - BigInt(preSkip), BigInt(rate));
  }
  throw unreadable();
}

const MP3_SCAN = 4096;

async function mp3Ms(r: Reader): Promise<number> {
  let pos = 0;
  if (r.size >= 10) {
    const h = bytesOf(await r.at(0, 10));
    if (ascii(h, 0, 3) === 'ID3') {
      const size = ((h[6]! & 0x7f) << 21) | ((h[7]! & 0x7f) << 14) | ((h[8]! & 0x7f) << 7) | (h[9]! & 0x7f);
      pos = 10 + size + (h[5]! & 0x10 ? 10 : 0);
    }
  }
  need(pos < r.size);
  const window = bytesOf(await r.at(pos, Math.min(MP3_SCAN + 4, r.size - pos)));
  let skip = 0;
  while (skip + 4 <= window.length && !mpegFrame(window, skip)) skip++;
  const frame = mpegFrame(window, skip);
  need(frame !== null);
  const start = pos + skip;
  const head = await r.at(start, Math.min(64, r.size - start));
  const sideEnd = frame.mpeg1 ? (frame.mono ? 21 : 36) : frame.mono ? 13 : 21;
  let frames: number | null = null;
  if (head.byteLength >= sideEnd + 12 && ['Xing', 'Info'].includes(tag(head, sideEnd)) && head.getUint32(sideEnd + 4) & 0x1) {
    frames = head.getUint32(sideEnd + 8);
  } else if (head.byteLength >= 36 + 18 && tag(head, 36) === 'VBRI') {
    frames = head.getUint32(36 + 14);
  }
  if (frames === null) {
    // 길이 표가 없으면 다음 프레임 머리가 있어야 MP3 로 본다. FF FE 로 시작하는 UTF-16 글도 프레임 머리 한 개처럼 읽힌다
    const next = start + frameBytes(frame);
    need(next + 4 <= r.size && mpegFrame(bytesOf(await r.at(next, 4)), 0) !== null);
    return toMs(BigInt(r.size - start) * 8n, BigInt(frame.kbps * 1000));
  }
  const perFrame = frame.layer === 1 ? 384 : frame.layer === 2 || frame.mpeg1 ? 1152 : 576;
  return toMs(BigInt(frames) * BigInt(perFrame), BigInt(frame.sampleRate));
}

interface Box {
  type: string;
  payload: number;
  end: number;
}

/** start..end 안의 상자를 차례로 낸다. 크기 0 은 end 까지(마지막 상자) */
async function* boxes(r: Reader, start: number, end: number): AsyncGenerator<Box> {
  for (let pos = start; pos + 8 <= end; ) {
    const h = await r.at(pos, 8);
    let size = h.getUint32(0);
    let header = 8;
    if (size === 1) {
      need(pos + 16 <= end);
      size = safe((await r.at(pos + 8, 8)).getBigUint64(0));
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    need(size >= header && pos + size <= end);
    yield { type: tag(h, 4), payload: pos + header, end: pos + size };
    pos += size;
  }
}

async function child(r: Reader, parent: Box, type: string): Promise<Box | null> {
  for await (const b of boxes(r, parent.payload, parent.end)) if (b.type === type) return b;
  return null;
}

async function m4aMs(r: Reader): Promise<number> {
  let moov: Box | null = null;
  for await (const b of boxes(r, 0, r.size)) {
    if (b.type === 'moov') {
      moov = b;
      break;
    }
  }
  need(moov !== null);
  let duration: { units: bigint; timescale: number } | null = null;
  let sound = false;
  for await (const b of boxes(r, moov.payload, moov.end)) {
    if (b.type === 'mvhd') {
      const version = (await r.at(b.payload, 1)).getUint8(0);
      need(version <= 1 && b.payload + (version === 1 ? 32 : 20) <= b.end);
      const v = version === 1 ? await r.at(b.payload + 20, 12) : await r.at(b.payload + 12, 8);
      const units = version === 1 ? v.getBigUint64(4) : BigInt(v.getUint32(4));
      need(units !== (version === 1 ? 0xffffffffffffffffn : 0xffffffffn));
      duration = { units, timescale: v.getUint32(0) };
    } else if (b.type === 'trak') {
      const mdia = await child(r, b, 'mdia');
      const hdlr = mdia && (await child(r, mdia, 'hdlr'));
      if (!hdlr) continue;
      need(hdlr.payload + 12 <= hdlr.end);
      const handler = tag(await r.at(hdlr.payload + 8, 4), 0);
      need(handler !== 'vide');
      sound ||= handler === 'soun';
    }
  }
  need(sound && duration !== null);
  return toMs(duration.units, BigInt(duration.timescale));
}

const PARSERS: Record<SpoolExt, (r: Reader) => Promise<number>> = { wav: wavMs, flac: flacMs, ogg: oggMs, mp3: mp3Ms, m4a: m4aMs };

/** 머리만 읽어 길이(ms, 올림)를 구한다. 양의 safe integer 이거나 AttachmentError('attachment_type_unsupported') */
export async function readAudioDurationMs(format: SpoolExt, source: ByteSource): Promise<number> {
  try {
    return await PARSERS[format](new Reader(source));
  } catch (e) {
    // 원천의 읽기 오류와 해석 중 RangeError 도 같은 오류로 낸다
    throw e instanceof AttachmentError ? e : unreadable();
  }
}
