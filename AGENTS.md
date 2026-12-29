# AGENTS.md

pi-deep-compact is a pi extension that writes the summary of a compaction. Pi decides when to compact and which
messages stay.

| Path | Role |
|---|---|
| `extensions/deep-compact/index.ts` | The `session_before_compact` handler: config, model, status |
| `extensions/deep-compact/gate.ts` | What keeps a session from sending, the mark of a failure, the notes that stand in the session's file |
| `extensions/deep-compact/ahead.ts` | Notes and summaries beside the agent, and requests that read its cache |
| `extensions/deep-compact/lookup.ts` | The tool that opens notes, closed ledger lines and old messages |
| `extensions/deep-compact/fold.ts` | Notes, time limit, the parts of the summary |
| `extensions/deep-compact/spans.ts` | What of a message reaches the model, the segments, the notes that are held for a later try |
| `extensions/deep-compact/ledger.ts` | The lines of the ledger, the changes to them, and their place in the summary |
| `extensions/deep-compact/aging.ts` | The versions of a note, their order of steps, and the way from a part back to its note |
| `extensions/deep-compact/join.ts` | The sections, the request that shortens the oldest parts, the same with no model |
| `extensions/deep-compact/stops.ts` | A provider's stop, retries, the next models |
| `extensions/deep-compact/again.ts` | Which stopped requests may go out again |
| `extensions/deep-compact/instructions.ts` | Text appended to pi's summary prompt, and the rules for shortening |
| `extensions/deep-compact/config.ts` | `deep-compact.json` |
| `tests/` | Unit and property tests, and a real pi process with a scripted provider |
| `evals/` | Retention eval on a user's own sessions |

- Node runs the TypeScript sources with type stripping. Use only erasable syntax.
- After code changes, run `npm test` and `npm run typecheck`.
- `instructions.ts`, the prompt and the shares in `join.ts`, and the limits in `fold.ts`, `spans.ts` and `config.ts` change only through the eval, on sessions that did not shape the change. A change of what the agent remembers comes behind a switch in `config.ts` that is off until the eval has run.
- Eval output holds text of private sessions. Keep it outside this repository.
- `evals/run.mjs` and `evals/cache-probe.mjs` call real models, except with `--plan` and `--dry-run`.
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
- With `ledger`, a line keeps its words until it is closed. A rule closes only with words that stand in a message of the user or in a later line. A line that has no room in the summary stays in `details.ledger`.
- With `aging`, a note is shown in one of the versions that were written with it, and an older note is never longer in level than a newer one. Each note is shown or named in the line of those that are left out.
- The whole ends inside `timeLimit`. Behind it the summary says which messages have no notes and which file holds them.
- After one failure or an abort by the user no request starts, no partial answer is taken, and no progress is reported.
- Only a stop by the content filter or the cyber policy alone may go out again, see `again.ts`. Every other one is sent once, under every setting. The AWS client below pi sends no request again by itself, so each send here is one request there. Beside the agent that holds for each request that gets a response: the process-wide AWS_MAX_ATTEMPTS stays untouched there. One that a model stopped at each of its sends is closed where no other model answered.
- Where stops stay, a stopped request is sent once, and no later compaction of the session, its source or its forks sends one. Doubt counts as a stop.
- Behind a turn that a provider stopped, no compaction sends a request until a later turn has an answer, since a summary carries the turn's text. A fault, an abort or a full context is no answer. A stop that may go out again counts only where stops stay.
- Stops stay unless `resendStopped` is `true` in a `deep-compact.json` that reads. Even then one source that says so is enough: the setting, the session's directory, the process's directory. Each is asked at the moment of a send, and one that stands and does not read says so too.
- With `ahead`, a request goes behind the agent's conversation only where its payload begins with all of the agent's last one. A summary that is ready stands only for the messages it was written from. A fault beside the agent leaves no mark, and an abort of the agent ends all work beside it.
- This extension is the one writer. A failure ends the compaction as pi's own failure does and leaves one entry, `compaction-cap`. The next automatic try comes at a tenth more context.
- A cancelled compaction returns `{ cancel: true }`.
- An empty answer is a failure.

## Writing

Write prose, comments, and commit messages in plain, direct language. Lead with the claim or the action. Do not use em
dashes. Comments explain invariants, preconditions, and failure modes that names do not convey.
