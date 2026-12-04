/**
 * Lossless-JSON sanitizer for DSH tool outputs.
 *
 * DSH snapshots every tool return value with its lossless-JSON walker before
 * validating it against the declared output schema. That walker rejects
 * `undefined`, functions/symbols, non-finite numbers, `-0`, class instances,
 * dates, and cycles, so a single optional field that happens to be `undefined`
 * turns an otherwise useful result into:
 *
 *   tool "<name>" returned invalid output: value is not lossless JSON
 *
 * This module projects arbitrary plugin values onto the same subset instead of
 * letting one loose optional property fail the whole tool call.
 */

const DROP = Symbol('drop');

type Sanitized = unknown | typeof DROP;

/** Convert one number to a lossless JSON number (or null when JSON would lose it). */
function numberToJson(value: number): number | null {
  return Number.isFinite(value) && !Object.is(value, -0) ? value : null;
}

function sanitizeValue(value: unknown, ancestors: Set<object>): Sanitized {
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return numberToJson(value);
    case 'bigint':
      return value.toString();
    case 'undefined':
    case 'function':
    case 'symbol':
      return DROP;
    default:
      break;
  }

  const object = value as Record<string, unknown>;
  if (ancestors.has(object)) return DROP;

  if (object instanceof Date) {
    return Number.isNaN(object.getTime()) ? null : object.toISOString();
  }
  if (typeof (object as { toJSON?: unknown }).toJSON === 'function') {
    try {
      return sanitizeValue((object as { toJSON: () => unknown }).toJSON(), ancestors);
    } catch {
      return DROP;
    }
  }

  ancestors.add(object);
  try {
    if (Array.isArray(object)) {
      return object.map((entry) => {
        const sanitized = sanitizeValue(entry, ancestors);
        return sanitized === DROP ? null : sanitized;
      });
    }

    const result: Record<string, unknown> = {};
    for (const key of Object.keys(object)) {
      const sanitized = sanitizeValue(object[key], ancestors);
      if (sanitized !== DROP) result[key] = sanitized;
    }
    return result;
  } finally {
    ancestors.delete(object);
  }
}

/**
 * Project a value onto lossless JSON: drop undefined/function/symbol object
 * properties, null them inside arrays, stringify bigints, ISO-format dates, and
 * replace non-finite numbers, cycles, and unrepresentable values so DSH's
 * output snapshot always succeeds.
 */
export function toLosslessJson<T = unknown>(value: T): T {
  const sanitized = sanitizeValue(value, new Set<object>());
  return (sanitized === DROP ? null : sanitized) as T;
}
