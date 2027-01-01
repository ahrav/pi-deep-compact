# Use with other extensions

## Extensions that write their own summary

If two extensions supply a summary, pi uses the one that loads last. To let another extension win, such as `pi-autoresearch`, list
it after this one under `packages` in `~/.pi/agent/settings.json`.

An extension can also ask whether this one writes, and then skip its own summary:

```ts
const ask: { yes?: boolean } = {};
pi.events.emit("deep-compact:writes", ask);
if (ask.yes) return;
```

## Another provider behind a stop

Your extension can let a stopped summary [go on at another provider](failures.md#another-provider). Name it
`content-filter-recovery.ts`, put it into `~/.pi/agent/extensions/`, and export these:

| Export | Gives |
|---|---|
| `reasonOf(message)` | A word if a content filter or a cyber policy stopped the message and nothing else did, and otherwise `undefined` |
| `makerOf(modelId)` | The provider that made the model |
| `stoppedBy(entries)` | A `Set` of the providers that stopped something, as your entries in the session record it |
| `stopsStay(ctx)` | Optional. `false` while a stopped turn is on its way to another provider, so that a summary can go out meanwhile |

Listen for the event `filter-recovery:summary`. Set `moved` before the listener returns, to a promise that gives `true` once the session's
model is the next one, and `false` if no provider is left:

```ts
pi.events.on("filter-recovery:summary", (ask) => {
  if (ask.finished) return log(ask.request, ask.finished); // the id of the model that answered
  if (reasonOf(ask.end)) ask.moved = moveOn(ask.ctx, ask.end.model);
});
```

`ask.request` is a digest of the request's words. The event comes once for each request that a provider stopped. It also comes with
`ask.unsummed`, the id of the session's model, and an empty `ask.end`, where an old stop came back without a send and the session goes on
without a summary. A regular
expression under `globalThis[Symbol.for("filter-recovery.harm")]` names other harms. This extension reads it against every field of an
error.

## eidnara

Where eidnara folds a session, this extension leaves the compaction to it. It asks on pi's event bus, and eidnara answers by setting
`yes` before it returns:

```ts
const ask: { yes?: boolean; reason?: "manual" | "threshold" | "overflow"; ctx?: ExtensionContext } = { reason, ctx };
pi.events.emit("eidnara:folds", ask);
```

eidnara has to support this question. For a build that lacks it, set `compaction.enabled` to `false` in eidnara wherever this
extension should write.
