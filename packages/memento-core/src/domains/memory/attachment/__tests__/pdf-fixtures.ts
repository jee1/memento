/** 첨부 시험이 함께 쓰는 지어낸 PDF (#1937 단계 5). 쪽마다 글 층, 스캔 그림, 빈 쪽을 고른다 */
import { createRequire } from 'node:module';

const sharp = createRequire(import.meta.url)('sharp') as (input: Buffer) => { jpeg(): { toBuffer(): Promise<Buffer> } };

export interface FixturePage {
  width: number;
  height: number;
  /** 스캔한 꼴의 그림. 글 층은 없다 */
  image?: {
    jpeg: Buffer;
    width: number;
    height: number;
    /** 그림을 놓는 자리. 없으면 쪽 전체 */
    place?: { x: number; y: number; width: number; height: number };
  };
  /** 글 층. 괄호와 역슬래시가 없는 ASCII */
  text?: string;
}

export const blankPage: FixturePage = { width: 595, height: 842 };
/** 쪽 밖으로 나간 글은 pdfjs 가 버리므로 긴 글은 줄을 나눠 넘긴다(한 줄 60자, 170줄까지) */
export const textPage = (text: string): FixturePage => ({ ...blankPage, text });

/** 글자가 그려진 A4 꼴 스캔 쪽 */
export async function scannedPage(text: string, width = 595, height = 842): Promise<FixturePage> {
  const px = { width: 1240, height: 1754 };
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${px.width}" height="${px.height}"><rect width="100%" height="100%" fill="white"/>`
    + `<text x="120" y="400" font-family="DejaVu Sans, Arial, sans-serif" font-size="60" fill="black">${text}</text></svg>`;
  return { width, height, image: { jpeg: await sharp(Buffer.from(svg)).jpeg().toBuffer(), ...px } };
}

/** 짧은 글 층과, 글자가 그려진 그림을 쪽의 일부(place)에 둔 쪽. 화면을 PDF 로 인쇄한 쪽을 흉내낸다 */
export async function imagePage(layer: string, drawn: string, place?: { x: number; y: number; width: number; height: number }): Promise<FixturePage> {
  const page = await scannedPage(drawn);
  return { ...page, text: layer, image: { ...page.image!, ...(place ? { place } : {}) } };
}

export function buildPdf(pages: FixturePage[]): Buffer {
  const fontAt = 3 + pages.length * 3;
  const objects: Buffer[] = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from(`<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] /Count ${pages.length} >>`),
  ];
  const stream = (dict: string, data: Buffer) => Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`), data, Buffer.from('\nendstream')]);
  pages.forEach(({ width, height, image, text }, i) => {
    const at = 3 + i * 3;
    const xObject = image ? `/XObject << /Im0 ${at + 2} 0 R >>` : '';
    const place = image?.place;
    const draw = [
      image ? (place ? `q ${place.width} 0 0 ${place.height} ${place.x} ${place.y} cm /Im0 Do Q` : `q ${width} 0 0 ${height} 0 0 cm /Im0 Do Q`) : '',
      text ? `BT /F1 12 Tf 4 TL 72 700 Td ${text.split('\n').map((line) => `(${line}) Tj`).join(' T* ')} ET` : '',
    ].join('');
    objects.push(
      Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${at + 1} 0 R /Resources << /Font << /F1 ${fontAt} 0 R >> ${xObject} >> >>`),
      stream('', Buffer.from(draw)),
      image
        ? stream(`/Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`, image.jpeg)
        : Buffer.from('null'),
    );
  });
  objects.push(Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'));
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n')];
  let size = parts[0]!.length;
  const offsets = objects.map((object, i) => {
    const at = size;
    const part = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), object, Buffer.from('\nendobj\n')]);
    parts.push(part);
    size += part.length;
    return at;
  });
  const xref = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${size}\n%%EOF\n`));
  return Buffer.concat(parts);
}
