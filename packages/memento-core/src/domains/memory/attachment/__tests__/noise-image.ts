import { createRequire } from 'node:module';

const sharp = createRequire(import.meta.url)('sharp') as (input: Buffer, options: object) => { png(): { toBuffer(): Promise<Buffer> } };

/** 글자가 없는 무늬 그림: 밝기가 제각각인 네모 800개를 고정 난수로 흩는다. 거르지 않으면 글자 인식이 100자 넘는 잡음을 읽는다 */
export function noiseImage(): Promise<Buffer> {
  const width = 640;
  const height = 400;
  let seed = 1937;
  const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const pixels = Buffer.alloc(width * height * 3, 128);
  for (let n = 0; n < 800; n++) {
    const x = Math.floor(next() * width);
    const y = Math.floor(next() * height);
    const w = 1 + Math.floor(next() * 40);
    const h = 1 + Math.floor(next() * 20);
    const tone = Math.floor(next() * 256);
    for (let row = y; row < Math.min(height, y + h); row++) pixels.fill(tone, (row * width + x) * 3, (row * width + Math.min(width, x + w)) * 3);
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer();
}
