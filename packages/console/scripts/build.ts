// Builds `teamcli-console` prebuilt browser assets (`dist/client/`), server entry (`dist/server.js`),
// standalone CLI bin (`dist/bin.js`), and build manifest (`dist/manifest.json`) with zero cwd assumptions.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { ConsoleBuildManifest } from '../src/runtime.ts';

export interface BuildConsoleOptions {
  /** Package directory containing package.json (defaults to packages/console). */
  packageDir?: string;
  /** Source directory containing client/app.ts, client/index.html, server/index.ts (defaults to <packageDir>/src). */
  sourceDir?: string;
  /** Output directory (defaults to <packageDir>/dist). */
  outDir?: string;
}

function compareCodepoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function collectFiles(rootDir: string, current = rootDir): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(rootDir, full));
    } else if (entry.isFile()) {
      files.push(relative(rootDir, full).replaceAll('\\', '/'));
    }
  }
  return files.sort(compareCodepoint);
}

export async function buildConsolePackage(options: BuildConsoleOptions = {}): Promise<ConsoleBuildManifest> {
  const defaultPackageDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const packageDir = resolve(options.packageDir ?? defaultPackageDir);
  const sourceDir = resolve(options.sourceDir ?? join(packageDir, 'src'));
  const outDir = resolve(options.outDir ?? join(packageDir, 'dist'));
  const clientOutDir = join(outDir, 'client');

  const pkgPath = join(packageDir, 'package.json');
  if (!existsSync(pkgPath)) throw new Error(`missing package manifest: ${pkgPath}`);
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string; version?: string };
  if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string') {
    throw new Error(`${pkgPath} must define string name and version`);
  }

  const clientEntry = join(sourceDir, 'client', 'app.ts');
  const htmlEntry = join(sourceDir, 'client', 'index.html');
  const serverEntry = join(sourceDir, 'server', 'index.ts');
  const binEntry = existsSync(join(sourceDir, 'bin.ts'))
    ? join(sourceDir, 'bin.ts')
    : join(defaultPackageDir, 'src', 'bin.ts');

  const missing: string[] = [];
  if (!existsSync(clientEntry)) missing.push(relative(packageDir, clientEntry));
  if (!existsSync(htmlEntry)) missing.push(relative(packageDir, htmlEntry));
  if (!existsSync(serverEntry)) missing.push(relative(packageDir, serverEntry));
  if (!existsSync(binEntry)) missing.push(relative(packageDir, binEntry));
  if (missing.length > 0) {
    throw new Error(
      `cannot build ${pkg.name}: missing source file(s): ${missing.join(', ')}. `
      + 'Import or provide the console client/server sources before running build.',
    );
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(clientOutDir, { recursive: true });

  // 1. Prebuild browser bundle (bundles build-only UI devDependencies into dist/client/).
  const clientBuild = await Bun.build({
    entrypoints: [clientEntry],
    root: sourceDir,
    outdir: clientOutDir,
    target: 'browser',
    minify: true,
    naming: {
      entry: 'app.[ext]',
      chunk: 'chunk-[hash].[ext]',
      asset: 'asset-[hash].[ext]',
    },
  });
  if (!clientBuild.success) {
    const detail = clientBuild.logs.map((log) => String(log)).join('\n');
    throw new Error(`console browser build failed:\n${detail}`);
  }
  copyFileSync(htmlEntry, join(clientOutDir, 'index.html'));

  // 2. Prebuild Bun server entry (zero runtime npm dependencies).
  const serverBuild = await Bun.build({
    entrypoints: [serverEntry],
    root: sourceDir,
    outdir: outDir,
    target: 'bun',
    format: 'esm',
    naming: {
      entry: 'server.js',
      chunk: 'server-chunk-[hash].[ext]',
    },
  });
  if (!serverBuild.success) {
    const detail = serverBuild.logs.map((log) => String(log)).join('\n');
    throw new Error(`console server build failed:\n${detail}`);
  }

  // 3. Prebuild standalone executable bin (`teamcli-console` -> dist/bin.js).
  const binBuild = await Bun.build({
    entrypoints: [binEntry],
    root: sourceDir,
    outdir: outDir,
    target: 'bun',
    format: 'esm',
    naming: {
      entry: 'bin.js',
      chunk: 'bin-chunk-[hash].[ext]',
    },
  });
  if (!binBuild.success) {
    const detail = binBuild.logs.map((log) => String(log)).join('\n');
    throw new Error(`console bin build failed:\n${detail}`);
  }

  const binPath = join(outDir, 'bin.js');
  const rawBin = readFileSync(binPath, 'utf8');
  if (!rawBin.startsWith('#!/usr/bin/env bun\n')) {
    writeFileSync(binPath, `#!/usr/bin/env bun\n${rawBin.replace(/^#!.*\n/, '')}`);
  }
  chmodSync(binPath, 0o755);

  const assets = collectFiles(clientOutDir);
  if (!assets.includes('index.html') || !assets.includes('app.js')) {
    throw new Error(`console build produced incomplete client assets: ${assets.join(', ')}`);
  }

  const manifest: ConsoleBuildManifest = {
    name: pkg.name,
    version: pkg.version,
    server: 'dist/server.js',
    bin: 'dist/bin.js',
    clientDir: 'dist/client',
    assets,
  };
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (import.meta.main) {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: false,
    options: {
      'package-dir': { type: 'string' },
      source: { type: 'string' },
      outdir: { type: 'string' },
    },
  });
  try {
    const manifest = await buildConsolePackage({
      ...(parsed.values['package-dir'] === undefined ? {} : { packageDir: parsed.values['package-dir'] }),
      ...(parsed.values.source === undefined ? {} : { sourceDir: parsed.values.source }),
      ...(parsed.values.outdir === undefined ? {} : { outDir: parsed.values.outdir }),
    });
    console.log(`Built ${manifest.name}@${manifest.version} (${manifest.assets.length} client assets)`);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
