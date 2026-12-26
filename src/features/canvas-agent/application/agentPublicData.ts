// Errors can contain native paths and signed endpoints. Do not include them in MCP output.
export function publicDiagnostic(value: string): string {
  return /[\\/]|(?:bearer|authorization|password|token|api[_-]?key|secret)\b/i.test(value)
    ? 'Private diagnostic omitted. Check Lumina for details.'
    : value;
}

function publicParameters(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicParameters);
  if (typeof value === 'string') return publicDiagnostic(value);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !/token|secret|password|cookie|authorization|credential|api[_-]?key|headers/i.test(key))
    .map(([key, item]) => [key, publicParameters(item)]));
}

export function publicNodeField(field: string, value: unknown) {
  if (field === 'extraParams') return publicParameters(value);
  if (typeof value !== 'string') return value;
  if (field === 'generationError') return publicDiagnostic(value);
  if (field === 'sourceFileName') return value.split(/[\\/]/).pop();
  return value;
}
