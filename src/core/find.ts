import { choice, noul } from "@typesafe-ai/sdk";
import {
  addUsage,
  chunkByBudget,
  type ExistsVerdict,
  ensureUniqueIds,
  existsVerdict,
  limitConcurrency,
  MAX_CANDIDATE_CHARS,
  MAX_CANDIDATES,
  MAX_WIDE_CANDIDATES,
  originalIds,
  rankCandidates,
  truncate,
} from "../lib.js";
import type { AskFn, Usage } from "../provider.js";

export interface CandidateInput {
  id?: string;
  text: string;
}

export interface FindInput {
  query: string;
  candidates: CandidateInput[];
  topK: number;
  /** exists probability at or above which the verdict is `answered`. */
  found: number;
  /** exists probability below which the verdict is `absent`. */
  absent: number;
}

export interface FindHit {
  id: string;
  probability: number;
  text: string;
}

export interface FindOutput {
  command: "find";
  model: string;
  provider: string;
  query: string;
  exists: number;
  exists_verdict: ExistsVerdict;
  top: FindHit[];
  /**
   * Over 250 candidates: how many made the shortlist that the final question was asked over
   * (null when all candidates fit in one question).
   */
  shortlisted: number | null;
  usage: Usage;
}

/** Wide mode: candidates per shortlisting Choice, and how many of each group go on. */
export const FIND_GROUP_SIZE = 100;
export const FIND_SHORTLIST = 20;

export function buildFindRequest(input: Pick<FindInput, "query" | "candidates">) {
  if (input.query.trim().length === 0) throw new Error("Query must not be empty.");
  if (input.candidates.length === 0) throw new Error("At least one candidate is required.");
  if (input.candidates.length > MAX_CANDIDATES) {
    throw new Error(
      `Too many candidates (${input.candidates.length}); the limit is ${MAX_CANDIDATES} per call.`,
    );
  }
  const candidates = ensureUniqueIds(
    input.candidates.map((c) => ({ id: c.id ?? "", text: truncate(c.text, MAX_CANDIDATE_CHARS) })),
    "candidate",
  );
  const criteria: Record<string, null> = Object.fromEntries(candidates.map((c) => [c.id, null]));
  // The query stays in the state, referred to by name, so a query that argues back is read as
  // data. Measured on Jev 1.14: same best-candidate accuracy as quoting it in the question, and a
  // query that told the model which candidate to pick no longer swayed the `exists` answer.
  const questions: Record<string, unknown> = {
    best: choice("Which candidate contains the best answer to the query in `query`?", criteria),
    exists: noul("Does any candidate address or answer the query in `query`?", {
      true: "At least one candidate states or directly implies the answer",
      false: "No candidate addresses this",
    }),
  };
  const state = { query: input.query, candidates: candidates.map(({ id, text }) => ({ id, text })) };
  return { state, questions, candidates };
}

/**
 * Over 250 candidates (TypeSafe's Choice allows 255 options): split them into groups, ask
 * each group which candidate answers best, keep each group's front-runners, then ask the
 * normal question over that shortlist. TypeSafe's infinite-cardinality cookbook and its
 * Airbnb demo use the same two stages.
 */
async function shortlist(ask: AskFn, input: FindInput) {
  if (input.candidates.length > MAX_WIDE_CANDIDATES) {
    throw new Error(
      `Too many candidates (${input.candidates.length}); the limit is ${MAX_WIDE_CANDIDATES} per call.`,
    );
  }
  const all = ensureUniqueIds(
    input.candidates.map((c, index) => ({
      id: c.id ?? "",
      text: truncate(c.text, MAX_CANDIDATE_CHARS),
      index,
    })),
    "candidate",
  );
  const groups = chunkByBudget(all, FIND_GROUP_SIZE);
  const perGroup = Math.max(3, Math.ceil(FIND_SHORTLIST / groups.length));
  const limited = limitConcurrency(4, ask);
  const results = await Promise.all(
    groups.map((group) => {
      const criteria: Record<string, null> = Object.fromEntries(group.map((c) => [c.id, null]));
      const state = { query: input.query, candidates: group.map(({ id, text }) => ({ id, text })) };
      return limited(state, {
        best: choice("Which candidate contains the best answer to the query in `query`?", criteria),
      });
    }),
  );
  const keep: Array<(typeof all)[number] & { probability: number }> = [];
  let usage: Usage = { input_tokens: 0, output_tokens: 0 };
  results.forEach((res, i) => {
    usage = addUsage(usage, res.usage);
    const probs: Record<string, number> = res.answers.best?.probabilities ?? {};
    keep.push(...rankCandidates(groups[i]!, probs).slice(0, perGroup));
  });
  // Many groups can still leave more than one Choice holds: keep the strongest in-group picks.
  const final =
    keep.length > MAX_CANDIDATES
      ? [...keep].sort((a, b) => b.probability - a.probability || a.index - b.index).slice(0, MAX_CANDIDATES)
      : keep;
  return { keep: final.sort((a, b) => a.index - b.index), all, usage };
}

export async function runFind(ask: AskFn, input: FindInput): Promise<FindOutput> {
  if (input.absent > input.found) {
    throw new Error(`--absent (${input.absent}) must not exceed --found (${input.found}).`);
  }
  if (input.candidates.length > MAX_CANDIDATES) {
    const stage1 = await shortlist(ask, input);
    // Ids are already unique and sanitized, so the final request keeps them.
    const out = await runFind(ask, {
      ...input,
      candidates: stage1.keep.map(({ id, index }) => ({ id, text: input.candidates[index]!.text })),
    });
    const original = originalIds(stage1.all);
    return {
      ...out,
      top: out.top.map((h) => ({ ...h, id: original.get(h.id) ?? h.id })),
      shortlisted: stage1.keep.length,
      usage: addUsage(stage1.usage, out.usage),
    };
  }
  const { state, questions, candidates } = buildFindRequest(input);
  const { answers, usage, provider, model } = await ask(state, questions);

  const probabilities: Record<string, number> = answers.best?.probabilities ?? {};
  const ranked = rankCandidates(candidates, probabilities).slice(0, input.topK);
  const exists: number = typeof answers.exists?.noul === "number" ? answers.exists.noul : 0;
  // Report the caller's original ids, not the sanitized Choice keys.
  const original = originalIds(candidates);

  return {
    command: "find",
    model,
    provider,
    query: input.query,
    exists,
    exists_verdict: existsVerdict(exists, input.found, input.absent),
    top: ranked.map((c) => ({
      id: original.get(c.id) ?? c.id,
      probability: Number(c.probability.toFixed(4)),
      text: c.text,
    })),
    shortlisted: null,
    usage,
  };
}

export const FIND_FAIL_CONDITIONS = ["absent", "partial"] as const;
export type FindFailCondition = (typeof FIND_FAIL_CONDITIONS)[number];

export function findFailed(output: FindOutput, conditions: readonly FindFailCondition[]): boolean {
  return (conditions as readonly string[]).includes(output.exists_verdict);
}
