import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  classifyFailed,
  parseLabelJson,
  parseLabelList,
  parseTaxonomy,
  runClassify,
  runClassifyMulti,
  runClassifyTaxonomy,
} from "../../src/core/classify.js";
import { cliHarness } from "../helpers/cli.js";
import { fakeAsk, pick, yes } from "../helpers/fake-ask.js";

const two = [
  { label: "a", description: null },
  { label: "b", description: null },
];

import { writePng } from "../helpers/png.js";

describe("classify: core / label parsing", () => {
  test("parseLabelList handles descriptions and escaped commas", () => {
    expect(parseLabelList("a,b:desc,c\\,d")).toEqual([
      { label: "a", description: null },
      { label: "b", description: "desc" },
      { label: "c,d", description: null },
    ]);
  });

  test("parseLabelJson accepts three shapes and rejects junk", () => {
    expect(parseLabelJson(["a", "b"])).toEqual(two);
    expect(parseLabelJson([{ label: "a", description: "x" }])).toEqual([{ label: "a", description: "x" }]);
    expect(parseLabelJson({ a: "x", b: null })).toEqual([
      { label: "a", description: "x" },
      { label: "b", description: null },
    ]);
    expect(() => parseLabelJson([1])).toThrow(/labels\[0\]/);
    expect(() => parseLabelJson("x")).toThrow(/array or object/);
  });

  test("parseTaxonomy accepts nested objects and leaf arrays", () => {
    expect(parseTaxonomy({ hw: { laptop: null, phone: null }, sw: ["os", "app"] })).toEqual({
      hw: { laptop: null, phone: null },
      sw: { os: null, app: null },
    });
    expect(() => parseTaxonomy([])).toThrow(/object/);
    expect(() => parseTaxonomy({})).toThrow(/no labels/);
  });
});

describe("classify: core / single", () => {
  test("maps sanitized keys back to labels, gates on confidence, supports other", async () => {
    const { ask, calls } = fakeAsk({
      label: {
        type: "choice",
        choice: "needs_triage",
        confidence: 0.4,
        probabilities: { needs_triage: 0.6, bug: 0.4 },
      },
      fits__label: yes(0.8),
    });
    const out = await runClassify(ask, {
      text: "t",
      labels: [
        { label: "needs triage", description: null },
        { label: "bug", description: "defect" },
      ],
      other: true,
      minConfidence: 0.6,
    });
    // --other is a separate yes/no question, not an option in the Choice (TypeSafe's advice).
    expect(Object.keys((calls[0]!.questions.label as { criteria: object }).criteria)).toEqual([
      "needs_triage",
      "bug",
    ]);
    expect(calls[0]!.questions.fits__label).toMatchObject({ type: "noul" });
    expect((calls[0]!.questions.fits__label as { instructions: string }).instructions).toBe(
      'Does at least one of these labels fit the content? Labels: "needs triage", "bug" (defect).',
    );
    expect(out.label).toBe("needs triage");
    expect(out.action).toBe("review");
    // One distribution: each label is fit × its Choice probability, other is 1 − fit.
    expect(out.probabilities).toEqual({ "needs triage": 0.48, bug: 0.32, other: 0.2 });
    expect(out.probability).toBe(0.48);
    // The lower of the Choice's confidence (0.4) and the fit's, |2 × 0.8 − 1| = 0.6.
    expect(out.confidence).toBe(0.4);
    expect(classifyFailed(out, ["review"])).toBe(true);
    expect(classifyFailed(out, ["other"])).toBe(false);
  });

  test("--min-probability gates on the chosen label's probability, which confidence understates", async () => {
    // Ten labels with 0.72 on top: confidence (0.72 - 0.1) / 0.9 = 0.69.
    const ten = Array.from({ length: 10 }, (_, i) => ({ label: `l${i}`, description: null }));
    const probabilities = Object.fromEntries(ten.map((l, i) => [l.label, i === 0 ? 0.72 : 0.28 / 9]));
    const answer = { label: { type: "choice", choice: "l0", confidence: 0.69, probabilities } };
    const base = { text: "t", labels: ten, other: false, minConfidence: 0.7 };

    const byConfidence = await runClassify(fakeAsk(answer).ask, base);
    expect(byConfidence).toMatchObject({ probability: 0.72, action: "review", min_probability: null });

    const byProbability = await runClassify(fakeAsk(answer).ask, { ...base, minProbability: 0.7 });
    expect(byProbability).toMatchObject({
      probability: 0.72,
      confidence: 0.69,
      action: "auto",
      min_confidence: 0.7,
      min_probability: 0.7,
    });
    const strict = await runClassify(fakeAsk(answer).ask, { ...base, minProbability: 0.8 });
    expect(strict.action).toBe("review");
  });

  test("other comes from the fit question, whatever the Choice picked, and can fail", async () => {
    const { ask } = fakeAsk({ label: pick(two[0]!.label, 0.95), fits__label: yes(0.1) });
    const out = await runClassify(ask, { text: "t", labels: two, other: true, minConfidence: 0.6 });
    expect(out).toMatchObject({ label: "other", probability: 0.9, confidence: 0.8, action: "auto" });
    expect(classifyFailed(out, ["other"])).toBe(true);
  });

  test("--check-order: the same label both ways keeps the gate; a different one is review", async () => {
    const same = fakeAsk({ label: pick("billing", 0.9) });
    const labels = [
      { label: "billing", description: null },
      { label: "tech", description: null },
    ];
    const agreed = await runClassify(same.ask, {
      text: "t",
      labels,
      other: false,
      minConfidence: 0.6,
      checkOrder: true,
    });
    expect(same.calls).toHaveLength(2);
    expect(Object.keys((same.calls[1]!.questions.label as { criteria: object }).criteria)).toEqual([
      "tech",
      "billing",
    ]);
    expect(agreed).toMatchObject({
      label: "billing",
      action: "auto",
      order_check: { label: "billing", probability: 0.9, agreed: true },
      usage: { input_tokens: 20, output_tokens: 4 },
    });
    // Always picks whichever label is listed first: an order effect.
    const first = fakeAsk((q) => ({
      label: pick(Object.keys((q.label as { criteria: object }).criteria)[0]!, 0.9),
    }));
    const swayed = await runClassify(first.ask, {
      text: "t",
      labels,
      other: false,
      minConfidence: 0.6,
      checkOrder: true,
    });
    expect(swayed).toMatchObject({
      label: "billing",
      action: "review",
      order_check: { label: "tech", agreed: false },
    });
    expect(classifyFailed(swayed, ["review"])).toBe(true);
    const off = await runClassify(fakeAsk({ label: pick("billing") }).ask, {
      text: "t",
      labels,
      other: false,
      minConfidence: 0.6,
    });
    expect(off.order_check).toBeNull();
  });

  test("without --other no fit question is asked", async () => {
    const { ask, calls } = fakeAsk({ label: pick(two[0]!.label, 0.95) });
    await runClassify(ask, { text: "t", labels: two, other: false, minConfidence: 0.6 });
    expect(Object.keys(calls[0]!.questions)).toEqual(["label"]);
  });

  test("rejects fewer than two labels and colliding labels", async () => {
    const { ask } = fakeAsk({});
    await expect(
      runClassify(ask, { text: "t", labels: [two[0]!], other: false, minConfidence: 0.6 }),
    ).rejects.toThrow(/At least 2/);
    await expect(
      runClassify(ask, {
        text: "t",
        labels: [
          { label: "a b", description: null },
          { label: "a_b", description: null },
        ],
        other: false,
        minConfidence: 0.6,
      }),
    ).rejects.toThrow(/collide/);
  });
});

describe("classify: core / multi", () => {
  test("one noul per label, thresholded; unlabeled when nothing applies", async () => {
    const { ask, calls } = fakeAsk({ security: yes(0.9), docs: yes(0.2) });
    const out = await runClassifyMulti(ask, {
      text: "t",
      labels: [
        { label: "security", description: null },
        { label: "docs", description: null },
      ],
      threshold: 0.5,
    });
    expect(Object.keys(calls[0]!.questions)).toEqual(["security", "docs"]);
    expect(out.applied).toEqual(["security"]);
    expect(out.labels[1]).toEqual({ label: "docs", probability: 0.2, applies: false });
    expect(classifyFailed(out, ["unlabeled"])).toBe(false);

    const { ask: none } = fakeAsk({ security: yes(0.1) });
    const empty = await runClassifyMulti(none, {
      text: "t",
      labels: [{ label: "security", description: null }],
      threshold: 0.5,
    });
    expect(classifyFailed(empty, ["unlabeled"])).toBe(true);
  });
});

describe("classify: core / taxonomy", () => {
  const taxonomy = parseTaxonomy({
    hardware: { laptop: null, phone: null },
    software: { os: null, app: { mobile: null, web: null } },
  });

  test("descends greedily, one request per decided level, min confidence along the path", async () => {
    const { ask, calls } = fakeAsk((q) => {
      const keys = Object.keys((q.label as { criteria: object }).criteria);
      if (keys.includes("software")) return { label: pick("software", 0.95) };
      if (keys.includes("app")) return { label: pick("app", 0.7) };
      return { label: pick("web", 0.85) };
    });
    const out = await runClassifyTaxonomy(ask, { text: "t", taxonomy, other: false, minConfidence: 0.6 });
    expect(out.path).toEqual(["software", "app", "web"]);
    expect(calls).toHaveLength(3);
    expect(out.confidence).toBe(0.7);
    expect(out.action).toBe("auto");
    expect(out.usage).toEqual({ input_tokens: 30, output_tokens: 6 });
    expect(String((calls[1]!.questions.label as { instructions: string }).instructions)).toContain(
      'within "software"',
    );
  });

  test("path probability is the product of the step probabilities and can be the gate", async () => {
    const { ask } = fakeAsk((q) => {
      const keys = Object.keys((q.label as { criteria: object }).criteria);
      if (keys.includes("software")) return { label: pick("software", 0.95) };
      if (keys.includes("app")) return { label: pick("app", 0.9) };
      return { label: pick("web", 0.8) };
    });
    const input = { text: "t", taxonomy, other: false, minConfidence: 0.6 };
    const out = await runClassifyTaxonomy(ask, { ...input, minProbability: 0.7 });
    expect(out.steps.map((s) => s.probability)).toEqual([0.95, 0.9, 0.8]);
    expect(out.probability).toBe(0.684);
    expect(out).toMatchObject({ confidence: 0.8, action: "review", min_probability: 0.7 });
    // Every step clears 0.7 on its own; only the path probability shows the compounded risk.
    expect((await runClassifyTaxonomy(ask, input)).action).toBe("auto");
    expect((await runClassifyTaxonomy(ask, { ...input, minProbability: 0.65 })).action).toBe("auto");
  });

  test("stops at other and flags review", async () => {
    const { ask } = fakeAsk((q) => {
      const top = Object.keys((q.label as { criteria: object }).criteria).includes("hardware");
      return { label: pick(top ? "hardware" : "laptop", 0.9), fits__label: yes(top ? 0.95 : 0.2) };
    });
    const out = await runClassifyTaxonomy(ask, { text: "t", taxonomy, other: true, minConfidence: 0.6 });
    expect(out.path).toEqual(["hardware"]);
    expect(out.stopped_at_other).toBe(true);
    expect(out.action).toBe("review");
    expect(classifyFailed(out, ["other"])).toBe(true);
  });

  test("a one-label level with --other asks only whether it fits", async () => {
    const { ask, calls } = fakeAsk({ fits__label: yes(0.9) });
    const out = await runClassifyTaxonomy(ask, {
      text: "t",
      taxonomy: { only: null },
      other: true,
      minConfidence: 0.6,
    });
    expect(Object.keys(calls[0]!.questions)).toEqual(["fits__label"]);
    expect(out).toMatchObject({ path: ["only"], probability: 0.9, confidence: 0.8, stopped_at_other: false });
  });

  test("single-child levels are taken without a request", async () => {
    const { ask, calls } = fakeAsk({ label: pick("b") });
    const out = await runClassifyTaxonomy(ask, {
      text: "t",
      taxonomy: { only: { a: null, b: null } },
      other: false,
      minConfidence: 0.6,
    });
    expect(out.path).toEqual(["only", "b"]);
    expect(calls).toHaveLength(1);
  });
});

describe("classify: cli", () => {
  // autoAnswer: choice -> first option at 0.88; noul -> 0.05 unless overridden
  const h = cliHarness({ security: yes(0.9) });

  test("single: text and json output, exit 0 when confident", async () => {
    const r = await h.run([
      "classify",
      "Login fails after update",
      "-l",
      "bug:defect,feature,question",
      "--other",
    ]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^bug\s+p 0\.90\s+conf 0\.88\s+auto/);
    const j = await h.run(["classify", "x", "-l", "a,b", "--json"]);
    expect(JSON.parse(j.stdout)).toMatchObject({
      command: "classify",
      mode: "single",
      label: "a",
      action: "auto",
    });
  });

  test("--min-confidence above the answer flags review; --fail-on review exits 2", async () => {
    const r = await h.run([
      "classify",
      "x",
      "-l",
      "a,b",
      "--min-confidence",
      "0.95",
      "--fail-on",
      "review",
      "--json",
    ]);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout).action).toBe("review");
  });

  test("--min-probability gates on the label's probability; the two gate flags are alternatives", async () => {
    // autoAnswer: probability 0.9, confidence 0.88.
    const pass = await h.run([
      "classify",
      "x",
      "-l",
      "a,b",
      "--min-probability",
      "0.89",
      "--fail-on",
      "review",
      "--json",
    ]);
    expect(pass.code).toBe(0);
    expect(JSON.parse(pass.stdout)).toMatchObject({
      probability: 0.9,
      action: "auto",
      min_confidence: 0.6,
      min_probability: 0.89,
    });
    const strict = await h.run([
      "classify",
      "x",
      "-l",
      "a,b",
      "--min-probability",
      "0.95",
      "--fail-on",
      "review",
    ]);
    expect(strict.code).toBe(2);
    const both = await h.run([
      "classify",
      "x",
      "-l",
      "a,b",
      "--min-probability",
      "0.7",
      "--min-confidence",
      "0.6",
    ]);
    expect(both.code).toBe(1);
    expect(both.stderr).toMatch(/alternatives; pass one/);
  });

  test("config minProbability applies; an explicit --min-confidence overrides it", async () => {
    const cfg = join(h.dir(), "config.json");
    writeFileSync(cfg, JSON.stringify({ classify: { minProbability: 0.95 } }));
    const env = { JEV_CONFIG: cfg };
    const fromFile = await h.run(["classify", "x", "-l", "a,b", "--json"], { env });
    expect(JSON.parse(fromFile.stdout)).toMatchObject({ action: "review", min_probability: 0.95 });
    const back = await h.run(["classify", "x", "-l", "a,b", "--min-confidence", "0.6", "--json"], { env });
    expect(JSON.parse(back.stdout)).toMatchObject({ action: "auto", min_probability: null });
  });

  test("--multi returns per-label probabilities; --fail-on unlabeled exits 2 when nothing applies", async () => {
    const r = await h.run(["classify", "x", "--multi", "-l", "security,docs", "--json"]);
    const out = JSON.parse(r.stdout);
    expect(out.mode).toBe("multi");
    expect(out.applied).toEqual(["security"]);
    const none = await h.run(["classify", "x", "--multi", "-l", "docs,perf", "--fail-on", "unlabeled"]);
    expect(none.code).toBe(2);
    expect(none.stdout).toContain("Label");
  });

  test("--taxonomy walks levels and reports the path", async () => {
    const tax = join(h.dir(), "tax.json");
    writeFileSync(tax, JSON.stringify({ hardware: { laptop: null, phone: null }, software: ["os", "app"] }));
    const r = await h.run(["classify", "x", "-t", `@${tax}`, "--json"]);
    const out = JSON.parse(r.stdout);
    expect(out.mode).toBe("taxonomy");
    expect(out.path).toEqual(["hardware", "laptop"]);
    expect(h.api().requests).toHaveLength(2);
  });

  test("--check-order sends the labels reversed in a second request; disagreement is review", async () => {
    // autoAnswer always picks the first option listed, so the two orders disagree.
    const r = await h.run(["classify", "x", "-l", "a,b", "--check-order", "--json"]);
    expect(h.api().requests).toHaveLength(2);
    const orders = h
      .api()
      .requests.map((q) =>
        Object.keys((q.body as { questions: { label: { criteria: object } } }).questions.label.criteria),
      );
    expect(orders).toContainEqual(["a", "b"]);
    expect(orders).toContainEqual(["b", "a"]);
    expect(JSON.parse(r.stdout)).toMatchObject({
      label: "a",
      action: "review",
      order_check: { label: "b", agreed: false },
      usage: { input_tokens: 84, output_tokens: 14 },
    });
    const text = await h.run(["classify", "x", "-l", "a,b", "--check-order"]);
    expect(text.stdout).toContain("order check: reversed labels chose b (p 0.90)");
    expect((await h.run(["classify", "x", "-l", "a,b", "--multi", "--check-order"])).stderr).toMatch(
      /single mode only/,
    );
  });

  test("--dry-run shows the single-mode request", async () => {
    const r = await h.run(["classify", "x", "-l", "a,b:desc", "--other", "--dry-run"]);
    const { questions } = JSON.parse(r.stdout);
    expect(questions.label.criteria).toEqual({ a: null, b: "desc" });
    expect(questions.fits__label).toMatchObject({
      type: "noul",
      instructions: 'Does at least one of these labels fit the content? Labels: "a", "b" (desc).',
    });
    expect(h.api().requests).toHaveLength(0);
  });

  test("usage errors", async () => {
    expect((await h.run(["classify", "x"])).stderr).toMatch(/exactly one of/);
    expect((await h.run(["classify", "x", "-l", "only"])).stderr).toMatch(/at least two/);
    expect((await h.run(["classify", "x", "-l", "a,b", "--multi", "-t", "@x"])).stderr).toMatch(
      /exactly one of/,
    );
    expect((await h.run(["classify", "x", "-l", "a,b", "--fail-on", "none"])).code).toBe(0);
  });
});

describe("classify: images", () => {
  const h = cliHarness();

  test("--image classifies a picture, with optional text alongside", async () => {
    const img = writePng(h.dir(), "r.png");
    const r = await h.run(["classify", "--image", img, "--labels", "receipt,invoice,menu", "--json"]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).label).toBe("receipt");
    // biome-ignore lint/suspicious/noExplicitAny: inspecting the wire format
    const body = h.api().requests[0]!.body as any;
    expect(Object.keys(body.state)).toEqual(["image"]);
    expect(h.api().requests[0]!.headers["typesafe-danger-zone-images"]).toBe("true");
    const withText = await h.run([
      "classify",
      "From the cafe",
      "--image",
      img,
      "-l",
      "receipt,menu",
      "--dry-run",
    ]);
    const dry = JSON.parse(withText.stdout);
    expect(dry.state.text).toBe("From the cafe");
    expect(Object.values(dry.assets)).toEqual([expect.objectContaining({ width: 400 })]);
  });
});
