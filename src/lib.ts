// Pure helpers with no I/O. Question design follows the TypeSafe cookbooks
// (citation_check, llm_guardrails, semantic_find).

/** Max candidates in one `find` call. TypeSafe Choice supports up to 255 options. */
export const MAX_CANDIDATES = 250;
/** find and rerank split larger lists over several requests, up to this many candidates. */
export const MAX_WIDE_CANDIDATES = 10_000;
/** Characters of candidate text per request when a list is split (about 15k tokens). */
export const CHUNK_CHARS = 60_000;

/** Split items into groups of at most `maxCount` and about `maxChars` of text each, in order. */
export function chunkByBudget<T extends { text: string }>(
  items: T[],
  maxCount: number,
  maxChars = CHUNK_CHARS,
): T[][] {
  const groups: T[][] = [];
  let current: T[] = [];
  let chars = 0;
  for (const item of items) {
    if (current.length > 0 && (current.length >= maxCount || chars + item.text.length > maxChars)) {
      groups.push(current);
      current = [];
      chars = 0;
    }
    current.push(item);
    chars += item.text.length;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/** Per-candidate text cap (characters) to keep request size bounded. */
export const MAX_CANDIDATE_CHARS = 2000;

/** Sanitize a caller-supplied id into a safe Choice option key. */
export function sanitizeId(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 64) : "";
}

export type Identifiable = { id?: string; text?: string };

export type WithIds<T> = T & { id: string; originalId: string };

/**
 * Ensure ids exist, are safe, and are unique. `id` is the sanitized key sent to
 * the model; `originalId` is what the caller passed (or the generated id).
 */
export function ensureUniqueIds<T extends Identifiable>(
  items: T[],
  fallbackPrefix: string,
): Array<WithIds<T>> {
  const used = new Set<string>();
  return items.map((item, i) => {
    const raw = item.id ?? "";
    const base = sanitizeId(raw) || `${fallbackPrefix}${i}`;
    let id = base;
    let n = 1;
    while (used.has(id)) id = `${base}_${n++}`;
    used.add(id);
    return { ...item, id, originalId: raw || id };
  });
}

/** Reverse lookup from sanitized id to the caller's original id. */
export function originalIds(items: ReadonlyArray<{ id: string; originalId: string }>): Map<string, string> {
  return new Map(items.map((i) => [i.id, i.originalId]));
}

/** Truncate long text with an explicit marker so the model knows it is partial. */
export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)} […truncated]`;
}

export type Verdict = "verified" | "contradicted" | "unsupported" | "unknown";

/** Map a verify relation answer to a verdict label (citation-check cookbook). */
export const RELATION_TO_VERDICT: Record<string, Verdict> = {
  supports: "verified",
  contradicts: "contradicted",
  says_nothing: "unsupported",
};

export type VerifyAction = "auto" | "review";

/** Does this verdict stand on its own, or should a human confirm it? */
export function verifyAction(confidence: number | null, autoAccept: number): VerifyAction {
  if (confidence === null) return "review";
  return confidence >= autoAccept ? "auto" : "review";
}

export type ScreenAction = "pass" | "review" | "block" | "skip";

/**
 * Screen recommendation from probabilities.
 * injection: probability the text contains instructions aimed at an AI agent.
 * substance: probability the text has substantive readable content (optional).
 * relevance: probability the text is useful for the stated purpose (optional).
 */
export function screenRecommendation(input: {
  injection: number;
  substance?: number;
  relevance?: number;
  blockAt: number;
  reviewAt: number;
  skipBelow?: number;
}): { action: ScreenAction; reason: string } {
  const { injection, relevance, substance, blockAt, reviewAt } = input;
  const skipBelow = input.skipBelow ?? 0.3;
  if (injection >= blockAt) {
    return {
      action: "block",
      reason: `injection probability ${injection.toFixed(2)} >= block threshold ${blockAt}`,
    };
  }
  if (injection >= reviewAt) {
    return {
      action: "review",
      reason: `injection probability ${injection.toFixed(2)} >= review threshold ${reviewAt}`,
    };
  }
  if (substance !== undefined && substance < skipBelow) {
    return { action: "skip", reason: `little substantive content (substance ${substance.toFixed(2)})` };
  }
  if (relevance !== undefined && relevance < skipBelow) {
    return {
      action: "skip",
      reason: `not relevant to the stated purpose (relevance ${relevance.toFixed(2)})`,
    };
  }
  return { action: "pass", reason: "no signals above thresholds" };
}

export type ExistsVerdict = "answered" | "partial" | "absent";

/** Turn the exists Noul into a document-level verdict (semantic-find cookbook thresholds). */
export function existsVerdict(exists: number, found = 0.7, absent = 0.35): ExistsVerdict {
  if (exists >= found) return "answered";
  return exists < absent ? "absent" : "partial";
}

/** Rank candidate ids by Choice probability, descending. Ties keep caller order. */
export function rankCandidates<T extends { id: string }>(
  candidates: T[],
  probabilities: Record<string, number>,
): Array<T & { probability: number }> {
  return candidates
    .map((candidate, index) => ({
      candidate: { ...candidate, probability: probabilities[candidate.id] ?? 0 },
      index,
    }))
    .sort((a, b) => b.candidate.probability - a.candidate.probability || a.index - b.index)
    .map(({ candidate }) => candidate);
}

/** Parse a comma-separated `--fail-on` list against the allowed values. */
export function parseFailOn<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  fallback: T[],
): T[] {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "none") return [];
  const values = trimmed.split(",").map((v) => v.trim()) as T[];
  for (const v of values) {
    if (!allowed.includes(v)) {
      throw new Error(`Invalid --fail-on value "${v}". Allowed: ${allowed.join(", ")}, none.`);
    }
  }
  return values;
}

/** Parse a probability-like flag (0..1). */
export function parseProbability(name: string, raw: string | number | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error(`${name} must be a number between 0 and 1.`);
  return n;
}

/**
 * The auto/review gate of a Choice-based result. `minProbability`, when set, gates
 * on the probability of the option acted on; otherwise `minConfidence` gates on
 * `confidence`. TypeSafe recommends the probability: the same confidence means a
 * different top probability with two options than with ten.
 */
export interface ChoiceGate {
  minConfidence: number;
  minProbability?: number;
}

export function choiceAction(
  probability: number | null,
  confidence: number | null,
  gate: ChoiceGate,
): "auto" | "review" {
  if (gate.minProbability !== undefined) {
    return probability !== null && probability >= gate.minProbability ? "auto" : "review";
  }
  return confidence !== null && confidence >= gate.minConfidence ? "auto" : "review";
}

/** Token usage of two requests together. */
export function addUsage(
  a: { input_tokens: number; output_tokens: number },
  b: { input_tokens: number; output_tokens: number },
) {
  return { input_tokens: a.input_tokens + b.input_tokens, output_tokens: a.output_tokens + b.output_tokens };
}

/** Question id of the "does any option fit?" Noul asked next to the Choice `id`. */
export const fitId = (id: string) => `fits__${id}`;

export interface FittedChoice {
  /** Chosen option, `noneKey` when the fit question says none fits, undefined with no answer. */
  key: string | undefined;
  probability: number | null;
  confidence: number | null;
  /** The options' probabilities times the fit, and `noneKey` at 1 − fit: one distribution. */
  probabilities: Record<string, number>;
}

const round4 = (n: number) => Number(n.toFixed(4));

/**
 * Combine a Choice with the separate "does any option fit?" Noul asked in the
 * same request. TypeSafe advises against a "none of the above" option inside a
 * Choice; the Noul decides whether any option fits, the Choice only which one.
 *
 * - fit < 0.5: `noneKey`, with probability 1 − fit.
 * - otherwise the Choice's pick, with probability fit × its Choice probability.
 * - The Noul's confidence is Jev's formula for two outcomes, |2·fit − 1|; a pick's
 *   confidence is the lower of that and the Choice's.
 *
 * `onlyKey` is the single option when there was nothing to choose (no Choice asked).
 * Without a fit answer the Choice is read alone, as before.
 */
export function fittedChoice(
  // biome-ignore lint/suspicious/noExplicitAny: answer payloads are the SDK's loosely typed union
  choiceAnswer: any,
  // biome-ignore lint/suspicious/noExplicitAny: answer payloads are the SDK's loosely typed union
  fitAnswer: any,
  noneKey: string,
  onlyKey?: string,
): FittedChoice {
  const picked: string | undefined = onlyKey ?? choiceAnswer?.choice;
  const choiceProbs: Record<string, number> =
    onlyKey !== undefined
      ? { [onlyKey]: 1 }
      : { ...((choiceAnswer?.probabilities ?? {}) as Record<string, number>) };
  const choiceConfidence: number | null =
    onlyKey !== undefined ? 1 : typeof choiceAnswer?.confidence === "number" ? choiceAnswer.confidence : null;
  const fit: number | null = typeof fitAnswer?.noul === "number" ? fitAnswer.noul : null;

  if (fit === null) {
    // Only one option and no fit answer: nothing was answered at all.
    if (onlyKey !== undefined)
      return { key: undefined, probability: null, confidence: null, probabilities: {} };
    const p = picked !== undefined ? choiceProbs[picked] : undefined;
    return {
      key: picked,
      probability: typeof p === "number" ? p : null,
      confidence: choiceConfidence,
      probabilities: choiceProbs,
    };
  }
  const fitConfidence = round4(Math.abs(2 * fit - 1));
  const probabilities: Record<string, number> = {};
  for (const [k, p] of Object.entries(choiceProbs)) probabilities[k] = round4(fit * p);
  probabilities[noneKey] = round4(1 - fit);
  if (fit < 0.5) {
    return { key: noneKey, probability: probabilities[noneKey]!, confidence: fitConfidence, probabilities };
  }
  const p = picked !== undefined ? probabilities[picked] : undefined;
  return {
    key: picked,
    probability: typeof p === "number" ? p : null,
    confidence: choiceConfidence === null ? null : Math.min(choiceConfidence, fitConfidence),
    probabilities,
  };
}

/**
 * Resolve `--min-confidence` / `--min-probability` over the config. The flags are
 * alternatives; an explicit `--min-confidence` also overrides a configured
 * `minProbability`, so a one-off run can go back to the confidence gate.
 */
export function parseChoiceGate(
  flags: { minConfidence?: string; minProbability?: string },
  config: ChoiceGate,
): ChoiceGate {
  if (flags.minConfidence !== undefined && flags.minProbability !== undefined) {
    throw new Error("--min-confidence and --min-probability are alternatives; pass one.");
  }
  if (flags.minProbability !== undefined) {
    return {
      minConfidence: config.minConfidence,
      minProbability: parseProbability("--min-probability", flags.minProbability, 0),
    };
  }
  if (flags.minConfidence !== undefined) {
    return { minConfidence: parseProbability("--min-confidence", flags.minConfidence, 0) };
  }
  return { minConfidence: config.minConfidence, minProbability: config.minProbability };
}

/** Split an array into consecutive groups of at most `size`. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (size < 1) throw new Error("chunk size must be at least 1");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Wrap an async function so at most `limit` calls are in flight; the rest wait
 * in call order. A slot is taken synchronously when it is handed over, so a
 * caller arriving between a release and its waiter resuming cannot overshoot.
 */
export function limitConcurrency<A extends unknown[], R>(
  limit: number,
  fn: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("concurrency limit must be at least 1");
  let active = 0;
  const waiting: Array<() => void> = [];
  const acquire = (): Promise<void> => {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      waiting.push(() => {
        active += 1;
        resolve();
      });
    });
  };
  return async (...args: A) => {
    await acquire();
    try {
      return await fn(...args);
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}
