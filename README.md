# pi-deep-compact

Compaction for [pi](https://pi.dev) that keeps more of a long session: the rules you set, the decisions and their
reasons, what was tried and dropped, and what is still open.

Pi replaces the older part of a session with a summary when the context fills up. On sessions of 500k to 750k tokens,
one request has to condense all of it. This extension splits that part into segments, takes notes on them at the same
time, and joins the notes into one summary of a bounded length inside a time limit. Pi still decides when to compact and
which recent messages stay.

## Results

The test used 46 real coding-agent sessions that took no part in the design. Each was compacted once, at 510k to 750k
tokens of context. An agent then answered 1,011 questions about the work from the compacted context alone, and wrote down
the constraints it has to follow. The rules of the test were fixed before it ran.

| Context | Questions answered fully | Wrong answers | Constraints stated | Context size |
|---|---|---|---|---|
| Full history | 98% | 1% | 78% | 261k tokens |
| Pi's compaction | 34% | 8% | 44% | 21k tokens |
| Pi's compaction at high effort | 33% | 8% | 43% | 21k tokens |
| **pi-deep-compact** | **83%** | **3%** | **69%** | 48k tokens |

The gain over pi's compaction is 49 points for questions (95% interval 46 to 53) and 26 points for constraints (21 to
31). No session did worse on questions, and 3 of the 46 did worse on constraints. A second grader, which read each
answer alone, was stricter with every row and found gains of 43 and 19 points.

Two more tests used the 12 sessions that shaped the design. After six compactions in a row, the extension answered 89%
of the questions fully and pi 56%. With planted rules that the user later lifted or replaced, pi and the extension both
gave the current rule in at least 99% of the answers.

What the tests do not show:

- The agent answered from its context and had no tools. In real work it can read a file again, so the difference in
  finished work can be smaller. That is not measured yet.
- All sessions come from one user. Automated agents ran most of the 46. Compaction and answers used Claude Opus
  5.6, and the full history was measured with the same model.
- The extension still loses details: 15 points against the full history, most of them reasons for abandoned approaches.

## Install

```bash
pi install git:github.com/ahrav/pi-deep-compact
```

Run `/reload` or restart pi. There is nothing to turn on. `/compact` and pi's automatic compaction both use it.

It needs Node.js 22.19 or newer and is tested with pi 1.12.0.

## What it costs

| | Pi | pi-deep-compact |
|---|---|---|
| Time for one compaction, median | 51 s | 112 s |
| Model cost of one compaction, mean | $1.09 | $2.69 |
| Summary, mean | 4k tokens | 31k tokens |

The figures are for Claude Opus 5.6 at 510k to 750k tokens of context. The larger summary stays in the context of every
later request.

## Settings

Put these in `~/.pi/agent/deep-compact.json`. Every field is optional.

```json
{
  "model": "provider/model-id",
  "effort": "medium",
  "maxChars": 60000,
  "timeLimit": 180
}
```

| Field | Default | Meaning |
|---|---|---|
| `model` | the session's model | The model that writes the summary |
| `effort` | `medium` | `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |
| `maxChars` | `60000` | Characters of the whole summary, file lists included. At least 4000 |
| `timeLimit` | `180` | Seconds that one compaction may take. At least 20 |

Pi's own settings `compaction.reserveTokens` and `compaction.keepRecentTokens` work as before. Text after `/compact` is
passed on to every request.

## How it works

1. The messages to summarize are cut into segments of at most 200,000 characters, about 85k tokens. A tool result stays
   with its call.
2. Each segment goes to the model in a request of its own, up to eight at a time, with pi's summary prompt and added
   instructions. They ask for every standing rule with its exact words and source, every decision and abandoned approach
   with its reason, and every open item.
3. Up to 20,000 characters of each tool result reach the model. Pi's own compaction sends 2,000, so a rule further down a
   brief or a skill file is lost there.
4. Five requests at the same time join the notes and the summary of the compaction before, each for its own sections of
   the summary. Each matter stands once, and later notes win over earlier ones. A span of one segment takes one request in all.
5. The notes have the first 60% of the time limit. When it ends, the notes written by then count, and the summary names the
   messages that have none and the session's file that holds them. A join that is not finished is made from the notes with
   no model.

## When a request fails

- **An ordinary fault**, such as a rate limit or a cut connection: the request goes out up to three more times, then to the
  next model.
- **A provider stops the request because of its content:** the same words go out up to three more times, then to the next
  model. Where stops have to stay, the request is sent once, and no later compaction of the session, its source or its forks sends one. `~/.pi/agent/deep-compact-stops.txt` lists these sessions by the id of their first entry. That holds
  where `PI_STOPS_STAY` is set to anything but an empty value or `0`, and at or below each directory that
  `~/.pi/agent/stops-stay-dirs.txt` names, one a line.
- **The next models** are the words `provider/model` of `FILTER_RECOVERY_ORDER`, else the model ids in the JSON list
  `~/.pi/agent/extensions/model-ladder.json`. Without either, a request stays on its own model.
- **When no model answers,** the compaction ends as failed, the session goes on with its messages, and pi writes no summary
  of its own. The next automatic try comes when the context has grown by a tenth. `/compact` tries at once.
- **When you cancel,** no summary is written. A stop that arrives with the cancel is still noted where stops have to stay.

## With other extensions

When two extensions supply a summary for the same compaction, pi takes the one that loads last. An extension that writes
its own summary while it is active, as `pi-autoresearch` does, has to stand behind this one in the `packages` list of
`~/.pi/agent/settings.json` to keep its summary.

An extension that writes summaries of its own can ask whether this one is loaded, and then write none:

```ts
const ask: { yes?: boolean } = {};
pi.events.emit("deep-compact:writes", ask);
if (ask.yes) return;
```

## Measure it on your sessions

```bash
npm run eval -- --sessions ~/.pi/agent/sessions --out ~/deep-compact-eval --count 5
```

The eval takes sessions that passed 600,000 tokens before their first compaction and compares pi with this extension as
in the first test above. `--min-context`, `--writer`, `--agent`, and `--grader` change the sessions and the models. The
output holds text of your sessions. One session cost about $40 in model calls in our runs.

## Development

```bash
npm install --ignore-scripts
npm test
npm run typecheck
```

The tests need no network and no model. They include property tests of the segmenting and runs of a real pi process with
a scripted provider.

## License

MIT
