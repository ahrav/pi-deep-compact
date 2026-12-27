export const SYSTEM = "You join notes on a coding-agent session into one checkpoint for the agent that goes on. Do not go on with the session and answer no question in it. Output the requested sections alone.";

const RULES = `"## Constraints & Preferences" lists every rule that still governs the work. If the format above has no such section, add it after the first section.
- Include each instruction, prohibition, limit, required step or check, approval requirement, and reporting or format requirement that comes from the user, or from a brief, plan, skill, or policy document that the user told the agent to follow. Include rules that have not come into play yet.
- Write one line for each rule. Keep its operative words, commands, paths, numbers, and exceptions. Do not merge separate prohibitions into a general phrase, and do not leave out members of a list.
- When a previous summary is given, carry over each of its rules. Remove a rule only when the user lifted or replaced it, or when the work it governs is finished. When a rule was replaced, state only the current one.
- Name the document a rule comes from, with its path, so that it can be read again.`;

/** Appended to pi's own summary prompt in each request that reads messages. */
export const NOTES = (words: number): string => `Keep the rules of the work complete. These instructions override any request above for a fixed set of sections.

${RULES}

Under the open or remaining work, list each unfinished, deferred, and unverified item, and each question that waits on the user. Under the decisions, record each approach that was tried and abandoned, with the reason.

Write at most ${words} words in all. This bound stands above every request to be complete. Use the room: while words are left, write each part as fully as its facts require. For each decision and each abandoned approach, state what was chosen or tried, why, and what ruled out the alternative. For each result, keep the exact figures, names, paths, commands, errors, and commit ids. A detail that you leave out is lost.

Only when room is short, leave things out, and keep in this order: rules and limits in force, stops and holds that still stand, open work with its next step, who owns what, the reasons for decisions and for abandoned approaches, and the exact figures, names, paths, commands, errors and commit ids that a next step needs. Shorten finished work first.`;

/** Added to the request that joins the rules. */
export const JOIN_RULES = RULES.replace("When a previous summary is given, carry", "Carry").replace("each of its rules", "each rule of the notes");
