/**
 * Native DeepSeek Harness (DSH) Tool Interception Adapter:
 * 1. `tools.guard` synchronous pre-check (protected artifact & writeScope & run_code nesting)
 * 2. `tools/execute` waterfall middleware (automatic ReadSet/WriteSet capture into OccEngine)
 * 3. `tools/pre-execute` + `approval/request` (prepend) auto-approval policy for bounded workers
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { StaleTransactionError, type OccEngine } from '../mvcc/occ-engine.js';
import type { SwarmLedger } from '../store/ledger.js';
import { normalizePath, sha256 } from '../store/ledger.js';
import type { WriteOperation } from '../types.js';
import type {
  Disposer,
  DshAgentInstance,
  DshApprovalDecision,
  DshApprovalRequest,
  DshContext,
  DshToolExecContext,
  DshToolResult,
  DshWorkingDirectoryService,
  SandboxCeilingMode,
} from './dsh-types.js';

const MAX_INLINE_BACKUP_BYTES = 512 * 1024;

export interface WorkerBinding {
  runId: string;
  workerId: string;
  taskId: string;
  txId: string;
  sessionId: string;
  cwd: string;
  writeScope: string[];
  /** Delegation depth of this worker (1 = direct supervisor worker, 2 = leaf child) */
  depth?: number;
  /** Maximum allowed delegation depth for the run (clamped 1..2) */
  maxDepth?: number;
  /** Parent task ID if delegated by a depth=1 squad-lead */
  parentTaskId?: string;
  /** Immutable root goal of the run */
  rootGoal?: string;
  sandboxCeiling?: SandboxCeilingMode;
  onActivity?: () => void;
  isSupervisor?: boolean;
}

export type OccRecorder = Pick<OccEngine, 'recordRead' | 'recordWrite'>;

const READ_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'view_file',
  'cat',
  'grep',
  'search',
  'grep_search',
  'find_by_name',
  'list_dir',
  'ls',
  'glob',
]);

const WRITE_TOOL_NAMES = new Set([
  'write',
  'write_file',
  'write_to_file',
  'edit',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'patch',
  'apply_patch',
  'create_file',
  'append_file',
]);

const DELETE_TOOL_NAMES = new Set([
  'delete',
  'delete_file',
  'remove_file',
  'rm',
  'unlink',
]);

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'run_command',
  'exec',
  'terminal',
  'execute_command',
]);

const DELEGATION_TOOL_NAMES = new Set([
  'swarm_plan_dag',
  'swarm_add_tasks',
  'swarm_dispatch',
]);

const ORCHESTRATION_TOOL_NAMES = new Set([
  'swarm_plan_dag',
  'swarm_add_tasks',
  'swarm_dispatch',
  'swarm_status',
  'swarm_wait',
  'swarm_override_artifact',
  'worker_mark_ready',
  'worker_complete_task',
]);

const SAFE_WORKER_TOOLS = new Set([
  ...READ_TOOL_NAMES,
  'worker_mark_ready',
  'worker_complete_task',
]);

const SAFE_READONLY_SHELL_PREFIXES = [
  'ls',
  'dir',
  'pwd',
  'cat ',
  'head ',
  'tail ',
  'git status',
  'git diff',
  'git log',
  'node --test',
  'npm test',
  'npm run test',
  'npm run typecheck',
  'pnpm test',
  'pnpm typecheck',
  'tsc --noEmit',
];

const DANGEROUS_SHELL_PATTERN =
  /(\brm\s+|\bdel\s+|\brmdir\b|\bRemove-Item\b|\bSet-Content\b|\bOut-File\b|\bmv\s+|\bcp\s+|\btruncate\b|\bsed\s+-i|\bmkfs\b|\bsudo\b|\bchmod\b|\bchown\b|>>?\s*\S|\|\s*(sh|bash|powershell|pwsh)\b)/i;

const CHAINED_SHELL_PATTERN = /(&&|\|\||;|\|)/;
const WILDCARD_OR_ENV_PATTERN = /([*?[\]]|\$[A-Za-z_][A-Za-z0-9_]*|\$\{[^}]+\}|%[A-Za-z_][A-Za-z0-9_]*%)/;

interface CachedPreExec {
  toolName: string;
  arguments: Record<string, unknown>;
  sessionId?: string;
  cwd?: string;
  parent?: unknown;
  cachedAt: number;
}

export class DshToolGuardAdapter {
  private readonly bindingsBySession = new Map<string, WorkerBinding>();
  private readonly preExecCache = new Map<string, CachedPreExec>();
  private readonly disposers: Disposer[] = [];

  constructor(
    private readonly ctx: DshContext,
    private readonly ledger: SwarmLedger,
    private readonly occ: OccRecorder
  ) {}

  /**
   * Register a worker session binding so tool-guard and middleware know which
   * MVCC transaction (`txId`) and `writeScope` govern this session.
   */
  bindWorkerSession(binding: WorkerBinding, agent?: DshAgentInstance): Disposer {
    const normalized: WorkerBinding = {
      ...binding,
      writeScope: binding.writeScope.map(normalizePath).filter(Boolean),
    };
    this.bindingsBySession.set(binding.sessionId, normalized);

    let agentGuardDisposer: Disposer | undefined;
    if (agent?.ctx?.tools?.guard) {
      agentGuardDisposer = agent.ctx.tools.guard((exec) => this.evaluateGuard(exec));
    }

    return () => {
      this.bindingsBySession.delete(binding.sessionId);
      agentGuardDisposer?.();
    };
  }

  unbindWorkerSession(sessionId: string): void {
    this.bindingsBySession.delete(sessionId);
  }

  getBinding(sessionId: string): WorkerBinding | undefined {
    return this.bindingsBySession.get(sessionId);
  }

  /**
   * Attach global DSH hooks:
   * - `tools.guard` (if supported globally)
   * - `tools/pre-execute` (argument cache for approval)
   * - `approval/request` with `{ prepend: true }` (bounded worker auto-approval)
   * - `tools/execute` waterfall middleware (automatic ReadSet / WriteSet recording)
   */
  install(): Disposer {
    const toolsSvc = this.ctx.get<{ guard?: (fn: (exec: DshToolExecContext) => string | undefined) => Disposer }>('tools');
    if (toolsSvc?.guard) {
      this.disposers.push(toolsSvc.guard((exec) => this.evaluateGuard(exec)));
    }

    // 1. Cache tool arguments prior to approval/request (DSH approval/request omits args)
    this.disposers.push(
      this.ctx.on('tools/pre-execute', (exec: DshToolExecContext, next?: () => unknown) => {
        try {
          const sessionId = this.resolveSessionId(exec);
          if (sessionId && this.bindingsBySession.has(sessionId) && exec.callId) {
            this.cachePreExec(sessionId, exec.callId, {
              toolName: exec.name,
              arguments: exec.arguments ?? {},
              sessionId,
              cwd: exec.cwd,
              parent: exec.parent,
              cachedAt: Date.now(),
            });
          }
        } catch {
          // Never interrupt host pre-execute pipeline
        }
        return typeof next === 'function' ? next() : undefined;
      })
    );

    // 2. Auto-approval policy for bounded workers (prepend so we run before UI popup)
    this.disposers.push(
      this.ctx.on(
        'approval/request',
        (req: DshApprovalRequest, next?: () => DshApprovalDecision | Promise<DshApprovalDecision>) => {
          try {
            const decision = this.evaluateApproval(req);
            if (decision !== undefined) {
              return decision;
            }
          } catch {
            // Fall through to host approval handler
          }
          return typeof next === 'function' ? next() : undefined;
        },
        { prepend: true }
      )
    );

    // 3. Waterfall middleware: auto-record ReadSet & WriteSet into OccEngine
    this.disposers.push(
      this.ctx.on(
        'tools/execute',
        async (exec: DshToolExecContext, next: () => Promise<DshToolResult>) => {
          return this.handleToolExecute(exec, next);
        }
      )
    );

    return () => this.dispose();
  }

  dispose(): void {
    for (const d of this.disposers.splice(0)) {
      try {
        d();
      } catch {
        // Ignore cleanup errors on dispose
      }
    }
    this.bindingsBySession.clear();
    this.preExecCache.clear();
  }

  /**
   * Synchronous pre-check suitable for `agent.ctx.tools.guard(exec => string | undefined)`.
   * Returns an error message string to block execution, or `undefined` to allow.
   */
  evaluateGuard(exec: DshToolExecContext): string | undefined {
    const toolName = (exec.name ?? '').toLowerCase();

    // Prevent PTC / `run_code` nested invocation of orchestration tools
    if (exec.parent !== undefined && ORCHESTRATION_TOOL_NAMES.has(toolName)) {
      this.recordGuardBlock(exec, undefined, `Nested run_code call to orchestration tool '${toolName}' is forbidden.`);
      return `BLOCKED: Orchestration tool '${toolName}' cannot be invoked inside nested run_code/PTC execution.`;
    }

    const sessionId = this.resolveSessionId(exec);
    const binding = sessionId ? this.bindingsBySession.get(sessionId) : undefined;
    if (!binding || binding.isSupervisor) {
      return undefined;
    }

    // Depth=2 Guardrail #1: Leaf workers (depth >= maxDepth) are strictly blocked from
    // calling delegation tools (fork-bomb prevention).
    if (DELEGATION_TOOL_NAMES.has(toolName)) {
      const depth = binding.depth ?? 1;
      const maxDepth = binding.maxDepth ?? 1;
      if (depth >= maxDepth) {
        const msg =
          `BLOCKED: Worker '${binding.workerId}' at depth=${depth} reached maxDepth=${maxDepth} ` +
          `and cannot call '${toolName}' (fork-bomb prevention).`;
        this.recordGuardBlock(exec, undefined, msg, binding);
        return msg;
      }
    }

    const cwd = this.resolveCwd(exec, binding);
    const isWrite = WRITE_TOOL_NAMES.has(toolName);
    const isDelete = DELETE_TOOL_NAMES.has(toolName);
    const isShell = SHELL_TOOL_NAMES.has(toolName);

    // P1-5: Sandbox ceiling inheritance — read-only parent NEVER allows worker writes/deletes/mutable shell
    if (binding.sandboxCeiling === 'read-only') {
      if (isWrite || isDelete) {
        const msg = `BLOCKED: Parent session sandboxPolicy is 'read-only'; worker '${binding.workerId}' cannot execute '${toolName}'.`;
        this.recordGuardBlock(exec, undefined, msg, binding);
        return msg;
      }
      if (isShell) {
        const command = this.extractShellCommand(exec.arguments ?? {}).trim();
        if (
          !command ||
          DANGEROUS_SHELL_PATTERN.test(command) ||
          CHAINED_SHELL_PATTERN.test(command) ||
          !SAFE_READONLY_SHELL_PREFIXES.some((prefix) => command.startsWith(prefix))
        ) {
          const msg = `BLOCKED: Parent session sandboxPolicy is 'read-only'; mutable or unverified shell command is forbidden.`;
          this.recordGuardBlock(exec, undefined, msg, binding);
          return msg;
        }
      }
    }

    if (isWrite || isDelete) {
      const targetPaths = this.extractTargetPaths(exec.arguments ?? {}, cwd);
      for (const targetPath of targetPaths) {
        // Scope check
        if (binding.writeScope.length > 0 && !this.isPathInScope(targetPath, binding.writeScope)) {
          const msg = `BLOCKED: Worker '${binding.workerId}' attempted to ${isDelete ? 'delete' : 'write'} '${targetPath}' outside allowed writeScope [${binding.writeScope.join(', ')}].`;
          this.recordGuardBlock(exec, targetPath, msg, binding);
          return msg;
        }

        // Protected artifact check ("coffee not thrown away")
        const activeArtifact = this.ledger.getActiveArtifact(binding.runId, targetPath);
        if (
          activeArtifact &&
          (activeArtifact.status === 'ready' || activeArtifact.status === 'protected') &&
          activeArtifact.ownerWorkerId !== binding.workerId
        ) {
          const msg =
            `BLOCKED: Artifact '${targetPath}' is marked '${activeArtifact.status}' by ${activeArtifact.ownerWorkerId} ` +
            `(summary: "${activeArtifact.summary}"). Do NOT ${isDelete ? 'delete' : 'overwrite'} completed work. ` +
            `If an override is genuinely needed, escalate to the Supervisor.`;
          this.recordGuardBlock(exec, targetPath, msg, binding);
          return msg;
        }
      }
    }

    if (isShell) {
      const command = this.extractShellCommand(exec.arguments ?? {});
      if (command) {
        const shellBlock = this.checkShellAgainstProtectedArtifacts(command, binding);
        if (shellBlock) {
          this.recordGuardBlock(exec, undefined, shellBlock, binding);
          return shellBlock;
        }
      }
    }

    return undefined;
  }

  /**
   * Auto-approval policy for `approval/request` (prepended before host UI popup).
   */
  evaluateApproval(req: DshApprovalRequest): DshApprovalDecision {
    const sessionId =
      req.sessionId ??
      req.agent?.sessionId ??
      req.agent?.session?.id ??
      req.agent?.id;

    if (!sessionId) return undefined;
    const binding = this.bindingsBySession.get(sessionId);
    if (!binding || binding.isSupervisor) {
      return undefined; // Leave Supervisor & non-swarm sessions to host policy
    }

    const cached = req.callId ? this.getCachedPreExec(sessionId, req.callId) : undefined;
    const args = cached?.arguments ?? req.arguments ?? {};
    const toolName = (req.toolName ?? cached?.toolName ?? '').toLowerCase();

    // Reuse synchronous guard: if guard would block it, reject immediately without prompting user
    const guardError = this.evaluateGuard({
      name: toolName,
      arguments: args,
      agent: req.agent,
      sessionId,
      callId: req.callId,
      parent: cached?.parent,
      cwd: cached?.cwd,
    });
    if (guardError) {
      return 'rejected';
    }

    if (SAFE_WORKER_TOOLS.has(toolName)) {
      return 'allowed-once';
    }

    if (
      DELEGATION_TOOL_NAMES.has(toolName) ||
      toolName === 'swarm_wait' ||
      toolName === 'swarm_status'
    ) {
      // Already passed depth < maxDepth check in evaluateGuard above
      return 'allowed-once';
    }

    if (WRITE_TOOL_NAMES.has(toolName)) {
      // Already passed writeScope & protected-artifact guard above
      return 'allowed-once';
    }

    if (SHELL_TOOL_NAMES.has(toolName)) {
      const cmd = this.extractShellCommand(args).trim();
      if (
        cmd &&
        !DANGEROUS_SHELL_PATTERN.test(cmd) &&
        !CHAINED_SHELL_PATTERN.test(cmd) &&
        SAFE_READONLY_SHELL_PREFIXES.some((prefix) => cmd.startsWith(prefix))
      ) {
        return 'allowed-once';
      }
      // High-risk or chained shell commands fall through to Supervisor / host UI
      return undefined;
    }

    // Delete tools or unknown tools fall through unless explicitly allowed
    return undefined;
  }

  /**
   * Waterfall middleware for `tools/execute` that transparently populates MVCC
   * ReadSet & WriteSet into `OccEngine` without relying on cheap models to self-report.
   */
  private async handleToolExecute(
    exec: DshToolExecContext,
    next: () => Promise<DshToolResult>
  ): Promise<DshToolResult> {
    const sessionId = this.resolveSessionId(exec);
    const binding = sessionId ? this.bindingsBySession.get(sessionId) : undefined;

    // Also enforce guard inside tools/execute in case the host didn't wire tools.guard
    const guardError = this.evaluateGuard(exec);
    if (guardError) {
      return {
        isError: true,
        error: new Error(guardError),
        value: guardError,
      };
    }

    if (!binding || binding.isSupervisor) {
      return next();
    }

    binding.onActivity?.();

    const toolName = (exec.name ?? '').toLowerCase();
    const cwd = this.resolveCwd(exec, binding);
    const args = exec.arguments ?? {};
    const targetPaths = this.extractTargetPaths(args, cwd);

    // P0-1: Capture pre-write disk snapshot (existed, hash, and inline content <= 512KB)
    // so OccEngine can safely roll back dirty physical writes on OCC conflict.
    const preWriteState = new Map<
      string,
      { existed: boolean; hash?: string; content?: string }
    >();
    if (WRITE_TOOL_NAMES.has(toolName) || DELETE_TOOL_NAMES.has(toolName)) {
      for (const relPath of targetPaths) {
        const diskSnap = this.trySnapshotFileFromDisk(cwd, relPath);
        if (diskSnap.existed) {
          preWriteState.set(relPath, diskSnap);
        } else {
          const activeArt = this.ledger.getActiveArtifact(binding.runId, relPath);
          preWriteState.set(relPath, {
            existed: Boolean(activeArt),
            hash: activeArt?.contentHash,
            content: activeArt?.content,
          });
        }
      }
    }

    const result = await next();
    binding.onActivity?.();

    if (result?.isError) {
      return result;
    }

    // Post-execution automatic MVCC tracking (ignore StaleTransactionError from draining/aborted attempts)
    try {
      if (READ_TOOL_NAMES.has(toolName)) {
        for (const relPath of targetPaths) {
          const content =
            typeof result?.value === 'string'
              ? result.value
              : this.tryReadFileFromDisk(cwd, relPath) ??
                this.ledger.getActiveArtifact(binding.runId, relPath)?.content ??
                '';
          this.occ.recordRead(binding.txId, relPath, sha256(content));
        }
      } else if (WRITE_TOOL_NAMES.has(toolName)) {
        for (const relPath of targetPaths) {
          const prev = preWriteState.get(relPath);
          const newContent =
            this.tryReadFileFromDisk(cwd, relPath) ??
            this.extractWrittenContent(args) ??
            (typeof result?.value === 'string' ? result.value : '');
          const operation: WriteOperation = prev?.existed ? 'modify' : 'create';
          this.occ.recordWrite(binding.txId, relPath, newContent, `${toolName}:${relPath}`, {
            operation,
            preWriteExisted: prev?.existed ?? false,
            preWriteContentHash: prev?.hash,
            preWriteContent: prev?.content,
          });
        }
      } else if (DELETE_TOOL_NAMES.has(toolName)) {
        for (const relPath of targetPaths) {
          const prev = preWriteState.get(relPath);
          this.occ.recordWrite(binding.txId, relPath, undefined, `${toolName}:${relPath}`, {
            operation: 'delete',
            preWriteExisted: prev?.existed ?? false,
            preWriteContentHash: prev?.hash,
            preWriteContent: prev?.content,
          });
        }
      }
    } catch (err) {
      if (!(err instanceof StaleTransactionError)) {
        throw err;
      }
    }

    return result;
  }

  private recordGuardBlock(
    exec: DshToolExecContext,
    path: string | undefined,
    reason: string,
    binding?: WorkerBinding
  ): void {
    const runId = binding?.runId ?? this.ledger.getActiveRunId();
    if (!runId) return;
    this.ledger.appendEvent({
      runId,
      type: 'TOOL_GUARD_BLOCKED',
      actorId: binding?.workerId ?? 'unknown-worker',
      taskId: binding?.taskId,
      workerId: binding?.workerId,
      txId: binding?.txId,
      path,
      payload: {
        toolName: exec.name,
        nestedRunCode: exec.parent !== undefined,
        reason,
      },
    });
  }

  private checkShellAgainstProtectedArtifacts(command: string, binding: WorkerBinding): string | undefined {
    if (!DANGEROUS_SHELL_PATTERN.test(command)) {
      return undefined;
    }
    const protectedArtifacts = this.ledger
      .listArtifacts(binding.runId, false)
      .filter(
        (a) =>
          (a.status === 'ready' || a.status === 'protected') &&
          a.ownerWorkerId !== binding.workerId
      );

    if (protectedArtifacts.length === 0) {
      return undefined;
    }

    const hasWildcardOrEnv = WILDCARD_OR_ENV_PATTERN.test(command);
    const normalizedCmd = command.replace(/\\/g, '/');

    for (const art of protectedArtifacts) {
      // 1. Exact path match
      if (normalizedCmd.includes(art.path)) {
        return (
          `BLOCKED: Shell command appears to modify or delete protected artifact '${art.path}' ` +
          `owned by ${art.ownerWorkerId} ("${art.summary}").`
        );
      }

      // 2. P1-5: Wildcard / env expansion / redirect targeting a protected artifact's directory or workspace root
      if (hasWildcardOrEnv) {
        const dir = normalizePath(dirname(art.path));
        const targetsProtectedDir =
          (dir && dir !== '.' && (normalizedCmd.includes(`${dir}/`) || normalizedCmd.includes(`${dir} `))) ||
          /(?:^|\s)(\.\/|\.(?:\s|$)|\*)/.test(normalizedCmd);
        if (targetsProtectedDir) {
          return (
            `BLOCKED: Destructive shell command with wildcards/env expansion targets directory '${dir || '.'}' ` +
            `containing protected artifact '${art.path}' (${art.ownerWorkerId}). Use structured file tools instead.`
          );
        }
      }
    }
    return undefined;
  }

  private resolveSessionId(exec: DshToolExecContext): string | undefined {
    return (
      exec.sessionId ??
      exec.agent?.sessionId ??
      exec.agent?.session?.id ??
      exec.agent?.id
    );
  }

  /**
   * Follows exact DSH cwd resolution order (ecosystem-research.md §3.2):
   * binding.cwd -> ctx.get('workingDirectory')?.get(session) -> agent.session.header.cwd -> exec.cwd -> process.cwd()
   */
  private resolveCwd(exec: DshToolExecContext, binding?: WorkerBinding): string {
    if (binding?.cwd) return binding.cwd;
    const wdSvc = this.ctx.get<DshWorkingDirectoryService>('workingDirectory');
    const fromSvc = wdSvc?.get?.(exec.agent?.session ?? exec.sessionId);
    if (fromSvc) return fromSvc;
    if (exec.agent?.session?.header?.cwd) return exec.agent.session.header.cwd;
    if (exec.cwd) return exec.cwd;
    return process.cwd();
  }

  private extractTargetPaths(args: Record<string, unknown>, cwd: string): string[] {
    const raw: string[] = [];
    for (const key of ['path', 'file_path', 'filePath', 'target', 'targetFile', 'TargetFile', 'filename', 'file']) {
      const val = args[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        raw.push(val.trim());
      }
    }
    if (Array.isArray(args.paths)) {
      for (const p of args.paths) {
        if (typeof p === 'string' && p.trim().length > 0) raw.push(p.trim());
      }
    }
    if (Array.isArray(args.files)) {
      for (const p of args.files) {
        if (typeof p === 'string' && p.trim().length > 0) raw.push(p.trim());
      }
    }

    const dedup = new Set<string>();
    for (const item of raw) {
      const rel = isAbsolute(item) ? relative(cwd, item) : item;
      dedup.add(normalizePath(rel));
    }
    return Array.from(dedup);
  }

  private extractWrittenContent(args: Record<string, unknown>): string | undefined {
    for (const key of ['content', 'newContent', 'new_content', 'CodeContent', 'text', 'replacement', 'ReplacementContent']) {
      if (typeof args[key] === 'string') {
        return args[key] as string;
      }
    }
    return undefined;
  }

  private extractShellCommand(args: Record<string, unknown>): string {
    for (const key of ['command', 'CommandLine', 'cmd', 'script']) {
      if (typeof args[key] === 'string') {
        return args[key] as string;
      }
    }
    return '';
  }

  isPathInScope(targetPath: string, writeScope: string[]): boolean {
    const normTarget = normalizePath(targetPath);
    return writeScope.some((scope) => {
      const normScope = normalizePath(scope);
      if (normScope === '*' || normScope === '**' || normScope === '.') return true;
      if (normScope.endsWith('/**')) {
        const prefix = normScope.slice(0, -3);
        return normTarget === prefix || normTarget.startsWith(`${prefix}/`);
      }
      if (normScope.endsWith('/*')) {
        const prefix = normScope.slice(0, -2);
        return normTarget.startsWith(`${prefix}/`);
      }
      return normTarget === normScope || normTarget.startsWith(`${normScope}/`);
    });
  }

  private tryReadFileFromDisk(cwd: string, relPath: string): string | undefined {
    try {
      const fullPath = isAbsolute(relPath) ? relPath : resolve(cwd, relPath);
      if (!existsSync(fullPath)) return undefined;
      return readFileSync(fullPath, 'utf8');
    } catch {
      return undefined;
    }
  }

  private trySnapshotFileFromDisk(
    cwd: string,
    relPath: string
  ): { existed: boolean; hash?: string; content?: string } {
    try {
      const fullPath = isAbsolute(relPath) ? relPath : resolve(cwd, relPath);
      if (!existsSync(fullPath)) return { existed: false };
      const st = statSync(fullPath);
      if (!st.isFile()) return { existed: false };
      const content = readFileSync(fullPath, 'utf8');
      return {
        existed: true,
        hash: sha256(content),
        content: st.size <= MAX_INLINE_BACKUP_BYTES ? content : undefined,
      };
    } catch {
      return { existed: false };
    }
  }

  private cachePreExec(sessionId: string | undefined, callId: string, entry: CachedPreExec): void {
    const key = `${sessionId ?? ''}:${callId}`;
    this.preExecCache.set(key, entry);
    // Keep cache bounded
    if (this.preExecCache.size > 500) {
      const cutoff = Date.now() - 60_000;
      for (const [k, v] of this.preExecCache.entries()) {
        if (v.cachedAt < cutoff) {
          this.preExecCache.delete(k);
        }
      }
    }
  }

  private getCachedPreExec(sessionId: string, callId: string): CachedPreExec | undefined {
    return (
      this.preExecCache.get(`${sessionId}:${callId}`) ??
      this.preExecCache.get(`:${callId}`)
    );
  }
}
