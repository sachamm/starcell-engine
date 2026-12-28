/**
 * Pure ES2023 canonical ordering, JSON deep-cloning, and deterministic serialization utilities.
 * Zero DOM or Node runtime dependencies (compiles cleanly under tsconfig.sim.json).
 */

/**
 * Deterministic UTF-16 code-unit ordinal string comparison.
 * Never depends on host locale or ICU settings.
 */
export function compareOrdinal(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/**
 * Returns a new array sorted deterministically by each item's `id` using UTF-16 ordinal order.
 */
export function sortByOrdinalId<T extends { readonly id: string }>(items: readonly T[]): T[] {
  return [...items].sort((left, right) => compareOrdinal(left.id, right.id));
}

/**
 * Pure ES2023 deep clone for JSON-serializable simulation values.
 * Rejects non-finite numbers, functions, symbols, and bigints so state remains
 * strictly serializable across Node and browser runtimes.
 */
export function deepCloneJson<T>(value: T): T {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Non-finite numbers are not allowed in simulation state.");
    }
    return value;
  }
  if (typeof value === "undefined") {
    return value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const entry: unknown = value[i];
      out[i] = entry === undefined ? null : deepCloneJson(entry);
    }
    return out as unknown as T;
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError("Only plain objects and arrays are allowed in simulation state.");
    }
    const source = value as Record<string, unknown>;
    const clone: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
      const prop = source[key];
      if (prop !== undefined) {
        const clonedProp = deepCloneJson(prop);
        if (key === "__proto__") {
          Object.defineProperty(clone, key, {
            value: clonedProp,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        } else {
          clone[key] = clonedProp;
        }
      }
    }
    return clone as T;
  }
  throw new TypeError(`Unsupported value type "${typeof value}" in simulation state.`);
}

/**
 * Deterministic canonical JSON serializer:
 * - Object keys sorted in UTF-16 ordinal order
 * - `undefined` object properties omitted
 * - Semantic array order preserved
 * - Rejects NaN, Infinity, functions, symbols, and bigints
 */
export function canonicalStringify(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Canonical JSON rejects non-finite numbers.");
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const entry: unknown = value[i];
      parts.push(entry === undefined ? "null" : canonicalStringify(entry));
    }
    return `[${parts.join(",")}]`;
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError("Canonical JSON only supports plain objects and arrays.");
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort(compareOrdinal);
    const parts: string[] = [];
    for (const key of keys) {
      const prop = record[key];
      if (prop !== undefined) {
        parts.push(`${JSON.stringify(key)}:${canonicalStringify(prop)}`);
      }
    }
    return `{${parts.join(",")}}`;
  }
  throw new TypeError(`Canonical JSON cannot serialize type "${typeof value}".`);
}
