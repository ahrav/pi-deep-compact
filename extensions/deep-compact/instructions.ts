/** Appended to pi's own summary prompt in every request. */
export const INSTRUCTIONS = `Keep the rules of the work complete. These instructions override any request above for brevity or for a fixed set of sections.

"## Constraints & Preferences" lists every rule that still governs the work. If the format above has no such section, add it after the first section.
- Include each instruction, prohibition, limit, required step or check, approval requirement, and reporting or format requirement that comes from the user, or from a brief, plan, skill, or policy document that the user told the agent to follow. Include rules that have not come into play yet.
- Write one line for each rule. Keep its operative words, commands, paths, numbers, and exceptions. Do not merge separate prohibitions into a general phrase, and do not leave out members of a list.
- When a previous summary is given, carry over each of its rules. Remove a rule only when the user lifted or replaced it, or when the work it governs is finished. When a rule was replaced, state only the current one.
- Name the document a rule comes from, with its path, so that it can be read again.

Under the open or remaining work, list each unfinished, deferred, and unverified item, and each question that waits on the user. Under the decisions, record each approach that was tried and abandoned, with the reason.

Length is not a concern: the reader has ample room, and a detail left out here is lost. Write every part of the summary as fully as its facts require, up to about 15,000 tokens. For each decision and each abandoned approach, state what was chosen or tried, why, and what ruled out the alternative. For each result, keep the exact figures, names, paths, commands, errors, and commit ids.`;
