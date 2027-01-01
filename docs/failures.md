# When a request fails

If no model answers, the compaction fails and the session continues with all its messages. The extension keeps the finished notes,
and the next try asks only for the missing ones. Pi tries again when the context has grown by a tenth. `/compact` tries at once.

| What happened | What the extension does |
|---|---|
| Rate limit, lost connection, or another ordinary fault | Sends the request up to three more times, then tries the next model |
| A segment is too long for the model | Tries the next model with room. If there is none, sends the segment once more at half its size |
| A provider stops the request because of its content | Sends it once to that provider. See [provider stops](#provider-stops) and [another provider](#another-provider) |
| You cancel | Writes no summary |
| Pi gets two compact commands in the same instant | The one that reaches this extension first writes. The other one ends with an error and sends nothing, with the limits under [two at once](#two-compactions-at-once) |

A failure while the agent works is tried once more. After that, pi's own compaction time decides.

## Two compactions at once

Pi starts two compact commands that it gets in the same instant, for example through its RPC mode. This extension lets one write
at a time: the one that reaches it first. The other one waits until pi is idle, a minute at most, and then ends with an error. Pi
1.12.0 itself has no such rule, so these limits stay:

- The second command can end with an error text of pi's own that does not name the reason.
- This extension does not see when pi takes its answer. If the second command reaches it behind the answer and ahead of that moment,
  the second one writes too, and pi drops the summary or the error of the first. A request that a provider stopped is still sent
  once. This takes another extension that holds up the second command, and one that holds up the first.
- If an extension behind this one takes longer than a minute for the first command, pi drops the result of the first too.
- If another extension holds the second command up ahead of this one, a cancel at that time does not reach the first. It then writes
  to its end.
- A compact command that comes while an earlier one writes cancels the earlier one, and starts anew.

Send a session one compact command, and wait for its answer.

## Next models

The extension reads the words `provider/model` in `FILTER_RECOVERY_ORDER`. Without that variable it reads the JSON list in
`~/.pi/agent/extensions/model-ladder.json`. Without either, a request stays on its own model.

## Provider stops

A summary carries the text of your session. If a provider stops that text, sending it again can count against your account. So by
default a stopped request is sent once, and the session, its source and its forks send no further summary. Continue in a new
session.

These count as a stop:

- a content filter, a cyber policy, a refusal, or a guardrail
- a short answer without a heading, or an error that may be a stop. The model can also write such a text for no such reason, and
  then the session and its forks get no further summary either
- an error that `stopped(message)` in `~/.pi/agent/extensions/model-fallback.ts` recognizes. If that file exists and fails to
  load, every error counts as a stop

If a provider stopped a turn of the agent, compaction pauses until a later turn has an answer. An empty answer, or one with thinking
alone, is none. To continue, go back to before that turn with `/tree` and take no branch summary, or start a new session. Where
[repeated sends](#allow-repeated-sends) are allowed, a turn that a content filter or a cyber policy alone stopped pauses nothing.

OpenAI can refuse a turn in words, and pi keeps them as a normal answer. The extension reads the refusal in the stream and leaves
the entry `deep-compact-refused` in the session, so that such a turn counts as stopped too. A refusal from before this version,
or from a time when the extension was not loaded, has no such entry.

`~/.pi/agent/deep-compact-stops.txt` lists the stopped sessions by the id of their first entry. A second line has the id with
`closed` for a certain stop that never goes out again, or with `doubt` for one that is not certain. A line with `left` names a
provider that stopped a summary which [another provider](#another-provider) may still write.

### Another provider

An extension of yours can take a session to another provider behind a stop. With
`~/.pi/agent/extensions/content-filter-recovery.ts` in place, and [the exports and the event](other-extensions.md#another-provider-behind-a-stop)
that this extension asks for, a summary that a content filter or a cyber policy stopped goes on:

- The same request goes to the provider that your extension names next, with the same words. Each provider gets it once. Requests
  for other segments that were answered are kept.
- A provider that stopped text of the session gets no later summary of it, in a fork too. Ordinary faults go to the models of the
  other providers.
- A stop that names any other harm closes the session, in whatever field of the error the name stands.
- Another extension can keep a stop and give it back in the place of every later summary. Nothing is sent then. The session goes on at
  the next provider with all its messages, and the error says that the context was not summarised. The next try comes at a tenth
  more context. At the end of the window each prompt ends with pi's error, so hand the work over to a new session before that.
- If no provider is left, the session is closed, and the error says so.

Where your extension takes a stop, `resendStopped`, `PI_STOPS_STAY` and `stops-stay-dirs.txt` do not apply to that stop. Without the file, with
a version that lacks an export, and where nobody answers the event, a stop follows the rules above. Read the terms of each
provider first.

### Allow repeated sends

`"resendStopped": true` allows up to three more sends, and then the next model, when a content filter or a cyber policy is the only
reason. Read your provider's terms first. Every other stop is still sent once. If every send is stopped and no other model
answers, the session sends no further summary.

Either of these keeps the default in force, whatever `resendStopped` says:

- `PI_STOPS_STAY` is set to anything except an empty value or `0`.
- `~/.pi/agent/stops-stay-dirs.txt` names the directory of the session or of the pi process, or a directory above one of them.
  Write one full path on each line, with no comments or wildcards. An unreadable file or line also keeps the default.

Both are checked again before every send.

## AWS retries

While the agent waits for a summary, the extension turns off the retries of the AWS client, so each send is one request. While
the agent works, the client keeps its retries for the agent's own calls. A request for notes then ends at the first error response.
The client can still repeat a request that got no response at all.
