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

## eidnara

Where eidnara folds a session, this extension leaves the compaction to it. It asks on pi's event bus, and eidnara answers by setting
`yes` before it returns:

```ts
const ask: { yes?: boolean; reason?: "manual" | "threshold" | "overflow"; ctx?: ExtensionContext } = { reason, ctx };
pi.events.emit("eidnara:folds", ask);
```

eidnara has to support this question. For a build that lacks it, set `compaction.enabled` to `false` in eidnara wherever this
extension should write.
