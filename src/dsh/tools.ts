/**
 * DSH Supervisor & Worker tool registrations for `dsh-safe-swarm`.
 *
 * Uses plain JSON Schema definitions via `ctx.tools.register(...)` (zero runtime
 * dependency on `@deepseek-ai/dsh-tools`, avoiding cross-version peerDep conflicts).
 */

import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { OccEngine } from '../mvcc/occ-engine.js';
import type { RegisterTaskInput, SwarmLedger } from '../store/ledger.js';
import type { ArtifactStatus, SwarmEvent, SwarmEventType } from '../types.js';
import type {
  Disposer,
  DshContext,
  DshToolDefinition,
  DshToolsService,
} from './dsh-types.js';
import type { WorkerPoolScheduler } from './scheduler.js';
import type { DshToolGuardAdapter, WorkerBinding } from './tool-guard.js';
import { toLosslessJson } from './json-safe.js';

export const SUPERVISOR_TOOL_NAMES = [
  'swarm_plan_dag',
  'swarm_add_tasks',
  'swarm_dispatch',
  'swarm_status',
  'swarm_wait',
  'swarm_override_artifact',
] as const;

const MEANINGFUL_WAIT_EVENTS = new Set<SwarmEventType>([
  'TX_COMMITTED',
  'TX_CONFLICT_ABORT',
  'CAUSAL_ROLLBACK',
  'WORKER_ESCALATED',
  'TOOL_GUARD_BLOCKED',
  'WATCHDOG_TIMEOUT',
  'CIRCUIT_BREAKER_OPEN',
  'RUN_STATUS_CHANGED',
  'DISK_ROLLBACK',
  'ORPHAN_RECOVERED',
]);

const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'aborted']);

export const WORKER_TOOL_NAMES = [
  'worker_mark_ready',
  'worker_complete_task',
] as const;

export interface RegisterSwarmToolsDeps {
  ctx: DshContext;
  ledger: SwarmLedger;
  occ: OccEngine;
  scheduler: WorkerPoolScheduler;
  toolGuard: DshToolGuardAdapter;
  defaultSupervisorModel?: string;
  defaultWorkerModel?: string;
  defaultMaxConcurrency?: number;
}

function renderJsonOutput(_args: Record<string, unknown>, value: unknown) {
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value ?? {}, null, 2);
    } catch {
      text = String(value);
    }
  }
  return [{ type: 'text' as const, text }];
}

/**
 * Hard ceilings that keep one tool call small enough to stay well-formed JSON.
 * The supervisor's failure mode is a 10 KB single call whose unterminated string
 * or stray `"` kills the whole turn, so caps are enforced in code, not prose.
 */
const MAX_TASKS_PER_CALL = 8;
const MAX_BRIEF_CHARS = 400;

const COMPACT_TASK_LINE_SCHEMA = {
  type: 'string',
  description:
    'Compact task line: "T01|Short title|deps:T00,T02|write:docs/a.md|One-sentence brief". ' +
    'Only id and title are required; deps:/write:/out:/accept: segments are optional and bare pipe segments become the brief. ' +
    'Single line, ≤200 chars of prose. Never embed ASCII double quotes (use 「」), code fences, or newlines.',
};

const TASK_OBJECT_SCHEMA = {
  type: 'object',
  required: ['taskId', 'title'],
  additionalProperties: false,
  properties: {
    taskId: { type: 'string', description: 'Short unique ID, e.g. T01.' },
    title: { type: 'string', description: 'Short task title (≤60 chars).' },
    description: {
      type: 'string',
      description:
        'Concise 1-2 sentence plain-text summary (≤400 chars). MUST NOT contain ASCII double quotes, code fences, or newlines; write long specs to a file and reference its path.',
    },
    role: { type: 'string', description: 'Optional worker role label (default: worker).' },
    deps: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional upstream taskIds this task depends on.',
    },
    writeScope: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional allowed relative file/dir write paths.',
    },
    expectedOutputs: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional expected output file paths.',
    },
    acceptanceCriteria: {
      type: 'string',
      description: 'Optional short 1-sentence acceptance check (≤120 chars).',
    },
    maxAttempts: { type: 'number', description: 'Optional max retries (default: 3).' },
  },
};

/** A task is either the compact one-line DSL (preferred) or the legacy object. */
const COMPACT_TASK_ITEM_SCHEMA = {
  oneOf: [COMPACT_TASK_LINE_SCHEMA, TASK_OBJECT_SCHEMA],
};

function splitCompactList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '-' || trimmed === 'none' || trimmed === '无') return undefined;
  const parts = trimmed
    .split(/[,\s，、]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

function enforceBriefLength(taskId: string, brief: string): void {
  if (brief.length <= MAX_BRIEF_CHARS) return;
  throw new Error(
    `Task '${taskId}' brief is ${brief.length} characters; keep it ≤ ${MAX_BRIEF_CHARS} in the tool call. ` +
      'Write the long instructions to a file first (write tool) and reference that path in the task line. ' +
      'Also avoid ASCII double quotes inside argument strings — use 「」 or single quotes.'
  );
}

/**
 * Parse `id|title|deps:T00|write:docs/a.md|brief` into a task input.
 * Unknown or bare segments are appended to the brief, so a model that skips
 * optional segments still produces a usable task.
 */
export function parseCompactTaskLine(line: string): RegisterTaskInput {
  const parts = line.split('|');
  const taskId = (parts[0] ?? '').trim();
  const title = (parts[1] ?? '').trim();
  if (!taskId || !title) {
    throw new Error(
      `Invalid task line "${line.slice(0, 120)}": expected "id|title|deps:T00|write:docs/a.md|brief".`
    );
  }

  let deps: string[] | undefined;
  let writeScope: string[] | undefined;
  let expectedOutputs: string[] | undefined;
  let acceptanceCriteria: string | undefined;
  const briefParts: string[] = [];

  for (const rawSegment of parts.slice(2)) {
    const segment = rawSegment.trim();
    if (!segment) continue;
    const match = /^(deps|write|scope|out|accept|brief)\s*[:=]\s*(.*)$/i.exec(segment);
    if (match === null) {
      briefParts.push(segment);
      continue;
    }
    const [, key, value] = match;
    switch (key.toLowerCase()) {
      case 'deps':
        deps = splitCompactList(value);
        break;
      case 'write':
      case 'scope':
        writeScope = splitCompactList(value);
        break;
      case 'out':
        expectedOutputs = splitCompactList(value);
        break;
      case 'accept':
        acceptanceCriteria = value.trim() || undefined;
        break;
      default:
        briefParts.push(value.trim());
        break;
    }
  }

  const description = briefParts.join(' | ').trim() || title;
  enforceBriefLength(taskId, description);

  // Auto-populate expectedOutputs from concrete file paths in writeScope when `out:` is omitted
  // so OccEngine's deterministic output gate always catches ghost/empty worker runs.
  if (!expectedOutputs && writeScope && writeScope.length > 0) {
    const concreteFiles = writeScope.filter(
      (p) => !p.includes('*') && !p.includes('?') && !p.endsWith('/') && p !== '.'
    );
    if (concreteFiles.length > 0) {
      expectedOutputs = concreteFiles;
    }
  }

  return {
    taskId,
    title,
    description,
    deps,
    writeScope,
    expectedOutputs,
    acceptanceCriteria,
  };
}

function normalizeObjectTask(rec: Record<string, unknown>): RegisterTaskInput {
  const taskId = String(rec.taskId ?? '').trim();
  const title = String(rec.title ?? '').trim();
  if (!taskId || !title) {
    throw new Error('Each task requires non-empty taskId and title');
  }
  const description =
    typeof rec.description === 'string' && rec.description.trim()
      ? rec.description.trim()
      : title;
  enforceBriefLength(taskId, description);
  const depsRaw = Array.isArray(rec.deps)
    ? rec.deps
    : Array.isArray(rec.dependencies)
      ? rec.dependencies
      : undefined;
  return {
    taskId,
    title,
    description,
    role: typeof rec.role === 'string' && rec.role.trim() ? rec.role.trim() : undefined,
    deps: depsRaw ? depsRaw.map((d) => String(d)) : undefined,
    writeScope: Array.isArray(rec.writeScope) ? rec.writeScope.map((p) => String(p)) : undefined,
    expectedOutputs: Array.isArray(rec.expectedOutputs)
      ? rec.expectedOutputs.map((p) => String(p))
      : undefined,
    acceptanceCriteria:
      typeof rec.acceptanceCriteria === 'string' ? rec.acceptanceCriteria.trim() : undefined,
    maxAttempts: typeof rec.maxAttempts === 'number' ? rec.maxAttempts : undefined,
  };
}

export function normalizeRawTasks(raw: unknown): RegisterTaskInput[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(
      'tasks must be a non-empty array of compact task lines, e.g. ["T01|Audit engine|deps:T00|write:docs/02.md|Read src/mvcc and report 3 defects"].'
    );
  }
  if (raw.length > MAX_TASKS_PER_CALL) {
    throw new Error(
      `Too many tasks in one call (${raw.length}); SafeSwarm accepts at most ${MAX_TASKS_PER_CALL} per call. ` +
        `Plan the first ${MAX_TASKS_PER_CALL} here and append the rest with swarm_add_tasks.`
    );
  }
  return raw.map((item) =>
    typeof item === 'string'
      ? parseCompactTaskLine(item)
      : normalizeObjectTask(item as Record<string, unknown>)
  );
}

export function createSwarmToolDefinitions(deps: RegisterSwarmToolsDeps): DshToolDefinition[] {
  const { ledger, occ, scheduler, toolGuard } = deps;

  const resolveCallerBinding = (execCtx?: {
    sessionId?: string;
    agent?: { id?: string; sessionId?: string; session?: { id?: string } };
  }): WorkerBinding | undefined => {
    const sid =
      execCtx?.sessionId ??
      execCtx?.agent?.sessionId ??
      execCtx?.agent?.session?.id ??
      execCtx?.agent?.id;
    return sid ? toolGuard.getBinding(sid) : undefined;
  };

  /**
   * Enforce Depth=2 Guardrails #1 (maxDepth), #2 (budget slicing >=15% parent reserve),
   * #3 (narrowed writeScope), and #5 (immutable rootGoal propagation) when a bound worker
   * delegates child tasks.
   */
  const applyDelegationGuardrails = (
    binding: WorkerBinding,
    runId: string,
    tasks: RegisterTaskInput[],
    fallbackGoal?: string
  ): RegisterTaskInput[] => {
    const parentDepth = binding.depth ?? 1;
    const maxDepth = binding.maxDepth ?? scheduler.getMaxDepth();
    if (parentDepth >= maxDepth) {
      throw new Error(
        `BLOCKED: Worker '${binding.workerId}' at depth=${parentDepth} reached maxDepth=${maxDepth} and cannot delegate subtasks.`
      );
    }

    // Guardrail #3: Narrowed writeScope
    if (binding.writeScope.length > 0) {
      for (const t of tasks) {
        if (!t.writeScope || t.writeScope.length === 0) {
          t.writeScope = [...binding.writeScope];
        } else {
          for (const childPath of t.writeScope) {
            if (!toolGuard.isPathInScope(childPath, binding.writeScope)) {
              throw new Error(
                `Delegated task '${t.taskId}' writeScope '${childPath}' exceeds parent '${binding.taskId}' writeScope [${binding.writeScope.join(', ')}].`
              );
            }
          }
        }
      }
    }

    // Guardrail #2: Hierarchical budget slicing (parent retains >=15% reserve)
    const childBudget = scheduler.computeDelegatedChildBudget(
      binding.taskId,
      tasks.length,
      runId
    );

    // Guardrail #5: Immutable rootGoal propagation
    const rootGoal = binding.rootGoal ?? ledger.getRun(runId)?.goal ?? fallbackGoal;
    const childDepth = parentDepth + 1;

    return tasks.map((t) => ({
      ...t,
      depth: childDepth,
      parentTaskId: binding.taskId,
      rootGoal,
      maxTokensBudget: childBudget,
    }));
  };

  const swarmPlanDag: DshToolDefinition = {
    name: 'swarm_plan_dag',
    description:
      'Create a new SafeSwarm run with its first batch of DAG tasks (max 8), then append the rest with `swarm_add_tasks`, then `swarm_dispatch`. ' +
      'Each task is one compact string: "T01|Short title|deps:T00|write:docs/a.md|One-sentence brief". ' +
      'Never put ASCII double quotes (use 「」), Markdown code fences, or line breaks inside argument strings; write long specs to a file first and reference its path.',
    parameters: {
      type: 'object',
      required: ['goal', 'tasks'],
      additionalProperties: false,
      properties: {
        goal: { type: 'string', description: 'One short sentence (no quotes, no newlines).' },
        runId: { type: 'string', description: 'Optional custom run ID.' },
        supervisorModel: { type: 'string', description: 'Optional Supervisor model ID.' },
        workerModel: { type: 'string', description: 'Optional default cheap worker model ID.' },
        maxConcurrency: {
          type: 'number',
          description: 'Optional max concurrent workers (default 6).',
        },
        tasks: {
          type: 'array',
          description:
            `Initial task batch: at most ${MAX_TASKS_PER_CALL} compact task lines (preferred) or task objects.`,
          items: COMPACT_TASK_ITEM_SCHEMA,
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: renderJsonOutput,
    },
    presentCall(args) {
      const count = Array.isArray(args?.tasks) ? args.tasks.length : 0;
      return {
        card: 'generic',
        title: `SafeSwarm: Plan DAG (${count} tasks)`,
        kind: 'other',
        rawInput: typeof args?.goal === 'string' ? args.goal : undefined,
      };
    },
    async execute(args, execCtx) {
      const goal = String(args.goal ?? '').trim();
      if (!goal) {
        throw new Error('goal is required');
      }
      const callerBinding = resolveCallerBinding(execCtx);
      const rawTasks = normalizeRawTasks(args.tasks);

      if (callerBinding && !callerBinding.isSupervisor) {
        // Bound depth=1 squad-lead delegating into its own active run
        const guardedTasks = applyDelegationGuardrails(
          callerBinding,
          callerBinding.runId,
          rawTasks,
          goal
        );
        const created = ledger.registerTasks(callerBinding.runId, guardedTasks);
        const readyTaskIds = created.filter((t) => t.status === 'ready').map((t) => t.taskId);
        return toLosslessJson({
          ok: true,
          runId: callerBinding.runId,
          currentVersion: ledger.getCurrentVersion(callerBinding.runId),
          taskCount: created.length,
          readyTaskIds,
          delegatedBy: callerBinding.taskId,
          depth: (callerBinding.depth ?? 1) + 1,
        });
      }

      const run = ledger.createRun({
        runId: typeof args.runId === 'string' ? args.runId : undefined,
        goal,
        supervisorModel:
          typeof args.supervisorModel === 'string'
            ? args.supervisorModel
            : deps.defaultSupervisorModel,
        workerModel:
          typeof args.workerModel === 'string' ? args.workerModel : deps.defaultWorkerModel,
        maxConcurrency:
          typeof args.maxConcurrency === 'number'
            ? args.maxConcurrency
            : deps.defaultMaxConcurrency ?? 6,
      });

      const created = ledger.registerTasks(run.runId, rawTasks);
      const readyTaskIds = created.filter((t) => t.status === 'ready').map((t) => t.taskId);

      return toLosslessJson({
        ok: true,
        runId: run.runId,
        currentVersion: run.currentVersion,
        taskCount: created.length,
        readyTaskIds,
      });
    },
  };

  const swarmAddTasks: DshToolDefinition = {
    name: 'swarm_add_tasks',
    description:
      'Append a small batch (max 8) of compact task lines to an existing SafeSwarm run DAG. ' +
      'Same format as `swarm_plan_dag`: "T02|Short title|deps:T00|write:docs/b.md|One-sentence brief". ' +
      'Never put ASCII double quotes, code fences, or line breaks inside argument strings.',
    parameters: {
      type: 'object',
      required: ['tasks'],
      additionalProperties: false,
      properties: {
        runId: { type: 'string', description: 'Target run ID (defaults to active run).' },
        tasks: {
          type: 'array',
          description: `Batch of at most ${MAX_TASKS_PER_CALL} compact task lines.`,
          items: COMPACT_TASK_ITEM_SCHEMA,
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: renderJsonOutput,
    },
    presentCall(args) {
      const count = Array.isArray(args?.tasks) ? args.tasks.length : 0;
      return {
        card: 'generic',
        title: `SafeSwarm: Add Tasks (+${count})`,
        kind: 'other',
        rawInput: typeof args?.runId === 'string' ? args.runId : undefined,
      };
    },
    async execute(args, execCtx) {
      const callerBinding = resolveCallerBinding(execCtx);
      const runId =
        typeof args.runId === 'string' && args.runId.trim()
          ? args.runId.trim()
          : callerBinding?.runId ?? ledger.getActiveRunId();
      if (!runId) {
        throw new Error('No active run found. Call swarm_plan_dag first.');
      }
      let normalizedTasks = normalizeRawTasks(args.tasks);
      const existingInRun = new Set(ledger.listTasks(runId).map((t) => t.taskId));
      for (const t of normalizedTasks) {
        if (existingInRun.has(t.taskId)) {
          throw new Error(`Task '${t.taskId}' already exists in run '${runId}'.`);
        }
      }

      if (callerBinding && !callerBinding.isSupervisor) {
        normalizedTasks = applyDelegationGuardrails(callerBinding, runId, normalizedTasks);
      }

      const added = ledger.registerTasks(runId, normalizedTasks);
      const allTasks = ledger.listTasks(runId);
      const readyTaskIds = allTasks.filter((t) => t.status === 'ready').map((t) => t.taskId);

      return toLosslessJson({
        ok: true,
        runId,
        addedCount: added.length,
        totalTaskCount: allTasks.length,
        addedTaskIds: added.map((t) => t.taskId),
        readyTaskIds,
      });
    },
  };

  const swarmDispatch: DshToolDefinition = {
    name: 'swarm_dispatch',
    description:
      'Dispatch ready tasks in the SafeSwarm DAG to the bounded concurrency worker pool with MVCC/OCC conflict protection.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        runId: { type: 'string', description: 'Run ID to dispatch (defaults to active run).' },
        workerModel: { type: 'string', description: 'Explicit worker model override.' },
        workerProvider: { type: 'string', description: 'Explicit worker provider override.' },
        fallbackModel: { type: 'string', description: 'Fallback model on QUOTA/RATE_LIMIT.' },
        fallbackProvider: { type: 'string', description: 'Fallback provider on QUOTA/RATE_LIMIT.' },
        maxConcurrency: { type: 'number', description: 'Override max concurrency for this dispatch.' },
        cwd: { type: 'string', description: 'Working directory for workers.' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: renderJsonOutput,
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: 'SafeSwarm: Dispatch Workers',
        kind: 'other',
        rawInput: typeof args?.runId === 'string' ? args.runId : undefined,
      };
    },
    async execute(args, execCtx) {
      const callerBinding = resolveCallerBinding(execCtx);
      if (callerBinding && !callerBinding.isSupervisor) {
        const parentDepth = callerBinding.depth ?? 1;
        const maxDepth = callerBinding.maxDepth ?? scheduler.getMaxDepth();
        if (parentDepth >= maxDepth) {
          throw new Error(
            `BLOCKED: Worker '${callerBinding.workerId}' at depth=${parentDepth} reached maxDepth=${maxDepth} and cannot call 'swarm_dispatch'.`
          );
        }
      }

      const runId =
        typeof args.runId === 'string' && args.runId.trim()
          ? args.runId.trim()
          : callerBinding?.runId ?? ledger.getActiveRunId();
      if (!runId) {
        throw new Error('No active run found. Call swarm_plan_dag first.');
      }

      const result = scheduler.dispatchRun(runId, {
        supervisorAgent:
          callerBinding && !callerBinding.isSupervisor ? undefined : execCtx?.agent,
        workerRoute:
          typeof args.workerModel === 'string'
            ? {
                model: args.workerModel,
                provider: typeof args.workerProvider === 'string' ? args.workerProvider : undefined,
              }
            : undefined,
        fallbackRoute:
          typeof args.fallbackModel === 'string'
            ? {
                model: args.fallbackModel,
                provider:
                  typeof args.fallbackProvider === 'string' ? args.fallbackProvider : undefined,
              }
            : undefined,
        maxConcurrency: typeof args.maxConcurrency === 'number' ? args.maxConcurrency : undefined,
        cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
      });

      return toLosslessJson({
        ok: true,
        runId,
        dispatchedTaskIds: result.dispatched,
        remainingQueued: result.queued,
        activeWorkers: scheduler.getActiveWorkerCount(),
      });
    },
  };

  const swarmStatus: DshToolDefinition = {
    name: 'swarm_status',
    description:
      'Get a concise, token-efficient snapshot of the current SafeSwarm run (task statuses, protected artifacts, recent conflicts, and stats).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        runId: { type: 'string', description: 'Optional run ID (defaults to active run).' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: renderJsonOutput,
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: 'SafeSwarm: Status',
        kind: 'read',
        rawInput: typeof args?.runId === 'string' ? args.runId : undefined,
      };
    },
    async execute(args) {
      const runId = typeof args.runId === 'string' ? args.runId : undefined;
      const snap = ledger.getStateSnapshot(runId);
      if (!snap.run) {
        return { ok: true, run: null, message: 'No active SafeSwarm run.' };
      }

      return toLosslessJson({
        ok: true,
        runId: snap.run.runId,
        goal: snap.run.goal,
        status: snap.run.status,
        currentVersion: snap.currentVersion,
        stats: snap.stats,
        tasks: snap.tasks.map((t) => ({
          taskId: t.taskId,
          title: t.title,
          status: t.status,
          attempt: t.attempt,
          assignedWorkerId: t.assignedWorkerId,
          resultSummary: t.resultSummary,
          errorMessage: t.errorMessage,
        })),
        protectedArtifacts: snap.artifacts
          .filter((a) => a.status === 'ready' || a.status === 'protected')
          .map((a) => ({
            artifactId: a.artifactId,
            path: a.path,
            ownerWorkerId: a.ownerWorkerId,
            status: a.status,
            version: a.version,
            summary: a.summary,
          })),
        recentConflictEvents: snap.recentEvents
          .filter(
            (e) =>
              e.type === 'TX_CONFLICT_ABORT' ||
              e.type === 'CAUSAL_ROLLBACK' ||
              e.type === 'TOOL_GUARD_BLOCKED' ||
              e.type === 'WORKER_ESCALATED'
          )
          .slice(-10),
      });
    },
  };

  const swarmWait: DshToolDefinition = {
    name: 'swarm_wait',
    description:
      'Block efficiently until new meaningful SafeSwarm events arrive after `afterSeq` (or run completes/drains), avoiding high-frequency `swarm_status` polling.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        runId: { type: 'string', description: 'Optional run ID (defaults to active run).' },
        afterSeq: {
          type: 'number',
          description: 'Event sequence cursor; returns events with seq > afterSeq (default: 0).',
        },
        mode: {
          type: 'string',
          enum: ['meaningful', 'any', 'terminal', 'drained'],
          description:
            'Wake condition: meaningful (commits/conflicts/rollbacks/timeouts/escalations, default), any, terminal (run completed/failed/aborted), or drained (no active/ready tasks).',
        },
        timeoutMs: {
          type: 'number',
          description: 'Max wait time in ms (default: 30000, max: 120000).',
        },
        maxChars: {
          type: 'number',
          description: 'Max serialized character budget for returned events (512..24000, default: 8000).',
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: renderJsonOutput,
    },
    presentCall(args) {
      const mode = typeof args?.mode === 'string' ? args.mode : 'meaningful';
      return {
        card: 'generic',
        title: `SafeSwarm: Wait (${mode})`,
        kind: 'read',
        rawInput: typeof args?.runId === 'string' ? args.runId : undefined,
      };
    },
    async execute(args, execCtx) {
      const runId =
        typeof args.runId === 'string' && args.runId.trim()
          ? args.runId.trim()
          : ledger.getActiveRunId();
      if (!runId) {
        throw new Error('No active run found. Call swarm_plan_dag first.');
      }

      const afterSeq =
        typeof args.afterSeq === 'number' && Number.isFinite(args.afterSeq)
          ? Math.max(0, Math.floor(args.afterSeq))
          : 0;
      const mode = (
        typeof args.mode === 'string' &&
        ['meaningful', 'any', 'terminal', 'drained'].includes(args.mode)
          ? args.mode
          : 'meaningful'
      ) as 'meaningful' | 'any' | 'terminal' | 'drained';
      const timeoutMs =
        typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
          ? Math.max(20, Math.min(120_000, Math.floor(args.timeoutMs)))
          : 30_000;
      const maxChars =
        typeof args.maxChars === 'number' && Number.isFinite(args.maxChars)
          ? Math.max(512, Math.min(24_000, Math.floor(args.maxChars)))
          : 8_000;

      const matchesEvent = (ev: SwarmEvent): boolean => {
        if (ev.runId !== runId || ev.seq <= afterSeq) return false;
        if (mode === 'any') return true;
        if (mode === 'meaningful') return MEANINGFUL_WAIT_EVENTS.has(ev.type);
        if (mode === 'terminal') {
          return (
            ev.type === 'RUN_STATUS_CHANGED' &&
            TERMINAL_RUN_STATUSES.has(String(ev.payload?.status ?? ''))
          );
        }
        return false;
      };

      const callerBinding = resolveCallerBinding(execCtx);
      const isBoundWorker = Boolean(callerBinding && !callerBinding.isSupervisor);

      const isConditionMetNow = (): boolean => {
        const run = ledger.getRun(runId);
        if (mode === 'terminal') {
          return Boolean(run && TERMINAL_RUN_STATUSES.has(run.status));
        }
        if (mode === 'drained') {
          const activeCount = isBoundWorker
            ? scheduler.getOccupiedSlotCount()
            : scheduler.getActiveWorkerCount();
          return activeCount === 0 && ledger.getReadyTasks(runId).length === 0;
        }
        const existing = ledger.getEvents(runId, afterSeq, 200);
        return existing.some(matchesEvent);
      };

      const buildResponse = (timedOut: boolean) => {
        const snap = ledger.getStateSnapshot(runId);
        const rawEvents = ledger
          .getEvents(runId, afterSeq, 200)
          .filter((ev) => (mode === 'meaningful' ? MEANINGFUL_WAIT_EVENTS.has(ev.type) : true));

        // Trim events to stay within maxChars budget
        const trimmed: SwarmEvent[] = [];
        let charCount = 2;
        let truncated = false;
        for (const ev of rawEvents) {
          const serialized = JSON.stringify(ev);
          if (charCount + serialized.length + 1 > maxChars && trimmed.length > 0) {
            truncated = true;
            break;
          }
          trimmed.push(ev);
          charCount += serialized.length + 1;
        }
        const allSince = ledger.getEvents(runId, afterSeq, 200);
        const cursorSeq =
          allSince.length > 0 ? allSince[allSince.length - 1].seq : afterSeq;

        return toLosslessJson({
          ok: true,
          runId,
          mode,
          cursorSeq,
          timedOut,
          truncated,
          status: snap.run?.status ?? 'unknown',
          events: trimmed,
          stats: snap.stats,
        });
      };

      // Depth=2 Guardrail #4: Yield waiting parent worker's concurrency slot during swarm_wait
      // so delegated child tasks can acquire slots without pool starvation deadlock.
      const restoreSlot =
        isBoundWorker && callerBinding
          ? scheduler.yieldWorkerSlot(callerBinding.taskId)
          : () => undefined;

      if (isConditionMetNow()) {
        restoreSlot();
        return buildResponse(false);
      }

      return new Promise((resolve) => {
        let settled = false;
        let unsub: (() => void) | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const finish = (timedOut: boolean) => {
          if (settled) return;
          settled = true;
          unsub?.();
          if (timer) clearTimeout(timer);
          execCtx?.signal?.removeEventListener('abort', onAbort);
          restoreSlot();
          resolve(buildResponse(timedOut));
        };

        const onAbort = () => finish(true);
        if (execCtx?.signal?.aborted) {
          finish(true);
          return;
        }
        execCtx?.signal?.addEventListener('abort', onAbort, { once: true });

        unsub = ledger.subscribe((ev) => {
          if (ev.runId !== runId) return;
          if (mode === 'drained') {
            if (isConditionMetNow()) finish(false);
            return;
          }
          if (matchesEvent(ev) || isConditionMetNow()) {
            finish(false);
          }
        });

        timer = setTimeout(() => finish(true), timeoutMs);
        timer.unref?.();
      });
    },
  };

  const swarmOverrideArtifact: DshToolDefinition = {
    name: 'swarm_override_artifact',
    description:
      'Supervisor-only override to unprotect or change the status of a protected/ready artifact with an audited reason.',
    parameters: {
      type: 'object',
      required: ['artifactIdOrPath', 'reason'],
      additionalProperties: false,
      properties: {
        runId: { type: 'string', description: 'Optional run ID (defaults to active run).' },
        artifactIdOrPath: { type: 'string', description: 'Artifact ID or normalized file path.' },
        reason: { type: 'string', description: 'Audited justification for overriding protection.' },
        newStatus: {
          type: 'string',
          enum: ['obsolete', 'in_progress', 'ready', 'protected'],
          description: 'Target artifact status (default: obsolete).',
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: renderJsonOutput,
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: 'SafeSwarm: Override Protected Artifact',
        kind: 'edit',
        rawInput: typeof args?.artifactIdOrPath === 'string' ? args.artifactIdOrPath : undefined,
      };
    },
    async execute(args) {
      const runId =
        typeof args.runId === 'string' && args.runId.trim()
          ? args.runId.trim()
          : ledger.getActiveRunId();
      if (!runId) {
        throw new Error('No active run found.');
      }
      const artifactIdOrPath = String(args.artifactIdOrPath ?? '').trim();
      const reason = String(args.reason ?? '').trim();
      if (!artifactIdOrPath || !reason) {
        throw new Error('artifactIdOrPath and reason are required.');
      }
      const newStatus = (
        typeof args.newStatus === 'string' ? args.newStatus : 'obsolete'
      ) as ArtifactStatus;
      const updated = ledger.overrideArtifact(runId, artifactIdOrPath, reason, newStatus);
      return toLosslessJson({
        ok: true,
        artifactId: updated.artifactId,
        path: updated.path,
        status: updated.status,
        overrideReason: updated.overrideReason,
      });
    },
  };

  const workerMarkReady: DshToolDefinition = {
    name: 'worker_mark_ready',
    description:
      'Mark a file artifact produced by this worker as ready/protected in the MVCC Work Trace so other concurrent workers cannot overwrite or delete it.',
    parameters: {
      type: 'object',
      required: ['path', 'summary'],
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Relative path of the produced artifact.' },
        summary: { type: 'string', description: 'Concise description of what was completed.' },
        status: {
          type: 'string',
          enum: ['ready', 'protected'],
          description: 'Protection level (default: protected).',
        },
        content: {
          type: 'string',
          description: 'Optional file content snapshot if not already on disk.',
        },
        taskId: {
          type: 'string',
          description: 'Optional taskId fallback when sessionId is unavailable.',
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: renderJsonOutput,
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: 'SafeSwarm: Mark Artifact Ready',
        kind: 'edit',
        rawInput: typeof args?.path === 'string' ? args.path : undefined,
      };
    },
    async execute(args, execCtx) {
      const sessionId =
        execCtx?.sessionId ?? execCtx?.agent?.sessionId ?? execCtx?.agent?.session?.id;
      const binding = sessionId ? toolGuard.getBinding(sessionId) : undefined;
      const fallbackHandle =
        !binding && typeof args.taskId === 'string'
          ? scheduler.getActiveHandle(args.taskId)
          : undefined;

      const txId = binding?.txId ?? fallbackHandle?.txId;
      const cwd = binding?.cwd ?? process.cwd();
      if (!txId) {
        throw new Error('worker_mark_ready can only be called by an active SafeSwarm worker.');
      }

      const path = String(args.path ?? '').trim();
      const summary = String(args.summary ?? '').trim();
      if (!path || !summary) {
        throw new Error('path and summary are required.');
      }

      const markStatus: ArtifactStatus =
        args.status === 'ready' ? 'ready' : 'protected';

      let content = typeof args.content === 'string' ? args.content : undefined;
      if (content === undefined) {
        const fullPath = isAbsolute(path) ? path : resolve(cwd, path);
        if (existsSync(fullPath)) {
          content = readFileSync(fullPath, 'utf8');
        }
      }

      const writeEntry = occ.recordWrite(txId, path, content ?? '', summary, {
        markStatus,
        summary,
      });

      return toLosslessJson({
        ok: true,
        txId,
        path: writeEntry.path,
        markStatus: writeEntry.markStatus,
        summary: writeEntry.summary,
      });
    },
  };

  const workerCompleteTask: DshToolDefinition = {
    name: 'worker_complete_task',
    description:
      'Commit this worker task through MVCC/OCC validation (ReadSet/WriteSet + Protected Artifact + AST/Config Contract checks).',
    parameters: {
      type: 'object',
      required: ['summary'],
      additionalProperties: false,
      properties: {
        summary: { type: 'string', description: 'Concise summary of completed work.' },
        taskId: {
          type: 'string',
          description: 'Optional taskId fallback when sessionId is unavailable.',
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: renderJsonOutput,
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: 'SafeSwarm: Complete Worker Task',
        kind: 'other',
        rawInput: typeof args?.summary === 'string' ? args.summary : undefined,
      };
    },
    async execute(args, execCtx) {
      const sessionId =
        execCtx?.sessionId ?? execCtx?.agent?.sessionId ?? execCtx?.agent?.session?.id;
      const binding = sessionId ? toolGuard.getBinding(sessionId) : undefined;
      const taskId =
        binding?.taskId ?? (typeof args.taskId === 'string' ? args.taskId.trim() : '');
      if (!taskId) {
        throw new Error('Cannot resolve active taskId for worker_complete_task.');
      }

      const summary = String(args.summary ?? 'Completed task.').trim();
      return toLosslessJson(await scheduler.completeWorkerTask(taskId, summary, binding?.txId));
    },
  };

  return [
    swarmPlanDag,
    swarmAddTasks,
    swarmDispatch,
    swarmStatus,
    swarmWait,
    swarmOverrideArtifact,
    workerMarkReady,
    workerCompleteTask,
  ];
}

export function registerSwarmTools(deps: RegisterSwarmToolsDeps): Disposer {
  const toolsSvc = deps.ctx.get<DshToolsService>('tools');
  if (!toolsSvc) {
    return () => {};
  }

  const definitions = createSwarmToolDefinitions(deps);
  const disposers: Disposer[] = [];
  for (const def of definitions) {
    disposers.push(toolsSvc.register(def));
  }

  return () => {
    for (const d of disposers.splice(0)) {
      try {
        d();
      } catch {
        // ignore cleanup errors
      }
    }
  };
}
