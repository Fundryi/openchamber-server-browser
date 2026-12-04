export const scopeLabel = (scope) => {
  if (typeof scope.label === 'string' && scope.label) return scope.label;
  const parts = String(scope.directory ?? '').split(/[\\/]/).filter(Boolean);
  const directory = parts.at(-1) ?? 'project';
  const session = String(scope.sessionId ?? 'unknown');
  return `${directory} · ${session.length > 12 ? `${session.slice(0, 12)}…` : session}`;
};
