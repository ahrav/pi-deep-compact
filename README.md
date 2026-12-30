# pi-deep-compact

Compaction for [pi](https://pi.dev) that remembers more of a long session: your rules, the decisions and their reasons, what was
tried, and what is still open.

## Install

```bash
pi install git:github.com/ahrav/pi-deep-compact
```

Run `/reload`. Both `/compact` and pi's automatic compaction now use it. It needs Node.js 22.19 or newer.

## What you get

| Context after one compaction | Questions answered correctly |
|---|---|
| Full history | 98% |
| **pi-deep-compact** | **83%** |
| Pi's compaction | 34% |

An agent answered 1,011 questions about 46 real sessions from its context alone. This test ran before the summary had a length
limit, which cost about one point in a second test. An agent with tools looks up much of what a summary lacks, so finished work
comes out about the same with both.

The agent waits while the summary is written. In a test of version 0.3 on five sessions, compacted near 600,000 tokens with Claude
Opus 5.6, that took 92 seconds on average and $3.72 for each compaction. The setting `ahead` cut it to zero seconds and $1.71 with
about the same recall. It is off by default, since it can miss [a provider's stop](docs/settings.md#writing-ahead).

[Methods and limits of these tests](docs/evaluation.md)

## Settings

Every setting is optional. To change one, create `~/.pi/agent/deep-compact.json`:

```json
{
  "model": "provider/model-id",
  "maxChars": 150000,
  "ahead": false
}
```

- `model` writes the summary. The default is the session's model, which also gives the cheapest requests.
- `maxChars` limits the length of the summary.
- `ahead` writes the summary while the agent works. Read [what it can miss](docs/settings.md#writing-ahead) before you turn it on.

[All settings](docs/settings.md)

## How it works

1. When pi compacts, the extension splits the older messages into segments and takes notes on all of them at once.
2. The notes become the summary. Earlier notes stay word for word until the summary is full, and then the oldest are shortened.
3. Recent messages stay in the context as they are.

## Learn more

- [How it works in detail](docs/how-it-works.md)
- [When a request fails or a provider stops it](docs/failures.md)
- [Use with other extensions](docs/other-extensions.md)
- [Test it on your own sessions](docs/evaluation.md#run-it-on-your-sessions)

## Development

```bash
npm install --ignore-scripts
npm test
npm run typecheck
```

The tests run offline with a scripted model.

## License

MIT
