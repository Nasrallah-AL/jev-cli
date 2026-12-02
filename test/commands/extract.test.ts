import { describe, expect, test } from "vitest";
import { extractFailed, findCandidates, parseFieldSpec, runExtract } from "../../src/core/extract.js";
import { cliHarness } from "../helpers/cli.js";
import { fakeAsk, pick, yes } from "../helpers/fake-ask.js";

describe("extract: core", () => {
  test("parseFieldSpec: builtin, custom regex, aliased builtin, errors", () => {
    expect(parseFieldSpec("email").name).toBe("email");
    const inv = parseFieldSpec("invoice=/INV-\\d+/:the invoice number");
    expect(inv.description).toBe("the invoice number");
    expect("INV-12".match(inv.pattern)?.[0]).toBe("INV-12");
    expect(parseFieldSpec("po=/PO\\d+/").description).toBe("the po");
    const sender = parseFieldSpec("sender=email:the sender's address");
    expect(sender.name).toBe("sender");
    expect(sender.description).toBe("the sender's address");
    expect(() => parseFieldSpec("bogus")).toThrow(/Unknown field/);
    expect(() => parseFieldSpec("x=/[/")).toThrow(/invalid regex/);
    expect(() => parseFieldSpec("x=nope")).toThrow(/not a builtin/);
    expect(() => parseFieldSpec("bad name=email")).toThrow(/Field name/);
  });

  test("number: a hyphen glued to a word is not a minus sign", () => {
    expect(findCandidates("Invoice INV-20931 total 12, balance -7", parseFieldSpec("number"))).toEqual([
      "20931",
      "12",
      "-7",
    ]);
  });

  test("findCandidates dedupes and keeps order", () => {
    expect(findCandidates("a@x.com b@y.org a@x.com", parseFieldSpec("email"))).toEqual([
      "a@x.com",
      "b@y.org",
    ]);
  });

  test("normalizers are deterministic and timezone-safe", () => {
    const text =
      "Total $1,250.00 due Sept 30, 2026 or 2026-10-01. Call +1 (555) 123-4567. 15% off. https://a.b/c.";
    expect(parseFieldSpec("amount").normalize!("$1,250.00")).toEqual({ value: 1250, currency: "USD" });
    expect(parseFieldSpec("amount").normalize!("40 EUR")).toEqual({ value: 40, currency: "EUR" });
    const date = parseFieldSpec("date");
    expect(findCandidates(text, date)).toEqual(["Sept 30, 2026", "2026-10-01"]);
    expect(date.normalize!("Sept 30, 2026")).toBe("2026-09-30");
    expect(date.normalize!("2026-10-01")).toBe("2026-10-01");
    expect(date.normalize!("3rd March 2026")).toBe("2026-03-03");
    expect(parseFieldSpec("phone").normalize!("+1 (555) 123-4567")).toBe("+15551234567");
    expect(parseFieldSpec("percent").normalize!("15%")).toBe(15);
    expect(parseFieldSpec("url").normalize!("https://a.b/c.")).toBe("https://a.b/c");
    expect(parseFieldSpec("number").normalize!("1,234.5")).toBe(1234.5);
  });

  test("runExtract selects, normalizes, and reports none / no-candidates", async () => {
    const text = "From billing@acme.com and ops@acme.com. Amount $20.";
    const { ask, calls } = fakeAsk({
      sender: pick("c1", 0.9),
      fits__sender: yes(0.95),
      fits__amount: yes(0.1),
    });
    const out = await runExtract(ask, {
      text,
      fields: [parseFieldSpec("sender=email:the sender"), parseFieldSpec("amount"), parseFieldSpec("date")],
      minConfidence: 0.6,
    });
    // One candidate (amount) needs no Choice, only the fit question; date had no candidates.
    expect(Object.keys(calls[0]!.questions)).toEqual(["sender", "fits__sender", "fits__amount"]);
    expect(out.fields.sender).toMatchObject({
      value: "ops@acme.com",
      normalized: "ops@acme.com",
      probability: 0.855,
      confidence: 0.9,
      action: "auto",
      candidates: 2,
    });
    expect(out.fields.amount).toMatchObject({ value: null, probability: 0.9, action: "none", candidates: 1 });
    expect(out.fields.date).toMatchObject({ value: null, action: "none", candidates: 0 });
    expect(extractFailed(out, ["missing"])).toBe(true);
    expect(extractFailed(out, ["review"])).toBe(false);
  });

  test("low confidence flags review", async () => {
    // A lone candidate's confidence is the fit question's: |2 × 0.6 − 1| = 0.2.
    const { ask } = fakeAsk({ fits__email: yes(0.6) });
    const out = await runExtract(ask, {
      text: "a@b.co",
      fields: [parseFieldSpec("email")],
      minConfidence: 0.6,
    });
    expect(out.fields.email).toMatchObject({
      value: "a@b.co",
      probability: 0.6,
      confidence: 0.2,
      action: "review",
    });
    expect(extractFailed(out, ["review"])).toBe(true);
  });

  test("--min-probability gates each field on the chosen candidate's probability", async () => {
    // Five candidates with 0.625 on top: confidence (0.625 - 1/5) / (4/5) = 0.53. The fit (0.96)
    // takes the chosen candidate's probability to 0.6.
    const text = "a@x.co b@x.co c@x.co d@x.co e@x.co";
    const email = {
      type: "choice",
      choice: "c2",
      confidence: 0.53,
      probabilities: { c0: 0.1, c1: 0.1, c2: 0.625, c3: 0.1, c4: 0.075 },
    };
    const answers = { email, fits__email: yes(0.96) };
    const input = { text, fields: [parseFieldSpec("email")], minConfidence: 0.6 };
    const byConfidence = await runExtract(fakeAsk(answers).ask, input);
    expect(byConfidence.fields.email).toMatchObject({ value: "c@x.co", probability: 0.6, action: "review" });
    expect(byConfidence.min_probability).toBeNull();
    const byProbability = await runExtract(fakeAsk(answers).ask, { ...input, minProbability: 0.6 });
    expect(byProbability.fields.email!.action).toBe("auto");
    expect(byProbability.min_probability).toBe(0.6);
  });

  test("whether any candidate is the field is a separate yes/no question, not a none option", async () => {
    const text = "a@x.co b@x.co";
    const { ask, calls } = fakeAsk({ email: pick("c1", 0.9), fits__email: yes(0.3) });
    const out = await runExtract(ask, { text, fields: [parseFieldSpec("email")], minConfidence: 0.6 });
    const q = calls[0]!.questions as Record<string, { type: string; criteria?: Record<string, unknown> }>;
    expect(Object.keys(q.email!.criteria!)).toEqual(["c0", "c1"]);
    expect(q.fits__email!.type).toBe("noul");
    expect(out.fields.email).toMatchObject({
      value: null,
      probability: 0.7,
      confidence: 0.4,
      action: "none",
    });
    expect(out.fields.email!.reason).toMatch(/no candidate/);
  });

  test("a lone candidate with no fit answer is no answer, not auto", async () => {
    const out = await runExtract(fakeAsk({}).ask, {
      text: "a@b.co",
      fields: [parseFieldSpec("email")],
      minConfidence: 0.6,
    });
    expect(out.fields.email).toMatchObject({ value: null, action: "none", reason: "no answer" });
  });

  test("a field named like another field's fit question is rejected", async () => {
    await expect(
      runExtract(fakeAsk({}).ask, {
        text: "a@b.co",
        fields: [parseFieldSpec("email"), parseFieldSpec("fits__email=email")],
        minConfidence: 0.6,
      }),
    ).rejects.toThrow(/clashes/);
  });

  test("no candidates for any field skips the API entirely", async () => {
    const { ask, calls } = fakeAsk({});
    const out = await runExtract(ask, {
      text: "nothing here",
      fields: [parseFieldSpec("email")],
      minConfidence: 0.6,
    });
    expect(calls).toHaveLength(0);
    expect(out.fields.email!.action).toBe("none");
  });

  test("duplicate field names are rejected", async () => {
    const { ask } = fakeAsk({});
    await expect(
      runExtract(ask, {
        text: "x",
        fields: [parseFieldSpec("email"), parseFieldSpec("email")],
        minConfidence: 0.6,
      }),
    ).rejects.toThrow(/Duplicate/);
  });
});

describe("extract: cli", () => {
  const h = cliHarness(); // choice -> first candidate (c0) at 0.88

  test("builtins and a custom regex, selected and normalized", async () => {
    const text = "Invoice INV-2231 for $1,250.00 due Sept 30, 2026. Contact billing@acme.com.";
    const r = await h.run([
      "extract",
      text,
      "--want",
      "amount,date,email",
      "--want",
      "invoice=/INV-\\d+/:the invoice number",
      "--json",
    ]);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.fields.amount).toMatchObject({
      value: "$1,250.00",
      normalized: { value: 1250, currency: "USD" },
      action: "auto",
    });
    expect(out.fields.date.normalized).toBe("2026-09-30");
    expect(out.fields.email.value).toBe("billing@acme.com");
    expect(out.fields.invoice.value).toBe("INV-2231");
    const sent = h.api().requests[0]!.body as { state: { candidates: Record<string, string[]> } };
    expect(sent.state.candidates.invoice).toEqual(["INV-2231"]);
  });

  test("text table; missing field is none; --fail-on missing exits 2 without calling the API", async () => {
    const r = await h.run(["extract", "no contact info here", "--want", "email", "--fail-on", "missing"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toMatch(/email\s+-\s+.*none \(no candidates/);
    expect(h.api().requests).toHaveLength(0);
  });

  test("--dry-run shows candidates found per field", async () => {
    const r = await h.run(["extract", "mail a@b.co", "--want", "email,phone", "--dry-run"]);
    const body = JSON.parse(r.stdout);
    expect(body.state.candidates).toEqual({ email: ["a@b.co"], phone: [] });
    expect(Object.keys(body.questions)).toEqual(["fits__email"]);
  });

  test("usage errors", async () => {
    expect((await h.run(["extract", "x"])).stderr).toMatch(/at least one --want/);
    expect((await h.run(["extract", "x", "--want", "bogus"])).stderr).toMatch(/Unknown field/);
  });
});
