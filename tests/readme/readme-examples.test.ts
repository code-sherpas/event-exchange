import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/*
 * The README's TypeScript blocks are the files of two applications. Each block's first line
 * names its file and, when it belongs to only one of them, the application:
 *
 *   // src/event-exchange/exchange.ts, in identity-web-service
 *
 * This test places every block where it says, next to the modules the examples import and do
 * not show (`application/`), and compiles each application against the packages' sources,
 * so the README cannot drift from the code.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
const here = dirname(fileURLToPath(import.meta.url));
/** Where the applications are placed. It does not exist on disk: the compiler reads it from memory. */
const virtualRoot = join(root, '.readme-examples');

interface Block {
  readonly line: number;
  readonly path: string;
  readonly application: string | undefined;
  readonly code: string;
}

const FILE_LINE = /^\/\/ (\S+\.ts)(?:,.*?\bin ([a-z0-9-]+))?/;

function blocksOf(markdown: string): readonly Block[] {
  const blocks: Block[] = [];
  for (const match of markdown.matchAll(/^```ts\n([\s\S]*?)^```/gm)) {
    const code = match[1] ?? '';
    const named = FILE_LINE.exec(code.split('\n')[0] ?? '');
    const line = markdown.slice(0, match.index).split('\n').length;
    // A block that names no file is still compiled, under its line, so it cannot slip through.
    blocks.push({ line, path: named?.[1] ?? '', application: named?.[2], code });
  }
  return blocks;
}

function filesUnder(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

/** Every block in its application, and the application's own modules next to them. */
function applicationFiles(blocks: readonly Block[]): Map<string, string> {
  const named = [...new Set(blocks.flatMap((block) => block.application ?? []))];
  const applications = named.length === 0 ? ['readme'] : named;
  const files = new Map<string, string>();
  const ownModules = join(here, 'application');
  for (const application of applications) {
    for (const file of filesUnder(ownModules))
      files.set(
        join(virtualRoot, application, relative(ownModules, file)),
        readFileSync(file, 'utf8'),
      );
    for (const block of blocks)
      if (block.application === undefined || block.application === application)
        files.set(
          join(virtualRoot, application, block.path || `README.md-line-${block.line}.ts`),
          block.code,
        );
  }
  return files;
}

function compile(files: Map<string, string>): readonly string[] {
  const source = (name: string) => join(root, 'packages', name, 'src', 'index.ts');
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    lib: ['lib.es2023.d.ts'],
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noUncheckedIndexedAccess: true,
    noEmit: true,
    skipLibCheck: true,
    types: ['node'],
    paths: {
      '@code-sherpas/event-exchange': [source('event-exchange')],
      '@code-sherpas/event-exchange-postgres': [source('event-exchange-postgres')],
      '@code-sherpas/event-exchange-oauth2': [source('event-exchange-oauth2')],
      '@code-sherpas/event-exchange-heartbeat': [source('event-exchange-heartbeat')],
    },
  };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, directoryExists, getSourceFile } = host;
  host.fileExists = (name) => files.has(name) || fileExists(name);
  host.readFile = (name) => files.get(name) ?? readFile(name);
  host.directoryExists = (name) =>
    [...files.keys()].some((file) => file.startsWith(`${name}/`)) ||
    (directoryExists?.(name) ?? false);
  host.getSourceFile = (name, language, ...rest) => {
    const text = files.get(name);
    return text === undefined
      ? getSourceFile(name, language, ...rest)
      : ts.createSourceFile(name, text, language);
  };
  const program = ts.createProgram({
    rootNames: [...files.keys(), join(here, 'third-party.d.ts')],
    options,
    host,
  });
  return ts.getPreEmitDiagnostics(program).map((diagnostic) => {
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
    if (diagnostic.file === undefined || diagnostic.start === undefined) return message;
    const { line } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
    return `${relative(virtualRoot, diagnostic.file.fileName)}:${line + 1}: ${message}`;
  });
}

describe('the README', () => {
  const blocks = blocksOf(readFileSync(join(root, 'README.md'), 'utf8'));

  it('names, in the first line of every TypeScript block, the file it is', () => {
    expect(blocks.length).toBeGreaterThan(0);
    expect(
      blocks.filter((block) => block.path === '').map((block) => `README.md:${block.line}`),
    ).toEqual([]);
  });

  it('writes every TypeScript block as ```ts, which is what this test compiles', () => {
    const markdown = readFileSync(join(root, 'README.md'), 'utf8');
    const otherFences = [...markdown.matchAll(/^```(typescript|tsx?|mts|cts|js|jsx|mjs)\b.*$/gm)]
      .filter((fence) => fence[0] !== '```ts')
      .map((fence) => fence[0]);
    expect(otherFences).toEqual([]);
  });

  it('gives each file one block, so none is silently left out', () => {
    const places = blocks.map((block) => `${block.application ?? '*'}:${block.path}`);
    const repeated = places.filter((place, index) => places.indexOf(place) !== index);
    // A block for every application clashes with one for a single application too.
    const shared = blocks.filter((block) => block.application === undefined).map((b) => b.path);
    const clashing = blocks.filter(
      (block) => block.application !== undefined && shared.includes(block.path),
    );
    expect([...repeated, ...clashing.map((block) => block.path)]).toEqual([]);
  });

  it('shows a publisher and a subscriber', () => {
    expect(new Set(blocks.flatMap((block) => block.application ?? []))).toEqual(
      new Set(['identity-web-service', 'alexandria-web-application']),
    );
  });

  it('has examples that compile against the packages', { timeout: 60_000 }, () => {
    expect(compile(applicationFiles(blocks))).toEqual([]);
  });
});
