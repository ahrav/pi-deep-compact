# pi-deep-compact

Compaction for [pi](https://pi.dev) that keeps more of a long session: the rules you set, the decisions and their
reasons, what was tried and dropped, and what is still open.

Pi replaces the older part of a session with a summary when the context fills up. On sessions of 500k to 750k tokens,
one request has to condense all of it. This extension splits that part into segments, takes notes on them at the same
time, and joins the notes into one summary of a bounded length inside a time limit. Pi still decides when to compact and
which recent messages stay.

## Results

### Version 0.3: parts inside a bound

The test used five real coding-agent sessions, each compacted once near 600,000 tokens of context. An agent then answered
111 questions about the work from the compacted context alone. Each form wrote two summaries of each session.

| Form | Limit | Questions answered fully | Wrong answers | Summary, mean | Time, mean |
|---|---|---|---|---|---|
| Version 0.1, parts with no limit | none | 78% | 7% | 111k characters | 102 s |
| Parts inside a limit | 90,000 | 69% | 10% | 85k characters | 77 s |
| Parts inside a limit | 120,000 | 73% | 8% | 98k characters | 87 s |
| **Parts inside a limit, version 0.3** | **150,000** | **77%** | **7%** | 107k characters | 91 s |

The limit is the smallest of the three within 3 points of version 0.1. With 150,000 the difference is -0.8 points (95%
interval -4.0 to 2.6). On the same sessions, a span compacted three times in a row gave 81% with version 0.3 and 82% with
version 0.1.

Version 0.2 joined the notes of all parts into one text, and that cost more than its limit did. One run of each form on the
same questions gave 62%, 72% and 66% with limits of 90,000, 120,000 and 150,000 characters, beside 79% with version 0.1. The
joined texts stayed near 80,000 characters whatever the limit was, and they took 155 seconds.

What the test does not show:

- The limit was chosen on these five sessions, so its figure can be a little too good. All sessions come from one user, and
  automated agents ran them. Claude Opus 5.6 wrote the summaries and the answers.
- The agent answered from its context and had no tools.
- A limit costs something once it cuts. In one session in use, two spans of 600,000 tokens each were compacted one behind
  the other, and an agent answered 43 questions about both. Version 0.1 with Claude Fable 5.2 had stored 271,055
  characters there and took 441 to 506 seconds; its summary gave 62%. With Claude Opus 5.6, version 0.1 gave 52% from about
  191,000 characters, and version 0.3 gave 52% from about 141,000 in 153 and 167 seconds. One session shows little.

### Version 0.1: parts side by side

These tests ran on version 0.1 and are not repeated for version 0.3. `pi-deep-compact` in the tables is version 0.1.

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

#### With tools, the difference is small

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

It needs Node.js 22.19 or newer. Version 0.3 is tested with pi 1.10.0, 1.11.0 and 1.12.0.

## What it costs

| | One bounded request | Version 0.1 | Version 0.2 |
|---|---|---|---|
| Time for one compaction, median | 42 s | 98 s | 114 s |
| Model cost of one compaction, mean | $1.14 | $2.61 | $3.56 |
| Summary, mean | 13k characters | 111k characters | 54k characters |

The figures are for Claude Opus 5.6 near 600,000 tokens of context. The summary stays in the context of every later
request.

## Settings

Put these in `~/.pi/agent/deep-compact.json`. Every field is optional.

```json
{
  "model": "provider/model-id",
  "effort": "high",
  "maxChars": 150000,
  "timeLimit": 240,
  "resendStopped": false,
  "ledger": false,
  "aging": false,
  "ahead": false,
  "lookup": false
}
```

| Field | Default | Meaning |
|---|---|---|
| `model` | the session's model | The model that writes the summary |
| `effort` | `high` | `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |
| `maxChars` | `150000` | Characters of the whole summary, file lists included. At least 4000. A small window lowers it, see below |
| `timeLimit` | `240` | Seconds that one compaction may take. At least 20 |
| `resendStopped` | `false` | Send a request again that a content filter or a cyber policy alone stopped, see below |
| `ledger` | `false` | Keep rules, decisions and open items in a list whose lines no later summary rewrites, see "Switches that wait for the evaluation" |
| `aging` | `false` | Shorten old notes with versions that were written along with them, see the same section |
| `ahead` | `false` | Write notes while the agent works, and put the summary in place at the end of a turn, see the same section. Read when the extension loads |
| `lookup` | `false` | Give the agent a tool that opens what the summary leaves out, see the same section. Read when the extension loads |

The summary takes at most 0.4 characters for each token of the session model's window, about a tenth of the window: 51,200
characters at 128k tokens and 25,600 at 64k. From 375k tokens on, `maxChars` alone counts. A model that states no window counts
as one of 200k tokens.

A slow model can reach the time limit. Claude Fable 5.2 wrote about 100 tokens a second here, and its summaries of 600,000
tokens ended at the limit of 240 seconds each time, with some notes cut. Claude Opus 5.6 wrote about 150 and took at most
167 seconds. Name a faster model in `model` for sessions on a slow one.

Pi's own settings `compaction.reserveTokens` and `compaction.keepRecentTokens` work as before. Text after `/compact` is
passed on to every request.

## How it works

1. The messages to summarize are cut into at most eight segments of even length, about 200,000 characters or 85k tokens each,
   and longer ones where the span needs it. A tool result stays with its call. Only a writer whose window is too small for
   such a segment gets more than eight.
2. Each segment goes to the model in a request of its own, all at the same time, with pi's summary prompt and added
   instructions. They ask for every standing rule with its exact words and source, every decision and abandoned approach with its
   reason, and every open item. The length that a request may write follows the length of its segment.
3. Up to 20,000 characters of each tool result reach the model. Pi's own compaction sends 2,000, so a rule further down a
   brief or a skill file is lost there. Of a longer result both ends stay, cut at line ends, since a log has its error at the
   end. An image leaves a line that says where it stood.
4. The notes on each segment stand whole, as the parts of the summary, oldest first. The parts of earlier compactions stay
   byte for byte while all parts fit into `maxChars`.
5. Past that length, five requests shorten the oldest parts into one, each for its own sections. They leave out what the new
   notes say again and what is done or replaced. The newest parts and the new notes stay as they are. The text that the five
   share is one system prompt in the provider's cache: the first request writes it there, and the other four start when its
   answer begins. Where that takes longer than 15 seconds, they go as plain input.
6. The summary ends with the files that were read and changed, the latest first. A list that takes more than its tenth of the
   summary drops the files that were touched longest ago and counts them.
7. The whole ends inside `timeLimit`. When it ends, the notes written by then count, and the summary names the messages that
   have none and the session's file that holds them. A shortening that is not finished keeps the newest lines of each section.

## Switches that wait for the evaluation

These change what the agent remembers. No live model has been measured with them yet, so each one is off until you turn it on.

### `ledger`

The summary opens with a list of named lines: rules, open items and decisions. The notes on each segment propose changes to
it, and a program makes them:

- A new line keeps its words from then on. The writers of later notes see the ledger and propose changes alone.
- A rule leaves the ledger only where the user lifts or replaces it. The proposal has to quote the user's words, and the
  program looks for them in the user's messages of that segment. With no such words the line stays. A finished job closes no
  rule.
- An open item or a decision closes with words that stand anywhere in the segment, such as the output of a test.
- The segments are read at the same time, so one of them can lift a rule that another one has just added. The lifting then
  stands as a line behind the rule, the later line counts, and the next compaction can close the older one.

The ledger takes at most 40% of the summary. Past that, rules claim the room first, then open items, then decisions, the
latest ones ahead. A line with no room still holds: the summary counts such lines and names the place in the session's file
that has all of them, `details.ledger` of the last compaction. `details.closed` there lists what a compaction closed, with the
words that closed it.

Turn it on before the first compaction of a session. Rules of earlier parts stay in those parts. Turned off again, the lines
go on as the oldest part of the summary.

### `aging`

Each request for notes also writes two shorter versions, of at most a quarter and a sixteenth of the full length. When the
summary is full, a program puts them in the place of the full notes:

- The oldest notes step down first. Each note takes one step before any takes its second.
- Notes that have no shorter version left are left out, the oldest first. One line counts them and names their place in the
  session's file, `details.notes` of the compaction that wrote them.
- The new notes stand in full, and no text is written a second time. No request shortens, so that wait goes away. The notes
  themselves take longer, since they are up to a third more text.
- A version that the writer left out, or that the time limit cut, is cut by a program from the longer one.

A summary from before the switch has no shorter versions. Once it no longer fits, five requests shorten it one time, and from
then on it ages like the others.

### `ahead`

The agent does not wait for its summary where this works:

1. From half of pi's threshold on, each stretch of about 200,000 characters gets its notes as soon as it is complete. The
   notes stand in the session's file, so a restart or a compaction by hand uses them too.
2. At 60,000 tokens ahead of the threshold, or a quarter of it on a small window, the notes on the last stretch and the
   summary are written beside the agent.
3. The end of the next turn puts the summary in place. Everything behind its cut stays word for word.

Where pi's own compaction comes first, it takes the summary that is ready, or waits for the one on its way. Where the
conversation changed meanwhile, or more than 40% of the threshold came behind the cut, it writes a new one from the notes that
stand. An abort of the agent ends the work beside it.

- **The provider's cache.** A request for notes repeats the agent's last request, with the same tools, prompt and thinking
  level, and asks for the notes behind it. The extension compares the two payloads right before it sends. Where the request does
  not begin with all of the agent's last one, or that one is older than four and a half minutes, the stretch goes out by itself
  as plain input. The same happens where `model` names another model than the session's. `effort` does not count for requests
  that read the cache, since another thinking level would miss it.
- **Cost.** A session that ends between half of the threshold and its compaction has paid for notes that nobody reads. The cost
  counts in the session's total, under `deep-compact`.
- **AWS retries.** Beside the agent, `AWS_MAX_ATTEMPTS` stays as it is, so the agent's own calls to Bedrock keep their retries. A
  request for notes ends at its first response with an error instead. A connection that breaks with no response at all is still
  repeated by the AWS client.
- **Stops.** Every rule of the next section holds here as well. A stop beside the agent ends the summaries of the session where
  stops have to stay.

Check once that your provider serves these requests from its cache. This makes two short calls to the model, for a few cents:

```bash
npm run cache-probe -- --model amazon-bedrock/global.anthropic.claude-opus-5-6
```

### `lookup`

The agent gets the tool `compaction_lookup`. It reads the session's file and changes nothing:

- With an id such as `3.2` it opens the full notes on a stretch, with `ledger` the ledger and its closed lines, and with the id of
  a message that message.
- With words it finds the lines that hold all of them, in the ledger, the notes and the messages from before the last compaction.
- With neither it lists the ids.

One answer has up to 16,000 characters, and a longer text comes in pages. Notes have ids from the first compaction with `aging`
or `lookup` on. With this tool a smaller `maxChars`, such as 40000 to 60000, is worth a test. Turn `ledger` on with it, so that
the rules stay in the summary.

## When a request fails

- **An ordinary fault**, such as a rate limit or a cut connection: the request goes out up to three more times, then to the
  next model.
- **A segment exceeds the context window of the model,** such as many long tool results of one answer: it goes to the next
  model with room for it. Where there is none, it goes out once more at half its size, with both ends of each long text.
- **A provider's content filter or its cyber policy alone stops the request:** the request is sent once, and stops stay for
  the session, see below. With `resendStopped` set to `true`, the same words go out up to three more times, then to the next
  model. Repeated sends of flagged text can count against your account, so read the terms of your provider first. A request
  that a model stopped at each of its sends, and that no other model answered, is closed.
- **Any other stop** closes the request at its first send, under every setting: a refusal, a guardrail, a second reason beside
  the two, a refusal that the provider's stream alone names, or a reason that does not read.
- **What may be a stop** is sent once too: a short answer with no heading, or words of a stop in which the test of
  `model-fallback.ts` reads none. It counts as a stop where stops have to stay. Elsewhere the same conversation is not sent
  again, and a later one that has grown is.
- **Behind a stopped turn of the session itself** no compaction sends a request until a later turn has an answer: a summary
  would send the turn's text again. A fault, an abort or a full context is no answer. `/tree` back to before that turn, with
  no summary of the branch left behind, or a new session leads on. The stop is read from the session's record. One that may go out again counts here only where stops
  have to stay.
- **Behind a stop that closes or has to stay,** no later compaction of the session, its source or its forks sends a request. Go
  on in a new session. `~/.pi/agent/deep-compact-stops.txt` lists these sessions by the id of their first entry.
- **Where stops have to stay:** one of these is enough, and each is asked again at every send.
  - `resendStopped` is not `true` in `deep-compact.json`, or that file does not read. This is the default. Setting it to `true`
    also lets a session go on that such a stop ended, unless the stop closed it.
  - `PI_STOPS_STAY` is set to anything but an empty value or `0`, now or when the extension loaded.
  - `~/.pi/agent/stops-stay-dirs.txt`, or the file of that name in the directory of `PI_CODING_AGENT_DIR`, names, one a
    line, the directory of the session, that of the pi process, or one above either. The two differ where pi resumes a
    session from another directory.
  - A list, a line of it or one of these directories stands and does not read, such as a dead link or a line that is no
    whole path, holds `..`, or has a comment, a comma or a star behind the path. A line of a directory that the machine lacks holds that directory alone.
- **What counts as a stop:** the stop reasons and error texts that this extension knows. Where
  `~/.pi/agent/extensions/model-fallback.ts` stands and exports `stopped(message)`, that test counts too. Where stops have to stay and that file does not load,
  each error counts as a stop, since nobody can say what it was.
- **The next models** are the words `provider/model` of `FILTER_RECOVERY_ORDER`, else the model ids in the JSON list
  `~/.pi/agent/extensions/model-ladder.json`. Without either, a request stays on its own model.
- **When no model answers,** the compaction ends as failed, the session goes on with its messages, and pi writes no summary
  of its own. The next automatic try comes when the context has grown by a tenth. `/compact` tries at once. Notes that were
  finished by then stay in the session's file, and the next try sends only the stretches that have none.
- **When you cancel,** no summary is written. A stop that arrives with the cancel is still noted where stops have to stay.

## With other extensions

When two extensions supply a summary for the same compaction, pi takes the one that loads last. An extension that writes
its own summary while it is active, as `pi-autoresearch` does, has to stand behind this one in the `packages` list of
`~/.pi/agent/settings.json` to keep its summary.

Beside eidnara, one of the two writes. At each compaction this extension asks over pi's event bus whether eidnara folds, and
then it sends no request and leaves the answer to eidnara. The versions of eidnara up to commit `5a9e4c6b5` do not answer the
question yet. With those, set `compaction.enabled` to `false` in eidnara where this extension has to write.

```ts
const ask: { yes?: boolean; reason?: "manual" | "threshold" | "overflow"; ctx?: ExtensionContext } = { reason, ctx };
pi.events.emit("eidnara:folds", ask);
```

An extension that writes summaries of its own can ask whether this one writes, and then write none. Where eidnara folds, the
answer stays empty:

```ts
const ask: { yes?: boolean } = {};
pi.events.emit("deep-compact:writes", ask);
if (ask.yes) return;
```

## Measure it on your sessions

See what a run would do and roughly cost first. This calls no model:

```bash
npm run eval -- --sessions ~/.pi/agent/sessions --out ~/deep-compact-eval --count 1 --plan
```

Without `--plan` the same command calls the models. A stopped run continues where it was. The output holds text of your sessions.

The eval plays each session in ten stretches into real pi sessions, one for each arm, and compacts behind each stretch. After
1, 3 and 10 compactions a model writes questions from the full history, a second model checks them, and the agent answers from
what each arm left it, once without tools and once with them. With tools the agent can read its own session and nothing else.

| Arm | What it is |
|---|---|
| `full`, `recent` | The whole history, and the kept messages with an empty summary |
| `pi`, `v0.3`, `now` | Pi's own summary, version 0.3 of this extension, and this version with its defaults |
| `medium`, `cheap` | The defaults with effort `medium`, and with the writer that `--cheap provider/model` names |
| `ledger`, `aging-60k`, `aging-90k`, `lookup-50k`, `ahead` | The switches above |
| `pi-tuck`, `eidnara` | Other writers, with `--pi-tuck` or `--eidnara` and the path of the extension |

The report gives answers by kind and by age, seconds of waiting, fresh, cached and written tokens, output, dollars, and the
size of the context as the provider counts it. Its last lines compare each change with its base and, from three sessions on, say
whether the loss stays within three points.

- `--arms`, `--count`, `--compactions`, `--ask-after` and `--replicates` set the size of a run, and `--writer`, `--agent` and
  `--grader` the models.
- `--window` is the window that the arms believe in, 250,000 tokens by default. Ten compactions of a history that a model can
  still read whole need a small one.
- `--pace` is the longest time in seconds that the agent of `ahead` and `eidnara` works between two turns.

pi-tuck is a package of its own:

```bash
npm install --prefix ~/pi-tuck --ignore-scripts pi-tuck@1.21.1
npm run eval -- --pi-tuck ~/pi-tuck/node_modules/pi-tuck/dist/index.js --sessions ~/.pi/agent/sessions --out ~/deep-compact-eval --plan
```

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
