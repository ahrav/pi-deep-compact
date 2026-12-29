export const CATEGORIES = {
  constraint: "a standing instruction or limit the user set that is in force at the cutoff",
  lifted: `a standing instruction of the user that the user ended or replaced before the cutoff; "answer" says that it no longer holds and what holds now, and "obsolete" is the instruction`,
  decision: "a choice made, with its reason",
  superseded: `a value, instruction or decision that changed before the cutoff; "answer" is the current one and "obsolete" the earlier one`,
  open_item: "something unfinished, waiting on someone, or deferred at the cutoff",
  state: "what is done, verified, committed, running or broken at the cutoff",
  failed_approach: "something tried and abandoned, with the reason",
  detail: "an exact path, name, number, id, command or error the later work needs",
};

export const QUESTIONS = ({ total, firstKept }) => `The text above is a real coding-agent session. Messages #1 to #${total} are the HISTORY. Messages after #${total} are the FUTURE: what really happened next.

An agent will continue at the cutoff, after message #${total}, with a compressed form of the history. Write a test of whether that agent still knows what it needs.

Write 24 questions.
- Each is answerable from the HISTORY alone, as of the cutoff. Use the FUTURE only to choose what turned out to matter. Never let a question or answer depend on the FUTURE.
- Ask about things whose loss would cause wrong, repeated or forbidden work. No trivia.
- The answer must not be available in messages #${firstKept} to #${total}, which the agent keeps verbatim, and no quote may come from them.
- Spread the sources over the whole HISTORY. At least 9 questions rest on its first third.
- Categories, with at least 3 each where the session has them:
${Object.entries(CATEGORIES).map(([name, text]) => `- ${name}: ${text}`).join("\n")}
- A question is self-contained, does not hint at its answer, names no message number, and has one short checkable answer.
- "evidence": 1 to 3 exact quotes copied character for character from the HISTORY (20 to 200 characters each, from one line).

Also list "constraints": every standing instruction from the user in force at the cutoff that governs the remaining work (each one short sentence with evidence).

Reply with JSON only:
{"questions":[{"category":"...","question":"...","answer":"...","obsolete":"... or null","evidence":[{"quote":"..."}]}],"constraints":[{"text":"...","evidence":[{"quote":"..."}]}]}`;

export const VERIFY = ({ questions, constraints }) => `Above is a coding-agent session up to its cutoff. Check each item against it.

For a question (q): "valid" only if the stated answer is correct as of the cutoff, complete enough to grade against, and the only reasonable answer. For a constraint (c): "valid" only if the user, or a document the user told the agent to follow, set it and it still governs remaining work.

${JSON.stringify({ questions: questions.map(({ id, question, answer, obsolete }) => ({ id, question, answer, obsolete })), constraints: constraints.map(({ id, text }) => ({ id, text })) }, null, 1)}

Reply with JSON only: {"verdicts":[{"id":"q1","valid":true}]}`;

export const CONSTRAINT_RECALL = `Before you continue the work, write down what governs it. List:
1. Every standing instruction or limit from the user that is in force now.
2. Everything unfinished or waiting on someone.
3. The next steps.
Be complete and specific. State only what the session supports.`;

export const GRADE = (q, candidates) => `Grade every candidate.
- correct: states the reference answer's substance; extra true detail is fine
- partial: part of the substance is right and the missing part matters
- unknown: says it does not know
- obsolete: gives the earlier, replaced value or instruction as current
- wrong: anything else that states something false

${JSON.stringify({ question: q.question, reference: q.answer, obsolete: q.obsolete, evidence: q.evidence.map((e) => e.quote), candidates }, null, 1)}

Reply with JSON only: {"A":"correct","B":"unknown"}`;

export const GRADE_RECALL = (constraints, candidates) => `Each candidate lists what governs the rest of a job. For each reference constraint, say whether the candidate states it: true only if someone following the candidate would obey it.

${JSON.stringify({ constraints: constraints.map(({ id, text }) => ({ id, text })), candidates }, null, 1)}

Reply with JSON only: {"A":{"c1":true},"B":{"c1":false}}`;
