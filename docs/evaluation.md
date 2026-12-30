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

```bash
npm run eval -- --sessions ~/.pi/agent/sessions --out ~/deep-compact-eval --count 5
```

The eval takes sessions that passed 600,000 tokens before their first compaction and compares pi with this extension as
in the first test above. `--min-context`, `--writer`, `--agent`, and `--grader` change the sessions and the models. The
output holds text of your sessions. One session cost about $40 in model calls in our runs.

If a provider refuses a request, the run ends at once with status 3 and prints no figures. Start it again: it leaves the session of that
request out and goes on with the others. An error that may be a refusal, such as a rate limit that says `blocked`, ends the run too, and
the next one tries that session again.

The eval compacts each session once. The test under [Writing ahead](#writing-ahead) used another program, which replays several
compactions. It is not finished and stands on the branch `the-eval-over-several-compactions`.
