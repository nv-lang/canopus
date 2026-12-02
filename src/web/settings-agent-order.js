const orders = new WeakMap();

export function agentKeys(value) {
  return orders.get(value) ?? Object.keys(value ?? {});
}

export function rememberAgentOrder(value, keys) {
  if (value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(keys)) {
    const valid = [...new Set(keys)].filter((key) => typeof key === 'string' && Object.hasOwn(value, key));
    orders.set(value, [...new Set([...valid, ...Object.keys(value)])]);
  }
  return value;
}

export function agentObject(entries) {
  return rememberAgentOrder(Object.fromEntries(entries), entries.map(([id]) => id));
}

export function orderedJson(value, space) {
  return JSON.stringify(value, (_key, member) => orders.has(member)
    ? new Proxy(member, { ownKeys: agentKeys })
    : member, space);
}

// JSON.parse enumerates integer-like keys first. Read the source order after parsing
// so the settings editor can also move an existing ID made of digits.
export function readAgentJson(source, field) {
  const value = JSON.parse(source);
  const target = field ? value?.[field] : value;
  if (!target || typeof target !== 'object' || Array.isArray(target)) return value;
  const stack = [];
  for (const [token] of source.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]:,]/gs)) {
    const frame = stack.at(-1);
    if (token === '{' || token === '[') {
      const isTarget = token === '{' && (field
        ? stack.length === 1 && frame?.key === field
        : stack.length === 0);
      stack.push({ keys: token === '{' ? new Set() : null, expectKey: true, isTarget });
    } else if (token === '}' || token === ']') {
      stack.pop();
      if (frame.isTarget) rememberAgentOrder(target, [...frame.keys]);
    } else if (token === ',') {
      frame.expectKey = true;
    } else if (token.startsWith('"') && frame?.keys && frame.expectKey) {
      const key = JSON.parse(token);
      if (frame.keys.has(key)) throw new SyntaxError('Duplicate setting key');
      frame.keys.add(key);
      frame.key = key;
      frame.expectKey = false;
    }
  }
  return value;
}
