#!/usr/bin/env node
/* eslint-disable no-console, security/detect-non-literal-fs-filename -- CLI scans repository paths and reports findings. */
/** Verify npm script references in both directions.
 *
 * Forward: every `npm run <name>` in markdown must exist in the root or a workspace.
 * Reverse: every root script must be referenced by docs, workflows, or another script,
 * unless it is an explicit npm lifecycle hook or developer convenience command.
 * Targets: what a root script calls (`npm run x [-w pkg]`, repository paths) must exist.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/cli-runtime.js';
import { listRepoFiles } from './lib/repo-files.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * #1237 / #1244 / #1879 removed npm scripts — pin file+script only (no blanket specs/ or AGENTS.md).
 * New active docs citing these scripts must still fail.
 */
export const HISTORICAL_NPM_SCRIPT_CITATIONS = [
  {
    file: 'specs/060-chore-tech-debt-2026-08/plan.md',
    script: 'migrate:embedding',
    reason: '#1879 removed; frozen spec (#750)',
  },
  {
    file: 'specs/060-chore-tech-debt-2026-08/tasks.md',
    script: 'migrate:embedding',
    reason: '#1879 removed; frozen spec (#750)',
  },
  {
    file: 'AGENTS.md',
    script: 'memory:repair-triple-sentences',
    reason: '#1237 removed; user-owned gotcha text preserved',
  },
  {
    file: 'AGENTS.md',
    script: 'memory:kg-triple-predicate-quality',
    reason: '#1237 removed; user-owned gotcha text preserved',
  },
  {
    file: 'CHANGELOG.md',
    script: 'memory:kg-triple-predicate-quality',
    reason: '#1237 historical release note (#813)',
  },
  {
    file: 'specs/664-813-predicate-normalization/plan.md',
    script: 'memory:kg-triple-predicate-quality',
    reason: '#1237 frozen spec (#813)',
  },
  {
    file: 'specs/664-813-predicate-normalization/tasks.md',
    script: 'memory:kg-triple-predicate-quality',
    reason: '#1237 frozen spec (#813)',
  },
  {
    file: 'specs/665-811-misc-repair-export-recall/checklist-review.md',
    script: 'memory:repair-triple-sentences',
    reason: '#1237 frozen spec (#811)',
  },
  {
    file: 'specs/665-811-misc-repair-export-recall/quickstart.md',
    script: 'memory:repair-triple-sentences',
    reason: '#1237 frozen spec (#811)',
  },
  {
    file: 'specs/665-811-misc-repair-export-recall/spec.md',
    script: 'memory:repair-triple-sentences',
    reason: '#1237 frozen spec (#811)',
  },
  {
    file: 'specs/681-1137-duplicate-semantic-content/plan.md',
    script: 'memory:repair-duplicate-semantic',
    reason: '#1237 frozen spec (#1137)',
  },
  {
    file: 'specs/681-1137-duplicate-semantic-content/spec.md',
    script: 'memory:repair-duplicate-semantic',
    reason: '#1237 frozen spec (#1137)',
  },
  {
    file: 'CHANGELOG.md',
    script: 'test:vector-search-quality:ci',
    reason: '#1244 historical release note (#665)',
  },
  {
    file: 'specs/047-ci-search-quality-gate/plan.md',
    script: 'test:vector-search-quality:ci',
    reason: '#1244 frozen spec (#665)',
  },
  {
    file: 'specs/047-ci-search-quality-gate/spec.md',
    script: 'test:vector-search-quality:ci',
    reason: '#1244 frozen spec (#665)',
  },
  {
    file: 'tests/fixtures/search-quality/benchmark-v3/review-checklist.md',
    script: 'test:vector-search-quality',
    reason: '#1244 frozen benchmark fixture text',
  },
];

export function isHistoricalNpmScriptCitation(file, script) {
  return HISTORICAL_NPM_SCRIPT_CITATIONS.some(
    (entry) => entry.file === file && entry.script === script,
  );
}

const KEEP_SCRIPT_NAMES = new Set([
  // npm lifecycle hooks
  'prepare',
  'postinstall',
  'prepack',
  'postpack',
  'prepublishOnly',
  // intentionally direct developer conveniences
  'test:watch',
  'test:log-issue-monitor',
  'docker:down',
  'docker:logs',
  // packaging recovery entry points are intentionally invoked by humans
  'pack:tarball',
  'restore-workspace',
]);

function* workspaceDirs(rootPkg) {
  const workspaces = rootPkg.workspaces;
  if (!Array.isArray(workspaces)) return;
  for (const workspace of workspaces) {
    if (workspace.endsWith('/*')) {
      const relDir = workspace.slice(0, -2);
      const abs = path.join(ROOT, relDir);
      if (!fs.existsSync(abs)) continue;
      for (const sub of fs.readdirSync(abs, { withFileTypes: true })) {
        if (sub.isDirectory()) yield path.join(relDir, sub.name);
      }
    } else {
      yield workspace;
    }
  }
}

function loadPackages() {
  const rootPath = path.join(ROOT, 'package.json');
  const rootPkg = JSON.parse(fs.readFileSync(rootPath, 'utf8'));
  const packages = [{ path: rootPath, pkg: rootPkg }];
  for (const dir of workspaceDirs(rootPkg)) {
    const packagePath = path.join(ROOT, dir, 'package.json');
    if (fs.existsSync(packagePath)) {
      packages.push({ path: packagePath, pkg: JSON.parse(fs.readFileSync(packagePath, 'utf8')) });
    }
  }
  return packages;
}

export function collectNpmRunScriptNames(text) {
  const names = new Set();
  for (const match of text.matchAll(/\bnpm\s+run\s+([a-z0-9][a-z0-9:-]*)\b/gi)) {
    names.add(match[1]);
  }
  return names;
}

export function collectMarkdownScriptNames(text) {
  const names = new Set();
  for (const line of text.split('\n')) {
    const match = line.match(/^\s*npm\s+run\s+([a-z0-9][a-z0-9:-]*)\b/i);
    if (match) names.add(match[1]);
  }
  for (const match of text.matchAll(/`npm\s+run\s+([^`\s]+)(?:\s+[^`]*)?`/gi)) {
    const name = match[1];
    if (/^[a-z0-9][a-z0-9:-]*$/i.test(name)) names.add(name);
  }
  for (const match of text.matchAll(/`((?:quality:benchmark|migrate:embedding):[a-z0-9][a-z0-9:-]*)`/gi)) {
    names.add(match[1]);
  }
  return names;
}

function stripSourceComments(text) {
  let result = '';
  let quote = null;
  let lineComment = false;
  let blockComment = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (lineComment) {
      if (char === '\n') {
        lineComment = false;
        result += char;
      }
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false;
        index += 1;
      } else if (char === '\n') {
        result += char;
      }
      continue;
    }
    if (quote) {
      result += char;
      if (char === '\\' && next) {
        result += next;
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      result += char;
    } else if (char === '/' && next === '/') {
      lineComment = true;
      index += 1;
    } else if (char === '/' && next === '*') {
      blockComment = true;
      index += 1;
    } else if (char === '#' && (index === 0 || text[index - 1] === '\n')) {
      lineComment = true;
    } else {
      result += char;
    }
  }
  return result;
}

export function collectReferenceScriptNames(relPath, text) {
  if (
    relPath === 'scripts/verify-doc-npm-scripts.mjs' ||
    /(?:^|\/)(?:__tests__|__fixtures__|fixtures)(?:\/|$)/.test(relPath) ||
    /\.(?:spec|test)\.[^.]+$/.test(relPath)
  ) {
    return new Set();
  }
  if (relPath.endsWith('.md')) return collectMarkdownScriptNames(text);
  return collectNpmRunScriptNames(stripSourceComments(text));
}

export function findOrphanScriptNames(rootScriptNames, referencedNames) {
  return [...rootScriptNames]
    .filter((name) => !KEEP_SCRIPT_NAMES.has(name) && !referencedNames.has(name))
    .sort();
}

export function isReferenceSource(relPath) {
  return (
    relPath.startsWith('.github/workflows/') ||
    relPath.startsWith('docs/') ||
    relPath.startsWith('scripts/') ||
    (!relPath.includes('/') && relPath.endsWith('.md'))
  );
}

export function collectPackageScriptReferences(scripts) {
  const references = new Set();
  for (const [callerName, command] of Object.entries(scripts ?? {})) {
    for (const name of collectNpmRunScriptNames(String(command))) {
      if (name !== callerName) references.add(name);
    }
  }
  return references;
}

/**
 * Root script calls that point at nothing. `packages` is [{ dir, pkg }] for the workspaces.
 * `dist/` output is checked through its `src/` file so the check runs without a build.
 * Not parsed: `npm test`/`npm start`, `npm -w x run y`, `--workspaces`, paths after `cd`.
 */
export function findMissingScriptTargets(rootScripts, packages, exists) {
  const missing = [];
  for (const [script, command] of Object.entries(rootScripts)) {
    for (const segment of command.split(/[&|;()]+/)) {
      const tokens = segment.trim().split(/\s+/).map((token) => token.replace(/^["']|["']$/g, ''));
      const npm = tokens.indexOf('npm'); // env assignments or cross-env may come first
      if (npm >= 0 && tokens[npm + 1] === 'run') {
        const rest = tokens.slice(npm);
        const own = rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest;
        const name = own.slice(2).find((token, i) => !token.startsWith('-') && !/^(-w|--workspace)$/.test(own[i + 1]));
        const workspaces = own.flatMap((token, i) => {
          if (/^(-w|--workspace)$/.test(token)) return [own[i + 1]];
          const inline = token.match(/^(?:-w|--workspace)=(.+)$/);
          return inline ? [inline[1]] : [];
        });
        if (workspaces.length === 0 && !rootScripts[name]) missing.push({ script, target: `npm run ${name}` });
        for (const workspace of workspaces) {
          const asDir = workspace?.replace(/^\.\/|\/$/g, '');
          const found = packages.find(({ dir, pkg }) => pkg.name === workspace || dir === asDir);
          if (!found?.pkg.scripts?.[name]) missing.push({ script, target: `npm run ${name} -w ${workspace}` });
        }
        continue;
      }
      for (const token of tokens) {
        if (!/^(?:\.\/)?(?:scripts|tests|apps|packages|docker|static)\/[\w./-]*$/.test(token)) continue;
        const source = token.replace(/^(\.\/)?((?:packages|apps)\/[^/]+)\/dist\/(.+)\.js$/, '$2/src/$3.ts');
        if (!exists(source)) missing.push({ script, target: token });
      }
    }
  }
  return missing;
}

function collectReferences(packages, files) {
  const references = new Set();
  for (const { pkg } of packages) {
    for (const name of collectPackageScriptReferences(pkg.scripts)) references.add(name);
  }
  for (const file of files) {
    if (!isReferenceSource(file.relPath)) continue;
    if (!/\.(?:md|ya?ml|ts|js|mjs|sh)$/.test(file.relPath)) continue;
    const text = fs.readFileSync(file.full, 'utf8');
    for (const name of collectReferenceScriptNames(file.relPath, text)) references.add(name);
  }
  return references;
}

export function verifyNpmScriptReferences() {
  const packages = loadPackages();
  const files = listRepoFiles(ROOT);
  const markdownFiles = files.filter((file) => file.relPath.endsWith('.md'));
  const knownNames = new Set(
    packages.flatMap(({ pkg }) => Object.keys(pkg.scripts ?? {})),
  );
  const forwardProblems = [];

  for (const file of markdownFiles) {
    const text = fs.readFileSync(file.full, 'utf8');
    for (const name of collectMarkdownScriptNames(text)) {
      if (knownNames.has(name)) continue;
      if (isHistoricalNpmScriptCitation(file.relPath, name)) continue;
      forwardProblems.push({ file: file.relPath, script: name });
    }
  }

  const rootScriptNames = new Set(Object.keys(packages[0].pkg.scripts ?? {}));
  const referencedNames = collectReferences(packages, files);
  const orphanScripts = findOrphanScriptNames(rootScriptNames, referencedNames);

  const missingTargets = findMissingScriptTargets(
    packages[0].pkg.scripts ?? {},
    packages.slice(1).map((entry) => ({
      dir: path.relative(ROOT, path.dirname(entry.path)),
      pkg: entry.pkg,
    })),
    (relPath) => fs.existsSync(path.join(ROOT, relPath)),
  );

  return {
    knownCount: knownNames.size,
    markdownCount: markdownFiles.length,
    forwardProblems,
    orphanScripts,
    missingTargets,
  };
}

function main() {
  const result = verifyNpmScriptReferences();
  console.log(
    `Known npm scripts (union): ${result.knownCount}; scanned ${result.markdownCount} markdown files.`,
  );

  if (result.forwardProblems.length > 0) {
    console.error(`\nUnknown npm scripts cited in markdown (${result.forwardProblems.length}):\n`);
    for (const problem of result.forwardProblems) {
      console.error(`  ${problem.file}: npm run ${problem.script}`);
    }
  }

  if (result.orphanScripts.length > 0) {
    console.error(`\nUnreferenced root npm scripts (${result.orphanScripts.length}):\n`);
    for (const script of result.orphanScripts) console.error(`  ${script}`);
  }

  if (result.missingTargets.length > 0) {
    console.error(`\nRoot npm scripts with missing targets (${result.missingTargets.length}):\n`);
    for (const problem of result.missingTargets) {
      console.error(`  ${problem.script}: ${problem.target}`);
    }
  }

  const problemCount =
    result.forwardProblems.length + result.orphanScripts.length + result.missingTargets.length;
  if (problemCount === 0) {
    console.log('All npm script references and targets are valid.');
    return 0;
  }

  console.error('\nFix the reference, remove the orphan script, or document an intentional keep-list entry.');
  return 1;
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}
