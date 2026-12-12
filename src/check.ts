#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compareTypeScriptProject, type ProjectChange } from './mvcc/contract-checker.js';
import { regularFile } from './mvcc/worktree-isolation.js';
import { sha256 } from './store/ledger.js';

const usage = `safe-swarm check <主工作区> <工作树> [更多工作树...]

只读比较同一 Git 仓库中的工作树。检查范围包括共同祖先之后的提交、暂存和未暂存的修改，以及未被忽略的新文件。
输出 JSON。退出码 0 表示已执行的检查通过，1 表示发现冲突，2 表示检查未完成。
类型检查需要安装 TypeScript 并在主工作区根目录提供 tsconfig.json。报告的 typescript 字段显示实际检查状态。`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function inspect(root: string) {
  const dir = realpathSync.native(root);
  if (git(dir, 'rev-parse', '--show-prefix').trimEnd()) {
    throw new Error(`请指定工作树根目录 ${git(dir, 'rev-parse', '--show-toplevel').trimEnd()}`);
  }
  const common = realpathSync.native(resolve(dir, git(dir, 'rev-parse', '--git-common-dir').trimEnd()));
  const head = git(dir, 'rev-parse', '--verify', 'HEAD').trim();
  return { dir, common, head };
}

function check(roots: string[]) {
  const trees = roots.map(inspect);
  const main = trees[0];
  if (new Set(trees.map(t => t.dir)).size !== trees.length) throw new Error('工作树路径重复');
  if (trees.some(t => t.common !== main.common)) throw new Error('工作树必须来自同一个 Git 仓库');
  const base = git(main.dir, 'merge-base', '--octopus', ...trees.map(t => t.head)).trim();
  const edits = new Map<string, Map<string, string[]>>();
  const proposals: ProjectChange[] = [];
  const workspaces = trees.map(({ dir, head }, index) => {
    const names = new Set([
      ...git(dir, 'diff', '--no-ext-diff', '--name-only', '--no-renames', '-z', base, '--').split('\0'),
      ...git(dir, 'ls-files', '--others', '--exclude-standard', '-z').split('\0'),
    ]);
    const paths = [...names].filter(path => path && !path.startsWith('.dsh-swarm/')).sort();
    for (const path of paths) {
      const file = regularFile(dir, path);
      const hash = file ? sha256(readFileSync(join(dir, path))) : 'deleted';
      const variants = edits.get(path) ?? new Map<string, string[]>();
      if (index && !variants.size) {
        const operation = !file ? 'delete' : regularFile(main.dir, path) ? 'modify' : 'create';
        proposals.push({ path, worktree: dir, operation });
      }
      const owners = variants.get(hash) ?? [];
      owners.push(roots[index]);
      variants.set(hash, owners);
      edits.set(path, variants);
    }
    return { root: roots[index], head, paths };
  });
  const collisions = [...edits].filter(([, variants]) => variants.size > 1).map(([path, variants]) => ({
    kind: 'write_write_conflict', path, worktrees: [...variants.values()].flat(),
  }));
  const checks = collisions.length
    ? { typescript: 'blocked-by-conflicts', conflicts: collisions }
    : compareTypeScriptProject(main.dir, proposals);
  const incomplete = checks.typescript === 'invalid-tsconfig' || checks.typescript === 'compiler-unavailable';
  return {
    ok: !incomplete && !checks.conflicts.length,
    base, workspaces, ...checks,
  };
}

const [command, ...roots] = process.argv.slice(2);
if (command === '--help' || (command === 'check' && roots[0] === '--help')) {
  console.log(usage);
} else if (command !== 'check' || roots.length < 2) {
  console.error(usage);
  process.exitCode = 2;
} else {
  try {
    const result = check(roots);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : result.conflicts.length ? 1 : 2;
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    process.exitCode = 2;
  }
}
