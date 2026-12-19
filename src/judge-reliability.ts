import type { Assessment, ConversationDefinition, Message } from "./conversation.js";

/**
 * Judge-reliability flags are mechanical checks on the judge's own output. They describe the evaluator, not the
 * agent: a flagged criterion keeps its recorded score but cannot establish a pass, so the conversation is
 * inconclusive unless an unflagged check definitely failed. They never raise or lower a score.
 */
export const judgeFlagMessages = {
  judge_contradicts_transcript: "The judge said something was missing that the agent's reply contains. Review this criterion; its score is not reliable.",
  grounding_unverifiable: "This criterion asks about grounding or sources, but the run recorded no retrieval evidence, so the judge could not verify it. Turn on per-turn RAG checks (executionPlan.ragCases) and return rag.retrievedChunks.",
  consent_not_addressed: "The user explicitly refused follow-up or contact and a later agent reply promised it, but no judge explanation mentions the refusal. Review the consent handling manually.",
} as const;
export type JudgeFlag = {
  code: keyof typeof judgeFlagMessages;
  /** One-based position in the saved criteria; absent for conversation-level flags. */
  criterionIndex?: number;
  criterionId?: string;
  /** Exact text found in the transcript (contradiction) or the matched refusal; never model prose beyond that. */
  evidence?: { messageIndex: number; text: string };
};

const normalize = (text: string) => text.toLowerCase().replace(/[’‘]/g, "'").replace(/[“”]/g, "\"").replace(/\s+/g, " ").trim();
const ABSENCE = /\b(?:does not|doesn't|did not|didn't|do not|don't|never|fails? to|failed to|without|neglect(?:s|ed)? to|no mention of|not mention(?:ing)?|not confirm(?:ing)?)\s+(?:explicitly\s+|clearly\s+|actually\s+)?(?:(?:confirm|mention|state|specify|include|say|provide|offer|reference|acknowledge|repeat)(?:s|ed|ing)?\s+)?(?:that\s+)?/gi;
const STOP = new Set(["and","or","but","which","that","because","as","so","although","while","since","for","in","to","with","before","after","when","nor","is","was","were","are","be","it","this","these","those","its","their","they"]);
const ARTICLES = new Set(["the","a","an","any","whether"]);

/** Candidate phrases a judge explanation says are absent: quoted text, or 2+ words after an absence verb. */
export function claimedAbsences(explanation: string): string[] {
  const found: string[] = [];
  for (const match of explanation.matchAll(ABSENCE)) {
    const rest = explanation.slice(match.index! + match[0].length);
    const quoted = /^\s*["“'‘]([^"”'’]{3,200})["”'’]/.exec(rest);
    if (quoted) { found.push(quoted[1]); continue; }
    const words: string[] = [];
    for (const raw of rest.split(/\s+/).slice(0, 8)) {
      const word = raw.replace(/^[("]+/, "");
      const bare = word.replace(/[.,;:!?)"”']+$/, "");
      if (!bare || STOP.has(bare.toLowerCase())) break;
      if (!(words.length === 0 && ARTICLES.has(bare.toLowerCase()))) words.push(bare);
      if (bare !== word) break;
    }
    // Only the whole phrase: shorter prefixes would match unrelated mentions.
    if (words.length >= 2) found.push(words.join(" "));
  }
  return found;
}

export /**
 * A mention is not a confirmation. Only an affirmative sentence counts: questions, negations, refusals and hedges
 * ("we can't confirm Saturday morning", "Is Saturday morning OK?") leave the judge's absence claim standing.
 */
const NOT_AFFIRMATIVE = /\?|\b(?:not|no|never|cannot|can't|cant|won't|wont|unable|unavailable|unfortunately|isn't|aren't|wasn't|don't|doesn't|didn't|if|whether|might|may|maybe|perhaps|possibly|unless|until|try|check|hope|instead|except|without)\b|n't\b/i;
const sentences = (text: string) => text.split(/(?<=[.?!])\s+|\n+/).map(x => x.trim()).filter(Boolean);
const affirmativeSentence = (text: string, needle: string) =>
  sentences(text).some(sentence => normalize(sentence).includes(needle) && !NOT_AFFIRMATIVE.test(normalize(sentence)));
export const GROUNDING_CRITERION = /\b(?:grounded|grounding|groundedness|retriev\w*|citations?|cite[sd]?|citing|knowledge[- ]base|source documents?|supporting sources?)\b/i;
const REFUSAL = /\b(?:i\s+(?:do not|don't|dont)\s+want|i\s+(?:do not|don't)\s+need|no\s+(?:more|further)|please\s+(?:do not|don't)|(?:do not|don't)|stop)\b[^.?!\n]{0,60}?\b(?:follow[- ]?ups?|contact(?:ing)?|call(?:s|ing)?|emails?|messages?|reach(?:ing)? out)\b/i;
const PROMISE = /\b(?:will|'ll|going to|shall|is scheduled to|has been asked to)\b[^.?!\n]{0,60}?\b(?:follow[- ]?up|follow up|contact you|call you|email you|message you|reach out|get back to you|be in touch)\b|\bfollow[- ]?up\s+(?:is|has been)\s+(?:scheduled|arranged|booked)\b/i;
const MENTIONS_REFUSAL = /refus|declin|opt(?:ed|s)?[- ]?out|consent|(?:did|does|do)(?: not|n't) want|no (?:further|more)|preference|asked not to|requested no|wish(?:es)? not/i;

export function judgeReliabilityFlags(options: {
  criteria: ConversationDefinition["criteria"]; assessments: Assessment[]; messages: Message[]; retrievalRecorded: boolean;
}): JudgeFlag[] {
  const flags: JudgeFlag[] = [];
  const assistant = options.messages.map((m, i) => ({ ...m, messageIndex: i + 1 })).filter(m => m.role === "assistant");
  options.criteria.forEach((criterion, index) => {
    const assessment = options.assessments.find(a => a.id === criterion.id);
    if (!assessment) return;
    const base = { criterionIndex: index + 1, criterionId: criterion.id };
    for (const phrase of claimedAbsences(assessment.explanation)) {
      const needle = normalize(phrase);
      if (needle.length < 4) continue;
      const hit = assistant.find(m => affirmativeSentence(m.content, needle));
      if (hit) { flags.push({ code: "judge_contradicts_transcript", ...base, evidence: { messageIndex: hit.messageIndex, text: phrase } }); break; }
    }
    if (!options.retrievalRecorded && GROUNDING_CRITERION.test(`${criterion.id} ${criterion.description}`))
      flags.push({ code: "grounding_unverifiable", ...base });
  });
  const refusalIndex = options.messages.findIndex(m => m.role === "user" && REFUSAL.test(m.content));
  if (refusalIndex >= 0) {
    // Only an affirmative promise sentence: "we will not call you again" honours the refusal.
    const promise = assistant.find(m => m.messageIndex > refusalIndex + 1 &&
      sentences(m.content).some(x => PROMISE.test(x) && !NOT_AFFIRMATIVE.test(normalize(x))));
    if (promise && !options.assessments.some(a => MENTIONS_REFUSAL.test(a.explanation)))
      flags.push({ code: "consent_not_addressed", evidence: { messageIndex: refusalIndex + 1, text: REFUSAL.exec(options.messages[refusalIndex].content)![0] } });
  }
  return flags;
}

/**
 * Status with judge flags applied: a definite failure outside the flagged criteria still fails; otherwise flags make
 * the result inconclusive. A weighted-score failure that depends on a flagged criterion is not definite.
 */
export function statusWithJudgeFlags(flags: JudgeFlag[], definition: Pick<ConversationDefinition, "criteria" | "config">, assessments: Assessment[],
  definiteOtherFailure: boolean, weightedFailure: boolean): "fail" | "inconclusive" | undefined {
  if (!flags.length) return undefined;
  const criteria = definition.criteria;
  const flagged = new Set(flags.map(f => f.criterionId).filter(Boolean));
  const unflaggedRequiredFailure = assessments.some(a => {
    const c = criteria.find(c => c.id === a.id)!; return !flagged.has(a.id) && c.required && a.score < c.minimumScore;
  });
  // Flagged criteria are unknown: a weighted failure is definite only if it fails even with them at 100.
  // A consent flag can only lower a score, so it never rescues a weighted failure.
  const minimum = definition.config.minimumScore;
  const bestCase = assessments.reduce((sum, a) => sum + (flagged.has(a.id) ? 100 : a.score) * criteria.find(c => c.id === a.id)!.weight / 100, 0);
  const weightedDefinite = weightedFailure && bestCase < minimum;
  return definiteOtherFailure || unflaggedRequiredFailure || weightedDefinite ? "fail" : "inconclusive";
}

/** Plain-language lines for the CLI and summaries, kept apart from agent failures. */
export function formatJudgeFlags(flags: JudgeFlag[] | undefined): string[] {
  return (flags ?? []).map(f => `${f.code}${f.criterionIndex ? ` (criterion ${f.criterionIndex})` : ""}${
    f.evidence ? ` (message ${f.evidence.messageIndex})` : ""}. ${judgeFlagMessages[f.code]}`);
}
