# AGENTS.md

pi-deep-compact is a pi extension that writes the summary of a compaction. Pi decides when to compact and which
messages stay.

| Path | Role |
|---|---|
| `extensions/deep-compact/index.ts` | The `session_before_compact` handler: config, model, length, status |
| `extensions/deep-compact/gate.ts` | What keeps a session from sending, and the mark of a failure |
| `extensions/deep-compact/ahead.ts` | With the setting `ahead`: the summary beside the agent, and requests that read its cache |
| `extensions/deep-compact/fold.ts` | Notes, time limit, the parts of the summary |
| `extensions/deep-compact/spans.ts` | What of a message reaches the model, the segments, the notes that are held for a later try |
| `extensions/deep-compact/join.ts` | The sections, the request that shortens the oldest parts, the same with no model |
| `extensions/deep-compact/stops.ts` | A provider's stop, retries, the next models |
| `extensions/deep-compact/route.ts` | Which provider takes a stopped summary next, by the host's `content-filter-recovery.ts` |
| `extensions/deep-compact/again.ts` | Which stopped requests may go out again |
| `extensions/deep-compact/instructions.ts` | Text appended to pi's summary prompt, and the rules for shortening |
| `extensions/deep-compact/config.ts` | `deep-compact.json` |
| `tests/` | Unit and property tests, and a real pi process with a scripted provider |
| `evals/` | Retention eval on a user's own sessions |
| `docs/` | Settings, details, failures, other extensions, evaluation. One topic for each page |

- Node runs the TypeScript sources with type stripping. Use only erasable syntax.
- After code changes, run `npm test` and `npm run typecheck`.
- `instructions.ts`, the prompt and the shares in `join.ts`, and the limits in `fold.ts`, `spans.ts` and `config.ts` change only through the eval, on sessions that did not shape the change.
- Eval output holds text of private sessions. Keep it outside this repository.
- `evals/run.mjs` calls real models.
- A change goes to `main` only where the eval shows it better than the version there, on sessions that did not shape it.
- Never stash or discard working changes. Preserve concurrent user edits.
- `scripts/forbid-comment-markers.sh` rejects lint-override markers in comments. Rewrite the comment instead. Enable the
  hook with `git config --local core.hooksPath .githooks`.

## Invariants

Tests fail when one of these breaks.

- Each message of the span reaches exactly one request, in order, with up to 20,000 characters of a tool result. Only a segment that exceeds the context window of each model goes out once more, at half its size.
- A tool result stays in the segment of the message before it.
- A span makes at most eight segments, so that its notes take one round. Only the window of the writer makes more.
- A finished note is written once. A failure keeps it in its entry, and the next try sends only the stretches without one.
- The summary, with its file lists, never passes `maxChars`, whatever the model writes and however many compactions came before.
- The new notes and the newest parts stay byte for byte while the summary fits. The oldest parts are shortened first.
- The whole ends inside `timeLimit`. Behind it the summary says which messages have no notes and which file holds them.
- After one failure or an abort by the user no request starts, no partial answer is taken, and no progress is reported.
- Only a stop by the content filter or the cyber policy alone may go out again, see `again.ts`. Every other one is sent once, under every setting. The AWS client below pi sends no request again by itself, so each send here is one request there. Beside the agent that holds for each request that gets a response: the process-wide AWS_MAX_ATTEMPTS stays untouched there. One that a model stopped at each of its sends is closed where no other model answered.
- Where the host's `content-filter-recovery.ts` takes a stop, the same request goes once to each next provider, whatever the settings say. A provider that stopped text of a session gets no later summary of it, nor of its forks. Each real send that was stopped gives one event. An old stop that comes back without a send ends the compaction as an ordinary failure, so the turns go on at the next provider with the whole context, and it does so only where a provider's stop is on record. Another harm in any field of an error closes the session. Without that file, with an older one, and where nobody answers the event, the rules below hold alone.
- Where stops stay, a stopped request is sent once, and no later compaction of the session, its source or its forks sends one. Doubt counts as a stop.
- Behind a turn that a provider stopped, no compaction sends a request until a later turn has an answer, since a summary carries the turn's text. A fault, an abort, a full context, an empty text or thinking alone is no answer. A stop that may go out again counts only where stops stay. A turn that the host has on its way to another provider does not count.
- pi keeps a refusal in the agent's stream as an answer that ended well. The entry `deep-compact-refused` ahead of that answer marks it, and such a turn is stopped under every setting.
- Stops stay unless `resendStopped` is `true` in a `deep-compact.json` that reads. Even then one source that says so is enough: the setting, the session's directory, the process's directory. Each is asked at the moment of a send, and one that stands and does not read says so too.
- With `ahead`, a request goes behind the agent's conversation only where its payload begins with all of the agent's last one, and where the provider's cache served or took that one. A summary that is ready stands only for the messages it was written from. A fault beside the agent leaves no mark, and an abort of the agent ends all work beside it.
- This extension is the one writer. A failure ends the compaction as pi's own failure does and leaves one entry, `compaction-cap`. The next automatic try comes at a tenth more context.
- A cancelled compaction returns `{ cancel: true }`.
- Of two compactions that reach this extension at once, one writes. The other one sends nothing, also where it was prepared ahead of the first summary and arrives behind it. Where both came by hand it waits until pi is idle, a minute at most, since pi has one controller for commands by hand and the one that ends first takes it from the other. A second one that arrives behind the answer of this extension, ahead of pi's taking it, writes too: `docs/failures.md` names that gap. A compaction that eidnara answers is left to it.
- An empty answer is a failure.

## Writing

The README tells a new user what this is, how to install it, and what it brings. Details go to `docs/`, and history goes to git.
Write prose, comments, and commit messages in plain, direct language. Lead with the claim or the action. Do not use em
dashes. Comments explain invariants, preconditions, and failure modes that names do not convey.
