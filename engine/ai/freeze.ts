/**
 * Pure ES2023 deep-freeze guard for AI input immutability.
 * Ensures AI planners never mutate ObservedState, PublicCatalog, or VisiblePrompt inputs.
 */

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  const seen = new WeakSet<object>();
  const stack: object[] = [value as object];

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (seen.has(current)) {
      continue;
    }
    seen.add(current);

    if (!Object.isFrozen(current)) {
      Object.freeze(current);
    }

    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i += 1) {
        const entry: unknown = current[i];
        if (entry !== null && typeof entry === "object" && !seen.has(entry)) {
          stack.push(entry);
        }
      }
    } else {
      const record = current as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        const prop = record[key];
        if (prop !== null && typeof prop === "object" && !seen.has(prop)) {
          stack.push(prop);
        }
      }
    }
  }

  return value;
}

export function isDeepFrozen(value: unknown): boolean {
  if (value === null || typeof value !== "object") {
    return true;
  }
  const seen = new WeakSet<object>();
  const stack: object[] = [value as object];

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (seen.has(current)) {
      continue;
    }
    seen.add(current);
    if (!Object.isFrozen(current)) {
      return false;
    }
    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i += 1) {
        const entry: unknown = current[i];
        if (entry !== null && typeof entry === "object" && !seen.has(entry)) {
          stack.push(entry);
        }
      }
    } else {
      const record = current as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        const prop = record[key];
        if (prop !== null && typeof prop === "object" && !seen.has(prop)) {
          stack.push(prop);
        }
      }
    }
  }

  return true;
}
