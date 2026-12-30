# How it works

## Notes

- The older messages are split into at most eight segments of about equal length. A tool result stays with its call. A model with
  a small window gets more segments.
- Each segment gets its own request, and all requests run at the same time. They ask for every rule in its exact words, every
  decision and abandoned approach with its reason, and every open item.
- A segment sent by itself holds up to 20,000 characters of each tool result, where pi sends 2,000. A longer result keeps its
  start and its end. An image leaves a line that says where it was.

## Summary

- The notes stand in the summary as parts, oldest first. Parts from earlier compactions stay word for word while everything fits
  into `maxChars`.
- After that, five parallel requests shorten the oldest parts into one. Newer parts stay as they are.
- The summary ends with the files that were read and changed, latest first. The list takes at most a tenth of the summary.

## Writing ahead

This part applies unless [`ahead`](settings.md#writing-ahead) is `false`.

1. The work begins 40,000 tokens before pi's threshold, or a quarter of the threshold before it in a small window.
2. The agent and the requests for the summary take turns, so that none of them leaves behind a turn that the provider stopped.
3. The finished summary goes in at the end of a turn. All messages after its cut stay word for word.

If pi compacts first, it waits for the summary on its way. The extension writes a new summary, and reuses the notes that still
fit, in these cases:

- The conversation changed in the meantime.
- The messages after the cut take more than 40% of the threshold.
- You run `/compact`.

Aborting the agent also stops this work.

## Cache

With `ahead`, a request for notes repeats the agent's last request and adds the instructions at the end. The provider can then serve almost all
of it from its cache. The extension uses this form when all of these hold:

- The new request begins with the agent's complete last request.
- That request is less than four and a half minutes old.
- The provider reported cache use for it.
- The session's model writes the summary.

Otherwise, and without `ahead`, each segment is sent by itself at the full input price.

To check your provider, clone this repository and run the probe. It makes two short model calls and costs from a few cents up to
about 40 cents:

```bash
npm run cache-probe -- --model amazon-bedrock/global.anthropic.claude-opus-5-6
```

## Cost to expect

- After a compaction written ahead, the agent carries about 50,000 more tokens of recent messages. Reading them from the cache
  costs about $0.01 a turn with Claude Opus 5.6.
- A session that ends just before its compaction has paid for a summary that goes unused. The cost appears in the session's total
  under `deep-compact`.
