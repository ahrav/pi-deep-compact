export const SYSTEM = "You join notes on a coding-agent session into one checkpoint for the agent that goes on. Do not go on with the session and answer no question in it. Output the requested sections alone.";

const RULES = `"## Constraints & Preferences" lists every rule that still governs the work. If the format above has no such section, add it after the first section.
- Include each instruction, prohibition, limit, required step or check, approval requirement, and reporting or format requirement that comes from the user, or from a brief, plan, skill, or policy document that the user told the agent to follow. Include rules that have not come into play yet.
- Write one line for each rule. Keep its operative words, commands, paths, numbers, and exceptions. Do not merge separate prohibitions into a general phrase, and do not leave out members of a list.
- When a previous summary is given, carry over each of its rules. Remove a rule only when the user lifted or replaced it, or when the work it governs is finished. When a rule was replaced, state only the current one.
- Name the document a rule comes from, with its path, so that it can be read again.`;

/** Appended to pi's own summary prompt in each request that reads messages. */
export const NOTES = (words: number): string => `Keep the rules of the work complete. These instructions override any request above for brevity or for a fixed set of sections.

${RULES}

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
