import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  buildRouteRequest,
  parseHandlerList,
  parseHandlers,
  routeFailed,
  runRoute,
} from "../../src/core/route.js";
import { cliHarness } from "../helpers/cli.js";
import { fakeAsk, pick, yes } from "../helpers/fake-ask.js";

const handlers = parseHandlers({
  refund: {
    description: "give money back",
    args: {
      scope: { type: "choice", options: { full: "entire order", partial: "some items" } },
      urgent: { type: "noul", instructions: "does the customer need this immediately?" },
      anger: { type: "score", levels: ["calm", "annoyed", "furious"] },
    },
  },
  cancel: "stop an order",
  support: null,
});

describe("route: core", () => {
  test("parseHandlers accepts three shapes, rejects reserved and bad names", () => {
    expect(handlers.cancel).toEqual({ description: "stop an order", args: {} });
    expect(handlers.support).toEqual({ description: null, args: {} });
    expect(Object.keys(handlers.refund!.args)).toEqual(["scope", "urgent", "anger"]);
    expect(() => parseHandlers({ none: "x" })).toThrow(/reserved/);
    expect(() => parseHandlers({ "bad name": "x" })).toThrow(/Handler name/);
    expect(() => parseHandlers({ a: { args: { x: { type: "choice", options: ["only"] } } } })).toThrow(
      /Invalid handlers/,
    );
    expect(() => parseHandlers({})).toThrow(/At least one/);
    expect(parseHandlerList("refund:money back,cancel,support:else")).toEqual({
      refund: { description: "money back", args: {} },
      cancel: { description: null, args: {} },
      support: { description: "else", args: {} },
    });
  });

  test("a handler Choice, a separate 'does any apply?' question, and speculative args for every handler", () => {
    const { questions } = buildRouteRequest({ request: "r", handlers });
    expect(Object.keys(questions)).toEqual([
      "handler",
      "fits__handler",
      "arg__refund__scope",
      "arg__refund__urgent",
      "arg__refund__anger",
    ]);
    const h = questions.handler as { criteria: Record<string, unknown> };
    expect(Object.keys(h.criteria)).toEqual(["refund", "cancel", "support"]);
    expect(questions.fits__handler).toMatchObject({
      type: "noul",
      instructions:
        "Does at least one of these handlers apply to this request? Handlers: `refund` (give money back), `cancel` (stop an order), `support`.",
    });
    const scope = questions.arg__refund__scope as { instructions: string; criteria: Record<string, unknown> };
    expect(scope.instructions).toMatch(/^Assuming the request should be handled by `refund`/);
    expect(Object.keys(scope.criteria)).toEqual(["full", "partial", "unspecified"]);
  });

  test("returns only the chosen handler's args, typed; gates on confidence", async () => {
    const { ask } = fakeAsk({
      handler: pick("refund", 0.9),
      arg__refund__scope: pick("partial", 0.85),
      arg__refund__urgent: yes(0.7),
      arg__refund__anger: {
        type: "score",
        score: 1.4,
        confidence: 0.6,
        probabilities: { "0": 0.2, "1": 0.5, "2": 0.3 },
      },
    });
    const out = await runRoute(ask, { request: "r", handlers, minConfidence: 0.6 });
    expect(out).toMatchObject({ handler: "refund", action: "auto", confidence: 0.9 });
    expect(out.args.scope).toMatchObject({ type: "choice", value: "partial", confidence: 0.85 });
    expect(out.args.urgent).toEqual({ type: "noul", value: "yes", probability: 0.7 });
    expect(out.args.anger).toMatchObject({ type: "score", value: 1.4, confidence: 0.6 });
    expect(routeFailed(out, ["review"])).toBe(false);
  });

  test("unspecified choice arg is null; low confidence is review; none handler is unrouted", async () => {
    const { ask } = fakeAsk({ handler: pick("refund", 0.4), arg__refund__scope: pick("unspecified") });
    const out = await runRoute(ask, { request: "r", handlers, minConfidence: 0.6 });
    expect(out.action).toBe("review");
    expect(out.args.scope!.value).toBeNull();
    expect(out.args.urgent).toEqual({ type: "noul", value: null, probability: undefined });
    expect(routeFailed(out, ["review"])).toBe(true);

    const { ask: none } = fakeAsk({ handler: pick("refund", 0.95), fits__handler: yes(0.05) });
    const un = await runRoute(none, { request: "r", handlers, minConfidence: 0.6 });
    expect(un).toMatchObject({ handler: null, probability: 0.95, action: "none", args: {} });
    expect(un.probabilities).toMatchObject({ refund: 0.0475, none: 0.95 });
    expect(routeFailed(un, ["unrouted"])).toBe(true);
  });
});

describe("route: core / probability gate", () => {
  const handlers = { refund: { description: null, args: {} }, cancel: { description: null, args: {} } };
  // Two handlers with 0.7875 on top: confidence 2 × 0.7875 − 1 = 0.575. A fit of 0.8889
  // makes refund's probability 0.7 and the fit's own confidence 0.7778.
  const answer = {
    handler: {
      type: "choice",
      choice: "refund",
      confidence: 0.575,
      probabilities: { refund: 0.7875, cancel: 0.2125 },
    },
    fits__handler: yes(0.8889),
  };

  test("reports the chosen handler's probability; --min-probability makes it the gate", async () => {
    const byConfidence = await runRoute(fakeAsk(answer).ask, { request: "r", handlers, minConfidence: 0.6 });
    expect(byConfidence).toMatchObject({ probability: 0.7, action: "review", min_probability: null });
    const byProbability = await runRoute(fakeAsk(answer).ask, {
      request: "r",
      handlers,
      minConfidence: 0.6,
      minProbability: 0.7,
    });
    expect(byProbability).toMatchObject({ probability: 0.7, action: "auto", min_probability: 0.7 });
  });

  test("none stays unrouted whatever the gate", async () => {
    const none = { ...answer, fits__handler: yes(0.1) };
    const out = await runRoute(fakeAsk(none).ask, {
      request: "r",
      handlers,
      minConfidence: 0.6,
      minProbability: 0.5,
    });
    expect(out).toMatchObject({ handler: null, probability: 0.9, action: "none" });
  });

  test("--check-order: asks the routing question again with handlers reversed and no args", async () => {
    const full = parseHandlers({
      refund: { args: { scope: { type: "choice", options: ["full", "partial"] } } },
      cancel: null,
    });
    const same = fakeAsk({ handler: pick("refund", 0.9), fits__handler: yes(0.95) });
    const agreed = await runRoute(same.ask, {
      request: "r",
      handlers: full,
      minConfidence: 0.6,
      checkOrder: true,
    });
    expect(same.calls).toHaveLength(2);
    expect(Object.keys(same.calls[1]!.questions)).toEqual(["handler", "fits__handler"]);
    expect(Object.keys((same.calls[1]!.questions.handler as { criteria: object }).criteria)).toEqual([
      "cancel",
      "refund",
    ]);
    expect(agreed).toMatchObject({
      handler: "refund",
      action: "auto",
      order_check: { handler: "refund", agreed: true },
    });

    const first = fakeAsk((q) => ({
      handler: pick(Object.keys((q.handler as { criteria: object }).criteria)[0]!, 0.9),
      fits__handler: yes(0.95),
    }));
    const swayed = await runRoute(first.ask, {
      request: "r",
      handlers: full,
      minConfidence: 0.6,
      checkOrder: true,
    });
    expect(swayed).toMatchObject({
      handler: "refund",
      action: "review",
      order_check: { handler: "cancel", agreed: false },
    });

    // One order routes, the other declines: still a disagreement.
    let n = 0;
    const split = fakeAsk(() => ({
      handler: pick("refund", 0.9),
      fits__handler: yes(n++ === 0 ? 0.2 : 0.9),
    }));
    const unsure = await runRoute(split.ask, {
      request: "r",
      handlers: full,
      minConfidence: 0.6,
      checkOrder: true,
    });
    expect(unsure).toMatchObject({
      handler: null,
      action: "review",
      order_check: { handler: "refund", agreed: false },
    });
    expect(routeFailed(unsure, ["review"])).toBe(true);
  });

  test("one handler: no Choice, only whether it applies", async () => {
    const one = { refund: { description: "money back", args: {} } };
    expect(Object.keys(buildRouteRequest({ request: "r", handlers: one }).questions)).toEqual([
      "fits__handler",
    ]);
    const yesOut = await runRoute(fakeAsk({ fits__handler: yes(0.9) }).ask, {
      request: "r",
      handlers: one,
      minConfidence: 0.6,
    });
    expect(yesOut).toMatchObject({ handler: "refund", probability: 0.9, confidence: 0.8, action: "auto" });
    const noOut = await runRoute(fakeAsk({ fits__handler: yes(0.2) }).ask, {
      request: "r",
      handlers: one,
      minConfidence: 0.6,
    });
    expect(noOut).toMatchObject({ handler: null, probability: 0.8, action: "none" });
    const silent = await runRoute(fakeAsk({}).ask, { request: "r", handlers: one, minConfidence: 0.6 });
    expect(silent).toMatchObject({ handler: null, probability: null, action: "none" });
  });
});

describe("route: cli", () => {
  // choice -> first option at 0.88
  const h = cliHarness();

  test("-H shorthand: text output shows the handler and distribution", async () => {
    const r = await h.run([
      "route",
      "cancel my order and refund me",
      "-H",
      "refund:money back,cancel:stop an order,support",
    ]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^refund\s+p 0\.90\s+conf 0\.88\s+auto/);
    expect(r.stdout).toContain("none 0.");
  });

  test("--handlers-json with args: only the chosen handler's args come back", async () => {
    const file = join(h.dir(), "handlers.json");
    writeFileSync(
      file,
      JSON.stringify({
        refund: {
          description: "money back",
          args: { scope: { type: "choice", options: ["full", "partial"] } },
        },
        cancel: null,
      }),
    );
    const r = await h.run(["route", "refund everything", "--handlers-json", `@${file}`, "--json"]);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.handler).toBe("refund");
    expect(out.args.scope).toMatchObject({ type: "choice", value: "full" });
    expect(Object.keys((h.api().requests[0]!.body as { questions: object }).questions)).toEqual([
      "handler",
      "fits__handler",
      "arg__refund__scope",
    ]);
  });

  test("--fail-on review exits 2 under a strict --min-confidence; --dry-run; usage errors", async () => {
    expect(
      (await h.run(["route", "x", "-H", "a,b", "--min-confidence", "0.95", "--fail-on", "review"])).code,
    ).toBe(2);
    // autoAnswer: probability 0.9, confidence 0.88.
    const byProbability = await h.run(["route", "x", "-H", "a,b", "--min-probability", "0.89", "--json"]);
    expect(JSON.parse(byProbability.stdout)).toMatchObject({
      probability: 0.9,
      action: "auto",
      min_probability: 0.89,
    });
    expect(
      (await h.run(["route", "x", "-H", "a,b", "--min-probability", "0.95", "--fail-on", "review"])).code,
    ).toBe(2);
    const d = await h.run(["route", "x", "-H", "a:one,b", "--dry-run"]);
    const sent = JSON.parse(d.stdout).questions;
    expect(sent.handler.criteria).toEqual({ a: "one", b: null });
    expect(sent.fits__handler.instructions).toBe(
      "Does at least one of these handlers apply to this request? Handlers: `a` (one), `b`.",
    );
    expect((await h.run(["route", "x"])).stderr).toMatch(/exactly one of/);
    expect((await h.run(["route", "x", "-H", "none:x"])).stderr).toMatch(/reserved/);
  });

  test("--check-order: two requests; disagreement shows in text and as review", async () => {
    const r = await h.run(["route", "x", "-H", "a,b", "--check-order", "--fail-on", "review"]);
    expect(r.code).toBe(2);
    expect(h.api().requests).toHaveLength(2);
    expect(r.stdout).toMatch(/^a\s+p 0\.90\s+conf 0\.88\s+review/);
    expect(r.stdout).toContain("order check: reversed handlers chose b (p 0.90)");
  });

  test("batchable: rows are requests, handlers shared", async () => {
    const r = await h.run(["batch", "route", "-i", "-", "--", "-H", "a,b"], { stdin: "one\ntwo\n" });
    expect(r.code).toBe(0);
    expect(h.lines(r.stdout).map((x) => x.result.handler)).toEqual(["a", "a"]);
  });
});
