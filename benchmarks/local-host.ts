import { EventEmitter } from 'node:events';
import type { DshContext, DshSubagentActivationSpec, DshToolDefinition } from '../src/dsh/dsh-types.js';

export class LocalHost implements DshContext {
  readonly tools = new Map<string, DshToolDefinition>();
  private readonly events = new EventEmitter();
  private readonly services = new Map<string, unknown>();

  constructor(run: (spec: DshSubagentActivationSpec, sessionId: string) => Promise<unknown>) {
    this.services.set('tools', {
      register: (tool: DshToolDefinition) => {
        this.tools.set(tool.name, tool);
        return () => this.tools.delete(tool.name);
      },
    });
    this.services.set('subagents', {
      startActivation: async (spec: DshSubagentActivationSpec) => {
        const sessionId = crypto.randomUUID();
        return { sessionId, result: run(spec, sessionId) };
      },
    });
  }

  get<T>(name: string): T | undefined {
    return this.services.get(name) as T | undefined;
  }

  on(event: string, listener: (...args: unknown[]) => void) {
    this.events.on(event, listener);
    return () => { this.events.off(event, listener); };
  }
}
