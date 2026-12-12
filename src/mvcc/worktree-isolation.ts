/**
 * Optional Git Worktree Physical Isolation + In-Process Serial Merge Queue.
 *
 * When `isolationMode === 'worktree'` and the workspace is inside a Git repository:
 * - Each worker attempt executes inside an isolated detached `git worktree` under `os.tmpdir()/dsh-safe-swarm-wt/...`
 * - Concurrent workers can build, test, and edit freely with zero filesystem races
 * - On completion, workers enter a per-repo Promise-chain **Serial Merge Queue**,
 *   where OCC + AST Contract Guard validation and workspace merge execute atomically one-by-one
 * - Worktrees are cleanly removed via `git worktree remove --force` on commit, abort, or dispose
 */

import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  renameSync,
  readFileSync,
  writeFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { normalizePath, sha256 } from '../store/ledger.js';
import type { WriteOperation } from '../types.js';

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 30_000;
const MAX_DIFF_BYTES = 256 * 1024;

export interface WorktreeAllocation {
  worktreeDir: string;
  baseRepoDir: string;
  workerId: string;
  attemptId: string;
  baseHead: string;
}

export interface WorktreeChangedFile {
  path: string;
  operation: WriteOperation;
  newContentHash?: string;
}

export interface WorktreeDiffResult {
  created: string[];
  modified: string[];
  deleted: string[];
  changedFiles: WorktreeChangedFile[];
  diff: string;
}

export interface WorktreeMergeResult {
  ok: boolean;
  mergedPaths: string[];
  deletedPaths: string[];
  skippedPaths: string[];
  queueWaitMs: number;
}

export interface WorktreeIsolationOptions {
  /** Base directory for detached worktrees (defaults to `os.tmpdir()/dsh-safe-swarm-wt`) */
  baseDir?: string;
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return (cleaned || 'wt').slice(0, 48);
}

function isInsideRoot(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = resolve(rootDir);
  const resolvedCandidate = resolve(candidatePath);
  if (resolvedCandidate === resolvedRoot) return false;
  const rel = relative(resolvedRoot, resolvedCandidate);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel) && rel !== '';
}

async function runGit(
  cwd: string,
  args: string[],
  maxBuffer = 4 * 1024 * 1024
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync('git', args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer,
    windowsHide: true,
    encoding: 'utf8',
  });
  return {
    stdout: typeof result.stdout === 'string' ? result.stdout : String(result.stdout ?? ''),
    stderr: typeof result.stderr === 'string' ? result.stderr : String(result.stderr ?? ''),
  };
}

function replaceFile(path: string, bytes: Buffer | undefined, mode: number | undefined) {
  if (!bytes) {
    unlinkSync(path);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.swarm-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, bytes, { flag: 'wx', mode });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

interface WorktreeSnapshot {
  repo: string;
  head: string;
  files: Map<string, string>;
}

export function regularFile(root: string, path: string) {
  const parts = path.split('/');
  if (!isInsideRoot(root, resolve(root, path)) || path.includes('\\') ||
      parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw new Error(`Invalid worktree path: ${path}`);
  }
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    const parent = lstatSync(current, { throwIfNoEntry: false });
    if (parent && !parent.isDirectory()) throw new Error(`Invalid worktree parent: ${path}`);
  }
  const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`Expected a regular file: ${path}`);
  return stat;
}

async function snapshot(
  root: string,
  previous: Iterable<string>,
  copyTo: string | undefined
): Promise<Map<string, string>> {
  const { stdout } = await runGit(root, [
    'ls-files', '--cached', '--others', '--exclude-standard', '-z',
  ], 32 * 1024 * 1024);
  const files = new Map<string, string>();
  const paths = new Set(previous);
  for (const path of stdout.split('\0')) paths.add(path);
  for (const path of paths) {
    if (!path || path.startsWith('.dsh-swarm/')) continue;
    const stat = regularFile(root, path);
    if (!stat) continue;
    const bytes = readFileSync(join(root, path));
    files.set(path, sha256(bytes));
    if (copyTo) {
      const target = join(copyTo, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes, { flag: 'wx', mode: stat.mode });
    }
  }
  return files;
}

export class WorktreeIsolationManager {
  private readonly baseDir: string;
  /** Per-repo Promise-chain mutex for serializing OCC validation + workspace merges */
  private readonly mergeQueues = new Map<string, Promise<void>>();
  /** Per-repo Promise-chain mutex for serializing git worktree metadata mutations */
  private readonly gitMetaQueues = new Map<string, Promise<void>>();
  private readonly activeWorktrees = new Map<string, WorktreeSnapshot>();

  constructor(options?: WorktreeIsolationOptions) {
    this.baseDir = resolve(options?.baseDir ?? join(tmpdir(), 'dsh-safe-swarm-wt'));
  }

  private async enqueueGitMeta<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
    const queueKey = resolve(cwd);
    const prev = this.gitMetaQueues.get(queueKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    const tail = prev.then(() => next);
    this.gitMetaQueues.set(queueKey, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.gitMetaQueues.get(queueKey) === tail) {
        this.gitMetaQueues.delete(queueKey);
      }
    }
  }

  /**
   * Check whether `cwd` is inside a Git repository with a valid work tree.
   */
  isGitRepo(cwd: string): boolean {
    if (!cwd || !existsSync(cwd)) return false;
    try {
      const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd,
        timeout: 5_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf8',
      });
      return out.trim() === 'true';
    } catch {
      return false;
    }
  }

  /**
   * Allocate an isolated detached Git worktree at `HEAD` under `os.tmpdir()/dsh-safe-swarm-wt/...`.
   */
  async allocateWorktree(
    cwd: string,
    workerId: string,
    attemptId: string
  ): Promise<WorktreeAllocation> {
    const resolvedRepo = resolve(cwd);
    if (!this.isGitRepo(resolvedRepo)) {
      throw new Error(`Not a Git repository: ${resolvedRepo}`);
    }

    const { stdout: prefix } = await runGit(resolvedRepo, ['rev-parse', '--show-prefix']);
    if (prefix.trim()) throw new Error('Worktree isolation requires the repository root');
    const { stdout: headOut } = await runGit(resolvedRepo, ['rev-parse', '--verify', 'HEAD']);
    const baseHead = headOut.trim();

    mkdirSync(this.baseDir, { recursive: true });
    const dirName = `${sanitizeSegment(workerId)}-${sanitizeSegment(attemptId)}-${randomUUID().slice(0, 6)}`;
    const worktreeDir = join(this.baseDir, dirName);

    await this.enqueueGitMeta(resolvedRepo, () =>
      runGit(resolvedRepo, ['worktree', 'add', '--no-checkout', '--detach', worktreeDir, baseHead])
    );
    try {
      await runGit(worktreeDir, ['read-tree', baseHead]);
      const files = await this.enqueueMerge(resolvedRepo, () => snapshot(resolvedRepo, [], worktreeDir));
      this.activeWorktrees.set(resolve(worktreeDir), { repo: resolvedRepo, head: baseHead, files });
    } catch (error) {
      await this.removeAllocatedWorktree(resolvedRepo, worktreeDir);
      throw error;
    }

    return {
      worktreeDir,
      baseRepoDir: resolvedRepo,
      workerId,
      attemptId,
      baseHead,
    };
  }

  /**
   * Inspect a worktree and return all created, modified, and deleted relative file paths + unified diff.
   */
  async collectDiffAndChangedFiles(worktreeDir: string): Promise<WorktreeDiffResult> {
    const base = this.activeWorktrees.get(resolve(worktreeDir));
    if (!base) throw new Error('Worktree is no longer active');
    const files = await snapshot(worktreeDir, base.files.keys(), undefined);
    const created: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    const changedFiles: WorktreeChangedFile[] = [];
    for (const [path, hash] of files) {
      if (base.files.get(path) === hash) continue;
      const operation = base.files.has(path) ? 'modify' : 'create';
      (operation === 'modify' ? modified : created).push(path);
      changedFiles.push({ path, operation });
    }
    for (const path of base.files.keys()) {
      if (files.has(path)) continue;
      deleted.push(path);
      changedFiles.push({ path, operation: 'delete' });
    }

    if (!changedFiles.length) return { created, modified, deleted, changedFiles, diff: '' };
    let diff = '';
    try {
      const { stdout: diffOut } = await runGit(worktreeDir, [
        '-c',
        'core.quotepath=false',
        'diff',
        base.head,
        '--',
        ...changedFiles.map(file => `:(literal)${file.path}`),
      ]);
      diff = diffOut.length > MAX_DIFF_BYTES ? diffOut.slice(0, MAX_DIFF_BYTES) : diffOut;
    } catch {
      diff = '';
    }

    return {
      created,
      modified,
      deleted,
      changedFiles,
      diff,
    };
  }

  /**
   * Serialize an async critical section (e.g., OCC validation + workspace merge) through the
   * per-repository in-process Merge Queue so concurrent workers never race on commit/merge.
   */
  async enqueueMerge<T>(cwd: string, fn: () => Promise<T> | T): Promise<T> {
    const queueKey = resolve(cwd);
    const prev = this.mergeQueues.get(queueKey) ?? Promise.resolve();

    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    const tail = prev.then(() => next);
    this.mergeQueues.set(queueKey, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.mergeQueues.get(queueKey) === tail) {
        this.mergeQueues.delete(queueKey);
      }
    }
  }

  /**
   * Merge changed files from `worktreeDir` into the main workspace `cwd`, serialized via
   * the per-repo Merge Queue so concurrent workers merge cleanly one-by-one.
   */
  async mergeIntoWorkspace(
    cwd: string,
    worktreeDir: string,
    changedFiles?: Array<WorktreeChangedFile | string>
  ): Promise<WorktreeMergeResult> {
    const queuedAt = Date.now();
    return this.enqueueMerge(cwd, async () => {
      const queueWaitMs = Date.now() - queuedAt;
      const result = await this.mergeIntoWorkspaceUnlocked(cwd, worktreeDir, changedFiles);
      return { ...result, queueWaitMs };
    });
  }

  /**
   * Perform the physical file merge assuming the caller already holds the `enqueueMerge` lock.
   */
  async mergeIntoWorkspaceUnlocked(
    cwd: string,
    worktreeDir: string,
    changedFiles?: Array<WorktreeChangedFile | string>
  ): Promise<WorktreeMergeResult> {
    const files = changedFiles ?? (await this.collectDiffAndChangedFiles(worktreeDir)).changedFiles;
    return this.publish(cwd, worktreeDir, files, []);
  }

  publish(
    cwd: string,
    worktreeDir: string,
    files: Array<WorktreeChangedFile | string>,
    reads: string[]
  ): WorktreeMergeResult {
    const base = this.activeWorktrees.get(resolve(worktreeDir));
    if (!base || base.repo !== resolve(cwd)) throw new Error('Inactive or mismatched worktree');
    const changes = new Map(files.map(file => [
      normalizePath(typeof file === 'string' ? file : file.path),
      typeof file === 'string' ? undefined : file,
    ]));
    const skippedPaths: string[] = [];
    const plan: Array<{
      path: string;
      before?: Buffer;
      after?: Buffer;
      oldMode?: number;
      newMode?: number;
    }> = [];

    for (const path of new Set([...changes.keys(), ...reads])) {
      try {
        const dest = regularFile(base.repo, path);
        const before = dest && readFileSync(join(base.repo, path));
        if ((before && sha256(before)) !== base.files.get(path)) {
          skippedPaths.push(path);
          continue;
        }
        if (!changes.has(path)) continue;
        const source = regularFile(worktreeDir, path);
        const entry = changes.get(path);
        if ((entry && (entry.operation === 'delete') !== !source) || (!source && !dest)) {
          skippedPaths.push(path);
          continue;
        }
        const after = source && readFileSync(join(worktreeDir, path));
        if (entry?.newContentHash && (!after || sha256(after) !== entry.newContentHash)) {
          skippedPaths.push(path);
          continue;
        }
        plan.push({ path, before, after, oldMode: dest?.mode, newMode: source?.mode });
      } catch {
        skippedPaths.push(path);
      }
    }

    if (!skippedPaths.length) {
      const applied: typeof plan = [];
      for (const change of plan) {
        try {
          const dest = join(base.repo, change.path);
          const current = regularFile(base.repo, change.path);
          if (current ? !change.before?.equals(readFileSync(dest)) : change.before) {
            throw new Error(`Workspace changed during merge: ${change.path}`);
          }
          replaceFile(dest, change.after, change.newMode);
          applied.push(change);
        } catch {
          skippedPaths.push(change.path);
          for (const prior of applied.reverse()) {
            const dest = join(base.repo, prior.path);
            const current = regularFile(base.repo, prior.path);
            if (current ? !prior.after?.equals(readFileSync(dest)) : prior.after) {
              skippedPaths.push(prior.path);
              continue;
            }
            replaceFile(dest, prior.before, prior.oldMode);
          }
          break;
        }
      }
    }

    const ok = skippedPaths.length === 0;
    return {
      ok,
      mergedPaths: ok ? plan.filter(c => c.after).map(c => c.path) : [],
      deletedPaths: ok ? plan.filter(c => !c.after).map(c => c.path) : [],
      skippedPaths,
      queueWaitMs: 0,
    };
  }

  /**
   * Cleanly remove a detached worktree via `git worktree remove --force` and ensure directory cleanup.
   */
  async cleanupWorktree(cwd: string, worktreeDir: string): Promise<void> {
    const resolvedCwd = resolve(cwd);
    const resolvedWt = resolve(worktreeDir);
    if (this.activeWorktrees.get(resolvedWt)?.repo !== resolvedCwd) return;
    this.activeWorktrees.delete(resolvedWt);
    await this.removeAllocatedWorktree(resolvedCwd, resolvedWt);
  }

  private async removeAllocatedWorktree(resolvedCwd: string, resolvedWt: string): Promise<void> {
    if (!isInsideRoot(this.baseDir, resolvedWt)) throw new Error('Invalid worktree cleanup path');
    await this.enqueueGitMeta(resolvedCwd, async () => {
      try {
        await runGit(resolvedCwd, ['worktree', 'remove', '--force', resolvedWt]);
      } catch {
        rmSync(resolvedWt, { recursive: true, force: true, maxRetries: 3 });
        await runGit(resolvedCwd, ['worktree', 'remove', '--force', resolvedWt]).catch(() => undefined);
      }
    });
  }

  /**
   * Clean up all active worktrees tracked by this manager (e.g., on scheduler dispose).
   */
  async cleanupAll(): Promise<void> {
    const entries = Array.from(this.activeWorktrees.entries());
    await Promise.all(
      entries.map(([wtDir, base]) => this.cleanupWorktree(base.repo, wtDir))
    );
  }

  getActiveWorktreeCount(): number {
    return this.activeWorktrees.size;
  }
}
