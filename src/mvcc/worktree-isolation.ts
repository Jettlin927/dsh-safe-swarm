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
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { normalizePath } from '../store/ledger.js';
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
}

export interface WorktreeDiffResult {
  created: string[];
  modified: string[];
  deleted: string[];
  changedFiles: WorktreeChangedFile[];
  diff: string;
}

export interface WorktreeMergeResult {
  ok: true;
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
  return !rel.startsWith('..') && !isAbsolute(rel) && rel !== '';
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

export class WorktreeIsolationManager {
  private readonly baseDir: string;
  /** Per-repo Promise-chain mutex for serializing OCC validation + workspace merges */
  private readonly mergeQueues = new Map<string, Promise<void>>();
  /** Per-repo Promise-chain mutex for serializing git worktree metadata mutations */
  private readonly gitMetaQueues = new Map<string, Promise<void>>();
  /** Active worktrees tracked for cleanup on dispose (`worktreeDir -> baseRepoDir`) */
  private readonly activeWorktrees = new Map<string, string>();

  constructor(options?: WorktreeIsolationOptions) {
    this.baseDir = options?.baseDir ?? join(tmpdir(), 'dsh-safe-swarm-wt');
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

    const { stdout: headOut } = await runGit(resolvedRepo, ['rev-parse', '--verify', 'HEAD']);
    const baseHead = headOut.trim();

    mkdirSync(this.baseDir, { recursive: true });
    const dirName = `${sanitizeSegment(workerId)}-${sanitizeSegment(attemptId)}-${randomUUID().slice(0, 6)}`;
    const worktreeDir = join(this.baseDir, dirName);

    await runGit(resolvedRepo, ['worktree', 'add', '--detach', worktreeDir, 'HEAD']);
    this.activeWorktrees.set(resolve(worktreeDir), resolvedRepo);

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
    const { stdout: statusOut } = await runGit(worktreeDir, [
      '-c',
      'core.quotepath=false',
      'status',
      '--porcelain=v1',
      '-uall',
    ]);

    const created: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    const changedMap = new Map<string, WriteOperation>();

    const lines = statusOut.split(/\r?\n/);
    for (const rawLine of lines) {
      if (rawLine.length < 4) continue;
      const xy = rawLine.slice(0, 2);
      const rawPath = rawLine.slice(3).trim();
      if (!rawPath) continue;

      // Handle renames: `R  old/path -> new/path`
      if (xy.includes('R') && rawPath.includes(' -> ')) {
        const [oldRaw, newRaw] = rawPath.split(' -> ');
        const oldNorm = normalizePath(oldRaw.trim());
        const newNorm = normalizePath(newRaw.trim());
        if (oldNorm) {
          deleted.push(oldNorm);
          changedMap.set(oldNorm, 'delete');
        }
        if (newNorm) {
          created.push(newNorm);
          changedMap.set(newNorm, 'create');
        }
        continue;
      }

      const normPath = normalizePath(rawPath);
      if (!normPath) continue;

      if (xy === '??' || xy[0] === 'A' || xy[1] === 'A') {
        created.push(normPath);
        changedMap.set(normPath, 'create');
      } else if (xy[0] === 'D' || xy[1] === 'D') {
        deleted.push(normPath);
        changedMap.set(normPath, 'delete');
      } else {
        modified.push(normPath);
        changedMap.set(normPath, 'modify');
      }
    }

    let diff = '';
    try {
      const { stdout: diffOut } = await runGit(worktreeDir, [
        '-c',
        'core.quotepath=false',
        'diff',
        'HEAD',
      ]);
      diff = diffOut.length > MAX_DIFF_BYTES ? diffOut.slice(0, MAX_DIFF_BYTES) : diffOut;
    } catch {
      diff = '';
    }

    const changedFiles: WorktreeChangedFile[] = Array.from(changedMap.entries()).map(
      ([path, operation]) => ({ path, operation })
    );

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
    const resolvedCwd = resolve(cwd);
    const resolvedWt = resolve(worktreeDir);

    let entries: WorktreeChangedFile[];
    if (changedFiles === undefined) {
      const collected = await this.collectDiffAndChangedFiles(resolvedWt);
      entries = collected.changedFiles;
    } else {
      entries = changedFiles.map((item) => {
        if (typeof item === 'string') {
          const norm = normalizePath(item);
          const srcPath = resolve(resolvedWt, norm);
          const op: WriteOperation = existsSync(srcPath) ? 'modify' : 'delete';
          return { path: norm, operation: op };
        }
        return { path: normalizePath(item.path), operation: item.operation };
      });
    }

    const mergedPaths: string[] = [];
    const deletedPaths: string[] = [];
    const skippedPaths: string[] = [];

    for (const entry of entries) {
      if (!entry.path || entry.path === '.git' || entry.path.startsWith('.git/')) {
        skippedPaths.push(entry.path);
        continue;
      }

      const srcAbs = resolve(resolvedWt, entry.path);
      const dstAbs = resolve(resolvedCwd, entry.path);

      if (!isInsideRoot(resolvedWt, srcAbs) || !isInsideRoot(resolvedCwd, dstAbs)) {
        skippedPaths.push(entry.path);
        continue;
      }

      if (entry.operation === 'delete') {
        if (existsSync(dstAbs)) {
          try {
            const st = lstatSync(dstAbs);
            if (!st.isSymbolicLink() && st.isFile()) {
              unlinkSync(dstAbs);
              deletedPaths.push(entry.path);
            } else {
              skippedPaths.push(entry.path);
            }
          } catch {
            skippedPaths.push(entry.path);
          }
        } else {
          deletedPaths.push(entry.path);
        }
        continue;
      }

      if (!existsSync(srcAbs)) {
        skippedPaths.push(entry.path);
        continue;
      }

      try {
        const srcStat = lstatSync(srcAbs);
        if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
          skippedPaths.push(entry.path);
          continue;
        }
        const parentDir = dirname(dstAbs);
        if (parentDir !== resolvedCwd && !parentDir.startsWith(resolvedCwd + sep)) {
          skippedPaths.push(entry.path);
          continue;
        }
        mkdirSync(parentDir, { recursive: true });
        copyFileSync(srcAbs, dstAbs);
        mergedPaths.push(entry.path);
      } catch {
        skippedPaths.push(entry.path);
      }
    }

    return {
      ok: true,
      mergedPaths,
      deletedPaths,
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
    this.activeWorktrees.delete(resolvedWt);

    await this.enqueueGitMeta(resolvedCwd, async () => {
      let removedByGit = false;
      try {
        await runGit(resolvedCwd, ['worktree', 'remove', '--force', resolvedWt]);
        removedByGit = true;
      } catch {
        // Fall through to rmSync + prune
      }

      if (existsSync(resolvedWt)) {
        try {
          rmSync(resolvedWt, { recursive: true, force: true });
        } catch {
          // Ignore best-effort directory cleanup errors
        }
      }

      if (!removedByGit) {
        try {
          await runGit(resolvedCwd, ['worktree', 'prune']);
        } catch {
          // Ignore prune errors during teardown
        }
      }
    });
  }

  /**
   * Clean up all active worktrees tracked by this manager (e.g., on scheduler dispose).
   */
  async cleanupAll(): Promise<void> {
    const entries = Array.from(this.activeWorktrees.entries());
    this.activeWorktrees.clear();
    await Promise.all(
      entries.map(([wtDir, repoDir]) => this.cleanupWorktree(repoDir, wtDir))
    );
  }

  getActiveWorktreeCount(): number {
    return this.activeWorktrees.size;
  }
}
