/**
 * 변환 패키지 판 규칙, 설치 안내, 개인정보 기본값(spec 6.2, 6.4, 13, 16).
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ATTACHMENT_CONVERTER_IDS, convertAttachment } from '../attachment-converter.js';
import { ATTACHMENT_MODULES_INSTALL_COMMAND } from '../attachment-errors.js';
import { resolveAttachmentModules } from '../attachment-module-resolver.js';

const repoRoot = fileURLToPath(new URL('../../../../../../../', import.meta.url));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'attachment-modules-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** 첨부 모듈 폴더에 진입 파일과 package.json 만 있는 가짜 패키지를 둔다 */
function fakePackage(name: string, version: string, entry = 'index.js') {
  const pkg = path.join(dir, 'node_modules', ...name.split('/'));
  mkdirSync(path.dirname(path.join(pkg, entry)), { recursive: true });
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name, version, main: 'index.js' }));
  writeFileSync(path.join(pkg, entry), '');
}

function install(versions: { tesseract: string; pdfjs: string; sharp: string }) {
  fakePackage('tesseract.js', versions.tesseract);
  fakePackage('sharp', versions.sharp);
  fakePackage('@tesseract.js-data/kor', '1.0.0');
  fakePackage('@tesseract.js-data/eng', '1.0.0');
  fakePackage('pdfjs-dist', versions.pdfjs, 'legacy/build/pdf.mjs');
  return resolveAttachmentModules(dir, { searchServerModules: false });
}

describe('판 규칙', () => {
  it('잰 판(tesseract.js 7.0.0, pdfjs-dist 6.5.438, sharp 0.35.6)은 받는다', () => {
    const modules = install({ tesseract: '7.0.0', pdfjs: '6.5.438', sharp: '0.35.6' });
    expect(modules.image?.tesseractVersion).toBe('7.0.0');
    expect(modules.pdf?.pdfjsVersion).toBe('6.5.438');
  });

  for (const [label, versions, kind] of [
    ['tesseract.js 6.x', { tesseract: '6.0.2', pdfjs: '6.5.438', sharp: '0.35.6' }, 'image'],
    ['sharp 0.34', { tesseract: '7.0.0', pdfjs: '6.5.438', sharp: '0.34.5' }, 'image'],
    ['pdfjs-dist 6.5.437', { tesseract: '7.0.0', pdfjs: '6.5.437', sharp: '0.35.6' }, 'pdf'],
    ['pdfjs-dist 6.5.9', { tesseract: '7.0.0', pdfjs: '6.5.9', sharp: '0.35.6' }, 'pdf'],
    ['pdfjs-dist 사전 판 6.5.438-beta.1', { tesseract: '7.0.0', pdfjs: '6.5.438-beta.1', sharp: '0.35.6' }, 'pdf'],
    ['pdfjs-dist 5.x', { tesseract: '7.0.0', pdfjs: '5.9.999', sharp: '0.35.6' }, 'pdf'],
  ] as const) {
    it(`${label} 는 거절한다`, () => {
      expect(install(versions)[kind]).toBeNull();
    });
  }

  it('같은 주 판 안의 새 판(pdfjs-dist 6.10.0)은 받는다', () => {
    expect(install({ tesseract: '7.0.0', pdfjs: '6.10.0', sharp: '0.35.6' }).pdf?.pdfjsVersion).toBe('6.10.0');
  });

  it('@hyzyla/pdfium 3.0.1 은 받는다', () => {
    fakePackage('@hyzyla/pdfium', '3.0.1');
    expect(install({ tesseract: '7.0.0', pdfjs: '6.5.438', sharp: '0.35.6' }).pdfium?.pdfiumVersion).toBe('3.0.1');
  });

  for (const version of ['3.1.0', '2.9.9', '4.0.0', '3.0.2-beta.1'] as const) {
    it(`@hyzyla/pdfium ${version} 은 거절한다`, () => {
      fakePackage('@hyzyla/pdfium', version);
      expect(install({ tesseract: '7.0.0', pdfjs: '6.5.438', sharp: '0.35.6' }).pdfium).toBeNull();
    });
  }

  it('pdfium 이 없거나 판이 달라도 그림과 글 층 모듈은 그대로다', () => {
    const without = install({ tesseract: '7.0.0', pdfjs: '6.5.438', sharp: '0.35.6' });
    fakePackage('@hyzyla/pdfium', '3.1.0');
    const withBad = install({ tesseract: '7.0.0', pdfjs: '6.5.438', sharp: '0.35.6' });
    expect(without.image).toEqual(withBad.image);
    expect(without.pdf).toEqual(withBad.pdf);
    expect(without.readRoots).toEqual(withBad.readRoots);
    expect(without.pdfium).toBeNull();
    expect(withBad.pdfium).toBeNull();
  });

  it('패키지가 없으면 설치 명령과 설정 이름을 담아 type_unsupported', async () => {
    const jobDir = mkdtempSync(path.join(tmpdir(), 'attachment-job-'));
    try {
      writeFileSync(path.join(jobDir, 'input'), '%PDF-1.4');
      const error = await convertAttachment({ kind: 'pdf', filePath: path.join(jobDir, 'input'), jobDir, maxChars: 100, modulesDir: dir, searchServerModules: false })
        .catch((e: unknown) => e as { code: string; message: string });
      expect(error.code).toBe('attachment_type_unsupported');
      expect(error.message).toContain(ATTACHMENT_MODULES_INSTALL_COMMAND);
      expect(error.message).toContain('MEMENTO_ATTACHMENT_MODULES_DIR');
      expect(error.message).not.toContain(dir);
    } finally {
      rmSync(jobDir, { recursive: true, force: true });
    }
  });

  it('설치 명령은 설치 스크립트를 돌리지 않는다', () => {
    expect(ATTACHMENT_MODULES_INSTALL_COMMAND).toContain('--ignore-scripts');
  });
});

describe('개인정보 기본값 (spec 6.4, 13)', () => {
  it('변환기 등록 표는 ocr, pdf-text 둘뿐이다', () => {
    expect([...ATTACHMENT_CONVERTER_IDS].sort()).toEqual(['ocr', 'pdf-text']);
  });

  it('얼굴 인식, 화자 분리 계열 패키지를 어떤 package.json 에도 넣지 않는다', () => {
    const manifests = [
      'package.json',
      'docker/attachment-modules/package.json',
      ...readdirSync(path.join(repoRoot, 'packages')).map((name) => `packages/${name}/package.json`),
    ];
    // 낱말 경계로 본다(@huggingface 는 얼굴 모델이 아니다). face-api.js, @vladmandic/face-api, @tensorflow-models/face-detection 등
    const forbidden = /(^|[/@_-])face([-_.]|api|$)|insightface|blazeface|facenet|vladmandic\/human|mediapipe|speaker|diariz|pyannote|opencv/i;
    expect(['face-api.js', '@vladmandic/face-api', '@vladmandic/human', '@tensorflow-models/face-detection', '@tensorflow-models/blazeface', 'facenet-pytorch', 'pyannote-audio'].every((n) => forbidden.test(n))).toBe(true);
    expect(forbidden.test('@huggingface/transformers')).toBe(false);
    const offenders: string[] = [];
    for (const manifest of manifests) {
      let json: Record<string, Record<string, string> | undefined>;
      try {
        json = JSON.parse(readFileSync(path.join(repoRoot, manifest), 'utf8'));
      } catch {
        continue;
      }
      for (const field of ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies']) {
        for (const name of Object.keys(json[field] ?? {})) if (forbidden.test(name)) offenders.push(`${manifest} ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
