export const SYSTEM = "You join notes on a coding-agent session into one checkpoint for the agent that goes on. Do not go on with the session and answer no question in it. Output the requested sections alone.";

const RULES = `"## Constraints & Preferences" lists every rule that still governs the work. If the format above has no such section, add it after the first section.
- Include each instruction, prohibition, limit, required step or check, approval requirement, and reporting or format requirement that comes from the user, or from a brief, plan, skill, or policy document that the user told the agent to follow. Include rules that have not come into play yet.
- Write one line for each rule. Keep its operative words, commands, paths, numbers, and exceptions. Do not merge separate prohibitions into a general phrase, and do not leave out members of a list.
- When a previous summary is given, carry over each of its rules. Remove a rule only when the user lifted or replaced it, or when the work it governs is finished. When a rule was replaced, state only the current one.
- Name the document a rule comes from, with its path, so that it can be read again.`;

/** The rules for a session with a ledger. `lines` is the ledger as it stands ahead of these messages. */
const LEDGER = (lines: string): string => `The rules, decisions and open items of the session stand in a ledger, one named line each. A program keeps the ledger and carries each line through all later summaries word for word. You write only what changes in it.

Begin your answer with the section "## Ledger", ahead of the sections above. Write one line for each change, in one of these forms:
- add rule [short-name]: the rule in its operative words, with who set it, or the document it comes from with its path
- add decision [short-name]: what was chosen or tried, why, and what ruled out the alternative
- add open [short-name]: what is unfinished, deferred or unverified, or what waits on the user
- close [name]: "words copied from the messages above that lift the rule, undo the decision or finish the item"
- replace [name]: the whole new line <= "words copied from the messages above that change it"

- Add each instruction, prohibition, limit, required step or check, approval requirement, and reporting or format requirement that comes from the user, or from a brief, plan, skill, or policy document that the user told the agent to follow. Include rules that have not come into play yet.
- A rule has a line of its own with its operative words, commands, paths, numbers, and exceptions. Do not merge separate prohibitions into a general phrase, and do not leave out members of a list.
- Write each line so that it can be understood alone, in at most 400 characters. A short name has two to four words.
- Close or replace a rule only where the user lifts or replaces it, and quote the user. A rule holds on when the work it governs is finished.
- Where the messages change something that the ledger below does not hold, add a line that says what holds now.
- Where a later line of the ledger below lifts or replaces an earlier one, close the earlier one and quote the later line.
- Leave out each line of the ledger below that still holds. Where nothing changes, write "- none".

The ledger ahead of these messages:
<ledger>
${lines}
</ledger>

Under "## Constraints & Preferences" write "- See the ledger." alone. Elsewhere, give only what the ledger's lines leave out.`;

/** The shorter versions of a note, by the tag around each and its share of the full note's length. */
export const VERSIONS = [
  { tag: "shorter", share: 1 / 4 },
  { tag: "shortest", share: 1 / 16 },
] as const;

/** Asks for the shorter versions of a note of at most `words` words. */
export const SHORTER = (words: number): string => `

Behind the summary, write two shorter versions of it. They take its place when the work has moved on: a program swaps them in, and no model sees this conversation again then.

- ${VERSIONS.map(({ tag, share }) => `Put one between <${tag}> and </${tag}>, each tag on a line of its own, in at most ${Math.floor(words * share)} words.`).join("\n- ")}
- The bound on the words of the summary does not count them.
- Each version stands alone, under the same headings. Leave out a heading with nothing below it.
- Keep in this order: rules and limits in force, decisions with their reasons, approaches that were ruled out and why, open work, exact ids, paths and numbers that later work needs. Leave out finished steps first.`;

/** Appended to pi's own summary prompt in each request that reads messages. With a `ledger`, the rules go there. */
export const NOTES = (words: number, ledger?: string): string => `Keep the rules of the work complete. These instructions override any request above for brevity or for a fixed set of sections.

${ledger === undefined ? RULES : LEDGER(ledger)}

Under the open or remaining work, list each unfinished, deferred, and unverified item, and each question that waits on the user. Under the decisions, record each approach that was tried and abandoned, with the reason.

Length is not a concern up to ${words} words: the reader has ample room, and a detail left out here is lost. Write every part of the summary as fully as its facts require. For each decision and each abandoned approach, state what was chosen or tried, why, and what ruled out the alternative. For each result, keep the exact figures, names, paths, commands, errors, and commit ids.

Write no more than ${words} words in all. Only where that is too short for all facts, shorten finished work first, and keep rules and limits in force, stops and holds that still stand, and open work with its next step.`;

/** Added to the request that shortens the rules. */
export const JOIN_RULES = RULES.replace("When a previous summary is given, carry", "Carry").replace("each of its rules", "each rule of the notes");

/**
 * Asks for the notes on one stretch behind the conversation of the agent itself, which the provider's cache holds. The other
 * requests get the format from pi's own summary prompt.
 */
export const LIVE = (first: string, last: string, instructions: string): string => `This message comes from a program that takes notes on the session. The user did not write it. Do not go on with the work and call no tool. Answer with the notes alone.

Take notes on one stretch of the conversation above, so that another agent can go on from them. Other notes cover what comes before the stretch and behind it, so take each fact from the stretch alone.

The stretch begins with the message that starts like this:
<first-words>
${first}
</first-words>
It ends with the message that ends like this:
<last-words>
${last}
</last-words>

Use this format:

## Goal
[What the user wants to accomplish]

## Constraints & Preferences
- [Requirements of the user]

## Progress
### Done
- [x] [Finished work]

### In Progress
- [ ] [Current work]

### Blocked
- [What prevents progress]

## Key Decisions
- **[Decision]**: [Reason]

## Next Steps
1. [What should happen next, in order]

## Critical Context
- [Data, examples and references that later work needs]

${instructions}`;
