/**
 * Minimal structural TypeScript interfaces for DeepSeek Harness (DSH) Cordis host APIs.
 *
 * Keeping these structural avoids hard runtime dependencies on internal DSH packages
 * (matching the zero-dependency pattern used by dsh-team-control) while remaining
 * strictly type-safe across DSH 0.2.1 / 0.2.2+.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

export type Disposer = () => void;

export interface DshToolExecContext {
  name: string;
  arguments: Record<string, unknown>;
  agent?: DshAgentInstance;
  sessionId?: string;
  callId?: string;
  /** Non-undefined when called inside PTC / `run_code` sandbox nesting. */
  parent?: unknown;
  cwd?: string;
}

export interface DshToolResult {
  value?: unknown;
  isError?: boolean;
  error?: unknown;
}

export interface DshApprovalRequest {
  toolName: string;
  callId?: string;
  sessionId?: string;
  agent?: DshAgentInstance;
  arguments?: Record<string, unknown>;
}

export type DshApprovalDecision = 'allowed-once' | 'allowed-always' | 'rejected' | undefined;

export interface DshToolOutputBlock {
  type: 'text';
  text: string;
}

export interface DshToolOutputSpec {
  schema: Record<string, unknown>;
  render: (args: Record<string, unknown>, value: unknown) => DshToolOutputBlock[];
  presentationMeta?: (args: Record<string, unknown>, value: unknown) => Record<string, unknown>;
}

export interface DshToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: DshToolOutputSpec;
  execute: (
    args: Record<string, unknown>,
    execCtx?: { agent?: DshAgentInstance; sessionId?: string; callId?: string; signal?: AbortSignal }
  ) => Promise<unknown> | unknown;
  presentCall?: (args: Record<string, unknown>) => Record<string, unknown> | undefined;
}

export interface DshToolsService {
  register(def: DshToolDefinition): Disposer;
  guard?(fn: (exec: DshToolExecContext) => string | undefined): Disposer;
  restrict?(opts: { deny?: string[]; allow?: string[] }): Disposer;
  list?(): Array<{ name: string }>;
}

export interface DshSessionHeader {
  id?: string;
  cwd?: string;
  origin?: string;
}

export interface DshSessionEventLike {
  type?: string;
  data?: Record<string, unknown>;
}

export interface DshSession {
  id: string;
  header?: DshSessionHeader;
  snapshotEvents?(): DshSessionEventLike[];
}

export type SandboxCeilingMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface DshSandboxPolicyService {
  resolve?(req?: unknown): { mode?: SandboxCeilingMode; workspaceRoot?: string } | undefined;
}

export interface DshAgentInstance {
  id?: string;
  sessionId?: string;
  session?: DshSession;
  status?: string;
  model?: { provider?: string; model?: string; reasoningEffort?: string };
  ctx?: {
    tools?: DshToolsService;
  };
  steer?(message: unknown): Promise<void> | void;
  send?(message: unknown): Promise<void> | void;
  notify?(message: unknown): Promise<void> | void;
  abort?(reason?: string): Promise<void> | void;
}

export interface DshAgentsService {
  get?(sessionId: string): DshAgentInstance | undefined;
  list?(): DshAgentInstance[];
}

export type DshPromptContent = DshToolOutputBlock[] | string;

export interface DshSubagentActivationSpec {
  prompt: DshPromptContent;
  label?: string;
  parent?: DshAgentInstance;
  cwd?: string;
  agentOptions?: {
    provider?: string;
    model?: string;
    reasoningEffort?: string;
  };
  agentPreset?: string;
  provider?: string;
  signal?: AbortSignal;
  /** Legacy DSH 0.2.1 nested request shape (only used with startContinuable) */
  request?: {
    prompt: DshPromptContent;
    parent?: DshAgentInstance;
    cwd?: string;
    agentOptions?: {
      provider?: string;
      model?: string;
      reasoningEffort?: string;
    };
    agentPreset?: string;
  };
}

export interface DshSubagentActivation {
  sessionId?: string;
  childSessionId?: string;
  id?: string;
  session?: DshSession;
  agent?: DshAgentInstance;
  result: Promise<unknown>;
  abort?(reason?: string): Promise<void> | void;
}

export interface DshSubagentsService {
  startActivation?(spec: DshSubagentActivationSpec): Promise<DshSubagentActivation>;
  startContinuable?(spec: DshSubagentActivationSpec): Promise<DshSubagentActivation>;
  getProvider?(name: string): unknown;
  listProviders?(): Array<string | { id?: string; name?: string }>;
  sendMessage?(
    senderAgent: DshAgentInstance,
    childSessionId: string,
    content: string,
    opts?: { signal?: AbortSignal }
  ): Promise<unknown>;
  resolveMaxDepth?(): number;
}

export interface DshLlmProviderInfo {
  id: string;
  name?: string;
}

export interface DshLlmModelInfo {
  id: string;
  name?: string;
}

export interface DshLlmService {
  listProviders?(): DshLlmProviderInfo[];
  listModels?(providerId: string): Promise<DshLlmModelInfo[]> | DshLlmModelInfo[];
}

export interface DshWebRoute {
  kind: 'exact' | 'prefix';
  path: string;
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
}

export interface DshWebServerService {
  register(route: DshWebRoute): Disposer;
}

export interface DshConnectionService {
  trustedHosts?: string[];
  requestRejection?(req: IncomingMessage): { status?: number; message?: string } | string | null | undefined;
}

export interface DshWorkingDirectoryService {
  get?(session: DshSession | string | undefined): string | undefined;
}

export interface DshSystemPromptService {
  section?(opts: {
    name: string;
    order?: number;
    text: (params: { agent?: DshAgentInstance }) => string | undefined;
  }): Disposer;
}

export interface DshLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug?(...args: unknown[]): void;
}

/**
 * Minimal Cordis-compatible Context surface.
 * IMPORTANT: Always access optional host services via `ctx.get('serviceName')`,
 * NEVER via direct property access on `ctx` (Cordis Proxy throws on undeclared services).
 */
export interface DshContext {
  get<T = unknown>(name: string): T | undefined;
  on(
    event: string,
    listener: (...args: any[]) => any,
    options?: { prepend?: boolean }
  ): Disposer;
  effect?(fn: () => Disposer | void, label?: string): Disposer;
  logger?(name: string): DshLogger;
  inject?(deps: string[], callback: (ctx: DshContext) => void): Disposer | { dispose(): void };
}
