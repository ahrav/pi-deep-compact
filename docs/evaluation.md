# Evaluation

## Results

### Recall after one compaction

46 real coding sessions were compacted once, at 510k to 750k tokens. An agent then answered 1,011 questions from its context alone
and listed the rules it had to follow.

| Context | Correct | Wrong | Rules stated | Context size |
|---|---|---|---|---|
| Full history | 98% | 1% | 78% | 261k tokens |
| **pi-deep-compact** | **83%** | **3%** | **69%** | 48k tokens |
| Pi's compaction | 34% | 8% | 44% | 21k tokens |

This test ran before the summary had a length limit. On five other sessions, the limit of 150,000 characters scored 77% and no limit
78%.

### Work with tools

In 15 tasks on public repositories, an agent worked to about 600k tokens, was compacted once, and continued with its tools.

| | Full history | Pi | pi-deep-compact |
|---|---|---|---|
| Open bugs fixed | 99% | 97% | 98% |
| Your rules followed | 97% | 97% | 97% |
| Earlier findings listed | 96% | 89% | 94% |
| Runs that read the session log | 0% | 60% | 3% |
| Cost of compaction and follow-up | $6.4 | $5.1 | $7.2 |

Expect steadier recall and fewer lookups, and about the same finished work. The costs are from before the summary was written ahead.

### Writing ahead

Five sessions that took no part in the design were compacted twice each, near 600k tokens. An agent answered 217 questions.

| | Agent waits | Written ahead |
|---|---|---|
| Correct, from context alone | 76% | 77% |
| Correct, with tools | 77% | 79% |
| Wait for each compaction | 92 s | 0 s |
| Cost of each compaction | $3.72 | $1.71 |
| Context after it | 89k tokens | 139k tokens |

The 95% interval for the difference in correct answers is -3.5 to 5.6 points from context alone, and -5.5 to 7.5 with tools. A small
change in either direction is possible.

### Limits

All sessions except those on public repositories come from one user, and Claude Opus 5.6 wrote the summaries and the answers. Without
tools, most of what the extension loses against the full history is the reasons for abandoned approaches.

## Run it on your sessions

Clone this repository and see the plan and a rough cost first. `--plan` calls no model:

```bash
npm run eval -- --sessions ~/.pi/agent/sessions --out ~/deep-compact-eval --count 1 --plan
```

The same command without `--plan` calls the models and can cost over $100. A stopped run continues where it was. The output holds
text of your sessions, so keep it private.

The eval replays each session in real pi sessions and compacts it several times. A model writes questions from the full history,
and a second model checks them. The agent answers from each compacted context, with and without tools, and its answers are graded
without the name of the version. The report shows correct answers by kind and age, waiting, tokens, and cost.

A replay ends at the first stretch where a compaction or a turn of the agent fails or is refused. An answer failure ends the repeat
at that checkpoint too. Those points and costs stay out of the averages, even when resuming from a saved replay that continued past
the failure. The report lists what is left out and why. Each arm's tables
use all of its usable results. Comparisons use only common questions and stretches, with the same weight on both sides. The check of
rules after the last compaction still needs answers at that last point. Extension errors during answering are listed with
the arm and point. A hook error alone does not drop a successful answer. If no arm answers in any session, the eval exits with status 2 without writing a new
report.

A stopped run continues where it was, and an answer that failed on an ordinary fault is asked for again. A replay that failed, and an
answer that a provider refused, are kept. Take a new `--out` to try an arm again, since grades are kept by the names of the arms.

### Known limits

- The AWS client sends a request to Bedrock up to three times where it ends with a server error, also where the provider refused it.
  Start the eval with `AWS_MAX_ATTEMPTS=1`, and it goes out once.
- A refusal ends the requests of a replay or of an answer, but not each one: a request that waits in a hook still goes out, and so does
  one that an extension sends through `modelRegistry.complete`. The models that write and grade the questions go on with other sessions.
- A refusal that comes while the session of an answer closes is not seen, and the answer counts.
- Where pi and an extension both write a summary in one stretch, the stretch counts for the extension.
- An `--out` directory of an older version can hold answers that the agent did not give. Take a new one.

This is the setup for a 1M window that compacts near 600k tokens:

```bash
npm run eval -- --sessions ~/.pi/agent/sessions --out ~/deep-compact-eval --count 3 --arms pi,now \
  --compactions 2 --ask-after 1,2 --window 1000000 --min-tokens 880000 --max-tokens 940000 --plan
```

### Options

| Option | Meaning |
|---|---|
| `--arms` | The versions to compare, separated by commas |
| `--count`, `--skip` | How many sessions to use, and how many to pass over first |
| `--compactions`, `--ask-after` | Compactions for each session, and after which of them to ask |
| `--min-tokens`, `--max-tokens` | The length of the history to replay |
| `--window` | The context window that the sessions use |
| `--replicates` | Runs of each version for each session |
| `--pace` | The longest pause between two turns, in seconds |
| `--writer`, `--checker`, `--agent`, `--grader` | The models |

### Arms

| Arm | What it tests |
|---|---|
| `full`, `recent` | The full history, and the recent messages with an empty summary |
| `pi` | Pi's compaction |
| `now`, `waiting` | This extension with `ahead` on, and with its defaults |
| `medium`, `cheap` | `waiting` with effort `medium`, and with the model that `--cheap` names |
| `@REF`, `@REF:-ahead` | The extension at a commit, with its defaults or with a switch off |
| `v0.3` | The extension before it wrote ahead |
| `pi-tuck`, `eidnara` | Another extension, with its path in the option of the same name |
