// Keeps the recent messages and writes no summary, for the arm that shows what those messages alone are worth.
export default (pi) => pi.on("session_before_compact", ({ preparation }) => ({ compaction: { summary: "(no summary)", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore } }));
