/* eslint-disable security/detect-non-literal-fs-filename -- 모듈 폴더에서 찾은 패키지의 package.json 만 읽는다. fs 사용은 attachment-fs-boundary.spec.ts 가 허용 파일로 한정한다. */
/**
 * 첨부 변환 패키지 찾기 (#1937 단계 2, spec 6.2).
 * 변환 패키지는 Memento 의 의존이 아니다. 켜려는 사용자가 첨부 모듈 폴더에 따로 설치하고, 없으면 서버 자신의 모듈 경로(저장소 개발)를 본다.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, sep } from 'node:path';

/** 1단계에서 잰 언어 자료(4.0.0_best_int) gz 파일의 sha256 */
export const LANG_DATA_SHA256 = {
  kor: '78c21276ab14c9bb734d83be1055d9fe5469a4e7e977c51ad385be5737e61126',
  eng: '45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91',
} as const;

/** 1단계가 잰 주 판(6.x) 안에서 6.5.438 이상 (spec 6.2) */
const PDFJS_MIN_VERSION = [6, 5, 438] as const;

export interface ImageModules {
  tesseract: string;
  sharp: string;
  langKor: string;
  langEng: string;
  tesseractVersion: string;
}

export interface PdfModules {
  pdfjs: string;
  /** CID 글꼴의 CMap 과 표준 글꼴 자료를 읽을 패키지 폴더 */
  pdfjsDir: string;
  pdfjsVersion: string;
}

/** 쪽을 그리는 PDFium WASM (spec 20.3). 없어도 글 층 읽기와 그림 읽기는 그대로다 */
export interface PdfiumModules {
  pdfium: string;
  pdfiumVersion: string;
}

export interface AttachmentModules {
  image: ImageModules | null;
  pdf: PdfModules | null;
  pdfium: PdfiumModules | null;
  /** 자식 권한 모델에서 읽기를 허용할 node_modules 폴더들 */
  readRoots: string[];
}

function makeResolver(modulesDir: string | undefined, searchServerModules: boolean): (request: string) => string | null {
  const requires = [
    ...(modulesDir ? [createRequire(join(modulesDir, 'package.json'))] : []),
    ...(searchServerModules ? [createRequire(import.meta.url)] : []),
  ];
  return (request) => {
    for (const req of requires) {
      try {
        return req.resolve(request);
      } catch {
        // 다음 위치에서 찾는다
      }
    }
    return null;
  };
}

/** 풀린 파일 경로에서 `<...>/node_modules/<name>` 폴더를 잘라낸다 */
function packageDir(resolved: string, name: string): string {
  const marker = `${sep}node_modules${sep}${name.split('/').join(sep)}${sep}`;
  const at = resolved.lastIndexOf(marker);
  if (at < 0) throw new Error(`package path not found for ${name}`);
  return resolved.slice(0, at + marker.length - 1);
}

function nodeModulesRoot(pkgDir: string): string {
  const marker = `${sep}node_modules${sep}`;
  return pkgDir.slice(0, pkgDir.lastIndexOf(marker) + marker.length - 1);
}

function packageVersion(pkgDir: string): string {
  return String((JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { version?: unknown }).version ?? '');
}

const isRelease = (version: string): boolean => /^\d+\.\d+\.\d+$/.test(version);

/** 사전 판(6.5.438-beta.1 처럼 '-' 가 든 판)은 semver 로 정식 판보다 낮아 거절한다 */
function versionAtLeast(version: string, min: readonly number[]): boolean {
  if (!isRelease(version)) return false;
  const parts = version.split('.').map(Number);
  for (let i = 0; i < min.length; i++) {
    if ((parts[i] ?? 0) !== min[i]!) return (parts[i] ?? 0) > min[i]!;
  }
  return true;
}

export function resolveAttachmentModules(
  modulesDir: string | undefined,
  options: { searchServerModules?: boolean } = {},
): AttachmentModules {
  const resolve = makeResolver(modulesDir, options.searchServerModules ?? true);
  const roots = new Set<string>();
  // 찾지 못하거나 모양이 다르면(node_modules 밖 배치, 깨진 package.json) 없는 것으로 본다. 호출자는 attachment_type_unsupported 를 받는다
  const found = (request: string, name: string): { file: string; dir: string; version: string } | null => {
    try {
      const file = resolve(request);
      if (!file) return null;
      const dir = packageDir(file, name);
      const version = packageVersion(dir);
      roots.add(nodeModulesRoot(dir));
      return { file, dir, version };
    } catch {
      return null;
    }
  };

  const tesseract = found('tesseract.js', 'tesseract.js');
  const sharp = found('sharp', 'sharp');
  const kor = found('@tesseract.js-data/kor', '@tesseract.js-data/kor');
  const eng = found('@tesseract.js-data/eng', '@tesseract.js-data/eng');
  const tesseractVersion = tesseract?.version ?? '';
  // sharp 는 첨부 모듈 폴더에 없으면 서버 자신의 것(transformers 의존, docker 이미지 포함)을 쓴다. 잰 판의 0.35.x 만 받는다
  const sharpVersion = sharp?.version ?? '';
  const image = tesseract && sharp && kor && eng && isRelease(tesseractVersion) && tesseractVersion.split('.')[0] === '7'
    && isRelease(sharpVersion) && sharpVersion.startsWith('0.35.')
    ? {
        tesseract: tesseract.file,
        sharp: sharp.file,
        langKor: join(kor.dir, '4.0.0_best_int', 'kor.traineddata.gz'),
        langEng: join(eng.dir, '4.0.0_best_int', 'eng.traineddata.gz'),
        tesseractVersion,
      }
    : null;

  const pdfjs = found('pdfjs-dist/legacy/build/pdf.mjs', 'pdfjs-dist');
  const pdfjsVersion = pdfjs?.version ?? '';
  const pdf = pdfjs && pdfjsVersion.split('.')[0] === '6' && versionAtLeast(pdfjsVersion, PDFJS_MIN_VERSION)
    ? { pdfjs: pdfjs.file, pdfjsDir: pdfjs.dir, pdfjsVersion }
    : null;

  const pdfium = found('@hyzyla/pdfium', '@hyzyla/pdfium');
  const pdfiumVersion = pdfium?.version ?? '';
  const pdfiumModules = pdfium && isRelease(pdfiumVersion) && pdfiumVersion.startsWith('3.0.')
    ? { pdfium: pdfium.file, pdfiumVersion }
    : null;

  return { image, pdf, pdfium: pdfiumModules, readRoots: [...roots] };
}
