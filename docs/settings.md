# Settings

Put these in `~/.pi/agent/deep-compact.json`. Every field is optional.

| Field | Default | Meaning |
|---|---|---|
| `model` | the session's model | The model that writes the summary, as `provider/model-id` |
| `effort` | `high` | `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |
| `maxChars` | `150000` | Characters of the whole summary, file lists included. At least 4000 |
| `timeLimit` | `240` | Seconds that one compaction may take. At least 20 |
| `ahead` | `true` | Write the summary while the agent works. Run `/reload` after a change |
| `resendStopped` | `false` | Send a request again that only a content filter or a cyber policy stopped. See [failures](failures.md#provider-stops) |

Pi's own `compaction.reserveTokens` and `compaction.keepRecentTokens` still decide when to compact and which messages stay. Text
after `/compact` goes to every request.

## Which model and effort apply

Requests that reuse the agent's cache need the session's model and thinking level. `effort` applies to all other requests. If
`model` names another model, all requests for notes are sent at the full input price.

## Small windows

The summary takes at most half of the free part of the window. That part is the window minus pi's reserve and the messages that
stay. With pi's default settings:

| Window | Longest summary |
|---|---|
| 64k tokens | 19,520 characters |
| 128k tokens | 99,520 characters |
| 170k tokens and more | `maxChars` |

The session's model sets the window. One that states no window counts as 200k tokens.

## Slow models

At the time limit, the notes written so far become the summary. It then names the messages that lack notes and the file that
holds them. If that happens often, name a faster `model` or raise `timeLimit`.
