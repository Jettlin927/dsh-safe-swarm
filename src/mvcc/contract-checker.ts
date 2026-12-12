import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, posix, relative, resolve } from 'node:path';
import type * as tsTypes from 'typescript';
import { normalizePath, sha256 } from '../store/ledger.js';
import type {
  ConfigKeyEntry,
  ConflictDetail,
  WriteEntry,
  ContractLanguage,
  FileContract,
  SymbolCallSite,
  SymbolKind,
  SymbolParam,
  SymbolSignature,
} from '../types.js';

type TsCompiler = typeof tsTypes;

let tsCompilerAttempted = false;
let cachedTsCompiler: TsCompiler | null = null;
let dynamicTsLoadPromise: Promise<boolean> | null = null;

function getTsCompiler(): TsCompiler | null {
  if (!tsCompilerAttempted) {
    tsCompilerAttempted = true;
    try {
      const req = createRequire(import.meta.url);
      const loaded = req('typescript') as TsCompiler | { default?: TsCompiler };
      const candidate =
        loaded && typeof (loaded as TsCompiler).createSourceFile === 'function'
          ? (loaded as TsCompiler)
          : (loaded as { default?: TsCompiler })?.default;
      if (candidate && typeof candidate.createSourceFile === 'function') {
        cachedTsCompiler = candidate;
      }
    } catch {
      cachedTsCompiler = null;
    }
  }
  return cachedTsCompiler;
}

/**
 * Optionally warm up the TypeScript compiler AST extractor via dynamic `import('typescript')`.
 * Cached once; returns `false` cleanly if `typescript` is not installed in the runtime.
 */
export async function loadTypeScriptAstExtractor(): Promise<boolean> {
  if (cachedTsCompiler) return true;
  if (!dynamicTsLoadPromise) {
    dynamicTsLoadPromise = import('typescript')
      .then((mod) => {
        const candidate =
          typeof mod.createSourceFile === 'function'
            ? (mod as unknown as TsCompiler)
            : (mod as unknown as { default?: TsCompiler }).default;
        if (candidate && typeof candidate.createSourceFile === 'function') {
          cachedTsCompiler = candidate;
          tsCompilerAttempted = true;
          return true;
        }
        tsCompilerAttempted = true;
        return false;
      })
      .catch(() => {
        tsCompilerAttempted = true;
        return false;
      });
  }
  return dynamicTsLoadPromise;
}

/**
 * Check whether the real TypeScript compiler AST extractor is currently available.
 */
export function isTypeScriptAstAvailable(): boolean {
  return getTsCompiler() !== null;
}

export function checkTypeScriptChanges(
  root: string,
  worktree: string,
  writes: WriteEntry[],
): ConflictDetail[] {
  return compareTypeScriptProject(root, writes.map(({ path, operation }) => ({
    path, operation, worktree,
  }))).conflicts;
}

export type ProjectChange = Pick<WriteEntry, 'path' | 'operation'> & { worktree: string };

export function compareTypeScriptProject(root: string, writes: ProjectChange[]): {
  typescript: 'checked' | 'no-ts-changes' | 'no-tsconfig' | 'compiler-unavailable' | 'invalid-tsconfig';
  conflicts: ConflictDetail[];
} {
  if (!writes.some(w => detectLanguage(w.path) === 'ts')) {
    return { typescript: 'no-ts-changes', conflicts: [] };
  }
  const configFile = resolve(root, 'tsconfig.json');
  if (!existsSync(configFile)) return { typescript: 'no-tsconfig', conflicts: [] };
  const ts = getTsCompiler();
  if (!ts) return { typescript: 'compiler-unavailable', conflicts: [] };
  const config = ts.readConfigFile(configFile, ts.sys.readFile);
  if (config.error) return { typescript: 'invalid-tsconfig', conflicts: [] };

  const key = (file: string) => {
    const full = resolve(root, file);
    return ts.sys.useCaseSensitiveFileNames ? full : full.toLowerCase();
  };
  const changes = new Map<string, string | undefined>();
  const directories = new Set<string>();
  const additions = new Set<string>();
  for (const write of writes) {
    const path = key(write.path);
    changes.set(path, write.operation === 'delete' ? undefined : resolve(write.worktree, write.path));
    if (write.operation !== 'create') continue;
    additions.add(write.worktree);
    for (let dir = dirname(path); dir !== key(root) && dir !== dirname(dir); dir = dirname(dir)) {
      directories.add(dir);
    }
  }

  const diagnostics = (proposed: boolean) => {
    const parsed = ts.parseJsonConfigFileContent(config.config, {
      ...ts.sys,
      readDirectory(dir, ext, excluded, included, depth) {
        const files = ts.sys.readDirectory(dir, ext, excluded, included, depth);
        if (!proposed || !additions.size) return files;
        const added = [...additions].flatMap(worktree => {
          const other = resolve(worktree, relative(root, dir));
          return ts.sys.readDirectory(other, ext, excluded, included, depth)
            .map(file => resolve(root, relative(worktree, file)))
            .filter(file => changes.has(key(file)));
        });
        return [...new Set([...files, ...added])];
      },
    }, root, { noEmit: true }, configFile);
    const host = ts.createCompilerHost(parsed.options);
    host.getCurrentDirectory = () => root;
    const removed = (file: string) => proposed && changes.has(key(file)) && !changes.get(key(file));
    if (proposed) {
      host.fileExists = file => changes.has(key(file)) ? !removed(file) : ts.sys.fileExists(file);
      host.readFile = file => removed(file) ? undefined : ts.sys.readFile(changes.get(key(file)) ?? file);
      host.directoryExists = dir => directories.has(key(dir)) || ts.sys.directoryExists(dir);
    }
    const program = ts.createProgram({
      rootNames: parsed.fileNames.filter(file => !removed(file)),
      options: parsed.options, projectReferences: parsed.projectReferences, host,
    });
    return [...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics()]
      .filter(d => d.category === ts.DiagnosticCategory.Error && d.file)
      .map(d => {
        const file = d.file!;
        const path = normalizePath(relative(root, file.fileName));
        const start = d.start ?? 0;
        const position = file.getLineAndCharacterOfPosition(start);
        const message = ts.flattenDiagnosticMessageText(d.messageText, '\n');
        const text = file.text.slice(start, start + (d.length ?? 0));
        return {
          key: JSON.stringify([path, d.code, message, text]),
          path,
          message: path + ':' + (position.line + 1) + ':' + (position.character + 1) + ' TS' + d.code + ' ' + message,
        };
      });
  };

  // Count identical diagnostics independently and tolerate line shifts in pre-existing errors.
  const existing = new Map<string, number>();
  for (const item of diagnostics(false)) existing.set(item.key, (existing.get(item.key) ?? 0) + 1);
  const conflicts: ConflictDetail[] = [];
  for (const item of diagnostics(true)) {
    const count = existing.get(item.key) ?? 0;
    if (count) existing.set(item.key, count - 1);
    else conflicts.push({ kind: 'signature_contract_break', path: item.path, message: item.message });
  }
  return { typescript: 'checked', conflicts };
}

export interface ExportBreakingChange {
  symbolName: string;
  reason: string;
  oldSignature: string;
  newSignature?: string;
}

export interface ConfigKeyViolation {
  configKey: string;
  reason: string;
}

export interface CrossFileCallConflict {
  callerPath: string;
  providerPath: string;
  symbolName: string;
  reason: string;
  expectedSignature: string;
  actualUsage: string;
  line: number;
}

export function detectLanguage(filePath: string): ContractLanguage {
  const lower = filePath.toLowerCase();
  if (/\.(ts|tsx|mts|cts)$/.test(lower)) return 'ts';
  if (/\.(js|jsx|mjs|cjs)$/.test(lower)) return 'js';
  if (/\.json$/.test(lower)) return 'json';
  if (/\.(ya?ml)$/.test(lower)) return 'yaml';
  if (/\.py$/.test(lower)) return 'py';
  return 'text';
}

/**
 * Strip JS/TS comments while preserving newlines so line numbers remain accurate.
 */
function stripJsComments(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;

  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : '';

    if (inSingle) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += source[++i];
      } else if (ch === "'") {
        inSingle = false;
      }
      i++;
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += source[++i];
      } else if (ch === '"') {
        inDouble = false;
      }
      i++;
      continue;
    }
    if (inTemplate) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += source[++i];
      } else if (ch === '`') {
        inTemplate = false;
      }
      i++;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      out += ch;
      i++;
      continue;
    }

    // Single-line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    // Multi-line comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }
  return out;
}

/**
 * Split a comma-separated parameter or argument list respecting nested (), <>, [], {}, and strings.
 */
function splitTopLevelCommas(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  const parts: string[] = [];
  let current = '';
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let depthAngle = 0;
  let quote: string | null = null;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < trimmed.length) {
        current += trimmed[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === '{') depthBrace++;
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === '<') depthAngle++;
    else if (ch === '>' && trimmed[i - 1] !== '=') depthAngle = Math.max(0, depthAngle - 1);

    if (
      ch === ',' &&
      depthParen === 0 &&
      depthBracket === 0 &&
      depthBrace === 0 &&
      depthAngle === 0
    ) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseParams(rawParams: string): {
  params: SymbolParam[];
  requiredParamCount: number;
  maxParamCount: number;
} {
  const parts = splitTopLevelCommas(rawParams);
  const params: SymbolParam[] = [];
  let requiredParamCount = 0;
  let hasRest = false;

  for (const part of parts) {
    const cleaned = part.replace(/^(public|private|protected|readonly)\s+/, '').trim();
    const rest = cleaned.startsWith('...');
    if (rest) hasRest = true;
    const withoutRest = rest ? cleaned.slice(3).trim() : cleaned;

    // Detect default value '=' at top level (not inside generics/object types)
    let eqIdx = -1;
    let depth = 0;
    for (let i = 0; i < withoutRest.length; i++) {
      const c = withoutRest[i];
      if (c === '<' || c === '(' || c === '{' || c === '[') depth++;
      else if (c === '>' || c === ')' || c === '}' || c === ']') depth = Math.max(0, depth - 1);
      else if (c === '=' && withoutRest[i + 1] !== '>' && withoutRest[i - 1] !== '=' && depth === 0) {
        eqIdx = i;
        break;
      }
    }
    const hasDefault = eqIdx !== -1;
    const beforeDefault = hasDefault ? withoutRest.slice(0, eqIdx).trim() : withoutRest;

    // Split name[: type]
    const colonIdx = beforeDefault.indexOf(':');
    const rawName = (colonIdx >= 0 ? beforeDefault.slice(0, colonIdx) : beforeDefault).trim();
    const optional = rawName.endsWith('?');
    const name = optional ? rawName.slice(0, -1).trim() : rawName;
    const type = colonIdx >= 0 ? beforeDefault.slice(colonIdx + 1).trim() : undefined;

    params.push({ name, type, optional, hasDefault, rest });
    if (!optional && !hasDefault && !rest) {
      requiredParamCount++;
    }
  }

  return {
    params,
    requiredParamCount,
    maxParamCount: hasRest ? Number.POSITIVE_INFINITY : params.length,
  };
}

function formatParams(params: SymbolParam[]): string {
  return params
    .map((p) => {
      const prefix = p.rest ? '...' : '';
      const opt = p.optional ? '?' : '';
      const typ = p.type ? `: ${p.type}` : '';
      const def = p.hasDefault ? ' = ...' : '';
      return `${prefix}${p.name}${opt}${typ}${def}`;
    })
    .join(', ');
}

function extractBalancedParens(source: string, openIdx: number): { content: string; endIdx: number } | null {
  if (source[openIdx] !== '(') return null;
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIdx; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        return { content: source.slice(openIdx + 1, i), endIdx: i };
      }
    }
  }
  return null;
}

function extractTsJsExports(cleanSource: string): SymbolSignature[] {
  const exports: SymbolSignature[] = [];
  const seen = new Set<string>();

  // 1. export [default] [async] function name<...>(params)[: ReturnType]
  const fnRe = /\bexport\s+(?:default\s+)?(async\s+)?function\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = fnRe.exec(cleanSource)) !== null) {
    const isAsync = Boolean(m[1]);
    const name = m[2];
    const openParenIdx = m.index + m[0].length - 1;
    const paren = extractBalancedParens(cleanSource, openParenIdx);
    if (!paren) continue;

    // Optional return type between ')' and '{' or ';'
    const afterParen = cleanSource.slice(paren.endIdx + 1, paren.endIdx + 200);
    const retMatch = /^\s*:\s*([^\{;=\n]+)/.exec(afterParen);
    const returnType = retMatch ? retMatch[1].trim() : undefined;

    const { params, requiredParamCount, maxParamCount } = parseParams(paren.content);
    const kind: SymbolKind = isAsync ? 'async_function' : 'function';
    const sig = `${isAsync ? 'async ' : ''}function ${name}(${formatParams(params)})${returnType ? `: ${returnType}` : ''}`;

    seen.add(name);
    exports.push({
      name,
      kind,
      isAsync,
      exported: true,
      params,
      requiredParamCount,
      maxParamCount,
      returnType,
      signature: sig,
    });
  }

  // 2. export const/let/var name = [async] (params)[: ReturnType] =>
  const arrowRe =
    /\bexport\s+(const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=]+)?\s*=\s*(async\s+)?(?:<[^>]*>)?\s*\(/g;
  while ((m = arrowRe.exec(cleanSource)) !== null) {
    const name = m[2];
    if (seen.has(name)) continue;
    const isAsync = Boolean(m[3]);
    const openParenIdx = m.index + m[0].length - 1;
    const paren = extractBalancedParens(cleanSource, openParenIdx);
    if (!paren) continue;

    const afterParen = cleanSource.slice(paren.endIdx + 1, paren.endIdx + 200);
    const arrowCheck = /^\s*(?::\s*([^=]+?))?\s*=>/.exec(afterParen);
    if (!arrowCheck) continue;

    const returnType = arrowCheck[1] ? arrowCheck[1].trim() : undefined;
    const { params, requiredParamCount, maxParamCount } = parseParams(paren.content);
    const kind: SymbolKind = isAsync ? 'async_function' : 'function';
    const sig = `${isAsync ? 'async ' : ''}(${formatParams(params)})${returnType ? `: ${returnType}` : ''} =>`;

    seen.add(name);
    exports.push({
      name,
      kind,
      isAsync,
      exported: true,
      params,
      requiredParamCount,
      maxParamCount,
      returnType,
      signature: `${name}: ${sig}`,
    });
  }

  // 3. export interface Name { ... }
  const ifaceRe = /\bexport\s+interface\s+([A-Za-z_$][\w$]*)(?:<[^>]*>)?(?:\s+extends\s+[^\{]+)?\s*\{/g;
  while ((m = ifaceRe.exec(cleanSource)) !== null) {
    const name = m[1];
    if (seen.has(name)) continue;
    const braceStart = m.index + m[0].length - 1;
    let depth = 0;
    let braceEnd = braceStart;
    for (let i = braceStart; i < cleanSource.length; i++) {
      if (cleanSource[i] === '{') depth++;
      else if (cleanSource[i] === '}') {
        depth--;
        if (depth === 0) {
          braceEnd = i;
          break;
        }
      }
    }
    const body = cleanSource
      .slice(braceStart + 1, braceEnd)
      .replace(/\s+/g, ' ')
      .trim();
    seen.add(name);
    exports.push({
      name,
      kind: 'interface',
      isAsync: false,
      exported: true,
      params: [],
      requiredParamCount: 0,
      maxParamCount: 0,
      signature: `interface ${name} { ${body} }`,
    });
  }

  // 4. export type Name = ...
  const typeRe = /\bexport\s+type\s+([A-Za-z_$][\w$]*)(?:<[^>]*>)?\s*=\s*([^;]+);?/g;
  while ((m = typeRe.exec(cleanSource)) !== null) {
    const name = m[1];
    if (seen.has(name)) continue;
    const rhs = m[2].replace(/\s+/g, ' ').trim();
    seen.add(name);
    exports.push({
      name,
      kind: 'type',
      isAsync: false,
      exported: true,
      params: [],
      requiredParamCount: 0,
      maxParamCount: 0,
      signature: `type ${name} = ${rhs}`,
    });
  }

  // 5. export class Name
  const classRe = /\bexport\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/g;
  while ((m = classRe.exec(cleanSource)) !== null) {
    const name = m[1];
    if (seen.has(name)) continue;
    seen.add(name);
    exports.push({
      name,
      kind: 'class',
      isAsync: false,
      exported: true,
      params: [],
      requiredParamCount: 0,
      maxParamCount: 0,
      signature: `class ${name}`,
    });
  }

  // 6. export const/let/var non-arrow values
  const valRe = /\bexport\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/g;
  while ((m = valRe.exec(cleanSource)) !== null) {
    const kind = m[1] as SymbolKind;
    const name = m[2];
    if (seen.has(name)) continue;
    seen.add(name);
    exports.push({
      name,
      kind,
      isAsync: false,
      exported: true,
      params: [],
      requiredParamCount: 0,
      maxParamCount: 0,
      signature: `${kind} ${name}`,
    });
  }

  // 7. export default [async] function (...) (anonymous default function)
  const anonDefaultFnRe = /\bexport\s+default\s+(async\s+)?function\s*(?:<[^>]*>)?\s*\(/g;
  while ((m = anonDefaultFnRe.exec(cleanSource)) !== null) {
    if (seen.has('default')) continue;
    const isAsync = Boolean(m[1]);
    const openParenIdx = m.index + m[0].length - 1;
    const paren = extractBalancedParens(cleanSource, openParenIdx);
    if (!paren) continue;
    const afterParen = cleanSource.slice(paren.endIdx + 1, paren.endIdx + 200);
    const retMatch = /^\s*:\s*([^\{;=\n]+)/.exec(afterParen);
    const returnType = retMatch ? retMatch[1].trim() : undefined;
    const { params, requiredParamCount, maxParamCount } = parseParams(paren.content);
    const kind: SymbolKind = isAsync ? 'async_function' : 'function';
    seen.add('default');
    exports.push({
      name: 'default',
      kind,
      isAsync,
      exported: true,
      params,
      requiredParamCount,
      maxParamCount,
      returnType,
      signature: `default ${isAsync ? 'async ' : ''}function(${formatParams(params)})${returnType ? `: ${returnType}` : ''}`,
    });
  }

  // 8. export default class { ... } (anonymous default class)
  if (!seen.has('default') && /\bexport\s+default\s+(?:abstract\s+)?class\s*\{/.test(cleanSource)) {
    seen.add('default');
    exports.push({
      name: 'default',
      kind: 'class',
      isAsync: false,
      exported: true,
      params: [],
      requiredParamCount: 0,
      maxParamCount: 0,
      signature: 'default class',
    });
  }

  // Build lookup of local (non-exported) function declarations for `export { foo, bar as baz }`
  const localFns = new Map<string, Omit<SymbolSignature, 'name' | 'exported'>>();
  const localFnRe = /(?:^|[;\n}])\s*(async\s+)?function\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/g;
  while ((m = localFnRe.exec(cleanSource)) !== null) {
    const isAsync = Boolean(m[1]);
    const localName = m[2];
    const openParenIdx = m.index + m[0].length - 1;
    const paren = extractBalancedParens(cleanSource, openParenIdx);
    if (!paren) continue;
    const afterParen = cleanSource.slice(paren.endIdx + 1, paren.endIdx + 200);
    const retMatch = /^\s*:\s*([^\{;=\n]+)/.exec(afterParen);
    const returnType = retMatch ? retMatch[1].trim() : undefined;
    const { params, requiredParamCount, maxParamCount } = parseParams(paren.content);
    const kind: SymbolKind = isAsync ? 'async_function' : 'function';
    localFns.set(localName, {
      kind,
      isAsync,
      params,
      requiredParamCount,
      maxParamCount,
      returnType,
      signature: `${isAsync ? 'async ' : ''}function ${localName}(${formatParams(params)})${returnType ? `: ${returnType}` : ''}`,
    });
  }

  // 9. Named export lists & re-exports: `export { foo, bar as baz } [from './mod']`
  const exportListRe = /\bexport\s+(?:type\s+)?\{([\s\S]*?)\}(?:\s+from\s+['"]([^'"]+)['"])?/g;
  while ((m = exportListRe.exec(cleanSource)) !== null) {
    const body = m[1];
    const fromSpec = m[2]?.trim();
    const items = body
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const item of items) {
      const cleaned = item.replace(/^type\s+/, '').trim();
      const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
      const localName = asMatch ? asMatch[1] : cleaned;
      const exportedName = asMatch ? asMatch[2] : cleaned;
      if (!/^[A-Za-z_$][\w$]*$/.test(exportedName) || seen.has(exportedName)) continue;

      const localSig = !fromSpec ? localFns.get(localName) : undefined;
      seen.add(exportedName);
      if (localSig) {
        exports.push({
          ...localSig,
          name: exportedName,
          exported: true,
          signature: localSig.signature.replace(`function ${localName}(`, `function ${exportedName}(`),
        });
      } else {
        exports.push({
          name: exportedName,
          kind: 'const',
          isAsync: false,
          exported: true,
          params: [],
          requiredParamCount: 0,
          maxParamCount: 0,
          signature: fromSpec
            ? `re-export ${exportedName} from '${fromSpec}'`
            : `export ${exportedName}`,
        });
      }
    }
  }

  // 10. Wildcard re-export: `export * [as ns] from './mod'`
  const exportStarRe = /\bexport\s+\*(?:\s+as\s+([A-Za-z_$][\w$]*))?\s+from\s+['"]([^'"]+)['"]/g;
  while ((m = exportStarRe.exec(cleanSource)) !== null) {
    const nsName = m[1] ?? `*:${m[2]}`;
    if (seen.has(nsName)) continue;
    seen.add(nsName);
    exports.push({
      name: nsName,
      kind: 'const',
      isAsync: false,
      exported: true,
      params: [],
      requiredParamCount: 0,
      maxParamCount: 0,
      signature: m[1] ? `export * as ${m[1]} from '${m[2]}'` : `export * from '${m[2]}'`,
    });
  }

  return exports;
}

function parsePythonParams(rawParams: string): {
  params: SymbolParam[];
  requiredParamCount: number;
  maxParamCount: number;
} {
  const parts = splitTopLevelCommas(rawParams);
  const params: SymbolParam[] = [];
  let requiredParamCount = 0;
  let hasVariadic = false;

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed || trimmed === '/' || trimmed === '*') continue;
    const isKwargs = trimmed.startsWith('**');
    const isArgs = !isKwargs && trimmed.startsWith('*');
    if (isArgs || isKwargs) hasVariadic = true;

    const noStars = isKwargs ? trimmed.slice(2).trim() : isArgs ? trimmed.slice(1).trim() : trimmed;
    const eqIdx = noStars.indexOf('=');
    const hasDefault = eqIdx !== -1;
    const beforeDefault = hasDefault ? noStars.slice(0, eqIdx).trim() : noStars;
    const colonIdx = beforeDefault.indexOf(':');
    const name = (colonIdx >= 0 ? beforeDefault.slice(0, colonIdx) : beforeDefault).trim();
    const type = colonIdx >= 0 ? beforeDefault.slice(colonIdx + 1).trim() : undefined;

    params.push({
      name,
      type,
      optional: hasDefault,
      hasDefault,
      rest: isArgs || isKwargs,
    });
    if (!hasDefault && !isArgs && !isKwargs) {
      requiredParamCount++;
    }
  }

  return {
    params,
    requiredParamCount,
    maxParamCount: hasVariadic ? Number.POSITIVE_INFINITY : params.length,
  };
}

function extractPythonExports(source: string): SymbolSignature[] {
  const exports: SymbolSignature[] = [];
  const seen = new Set<string>();
  const lines = source.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/#.*$/, '');
    // Top-level (column 0) def or async def
    const m = /^(async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/.exec(line);
    if (!m) continue;

    const isAsync = Boolean(m[1]);
    const name = m[2];
    if (seen.has(name)) continue;

    // Collect multi-line signature if needed
    let sigChunk = line;
    let j = i;
    while (!sigChunk.includes('):') && !/\)[\s]*->[\s]*[^:]+:/.test(sigChunk) && j + 1 < lines.length && j - i < 12) {
      j++;
      sigChunk += ' ' + lines[j].replace(/#.*$/, '').trim();
    }
    const openIdx = sigChunk.indexOf('(');
    const paren = extractBalancedParens(sigChunk, openIdx);
    if (!paren) continue;

    const afterParen = sigChunk.slice(paren.endIdx + 1);
    const retMatch = /^\s*->\s*([^:]+):/.exec(afterParen);
    const returnType = retMatch ? retMatch[1].trim() : undefined;

    const { params, requiredParamCount, maxParamCount } = parsePythonParams(paren.content);
    const kind: SymbolKind = isAsync ? 'async_function' : 'function';
    const sig = `${isAsync ? 'async ' : ''}def ${name}(${formatParams(params)})${returnType ? ` -> ${returnType}` : ''}`;

    seen.add(name);
    exports.push({
      name,
      kind,
      isAsync,
      exported: true,
      params,
      requiredParamCount,
      maxParamCount,
      returnType,
      signature: sig,
    });
  }

  return exports;
}

function extractTsJsImports(cleanSource: string): {
  imports: Record<string, string[]>;
  localAliasToImported: Map<string, { specifier: string; importedName: string }>;
  namespaceAliases: Map<string, string>;
} {
  const imports: Record<string, string[]> = {};
  const localAliasToImported = new Map<string, { specifier: string; importedName: string }>();
  const namespaceAliases = new Map<string, string>();

  const importRe = /\bimport\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(cleanSource)) !== null) {
    const clause = m[1].trim();
    const specifier = m[2].trim();
    if (!imports[specifier]) imports[specifier] = [];

    // Named imports: { a, b as c }
    const namedMatch = /\{([\s\S]*?)\}/.exec(clause);
    if (namedMatch) {
      const items = namedMatch[1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const item of items) {
        const cleaned = item.replace(/^type\s+/, '').trim();
        const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
        if (asMatch) {
          imports[specifier].push(asMatch[1]);
          localAliasToImported.set(asMatch[2], { specifier, importedName: asMatch[1] });
        } else if (/^[A-Za-z_$][\w$]*$/.test(cleaned)) {
          imports[specifier].push(cleaned);
          localAliasToImported.set(cleaned, { specifier, importedName: cleaned });
        }
      }
    }

    // Namespace import: * as ns
    const nsMatch = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause);
    if (nsMatch) {
      namespaceAliases.set(nsMatch[1], specifier);
      imports[specifier].push('*');
    }
  }

  return { imports, localAliasToImported, namespaceAliases };
}

function extractCallSites(
  cleanSource: string,
  trackedSymbols: Map<string, { specifier: string; importedName: string }>,
  namespaceAliases: Map<string, string>,
): SymbolCallSite[] {
  const sites: SymbolCallSite[] = [];
  if (trackedSymbols.size === 0 && namespaceAliases.size === 0) return sites;

  const callRe = /(await\s+)?(?:([A-Za-z_$][\w$]*)\s*\.\s*)?([A-Za-z_$][\w$]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(cleanSource)) !== null) {
    const awaited = Boolean(m[1]);
    const ns = m[2];
    const callee = m[3];

    // Skip declaration headers like `function foo(` or `import`
    const prefixStart = Math.max(0, m.index - 20);
    const prefix = cleanSource.slice(prefixStart, m.index);
    if (/\bfunction\s+$/.test(prefix) || /\b(if|for|while|switch|catch)\s*$/.test(callee)) {
      continue;
    }

    const direct = ns ? undefined : trackedSymbols.get(callee);
    const specifier = ns ? namespaceAliases.get(ns) : direct?.specifier;
    if (!specifier) continue;

    const openParenIdx = m.index + m[0].length - 1;
    const paren = extractBalancedParens(cleanSource, openParenIdx);
    if (!paren) continue;

    const args = splitTopLevelCommas(paren.content);
    const line = cleanSource.slice(0, m.index).split('\n').length;
    sites.push({
      callee: direct?.importedName ?? callee,
      specifier,
      argCount: args.length,
      awaited,
      line,
    });
  }
  return sites;
}

function getJsonValueType(val: unknown): ConfigKeyEntry['valueType'] {
  if (val === null) return 'null';
  if (Array.isArray(val)) return 'array';
  const t = typeof val;
  if (t === 'string' || t === 'number' || t === 'boolean') return t;
  return 'object';
}

function extractJsonKeys(content: string): ConfigKeyEntry[] {
  try {
    const parsed = JSON.parse(content) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const entries: ConfigKeyEntry[] = [];
    const walk = (obj: Record<string, unknown>, prefix: string, depth: number) => {
      for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k;
        entries.push({
          key,
          valueType: getJsonValueType(v),
          valueHash: sha256(JSON.stringify(v)),
        });
        if (depth < 2 && v && typeof v === 'object' && !Array.isArray(v)) {
          walk(v as Record<string, unknown>, key, depth + 1);
        }
      }
    };
    walk(parsed as Record<string, unknown>, '', 1);
    return entries;
  } catch {
    return [];
  }
}

function extractYamlKeys(content: string): ConfigKeyEntry[] {
  const entries: ConfigKeyEntry[] = [];
  const stack: Array<{ indent: number; key: string }> = [];
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const stripped = rawLine.replace(/#.*$/, '');
    if (!stripped.trim()) continue;
    const match = /^(\s*)([A-Za-z0-9_.-]+)\s*:(.*)$/.exec(stripped);
    if (!match) continue;

    const indent = match[1].length;
    const keyPart = match[2].trim();
    const valPart = match[3].trim();

    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const fullKey = stack.length > 0 ? `${stack.map((s) => s.key).join('.')}.${keyPart}` : keyPart;
    stack.push({ indent, key: keyPart });

    if (stack.length <= 2) {
      let valueType: ConfigKeyEntry['valueType'] = 'string';
      if (!valPart) valueType = 'object';
      else if (valPart === 'null' || valPart === '~') valueType = 'null';
      else if (valPart === 'true' || valPart === 'false') valueType = 'boolean';
      else if (/^-?\d+(\.\d+)?$/.test(valPart)) valueType = 'number';
      else if (valPart.startsWith('[')) valueType = 'array';

      entries.push({
        key: fullKey,
        valueType,
        valueHash: sha256(valPart),
      });
    }
  }
  return entries;
}

function collapseWs(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function resolveTsScriptKind(ts: TsCompiler, filePath: string): tsTypes.ScriptKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.(js|mjs|cjs)$/.test(lower)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function hasTsModifier(ts: TsCompiler, node: tsTypes.Node, kind: tsTypes.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some((m) => m.kind === kind));
}

function extractTsAstParams(
  parameters: tsTypes.NodeArray<tsTypes.ParameterDeclaration>,
  sf: tsTypes.SourceFile
): {
  params: SymbolParam[];
  requiredParamCount: number;
  maxParamCount: number;
} {
  const params: SymbolParam[] = [];
  let requiredParamCount = 0;
  let hasRest = false;

  for (const p of parameters) {
    const rest = Boolean(p.dotDotDotToken);
    if (rest) hasRest = true;
    const optional = Boolean(p.questionToken);
    const hasDefault = Boolean(p.initializer);
    const name = collapseWs(p.name.getText(sf));
    const type = p.type ? collapseWs(p.type.getText(sf)) : undefined;

    params.push({ name, type, optional, hasDefault, rest });
    if (!optional && !hasDefault && !rest) {
      requiredParamCount++;
    }
  }

  return {
    params,
    requiredParamCount,
    maxParamCount: hasRest ? Number.POSITIVE_INFINITY : params.length,
  };
}

function formatTsTypeParams(
  typeParams: tsTypes.NodeArray<tsTypes.TypeParameterDeclaration> | undefined,
  sf: tsTypes.SourceFile
): string {
  if (!typeParams || typeParams.length === 0) return '';
  return `<${typeParams.map((tp) => collapseWs(tp.getText(sf))).join(', ')}>`;
}

/**
 * Exact TypeScript Compiler API AST extractor for TS/JS files.
 * Handles multi-line signatures, nested generic constraints, arrow functions, classes,
 * interfaces, type aliases, named export lists, re-exports, and accurate call sites.
 */
function extractTsJsContractWithAst(
  ts: TsCompiler,
  normPath: string,
  language: ContractLanguage,
  contentHash: string,
  content: string
): FileContract {
  const sf = ts.createSourceFile(
    normPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    resolveTsScriptKind(ts, normPath)
  );

  const exports: SymbolSignature[] = [];
  const seenExports = new Set<string>();
  const localFns = new Map<string, Omit<SymbolSignature, 'name' | 'exported'>>();
  const imports: Record<string, string[]> = {};
  const localAliasToImported = new Map<string, { specifier: string; importedName: string }>();
  const namespaceAliases = new Map<string, string>();

  for (const stmt of sf.statements) {
    // 1. Imports
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const specifier = stmt.moduleSpecifier.text.trim();
      if (!imports[specifier]) imports[specifier] = [];
      const clause = stmt.importClause;
      if (clause) {
        if (clause.name) {
          const local = clause.name.text;
          imports[specifier].push('default');
          localAliasToImported.set(local, { specifier, importedName: 'default' });
        }
        const bindings = clause.namedBindings;
        if (bindings) {
          if (ts.isNamespaceImport(bindings)) {
            namespaceAliases.set(bindings.name.text, specifier);
            imports[specifier].push('*');
          } else if (ts.isNamedImports(bindings)) {
            for (const el of bindings.elements) {
              const importedName = el.propertyName ? el.propertyName.text : el.name.text;
              const localName = el.name.text;
              imports[specifier].push(importedName);
              localAliasToImported.set(localName, { specifier, importedName });
            }
          }
        }
      }
      continue;
    }

    const isExported = hasTsModifier(ts, stmt, ts.SyntaxKind.ExportKeyword);
    const isDefault = hasTsModifier(ts, stmt, ts.SyntaxKind.DefaultKeyword);

    // 2. Function declarations (exported or local for `export { fn }`)
    if (ts.isFunctionDeclaration(stmt)) {
      const isAsync = hasTsModifier(ts, stmt, ts.SyntaxKind.AsyncKeyword);
      const { params, requiredParamCount, maxParamCount } = extractTsAstParams(stmt.parameters, sf);
      const returnType = stmt.type ? collapseWs(stmt.type.getText(sf)) : undefined;
      const typeParams = formatTsTypeParams(stmt.typeParameters, sf);
      const kind: SymbolKind = isAsync ? 'async_function' : 'function';
      const fnName = stmt.name?.text;

      if (isExported) {
        const exportName = fnName ?? (isDefault ? 'default' : undefined);
        if (exportName && !seenExports.has(exportName)) {
          seenExports.add(exportName);
          const signature =
            !fnName && isDefault
              ? `default ${isAsync ? 'async ' : ''}function${typeParams}(${formatParams(params)})${returnType ? `: ${returnType}` : ''}`
              : `${isAsync ? 'async ' : ''}function ${exportName}${typeParams}(${formatParams(params)})${returnType ? `: ${returnType}` : ''}`;
          exports.push({
            name: exportName,
            kind,
            isAsync,
            exported: true,
            params,
            requiredParamCount,
            maxParamCount,
            returnType,
            signature,
          });
        }
      } else if (fnName) {
        localFns.set(fnName, {
          kind,
          isAsync,
          params,
          requiredParamCount,
          maxParamCount,
          returnType,
          signature: `${isAsync ? 'async ' : ''}function ${fnName}${typeParams}(${formatParams(params)})${returnType ? `: ${returnType}` : ''}`,
        });
      }
      continue;
    }

    // 3. Variable statements (exported arrow/function expressions or const/let/var, plus local arrow fns)
    if (ts.isVariableStatement(stmt)) {
      const flags = stmt.declarationList.flags;
      const varKind: SymbolKind =
        (flags & ts.NodeFlags.Const) !== 0
          ? 'const'
          : (flags & ts.NodeFlags.Let) !== 0
            ? 'let'
            : 'var';

      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        const init = decl.initializer;

        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          const isAsync = hasTsModifier(ts, init, ts.SyntaxKind.AsyncKeyword);
          const { params, requiredParamCount, maxParamCount } = extractTsAstParams(init.parameters, sf);
          const returnType = init.type ? collapseWs(init.type.getText(sf)) : undefined;
          const typeParams = formatTsTypeParams(init.typeParameters, sf);
          const kind: SymbolKind = isAsync ? 'async_function' : 'function';
          const sigBody = `${isAsync ? 'async ' : ''}${typeParams}(${formatParams(params)})${returnType ? `: ${returnType}` : ''} =>`;

          if (isExported) {
            if (!seenExports.has(name)) {
              seenExports.add(name);
              exports.push({
                name,
                kind,
                isAsync,
                exported: true,
                params,
                requiredParamCount,
                maxParamCount,
                returnType,
                signature: `${name}: ${sigBody}`,
              });
            }
          } else {
            localFns.set(name, {
              kind,
              isAsync,
              params,
              requiredParamCount,
              maxParamCount,
              returnType,
              signature: `${name}: ${sigBody}`,
            });
          }
        } else if (isExported && !seenExports.has(name)) {
          seenExports.add(name);
          exports.push({
            name,
            kind: varKind,
            isAsync: false,
            exported: true,
            params: [],
            requiredParamCount: 0,
            maxParamCount: 0,
            signature: `${varKind} ${name}`,
          });
        }
      }
      continue;
    }

    // 4. Exported interface
    if (ts.isInterfaceDeclaration(stmt) && isExported) {
      const name = stmt.name.text;
      if (!seenExports.has(name)) {
        seenExports.add(name);
        const typeParams = formatTsTypeParams(stmt.typeParameters, sf);
        const body = stmt.members.map((mem) => collapseWs(mem.getText(sf))).join(' ');
        exports.push({
          name,
          kind: 'interface',
          isAsync: false,
          exported: true,
          params: [],
          requiredParamCount: 0,
          maxParamCount: 0,
          signature: `interface ${name}${typeParams} { ${body} }`,
        });
      }
      continue;
    }

    // 5. Exported type alias
    if (ts.isTypeAliasDeclaration(stmt) && isExported) {
      const name = stmt.name.text;
      if (!seenExports.has(name)) {
        seenExports.add(name);
        const typeParams = formatTsTypeParams(stmt.typeParameters, sf);
        const rhs = collapseWs(stmt.type.getText(sf));
        exports.push({
          name,
          kind: 'type',
          isAsync: false,
          exported: true,
          params: [],
          requiredParamCount: 0,
          maxParamCount: 0,
          signature: `type ${name}${typeParams} = ${rhs}`,
        });
      }
      continue;
    }

    // 6. Exported class
    if (ts.isClassDeclaration(stmt) && isExported) {
      const className = stmt.name?.text;
      const exportName = className ?? (isDefault ? 'default' : undefined);
      if (exportName && !seenExports.has(exportName)) {
        seenExports.add(exportName);
        exports.push({
          name: exportName,
          kind: 'class',
          isAsync: false,
          exported: true,
          params: [],
          requiredParamCount: 0,
          maxParamCount: 0,
          signature: !className && isDefault ? 'default class' : `class ${exportName}`,
        });
      }
      continue;
    }

    // 7. Named export lists & re-exports: `export { a, b as c } [from './mod']` & `export * [as ns] from './mod'`
    if (ts.isExportDeclaration(stmt)) {
      const fromSpec =
        stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
          ? stmt.moduleSpecifier.text.trim()
          : undefined;
      const clause = stmt.exportClause;
      if (!clause && fromSpec) {
        const key = `*:${fromSpec}`;
        if (!seenExports.has(key)) {
          seenExports.add(key);
          exports.push({
            name: key,
            kind: 'const',
            isAsync: false,
            exported: true,
            params: [],
            requiredParamCount: 0,
            maxParamCount: 0,
            signature: `export * from '${fromSpec}'`,
          });
        }
      } else if (clause && ts.isNamespaceExport(clause) && fromSpec) {
        const nsName = clause.name.text;
        if (!seenExports.has(nsName)) {
          seenExports.add(nsName);
          exports.push({
            name: nsName,
            kind: 'const',
            isAsync: false,
            exported: true,
            params: [],
            requiredParamCount: 0,
            maxParamCount: 0,
            signature: `export * as ${nsName} from '${fromSpec}'`,
          });
        }
      } else if (clause && ts.isNamedExports(clause)) {
        for (const el of clause.elements) {
          const localName = el.propertyName ? el.propertyName.text : el.name.text;
          const exportedName = el.name.text;
          if (seenExports.has(exportedName)) continue;
          seenExports.add(exportedName);

          const localSig = !fromSpec ? localFns.get(localName) : undefined;
          if (localSig) {
            exports.push({
              ...localSig,
              name: exportedName,
              exported: true,
              signature: localSig.signature
                .replace(`function ${localName}(`, `function ${exportedName}(`)
                .replace(new RegExp(`^${localName}:`), `${exportedName}:`),
            });
          } else {
            exports.push({
              name: exportedName,
              kind: 'const',
              isAsync: false,
              exported: true,
              params: [],
              requiredParamCount: 0,
              maxParamCount: 0,
              signature: fromSpec
                ? `re-export ${exportedName} from '${fromSpec}'`
                : `export ${exportedName}`,
            });
          }
        }
      }
    }
  }

  // 8. Call sites via full AST traversal
  const callSites: SymbolCallSite[] = [];
  if (localAliasToImported.size > 0 || namespaceAliases.size > 0) {
    const isAwaitedCall = (node: tsTypes.Node): boolean => {
      let curr: tsTypes.Node | undefined = node.parent;
      while (curr && ts.isParenthesizedExpression(curr)) {
        curr = curr.parent;
      }
      return Boolean(curr && ts.isAwaitExpression(curr));
    };

    const visit = (node: tsTypes.Node): void => {
      if (ts.isCallExpression(node)) {
        let calleeName: string | undefined;
        let specifier: string | undefined;
        if (ts.isIdentifier(node.expression)) {
          const aliasInfo = localAliasToImported.get(node.expression.text);
          if (aliasInfo) {
            calleeName = aliasInfo.importedName;
            specifier = aliasInfo.specifier;
          }
        } else if (
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          namespaceAliases.has(node.expression.expression.text)
        ) {
          calleeName = node.expression.name.text;
          specifier = namespaceAliases.get(node.expression.expression.text);
        }

        if (calleeName) {
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          callSites.push({
            callee: calleeName,
            specifier,
            argCount: node.arguments.length,
            awaited: isAwaitedCall(node),
            line: pos.line + 1,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  return {
    path: normPath,
    language,
    contentHash,
    exports,
    configKeys: [],
    imports,
    callSites,
  };
}

export function extractFileContract(filePath: string, content: string): FileContract {
  const normPath = normalizePath(filePath);
  const language = detectLanguage(normPath);
  const contentHash = sha256(content);

  if (language === 'ts' || language === 'js') {
    const ts = getTsCompiler();
    if (ts) {
      try {
        return extractTsJsContractWithAst(ts, normPath, language, contentHash, content);
      } catch {
        // Fall back seamlessly to comment-safe regex extractor
      }
    }
    const clean = stripJsComments(content);
    const exports = extractTsJsExports(clean);
    const { imports, localAliasToImported, namespaceAliases } = extractTsJsImports(clean);
    const callSites = extractCallSites(clean, localAliasToImported, namespaceAliases);
    return {
      path: normPath,
      language,
      contentHash,
      exports,
      configKeys: [],
      imports,
      callSites,
    };
  }

  if (language === 'json') {
    return {
      path: normPath,
      language,
      contentHash,
      exports: [],
      configKeys: extractJsonKeys(content),
      imports: {},
      callSites: [],
    };
  }

  if (language === 'yaml') {
    return {
      path: normPath,
      language,
      contentHash,
      exports: [],
      configKeys: extractYamlKeys(content),
      imports: {},
      callSites: [],
    };
  }

  if (language === 'py') {
    return {
      path: normPath,
      language,
      contentHash,
      exports: extractPythonExports(content),
      configKeys: [],
      imports: {},
      callSites: [],
    };
  }

  return {
    path: normPath,
    language,
    contentHash,
    exports: [],
    configKeys: [],
    imports: {},
    callSites: [],
  };
}

/**
 * Detect breaking changes in exported symbols between an older committed contract and a new version.
 */
export function detectExportBreakingChanges(
  oldContract: FileContract,
  newContract: FileContract,
): ExportBreakingChange[] {
  const changes: ExportBreakingChange[] = [];
  const newByName = new Map(newContract.exports.map((e) => [e.name, e]));

  for (const oldSym of oldContract.exports) {
    const newSym = newByName.get(oldSym.name);
    if (!newSym) {
      changes.push({
        symbolName: oldSym.name,
        reason: `Exported ${oldSym.kind} '${oldSym.name}' was removed`,
        oldSignature: oldSym.signature,
      });
      continue;
    }

    if (
      (oldSym.kind === 'function' || oldSym.kind === 'async_function') &&
      (newSym.kind === 'function' || newSym.kind === 'async_function')
    ) {
      if (oldSym.isAsync !== newSym.isAsync) {
        changes.push({
          symbolName: oldSym.name,
          reason: `Async modifier changed on '${oldSym.name}' (${oldSym.isAsync ? 'async -> sync' : 'sync -> async'})`,
          oldSignature: oldSym.signature,
          newSignature: newSym.signature,
        });
        continue;
      }
      if (newSym.requiredParamCount > oldSym.requiredParamCount) {
        changes.push({
          symbolName: oldSym.name,
          reason: `Required parameters increased on '${oldSym.name}' (${oldSym.requiredParamCount} -> ${newSym.requiredParamCount})`,
          oldSignature: oldSym.signature,
          newSignature: newSym.signature,
        });
        continue;
      }
      if (newSym.maxParamCount < oldSym.maxParamCount) {
        changes.push({
          symbolName: oldSym.name,
          reason: `Maximum parameters decreased on '${oldSym.name}' (${oldSym.maxParamCount} -> ${newSym.maxParamCount})`,
          oldSignature: oldSym.signature,
          newSignature: newSym.signature,
        });
        continue;
      }
      if (oldSym.returnType && newSym.returnType && oldSym.returnType !== newSym.returnType) {
        changes.push({
          symbolName: oldSym.name,
          reason: `Return type changed on '${oldSym.name}' (${oldSym.returnType} -> ${newSym.returnType})`,
          oldSignature: oldSym.signature,
          newSignature: newSym.signature,
        });
        continue;
      }
    } else if (oldSym.signature !== newSym.signature) {
      changes.push({
        symbolName: oldSym.name,
        reason: `Exported ${oldSym.kind} '${oldSym.name}' signature changed`,
        oldSignature: oldSym.signature,
        newSignature: newSym.signature,
      });
    }
  }

  return changes;
}

/**
 * Detect deletion of protected JSON/YAML config keys ("coffee not thrown away" at key level).
 */
export function detectConfigKeyViolations(
  oldContract: FileContract,
  newContract: FileContract,
): ConfigKeyViolation[] {
  const violations: ConfigKeyViolation[] = [];
  if (oldContract.configKeys.length === 0) return violations;

  const newKeys = new Set(newContract.configKeys.map((k) => k.key));
  for (const oldKey of oldContract.configKeys) {
    if (!newKeys.has(oldKey.key)) {
      violations.push({
        configKey: oldKey.key,
        reason: `Protected config key '${oldKey.key}' was deleted from '${oldContract.path}'`,
      });
    }
  }
  return violations;
}

function stripJsTsExt(p: string): string {
  return p.replace(/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, '');
}

/**
 * Check whether an import specifier inside `callerPath` resolves to `providerPath`.
 */
export function importMatchesPath(
  callerPath: string,
  importSpecifier: string,
  providerPath: string,
): boolean {
  const normProvider = stripJsTsExt(normalizePath(providerPath));
  if (importSpecifier.startsWith('.')) {
    const callerDir = posix.dirname(normalizePath(callerPath));
    const resolved = stripJsTsExt(normalizePath(posix.join(callerDir, importSpecifier)));
    return (
      resolved === normProvider ||
      `${resolved}/index` === normProvider
    );
  }
  // Package/alias fallback: match suffix
  const cleanSpec = stripJsTsExt(normalizePath(importSpecifier));
  return normProvider === cleanSpec || normProvider.endsWith(`/${cleanSpec}`);
}

/**
 * Cross-file semantic contract verification:
 * Checks whether calls in `callerContract` are compatible with the latest committed `providerContract`.
 */
export function detectCrossFileCallConflicts(
  callerContract: FileContract,
  providerContract: FileContract,
): CrossFileCallConflict[] {
  const conflicts: CrossFileCallConflict[] = [];
  if (
    (callerContract.language !== 'ts' && callerContract.language !== 'js') ||
    (providerContract.language !== 'ts' && providerContract.language !== 'js')
  ) {
    return conflicts;
  }

  const providerExports = new Map(providerContract.exports.map((e) => [e.name, e]));

  for (const [specifier, importedNames] of Object.entries(callerContract.imports)) {
    if (!importMatchesPath(callerContract.path, specifier, providerContract.path)) {
      continue;
    }

    const symbols = new Set(importedNames);
    if (symbols.delete('*')) {
      for (const call of callerContract.callSites) {
        if (call.specifier === specifier) symbols.add(call.callee);
      }
    }
    for (const symName of symbols) {
      const exported = providerExports.get(symName);
      if (!exported) {
        conflicts.push({
          callerPath: callerContract.path,
          providerPath: providerContract.path,
          symbolName: symName,
          reason: `Imported symbol '${symName}' is not exported by '${providerContract.path}'`,
          expectedSignature: '(missing export)',
          actualUsage: `import { ${symName} } from '${specifier}'`,
          line: 1,
        });
        continue;
      }

      if (exported.kind !== 'function' && exported.kind !== 'async_function') {
        continue;
      }

      const matchingCalls = callerContract.callSites.filter(
        c => c.callee === symName && (c.specifier === undefined || c.specifier === specifier),
      );
      for (const call of matchingCalls) {
        if (call.argCount < exported.requiredParamCount) {
          conflicts.push({
            callerPath: callerContract.path,
            providerPath: providerContract.path,
            symbolName: symName,
            reason: `Call to '${symName}' in '${callerContract.path}:${call.line}' passes ${call.argCount} arg(s), but '${providerContract.path}' now requires at least ${exported.requiredParamCount}`,
            expectedSignature: exported.signature,
            actualUsage: `${call.awaited ? 'await ' : ''}${symName}(<${call.argCount} args>)`,
            line: call.line,
          });
        } else if (call.argCount > exported.maxParamCount) {
          conflicts.push({
            callerPath: callerContract.path,
            providerPath: providerContract.path,
            symbolName: symName,
            reason: `Call to '${symName}' in '${callerContract.path}:${call.line}' passes ${call.argCount} arg(s), exceeding max ${exported.maxParamCount} in '${providerContract.path}'`,
            expectedSignature: exported.signature,
            actualUsage: `${call.awaited ? 'await ' : ''}${symName}(<${call.argCount} args>)`,
            line: call.line,
          });
        } else if (exported.isAsync && !call.awaited) {
          conflicts.push({
            callerPath: callerContract.path,
            providerPath: providerContract.path,
            symbolName: symName,
            reason: `Call to async '${symName}' in '${callerContract.path}:${call.line}' is missing 'await' after signature changed to async in '${providerContract.path}'`,
            expectedSignature: exported.signature,
            actualUsage: `${symName}(<${call.argCount} args>) [sync call]`,
            line: call.line,
          });
        }
      }
    }
  }

  return conflicts;
}
