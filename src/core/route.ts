// Routing: pick a handler for a request and fill its closed-set arguments in
// one call. Argument questions for every handler are asked speculatively in the
// same request; code reads only the chosen handler's answers.
// Patterns: function_calling and intent-routing.

import { choice, noul, score } from "@typesafe-ai/sdk";
import { z } from "zod";
import { formatZodError } from "../config.js";
import { addUsage, type ChoiceGate, choiceAction, fitId, fittedChoice, sanitizeId } from "../lib.js";
import type { AskFn, AskResult, Usage } from "../provider.js";

const entry = z.union([z.string(), z.null()]);

const argSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("choice"),
    instructions: z.string().optional(),
    options: z.union([z.array(z.string().min(1)).min(2), z.record(z.string().min(1), entry)]),
  }),
  z.object({ type: z.literal("noul"), instructions: z.string() }),
  z.object({
    type: z.literal("score"),
    instructions: z.string().optional(),
    levels: z.array(z.string()).min(2),
  }),
]);

const handlerSchema = z.object({
  description: z.string().nullable().optional(),
  args: z.record(z.string().regex(/^[A-Za-z0-9_.-]+$/), argSchema).optional(),
});

export const handlersSchema = z.record(z.string().min(1), z.union([handlerSchema, z.string(), z.null()]));

export type ArgSpec = z.infer<typeof argSchema>;
export interface HandlerSpec {
  description: string | null;
  args: Record<string, ArgSpec>;
}
export type Handlers = Record<string, HandlerSpec>;

export const NONE_HANDLER = "none";

/** Accept `{name: "description"}`, `{name: null}`, or `{name: {description, args}}`. */
export function parseHandlers(input: unknown): Handlers {
  const result = handlersSchema.safeParse(input);
  if (!result.success) throw new Error(`Invalid handlers: ${formatZodError(result.error)}`);
  const out: Handlers = {};
  for (const [name, spec] of Object.entries(result.data)) {
    if (name === NONE_HANDLER) throw new Error(`"${NONE_HANDLER}" is reserved; rename that handler.`);
    if (!sanitizeId(name) || sanitizeId(name) !== name) {
      throw new Error(`Handler name "${name}" must use only letters, digits, _, -, or . (no spaces).`);
    }
    if (spec === null || typeof spec === "string") out[name] = { description: spec, args: {} };
    else out[name] = { description: spec.description ?? null, args: spec.args ?? {} };
  }
  if (Object.keys(out).length === 0) throw new Error("At least one handler is required.");
  return out;
}

/** Parse the `a:description,b,c:description` shorthand. */
export function parseHandlerList(raw: string): Handlers {
  const out: Handlers = {};
  for (const part of raw
    .split(/(?<!\\),/)
    .map((s) => s.replace(/\\,/g, ",").trim())
    .filter(Boolean)) {
    const colon = part.indexOf(":");
    const name = (colon === -1 ? part : part.slice(0, colon)).trim();
    const description = colon === -1 ? null : part.slice(colon + 1).trim() || null;
    out[name] = { description, args: {} };
  }
  return parseHandlers(
    Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { description: v.description }])),
  );
}

export interface RouteInput extends ChoiceGate {
  request: unknown;
  handlers: Handlers;
  instructions?: string;
  /** Ask again with the handlers in reverse order; a different answer makes the result `review`. */
  checkOrder?: boolean;
}

/** The answer to the same routing question with the handlers in reverse order (`--check-order`). */
export interface RouteOrderCheck {
  handler: string | null;
  probability: number | null;
  /** Both orders chose the same handler (or both chose none). */
  agreed: boolean;
}

export interface RoutedArg {
  type: ArgSpec["type"];
  value: string | number | null;
  probability?: number;
  confidence?: number;
  probabilities?: Record<string, number>;
}

export interface RouteOutput {
  command: "route";
  model: string;
  provider: string;
  handler: string | null;
  confidence: number | null;
  /** Probability of the chosen handler (or of `none`). */
  probability: number | null;
  action: "auto" | "review" | "none";
  probabilities: Record<string, number>;
  args: Record<string, RoutedArg>;
  min_confidence: number;
  /** Set when the gate is on `probability`; null when it is on `confidence`. */
  min_probability: number | null;
  /** Null unless `--check-order` asked a second time with the handlers reversed. */
  order_check: RouteOrderCheck | null;
  usage: Usage;
}

function argKey(handler: string, arg: string) {
  return `arg__${handler}__${arg}`;
}

export function buildRouteRequest(input: Pick<RouteInput, "request" | "handlers" | "instructions">) {
  const names = Object.keys(input.handlers);
  const questions: Record<string, unknown> = {};
  // With one handler there is nothing to choose, only whether it applies.
  if (names.length > 1) {
    const criteria: Record<string, string | null> = Object.fromEntries(
      Object.entries(input.handlers).map(([name, h]) => [name, h.description]),
    );
    questions.handler = choice(input.instructions ?? "Which handler should process this request?", criteria);
  }
  // TypeSafe advises against a "none" option inside the Choice: a separate Noul
  // asks whether any handler applies, and the Choice only says which one.
  const list = Object.entries(input.handlers)
    .map(([name, h]) => `\`${name}\`${h.description ? ` (${h.description})` : ""}`)
    .join(", ");
  questions[fitId("handler")] = noul(
    `Does at least one of these handlers apply to this request? Handlers: ${list}.`,
  );
  for (const [name, h] of Object.entries(input.handlers)) {
    for (const [arg, spec] of Object.entries(h.args)) {
      const premise = `Assuming the request should be handled by \`${name}\``;
      if (spec.type === "choice") {
        const options = Array.isArray(spec.options)
          ? Object.fromEntries(spec.options.map((o) => [o, null]))
          : spec.options;
        questions[argKey(name, arg)] = choice(
          `${premise}: ${spec.instructions ?? `which value should the argument \`${arg}\` take?`}`,
          { ...options, unspecified: "The request does not say" },
        );
      } else if (spec.type === "noul") {
        questions[argKey(name, arg)] = noul(`${premise}: ${spec.instructions}`);
      } else {
        questions[argKey(name, arg)] = score(
          `${premise}: ${spec.instructions ?? `how should the argument \`${arg}\` be rated?`}`,
          spec.levels as unknown as [string, string, ...string[]],
        );
      }
    }
  }
  return { state: input.request, questions };
}

export async function runRoute(ask: AskFn, input: RouteInput): Promise<RouteOutput> {
  const { state, questions } = buildRouteRequest(input);
  const names = Object.keys(input.handlers);
  // --check-order: the routing question again with the handlers reversed (arguments left out,
  // they do not depend on the order), in parallel. A different answer is a reason to look.
  const reversed =
    input.checkOrder && names.length > 1
      ? buildRouteRequest({
          ...input,
          handlers: Object.fromEntries(
            Object.entries(input.handlers)
              .reverse()
              .map(([name, h]) => [name, { ...h, args: {} }]),
          ),
        })
      : null;
  const [first, second] = await Promise.all([
    ask(state, questions),
    reversed ? ask(reversed.state, reversed.questions) : Promise.resolve(null),
  ]);
  const { answers, provider, model } = first;
  const usage = second ? addUsage(first.usage, second.usage) : first.usage;
  const read = (a: AskResult["answers"]) =>
    fittedChoice(a.handler, a[fitId("handler")], NONE_HANDLER, names.length === 1 ? names[0] : undefined);
  const { key: chosen, confidence, probability, probabilities } = read(answers);

  const args: Record<string, RoutedArg> = {};
  if (chosen && chosen !== NONE_HANDLER && input.handlers[chosen]) {
    for (const [arg, spec] of Object.entries(input.handlers[chosen].args)) {
      const a = answers[argKey(chosen, arg)];
      if (spec.type === "noul") {
        const p = typeof a?.noul === "number" ? a.noul : null;
        args[arg] = {
          type: "noul",
          value: p === null ? null : p >= 0.5 ? "yes" : "no",
          probability: p ?? undefined,
        };
      } else if (spec.type === "choice") {
        const v: string | undefined = a?.choice;
        args[arg] = {
          type: "choice",
          value: v === undefined || v === "unspecified" ? null : v,
          confidence: typeof a?.confidence === "number" ? a.confidence : undefined,
          probabilities: a?.probabilities ?? undefined,
        };
      } else {
        args[arg] = {
          type: "score",
          value: typeof a?.score === "number" ? Number(a.score.toFixed(4)) : null,
          confidence: typeof a?.confidence === "number" ? a.confidence : undefined,
          probabilities: a?.probabilities ?? undefined,
        };
      }
    }
  }

  const handler = chosen === undefined || chosen === NONE_HANDLER ? null : chosen;
  let orderCheck: RouteOrderCheck | null = null;
  if (second) {
    const r = read(second.answers);
    const other = r.key === undefined || r.key === NONE_HANDLER ? null : r.key;
    orderCheck = {
      handler: other,
      probability: r.probability,
      agreed: r.key !== undefined && other === handler,
    };
  }
  return {
    command: "route",
    model,
    provider,
    handler,
    confidence,
    probability,
    // Orders that disagree, even on whether to route at all, go to a person.
    action:
      orderCheck && !orderCheck.agreed
        ? "review"
        : handler === null
          ? "none"
          : choiceAction(probability, confidence, input),
    probabilities,
    args,
    min_confidence: input.minConfidence,
    min_probability: input.minProbability ?? null,
    order_check: orderCheck,
    usage,
  };
}

export const ROUTE_FAIL_CONDITIONS = ["review", "unrouted"] as const;
export type RouteFailCondition = (typeof ROUTE_FAIL_CONDITIONS)[number];

export function routeFailed(out: RouteOutput, conditions: readonly RouteFailCondition[]): boolean {
  return (
    (conditions.includes("review") && out.action === "review") ||
    (conditions.includes("unrouted") && out.action === "none")
  );
}
