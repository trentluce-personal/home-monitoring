export function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function firstText(source: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = text(source[key]);
    if (value) return value;
  }
  return null;
}

export function normalizeLogs(value: unknown): string {
  if (typeof value === 'string') return value;
  let current: unknown = value;
  for (let depth = 0; depth < 4; depth += 1) {
    const source = record(current);
    if (!source) break;
    if (Object.hasOwn(source, 'text') && typeof source.text === 'string') return source.text;
    const direct = firstText(source, ['logs', 'log', 'text', 'output', 'content', 'stdout', 'stderr']);
    if (direct) return direct;
    const lines = source.lines ?? source.entries;
    if (Array.isArray(lines)) {
      return lines.map(line => {
        if (typeof line === 'string') return line;
        const entry = record(line);
        return entry ? firstText(entry, ['message', 'text', 'line']) ?? JSON.stringify(line) : String(line);
      }).join('\n');
    }
    const next = record(source.logs) ?? record(source.log) ?? record(source.result) ?? record(source.data) ?? record(source.output);
    if (!next || next === source) break;
    current = next;
  }
  return JSON.stringify(value, null, 2);
}
