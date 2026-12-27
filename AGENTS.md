# AGENTS.md

pi-deep-compact is a pi extension that writes the summary of a compaction. Pi decides when to compact and which
messages stay.

| Path | Role |
|---|---|
| `extensions/deep-compact/index.ts` | The `session_before_compact` handler: config, model, status, fallback |
| `extensions/deep-compact/fold.ts` | Segments, requests, parts, merge |
| `extensions/deep-compact/instructions.ts` | Text appended to pi's summary prompt |
| `extensions/deep-compact/config.ts` | `deep-compact.json` |
| `tests/` | Unit and property tests, and a real pi process with a scripted provider |
| `evals/` | Retention eval on a user's own sessions |

- Node runs the TypeScript sources with type stripping. Use only erasable syntax.
- After code changes, run `npm test` and `npm run typecheck`.
- `instructions.ts` and the limits in `fold.ts` change only through the eval, on sessions that did not shape the change.
- Eval output holds text of private sessions. Keep it outside this repository.
- `evals/run.mjs` calls real models.
- Never stash or discard working changes. Preserve concurrent user edits.
- `scripts/forbid-comment-markers.sh` rejects lint-override markers in comments. Rewrite the comment instead. Enable the
  hook with `git config --local core.hooksPath .githooks`.

## Invariants

Tests fail when one of these breaks.

- Each message of the span reaches exactly one request, in order, with up to 20,000 characters of a tool result.
- A tool result stays in the segment of the message before it.
- The parts of earlier compactions stay byte for byte until all parts pass `historyLimit`.
- The session's window bounds the parts. The summarizer's window bounds a request.
- After one failure or an abort no request starts, no partial answer is taken, and no progress is reported.
- A failure gives the compaction back to pi. A cancelled compaction returns `{ cancel: true }`.
- An empty answer is a failure.

## Writing

Write prose, comments, and commit messages in plain, direct language. Lead with the claim or the action. Do not use em
dashes. Comments explain invariants, preconditions, and failure modes that names do not convey.
