# pi-deep-compact

Compaction for [pi](https://pi.dev) that keeps more of a long session: the rules you set, the decisions and their
reasons, what was tried and dropped, and what is still open.

Pi replaces the older part of a session with a summary when the context fills up. On sessions of 500k to 750k tokens,
one request has to condense all of it. This extension splits that part into segments, summarizes them at the same time,
and keeps the answers as numbered parts. Pi still decides when to compact and which recent messages stay.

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

### With tools, the difference is small

The questions above were answered from the compacted context alone. In real work the agent has its tools, so a second
test let it use them. In 15 chains on public repositories with real bugs, an agent worked to about 600k tokens, was
compacted once, and went on: fix the open bugs as agreed, fix a new one, list every other defect it had found, write a
handover. Each arm ran twice per chain. The plan was fixed before any follow-up run.

| After the compaction | Full history | Pi | pi-deep-compact | No summary at all |
|---|---|---|---|---|
| Open bugs fixed (hidden tests) | 99% | 97% | 98% | 98% |
| Agreed requirements met | 95% | 94% | 94% | 95% |
| User's rules followed | 97% | 97% | 97% | 95% |
| Earlier findings listed | 96% | 89% | 94% | 96% |
| Runs that read the session log | 0% | 60% | 3% | 100% |
| Cost of compaction and follow-up | $6.4 | $5.1 | $7.2 | $4.6 |

- The bugs, requirements, and rules came out about the same with every kind of context.
- Earlier findings are the one planned measure with a clear gain over pi: 5 points (97.5% interval 1 to 11).
- The agent makes up for a thin summary by looking things up. Pi keeps the whole session in its log file, and the agent
  often reads it. With pi's compaction, runs that read the log listed 96% of the findings, and runs that did not listed
  78%, at worst 54%. With this extension the range was 84% to 99%.

So expect steadier recall and fewer lookups, at about $2 more per compacted session. Expect the same finished work on
tasks like these.

What the tests do not show:

- The sessions of the first test come from one user, and automated agents ran most of the 46. Claude Opus 5.6 did the
  compaction, the answers, and the work in every test.
- The test with tools has one compaction per session, public repositories, and a workspace that stays in place.
- Without tools, the extension trails the full history by 15 points. Most of the loss is in reasons for abandoned approaches.

## Install

```bash
pi install git:github.com/ahrav/pi-deep-compact
```

Run `/reload` or restart pi. There is nothing to turn on. `/compact` and pi's automatic compaction both use it.

It needs Node.js 22.19 or newer and is tested with pi 1.8.0 to 1.12.0.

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
  "effort": "high"
}
```

| Field | Default | Meaning |
|---|---|---|
| `model` | the session's model | The model that writes the summary |
| `effort` | `high` | `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |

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
4. The answers become the numbered parts of the summary. A part is written once. Later compactions add parts behind it.
5. When all parts together pass about a tenth of the session's context window, the oldest are merged into one.

When a request fails after its retries, the extension says so and pi writes its own summary. When you cancel, nothing is
written.

## With other extensions

When two extensions supply a summary for the same compaction, pi takes the one that loads last. An extension that writes
its own summary while it is active, as `pi-autoresearch` does, has to stand behind this one in the `packages` list of
`~/.pi/agent/settings.json` to keep its summary.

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
