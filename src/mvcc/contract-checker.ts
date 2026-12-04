import { posix } from 'node:path';
import { normalizePath, sha256 } from '../store/ledger.js';
import type {
  ConfigKeyEntry,
  ContractLanguage,
  FileContract,
  SymbolCallSite,
  SymbolKind,
  SymbolParam,
  SymbolSignature,
} from '../types.js';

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
  trackedSymbols: Set<string>,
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

    const isTrackedDirect = !ns && trackedSymbols.has(callee);
    const isTrackedNs = Boolean(ns && namespaceAliases.has(ns));
    if (!isTrackedDirect && !isTrackedNs) continue;

    const openParenIdx = m.index + m[0].length - 1;
    const paren = extractBalancedParens(cleanSource, openParenIdx);
    if (!paren) continue;

    const args = splitTopLevelCommas(paren.content);
    const line = cleanSource.slice(0, m.index).split('\n').length;
    sites.push({
      callee,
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

export function extractFileContract(filePath: string, content: string): FileContract {
  const normPath = normalizePath(filePath);
  const language = detectLanguage(normPath);
  const contentHash = sha256(content);

  if (language === 'ts' || language === 'js') {
    const clean = stripJsComments(content);
    const exports = extractTsJsExports(clean);
    const { imports, localAliasToImported, namespaceAliases } = extractTsJsImports(clean);
    const trackedSymbols = new Set<string>(localAliasToImported.keys());
    const callSites = extractCallSites(clean, trackedSymbols, namespaceAliases);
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

    for (const symName of importedNames) {
      if (symName === '*') continue;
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

      const matchingCalls = callerContract.callSites.filter((c) => c.callee === symName);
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
