import type { Observation } from "./rag-contract.js";

/**
 * Mechanical citation-support warning. It complements the judge's citation score: identity checks prove that a
 * citation points to a retrieved passage, but not that the passage supports the cited sentence.
 *
 * Only inline markers such as "[refunds#2]" can be attributed to answer text. The text between the previous
 * bracketed marker and this marker is compared with the cited passage by content-word overlap. Overlap is a
 * heuristic, so a warning makes an otherwise passing case inconclusive for review; it never fails a case.
 */
export type CitationSupportWarning = {
  citationId: string;
  reason: "weak_overlap" | "better_match_elsewhere";
  overlap: number;
  bestOtherId?: string;
  bestOtherOverlap?: number;
};

export const CITATION_SUPPORT_LIMITS = { minimumSegmentWords: 4, weakOverlap: 0.25, betterMatch: 0.75, margin: 0.4 } as const;

const STOP = new Set(("a an the and or but if of to in on at for from by with without as is are was were be been being it its this " +
  "that these those you your we our us they them their he she his her i me my can could will would should may might do does did " +
  "not no yes so than then there here when where what which who whom how why all any each every some such only also just into out " +
  "over under about after before again more most other own same too very have has had").split(" "));
const stem = (w: string) => w.length > 4 ? w.replace(/(ing|ed|es|s)$/, "") : w;
export function contentWords(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(w => (w.length > 2 || /\d/.test(w)) && !STOP.has(w)).map(stem));
}
function overlap(segment: Set<string>, passage: string): number {
  const words = contentWords(passage);
  let shared = 0;
  for (const w of segment) if (words.has(w)) shared++;
  return segment.size ? shared / segment.size : 0;
}
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function citationSupportWarnings(observation: Observation): CitationSupportWarning[] {
  const chunks = observation.retrievedChunks ?? [];
  const warnings: CitationSupportWarning[] = [];
  const seen = new Set<string>();
  for (const citation of observation.citations ?? []) {
    const id = citation.chunkId ?? citation.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const cited = chunks.find(chunk => (chunk.chunkId ?? chunk.id) === id);
    if (!cited) continue; // Identity failures are reported by citationIdentity.
    for (const marker of observation.answer.matchAll(new RegExp(`\\[${escape(id)}\\]`, "g"))) {
      const before = observation.answer.slice(0, marker.index);
      const segment = contentWords(before.slice(before.lastIndexOf("]") + 1));
      if (segment.size < CITATION_SUPPORT_LIMITS.minimumSegmentWords) continue;
      const own = overlap(segment, cited.content);
      let bestOtherId: string | undefined, bestOtherOverlap = 0;
      for (const other of chunks) {
        const otherId = other.chunkId ?? other.id;
        if (other === cited || !otherId) continue;
        const value = overlap(segment, other.content);
        if (value > bestOtherOverlap) { bestOtherOverlap = value; bestOtherId = otherId; }
      }
      const round = (n: number) => Math.round(n * 100) / 100;
      if (bestOtherId && bestOtherOverlap >= CITATION_SUPPORT_LIMITS.betterMatch &&
        bestOtherOverlap - own >= CITATION_SUPPORT_LIMITS.margin) {
        warnings.push({ citationId: id, reason: "better_match_elsewhere", overlap: round(own), bestOtherId, bestOtherOverlap: round(bestOtherOverlap) });
      } else if (own < CITATION_SUPPORT_LIMITS.weakOverlap) {
        warnings.push({ citationId: id, reason: "weak_overlap", overlap: round(own) });
      }
    }
  }
  return warnings;
}

export function describeCitationSupportWarning(w: CitationSupportWarning): string {
  return w.reason === "better_match_elsewhere"
    ? `Text cited as ${w.citationId} shares ${Math.round(w.overlap * 100)}% of its content words with that passage, but ${Math.round(w.bestOtherOverlap! * 100)}% with ${w.bestOtherId}.`
    : `Text cited as ${w.citationId} shares only ${Math.round(w.overlap * 100)}% of its content words with that passage.`;
}
