// The silence of an open ACP turn, tracked by the bridge to the agent (task 317).
// An open `session/prompt` with no `session/update` for `limitMs` is a turn the backend dropped:
// the bridge must tell the hub so and restart the child, not wait for the hub's own term.
export function createSilenceWatch(limitMs) {
  const limit = Number(limitMs) > 0 ? Number(limitMs) : 0;
  let openId = null;
  let lastAt = 0;
  return {
    // a prompt went to the agent: the turn is open from now
    prompt(id, now) { openId = id; lastAt = now; },
    // any event of the agent renews the turn
    event(now) { if (openId !== null) lastAt = now; },
    // the agent answered the prompt (a result or an error)
    answered(id) { if (openId !== null && String(openId) === String(id)) openId = null; },
    // the turn is closed from outside (a cancel of the hub, a restart of the child)
    close() { openId = null; },
    open() { return openId !== null; },
    // the turn is silent past the limit: the id to answer with the error, and how long it is silent
    due(now) {
      if (openId === null || limit === 0 || now - lastAt < limit) return null;
      return { id: openId, quietMs: now - lastAt };
    },
  };
}
