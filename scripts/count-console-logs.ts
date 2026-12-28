#!/usr/bin/env node
import { isMain, parseArgs as parseCliArgs } from './lib/cli.js';
import { isExcluded } from './lib/exclude-pattern.js';
/**
 * console.* 호출 개수 측정 스크립트 (AST 기반)
 *
 * 사용법:
 *   tsx scripts/count-console-logs.ts [--ci] [--core-only] [--directory <path>] [--target <n>]
 *
 * 목표:
 *   - 핵심 모듈(console.* 호출) 0개
 *   - 전체는 단계적으로 감소 (현재 측정치 기준 상한)
 */

import { existsSync, readFileSync, readdirSync } from 'fs';
import { basename, join, relative, resolve, sep } from 'path';
import { parseArgs as parseNodeArgs } from 'node:util';
import ts from 'typescript';

/** 핵심 모듈 목표 개수 */
const CORE_TARGET = 0;
/** 전체 목표 개수 (현재 측정치) */
const TOTAL_TARGET = 13;
/** 핵심 모듈 영역 */
const CORE_AREAS = ['src/server/', 'src/domains/'];

/**
 * CLI 옵션
 */
interface CliOptions {
  ci?: boolean;
  coreOnly?: boolean;
  directory?: string;
  exclude?: string[];
  target?: number;
  allowSoftFail?: boolean;
  format?: 'json' | 'csv' | 'text';
}

/**
 * console.* 발견 위치
 */
interface ConsoleLogLocation {
  file: string;
  line: number;
  column: number;
  method: string; // log, error, warn, info, debug
}

/**
 * 파일별 결과
 */
interface FileResult {
  file: string;
  count: number;
  priority: number;
  isCore: boolean;
  methods: Record<string, number>;
}

/**
 * 측정 결과
 */
interface CountResult {
  total: number;
  coreTotal: number;
  scannedFiles: number;
  locations: ConsoleLogLocation[];
  byFile: Map<string, number>;
  byMethod: Map<string, number>;
  files: FileResult[];
  areaCounts: Map<string, number>;
}

/**
 * 명령줄 인자 파싱
 */
function parseArgs(): CliOptions {
  const args = parseCliArgs().args;
  const options: CliOptions = {
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.d.ts']
  };

  try {
    const { values } = parseNodeArgs({
      args,
      strict: true,
      allowPositionals: false,
      options: {
        ci: { type: 'boolean' },
        'core-only': { type: 'boolean' },
        'allow-soft-fail': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        directory: { type: 'string' },
        target: { type: 'string' },
        format: { type: 'string' },
        exclude: { type: 'string', multiple: true }
      }
    });

    if (values.help) {
      printHelp();
      process.exit(0);
    }

    if (values.ci) options.ci = true;
    if (values['core-only']) options.coreOnly = true;
    if (values['allow-soft-fail']) options.allowSoftFail = true;
    if (values.directory !== undefined) {
      if (values.directory === '') {
        console.error('❌ --directory 값이 비었습니다.');
        process.exit(1);
      }
      options.directory = values.directory;
    }

    if (values.target !== undefined) {
      if (!/^\d+$/.test(values.target)) {
        console.error(`❌ --target 값은 0 이상의 정수여야 합니다: ${values.target}`);
        process.exit(1);
      }
      options.target = parseInt(values.target, 10);
    }

    if (values.format !== undefined) {
      const format = values.format.toLowerCase();
      if (format !== 'json' && format !== 'csv' && format !== 'text') {
        console.error(`❌ --format 값은 json, csv, text 중 하나여야 합니다: ${values.format}`);
        process.exit(1);
      }
      options.format = format as 'json' | 'csv' | 'text';
    }

    if (values.exclude) {
      // 빈 값은 모든 경로에 걸린다
      if (values.exclude.includes('')) {
        console.error('❌ --exclude 값이 비었습니다.');
        process.exit(1);
      }
      options.exclude = [...options.exclude!, ...values.exclude];
    }
  } catch (error) {
    console.error(`❌ 인자 파싱 오류: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  return options;
}

/**
 * 도움말 출력
 */
function printHelp(): void {
  console.log(`
console.* 호출 개수 측정 스크립트 (AST 기반)

사용법:
  tsx scripts/count-console-logs.ts [options]

옵션:
  --ci                    CI 모드 (목표 초과 시 exit code 1 반환)
  --core-only             핵심 모듈만 검사 (src/server/, src/domains/)
  --directory <path>      검사할 디렉토리 (기본값: packages/*/src 전체)
  --exclude <pattern>     제외할 파일 패턴 (여러 번 사용 가능)
  --target <number>       목표 개수 (--core-only 면 핵심 모듈, 아니면 전체. 기본값: 0개, 13개)
  --format <format>       출력 형식: json, csv, text (기본값: text)
  --allow-soft-fail       CI 모드에서 경고만 출력하고 통과
  --help, -h              도움말 출력

예제:
  tsx scripts/count-console-logs.ts
  tsx scripts/count-console-logs.ts --ci
  tsx scripts/count-console-logs.ts --core-only
  tsx scripts/count-console-logs.ts --directory packages/memento-core/src
`);
}

/** 판정에 쓰는 cwd 기준 경로. 구분자는 항상 `/` */
function toRepoPath(filePath: string): string {
  return relative(process.cwd(), filePath).split(sep).join('/');
}

/**
 * 핵심 모듈인지 확인 (process.cwd() 기준 상대 경로를 받는다)
 */
function isCoreModule(relativePath: string): boolean {
  return CORE_AREAS.some(area => relativePath.includes(area));
}

/**
 * 테스트 파일인지 확인 (process.cwd() 기준 상대 경로를 받는다)
 */
function isTestFile(relativePath: string): boolean {
  return relativePath.endsWith('.spec.ts') ||
         basename(relativePath).startsWith('test-') ||
         relativePath.includes('/test/') ||
         relativePath.includes('/__tests__/');
}

/**
 * CLI 스크립트인지 확인 (process.cwd() 기준 상대 경로를 받는다)
 */
function isCliScript(relativePath: string): boolean {
  return relativePath.split('/').slice(0, -1).includes('scripts');
}

/**
 * 검색할 파일 목록. --directory 가 있으면 그 폴더 하나, 없으면 각 패키지의 src 전부.
 */
function collectFiles(directory: string | undefined, exclude: string[]): string[] {
  const projectRoot = process.cwd();
  const roots: string[] = [];

  if (directory) {
    roots.push(resolve(projectRoot, directory));
  } else {
    const packagesDir = join(projectRoot, 'packages');
    if (existsSync(packagesDir)) {
      for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const srcDir = join(packagesDir, entry.name, 'src');
        if (existsSync(srcDir)) roots.push(srcDir);
      }
    }
  }

  const files: string[] = [];

  function walkDir(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      const relPath = relative(projectRoot, fullPath);

      if (isExcluded(relPath, exclude, entry.isDirectory())) {
        continue;
      }

      if (entry.isDirectory()) {
        walkDir(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.ts')) {
        files.push(fullPath);
      }
    }
  }

  for (const root of roots) {
    if (existsSync(root)) {
      walkDir(root);
    }
  }

  return files;
}

function isConsole(node: ts.Expression): boolean {
  if (ts.isNonNullExpression(node) || ts.isParenthesizedExpression(node)) return isConsole(node.expression);
  if (ts.isIdentifier(node)) return node.text === 'console';
  return ts.isPropertyAccessExpression(node) && node.name.text === 'console' &&
    ts.isIdentifier(node.expression) &&
    (node.expression.text === 'globalThis' || node.expression.text === 'global');
}

/**
 * 파일에서 console.* 호출 찾기 (AST). 주석과 문자열 안의 내용은 AST 에서 걸러진다.
 */
function findConsoleLogs(filePath: string): ConsoleLogLocation[] {
  const locations: ConsoleLogLocation[] = [];
  const content = readFileSync(filePath, 'utf-8');
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);

  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      isConsole(node.expression.expression) &&
      ['log', 'error', 'warn', 'info', 'debug'].includes(node.expression.name.text)
    ) {
      const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      locations.push({
        file: filePath,
        line: line + 1,
        column: character + 1,
        method: node.expression.name.text
      });
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return locations;
}

/**
 * console.* 개수 측정. 실제로 읽은 파일 수를 scannedFiles 에 담는다.
 */
function countConsoleLogs(files: string[], coreOnly: boolean): CountResult {
  const locations: ConsoleLogLocation[] = [];
  const byFile = new Map<string, number>();
  const byMethod = new Map<string, number>();
  const fileMethods = new Map<string, Map<string, number>>();
  let scannedFiles = 0;
  const areaCounts = new Map<string, number>();

  for (const file of files) {
    const relPath = toRepoPath(file);

    // 테스트 파일과 CLI 스크립트는 제외
    if (isTestFile(relPath) || isCliScript(relPath)) {
      continue;
    }

    // 핵심 모듈만 검사하는 경우
    if (coreOnly && !isCoreModule(relPath)) {
      continue;
    }

    scannedFiles++;

    if (coreOnly) {
      for (const area of CORE_AREAS) {
        if (relPath.includes(area)) {
          areaCounts.set(area, (areaCounts.get(area) || 0) + 1);
        }
      }
    }

    const fileLocations = findConsoleLogs(file);
    locations.push(...fileLocations);

    if (fileLocations.length > 0) {
      byFile.set(file, fileLocations.length);

      const methods = new Map<string, number>();
      for (const loc of fileLocations) {
        const count = byMethod.get(loc.method) || 0;
        byMethod.set(loc.method, count + 1);

        const fileMethodCount = methods.get(loc.method) || 0;
        methods.set(loc.method, fileMethodCount + 1);
      }
      fileMethods.set(file, methods);
    }
  }

  // 핵심 모듈 개수 계산
  const coreLocations = locations.filter(loc => isCoreModule(toRepoPath(loc.file)));

  // 파일별 결과 생성 (우선순위 산출)
  const fileResults: FileResult[] = Array.from(byFile.entries())
    .map(([file, count]) => {
      const methods = fileMethods.get(file) || new Map<string, number>();
      const methodsObj: Record<string, number> = {};
      methods.forEach((value, key) => {
        methodsObj[key] = value;
      });

      return {
        file,
        count,
        priority: count, // 우선순위는 개수와 동일 (많을수록 높은 우선순위)
        isCore: isCoreModule(toRepoPath(file)),
        methods: methodsObj
      };
    })
    .sort((a, b) => b.priority - a.priority); // 우선순위 내림차순 정렬

  return {
    total: locations.length,
    coreTotal: coreLocations.length,
    scannedFiles,
    locations,
    byFile,
    byMethod,
    files: fileResults,
    areaCounts
  };
}

/**
 * JSON 형식으로 결과 출력
 */
function printResultsJSON(result: CountResult, projectRoot: string): void {
  const output = {
    total: result.total,
    coreTotal: result.coreTotal,
    scannedFiles: result.scannedFiles,
    files: result.files.map(f => ({
      file: relative(projectRoot, f.file),
      count: f.count,
      priority: f.priority,
      isCore: f.isCore,
      methods: f.methods
    })),
    byMethod: Object.fromEntries(result.byMethod),
    timestamp: new Date().toISOString()
  };

  console.log(JSON.stringify(output, null, 2));
}

/**
 * CSV 형식으로 결과 출력
 */
function printResultsCSV(result: CountResult, projectRoot: string): void {
  // CSV 헤더
  console.log('file,count,priority,isCore,methods');

  // 파일별 데이터
  for (const file of result.files) {
    const relativePath = relative(projectRoot, file.file);
    const methodsStr = Object.entries(file.methods)
      .map(([method, count]) => `${method}:${count}`)
      .join(';');
    console.log(`${relativePath},${file.count},${file.priority},${file.isCore},"${methodsStr}"`);
  }
}

/**
 * 텍스트 형식으로 결과 출력
 */
function printResultsText(
  result: CountResult,
  target: number,
  coreTarget: number,
  projectRoot: string,
  coreOnly: boolean
): void {
  console.log('\n📊 console.* 호출 개수 측정 결과\n');
  console.log(`검사한 파일: ${result.scannedFiles}개\n`);

  if (coreOnly) {
    console.log(`핵심 모듈 console.* 개수: ${result.coreTotal}개`);
    console.log(`목표 개수: ${coreTarget}개 이하`);

    if (result.coreTotal > coreTarget) {
      console.log(`⚠️  목표 대비: ${result.coreTotal - coreTarget}개 초과\n`);
    } else {
      console.log(`✅ 목표 달성\n`);
    }
  } else {
    console.log(`전체 console.* 개수: ${result.total}개`);
    console.log(`핵심 모듈 console.* 개수: ${result.coreTotal}개`);
    console.log(`목표 개수: 전체 ${target}개 이하, 핵심 모듈 ${coreTarget}개 이하\n`);

    if (result.coreTotal > coreTarget) {
      console.log(`⚠️  핵심 모듈 목표 대비: ${result.coreTotal - coreTarget}개 초과`);
    }
    if (result.total > target) {
      console.log(`⚠️  전체 목표 대비: ${result.total - target}개 초과`);
    }
    console.log('');
  }

  // 메서드별 통계
  if (result.byMethod.size > 0) {
    console.log('📈 메서드별 통계:');
    const sortedMethods = Array.from(result.byMethod.entries())
      .sort((a, b) => b[1] - a[1]);

    for (const [method, count] of sortedMethods) {
      console.log(`   console.${method}: ${count}개`);
    }
    console.log('');
  }

  // 파일별 통계 (상위 10개)
  if (result.byFile.size > 0) {
    console.log('📁 파일별 console.* 개수 (상위 10개):');
    const sortedFiles = Array.from(result.byFile.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10);

    for (const [file, count] of sortedFiles) {
      const relativePath = relative(projectRoot, file);
      const isCore = isCoreModule(toRepoPath(file));
      const marker = isCore ? '🔴' : '  ';
      console.log(`   ${marker} ${relativePath}: ${count}개`);
    }
    console.log('');
  }

  // 핵심 모듈 파일 목록
  if (!coreOnly && result.coreTotal > 0) {
    const coreFiles = Array.from(result.byFile.entries())
      .filter(([file]) => isCoreModule(toRepoPath(file)))
      .sort((a, b) => b[1] - a[1]);

    if (coreFiles.length > 0) {
      console.log('🔴 핵심 모듈 파일 목록:');
      for (const [file, count] of coreFiles) {
        const relativePath = relative(projectRoot, file);
        console.log(`   ${relativePath}: ${count}개`);
      }
      console.log('');
    }
  }
}

/**
 * 결과 출력 (형식에 따라 분기)
 */
function printResults(
  result: CountResult,
  target: number,
  coreTarget: number,
  projectRoot: string,
  coreOnly: boolean,
  format: 'json' | 'csv' | 'text' = 'text'
): void {
  if (format === 'json') {
    printResultsJSON(result, projectRoot);
  } else if (format === 'csv') {
    printResultsCSV(result, projectRoot);
  } else {
    printResultsText(result, target, coreTarget, projectRoot, coreOnly);
  }
}

/**
 * 메인 함수
 */
async function main(): Promise<void> {
  const options = parseArgs();
  const projectRoot = process.cwd();
  const exclude = options.exclude || ['**/node_modules/**', '**/dist/**', '**/*.d.ts'];
  // --target 은 --core-only 면 핵심 모듈 한도, 아니면 전체 한도
  const coreTarget = options.coreOnly ? options.target ?? CORE_TARGET : CORE_TARGET;
  const target = options.target ?? TOTAL_TARGET;

  try {
    // 파일 검색
    console.log(`🔍 파일 검색 중... (${options.directory ? `디렉토리: ${options.directory}` : '기본: packages/*/src'}${options.coreOnly ? ', 핵심 모듈만' : ''})`);
    const files = collectFiles(options.directory, exclude);

    console.log(`   발견된 파일: ${files.length}개\n`);

    // console.* 개수 측정
    console.log('🔎 console.* 검색 중...');
    const result = countConsoleLogs(files, options.coreOnly || false);

    // 실제로 읽은 파일 수가 0이면 종료
    if (result.scannedFiles === 0) {
      console.log('⚠️  검사한 파일이 없습니다 (필터를 통과한 파일 0개).');
      process.exit(options.ci && !options.allowSoftFail ? 1 : 0);
    }

    // 전체 검사에서만 본다. --directory 로 좁히면 없는 영역이 있는 것이 정상이다
    if (options.coreOnly && !options.directory) {
      const emptyAreas = CORE_AREAS.filter(area => !result.areaCounts.has(area));

      if (emptyAreas.length > 0) {
        console.log(`⚠️  다음 핵심 영역에 검사한 파일이 없습니다: ${emptyAreas.join(', ')}`);
        if (options.ci && !options.allowSoftFail) {
          process.exit(1);
        }
      }
    }

    // 결과 출력
    const format = options.format || 'text';
    printResults(result, target, coreTarget, projectRoot, options.coreOnly || false, format);

    // CI 모드: exit code 처리
    if (options.ci) {
      const failed = options.coreOnly
        ? result.coreTotal > coreTarget
        : result.coreTotal > coreTarget || result.total > target;

      if (failed) {
        if (options.coreOnly) {
          console.log(`❌ CI 실패: 핵심 모듈 console.*가 ${result.coreTotal}개로 목표(${coreTarget}개)를 초과했습니다.`);
        } else {
          console.log(`❌ CI 실패: 전체 ${result.total}개, 핵심 모듈 ${result.coreTotal}개로 목표를 초과했습니다.`);
        }
        process.exit(options.allowSoftFail ? 0 : 1);
      } else {
        console.log(`✅ CI 통과: 목표를 달성했습니다.`);
        process.exit(0);
      }
    } else {
      // 일반 모드: 정보만 출력
      if (result.coreTotal > coreTarget || result.total > target) {
        console.log('💡 팁: --ci 옵션을 사용하면 CI/CD 파이프라인에 통합할 수 있습니다.');
      }
    }
  } catch (error) {
    console.error('❌ 오류 발생:', error instanceof Error ? error.message : String(error));
    if (error instanceof Error && error.stack) {
      console.error(error.stack);
    }
    process.exit(1);
  }
}

// 스크립트 직접 실행 시
if (isMain(import.meta.url)) {
  main().catch(error => {
    console.error('❌ 치명적 오류:', error);
    process.exit(1);
  });
}
