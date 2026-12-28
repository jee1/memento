import { createRequire } from 'node:module';

type Png = { png(): { toBuffer(): Promise<Buffer> } };
const sharp = createRequire(import.meta.url)('sharp') as (input: Buffer, options?: object) => Png & { extend(o: object): { composite(layers: object[]): Png } };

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

/** 무늬 그림 위에 흰 띠를 덧대 또렷한 글 한 줄을 얹는다. 글 줄은 남고 무늬에서 읽은 줄은 버려진다. 띠를 무늬 위에 겹치면 글까지 버려진다 */
export async function noiseImageWithText(text: string): Promise<Buffer> {
  const band = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="200"><rect width="100%" height="100%" fill="white"/>`
    + `<text x="24" y="136" font-family="DejaVu Sans, Arial, sans-serif" font-size="56" fill="black">${text}</text></svg>`;
  return sharp(await noiseImage()).extend({ top: 200, right: 260, background: '#ffffff' })
    .composite([{ input: Buffer.from(band), top: 0, left: 0 }]).png().toBuffer();
}
