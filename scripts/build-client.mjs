import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tscBin = resolve(rootDir, 'node_modules/typescript/bin/tsc');
const tmpOut = resolve(rootDir, 'lib/.client-tmp');
const clientEntry = resolve(rootDir, 'client/index.ts');
const clientOut = resolve(rootDir, 'client/client.js');

if (!existsSync(clientEntry)) {
  throw new Error(`Client entry not found: ${clientEntry}`);
}

rmSync(tmpOut, { recursive: true, force: true });

execFileSync(
  process.execPath,
  [
    tscBin,
    '--module',
    'CommonJS',
    '--target',
    'ES2023',
    '--lib',
    'ES2023,DOM',
    '--strict',
    '--skipLibCheck',
    '--outDir',
    tmpOut,
    clientEntry,
  ],
  { cwd: rootDir, stdio: 'inherit' }
);

const compiledPath = resolve(tmpOut, 'index.js');
const compiled = readFileSync(compiledPath, 'utf8');

const wrapped = [
  'window.__ModuleLoader__.load({ id: "dsh-safe-swarm", factory: (require) => {',
  '  var module = { exports: {} };',
  '  var exports = module.exports;',
  '  Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });',
  compiled,
  '  return module.exports;',
  '} });',
  '',
].join('\n');

writeFileSync(clientOut, wrapped, 'utf8');
rmSync(tmpOut, { recursive: true, force: true });
console.log(`[build-client] Wrote ${clientOut} (${wrapped.length} bytes)`);
