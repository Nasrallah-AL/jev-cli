import { describe, expect, test, vi } from "vitest";
import {
  compressionFor,
  createAsk,
  OPENROUTER_LATEST,
  providerModel,
  resolveProvider,
  truncationReport,
  validateAnswers,
  withJevConfidence,
} from "../src/provider.js";

const questions = { q: { type: "noul", instructions: "x" } };
const yes = { type: "noul", noul: 0.9 };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("resolveProvider", () => {
  test("auto picks typesafe, then openrouter, then cloudflare", () => {
    expect(resolveProvider({ TYPESAFE_API_KEY: "ts", OPENROUTER_API_KEY: "sk-or-x" })).toBe("typesafe");
    expect(resolveProvider({ OPENROUTER_API_KEY: "sk-or-x" })).toBe("openrouter");
    expect(resolveProvider({ CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" })).toBe("cloudflare");
    expect(resolveProvider({ JEV_CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" })).toBe("cloudflare");
  });

  test("ignores blank keys and non-sk-or OpenRouter keys", () => {
    expect(() => resolveProvider({ TYPESAFE_API_KEY: "  ", OPENROUTER_API_KEY: "sk-x" })).toThrow(
      /No credentials/,
    );
  });

  test("local needs no credentials and is never picked by auto", () => {
    expect(resolveProvider({}, "local")).toBe("local");
    expect(resolveProvider({ TYPESAFE_API_KEY: "ts" }, "local")).toBe("local");
    expect(() => resolveProvider({ JEV_LOCAL_URL: "http://127.0.0.1:8000" })).toThrow(/No credentials/);
  });

  test("explicit provider without credentials is an error", () => {
    expect(() => resolveProvider({}, "typesafe")).toThrow(/TYPESAFE_API_KEY/);
    expect(() => resolveProvider({}, "openrouter")).toThrow(/OPENROUTER_API_KEY/);
    expect(() => resolveProvider({ CLOUDFLARE_API_TOKEN: "t" }, "cloudflare")).toThrow(
      /CLOUDFLARE_ACCOUNT_ID/,
    );
  });
});

describe("validateAnswers", () => {
  const qs = { a: { type: "noul" }, b: { type: "choice", criteria: { x: null } } };
  const good = { a: yes, b: { type: "choice", choice: "x", probabilities: { x: 1 }, confidence: 0.9 } };

  test("passes a complete, well-typed answer set through unchanged", () => {
    expect(validateAnswers(qs, good, "m")).toBe(good);
  });

  test("rejects a body with no answers object (non-JSON or empty proxy response)", () => {
    expect(() => validateAnswers(qs, undefined, "m")).toThrow(/Malformed response from m: no answers object/);
    expect(() => validateAnswers(qs, [], "m")).toThrow(/no answers object/);
  });

  test("rejects missing answers instead of letting them read as probability 0", () => {
    expect(() => validateAnswers(qs, {}, "m")).toThrow(/no answer for a, b/);
    expect(() => validateAnswers(qs, { a: yes }, "m")).toThrow(/no answer for b\./);
  });

  test("rejects an answer whose type or payload does not match the question", () => {
    expect(() => validateAnswers(qs, { ...good, b: yes }, "m")).toThrow(
      /"b" has type noul but the question was choice/,
    );
    expect(() => validateAnswers(qs, { ...good, a: { type: "noul", noul: "0.9" } }, "m")).toThrow(
      /non-numeric noul/,
    );
    expect(() => validateAnswers(qs, { ...good, b: { type: "choice" } }, "m")).toThrow(/has no choice/);
  });
});

describe("providerModel", () => {
  test("maps aliases per provider", () => {
    expect(providerModel("typesafe", "jev-latest")).toBe("jev-latest");
    expect(providerModel("openrouter", "jev-1.12")).toBe("jev-1.12");
    expect(providerModel("openrouter", "typesafe/jev-1.12")).toBe("typesafe/jev-1.12");
    expect(providerModel("openrouter", "~typesafe/jev-latest")).toBe("~typesafe/jev-latest");
    expect(providerModel("cloudflare", "jev-latest")).toBe("typesafe/jev");
    expect(providerModel("cloudflare", "jev-1.13")).toBe("typesafe/jev-1.13");
    expect(providerModel("local", "jev-latest")).toBe("jev-latest");
    expect(providerModel("local", "english")).toBe("english");
  });

  test("openrouter: jev-latest is sent as-is, so OpenRouter's moving alias picks the release", () => {
    expect(OPENROUTER_LATEST).toBe("jev-latest");
    expect(providerModel("openrouter", "jev-latest")).toBe("jev-latest");
  });

  test("openrouter: a pinned TypeSafe id maps to OpenRouter's minor-version id", () => {
    expect(providerModel("openrouter", "jev-1.14.0")).toBe("jev-1.14");
    expect(providerModel("openrouter", "jev-1.13.0")).toBe("jev-1.13");
    expect(providerModel("openrouter", "jev-1.14.2")).toBe("jev-1.14.2");
  });

  test("openrouter: jev-preview is refused instead of sent as a slug that does not exist", () => {
    expect(() => providerModel("openrouter", "jev-preview")).toThrow(/no jev-preview build.*-P typesafe/);
    expect(providerModel("typesafe", "jev-preview")).toBe("jev-preview");
  });
});

describe("createAsk", () => {
  test("typesafe: posts to /v1/systemone with bearer auth through the SDK", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://api.typesafe.ai/v1/systemone");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer ts-key");
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ model: "jev-latest", state: "s", questions });
      return jsonResponse({
        model: "jev-1.13.0",
        answers: { q: { type: "noul", noul: 0.4 } },
        usage: { input_tokens: 5, output_tokens: 1 },
      });
    });
    const ask = createAsk({
      provider: "auto",
      model: "jev-latest",
      timeoutMs: 5000,
      env: { TYPESAFE_API_KEY: "ts-key" },
      fetch: fetchMock as unknown as typeof fetch,
    });
    const result = await ask("s", questions);
    expect(result).toEqual({
      answers: { q: { type: "noul", noul: 0.4 } },
      usage: { input_tokens: 5, output_tokens: 1 },
      provider: "typesafe",
      model: "jev-1.13.0",
    });
  });

  test("typesafe: honors TYPESAFE_BASE_URL", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe("http://127.0.0.1:9/v1/systemone");
      return jsonResponse({ model: "m", answers: { q: yes }, usage: { input_tokens: 0, output_tokens: 0 } });
    });
    const ask = createAsk({
      provider: "typesafe",
      model: "jev-latest",
      timeoutMs: 5000,
      env: { TYPESAFE_API_KEY: "k", TYPESAFE_BASE_URL: "http://127.0.0.1:9" },
      fetch: fetchMock as unknown as typeof fetch,
    });
    await ask("s", questions);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("openrouter: posts {model, state, questions} to the System One endpoint", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://openrouter.ai/api/v1/systemone");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sk-or-abc");
      expect(JSON.parse(String(init?.body))).toEqual({ model: "jev-latest", state: "s", questions });
      return jsonResponse({ answers: { q: { type: "noul", noul: 0.9 } } });
    });
    const notices: string[] = [];
    const ask = createAsk({
      provider: "auto",
      model: "jev-latest",
      timeoutMs: 5000,
      env: { OPENROUTER_API_KEY: "sk-or-abc" },
      fetch: fetchMock as unknown as typeof fetch,
      notify: (m) => notices.push(m),
    });
    expect(notices.join("")).toMatch(/no TypeSafe key found, using openrouter.*openrouter\.ai/);
    const result = await ask("s", questions);
    expect(result.provider).toBe("openrouter");
    expect(result.answers.q.noul).toBe(0.9);
    expect(result.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
  });

  test("openrouter: non-2xx becomes a readable error", async () => {
    const fetchMock = vi.fn(async () => new Response("rate limited", { status: 429 }));
    const ask = createAsk({
      provider: "openrouter",
      model: "jev-latest",
      timeoutMs: 5000,
      env: { OPENROUTER_API_KEY: "sk-or-abc" },
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(ask("s", questions)).rejects.toThrow(/OpenRouter System One API 429: rate limited/);
  });

  test("openrouter: reports the model OpenRouter says answered, and its usage", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).model).toBe("jev-1.14");
      return jsonResponse({
        model: "typesafe/jev-1.14",
        answers: { q: { type: "noul", noul: 0.2 } },
        usage: { input_tokens: 12, output_tokens: 1 },
      });
    });
    const ask = createAsk({
      provider: "openrouter",
      model: "jev-1.14.0",
      timeoutMs: 5000,
      env: { OPENROUTER_API_KEY: "sk-or-abc" },
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(await ask("s", questions)).toEqual({
      answers: { q: { type: "noul", noul: 0.2 } },
      usage: { input_tokens: 12, output_tokens: 1 },
      provider: "openrouter",
      model: "typesafe/jev-1.14",
    });
  });

  test("cloudflare: unwraps the v4 envelope and surfaces failures", async () => {
    const ok = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/acct/ai/run");
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: "typesafe/jev", input: { state: "s" } });
      return jsonResponse({
        success: true,
        result: {
          state: "Completed",
          result: {
            answers: { q: { type: "noul", noul: 0.2 } },
            usage: { input_tokens: 3, output_tokens: 0 },
          },
        },
      });
    });
    const env = { CLOUDFLARE_API_TOKEN: "tok", CLOUDFLARE_ACCOUNT_ID: "acct" };
    const notices: string[] = [];
    const ask = createAsk({
      provider: "auto",
      model: "jev-latest",
      timeoutMs: 5000,
      env,
      fetch: ok as unknown as typeof fetch,
      notify: (m) => notices.push(m),
    });
    expect(notices.join("")).toMatch(/api\.cloudflare\.com/);
    const result = await ask("s", questions);
    expect(result).toMatchObject({
      provider: "cloudflare",
      answers: { q: { noul: 0.2 } },
      usage: { input_tokens: 3 },
    });

    const bad = vi.fn(async () => jsonResponse({ success: false, errors: [{ message: "nope" }] }, 200));
    const failing = createAsk({
      provider: "cloudflare",
      model: "jev-latest",
      timeoutMs: 5000,
      env,
      fetch: bad as unknown as typeof fetch,
    });
    await expect(failing("s", questions)).rejects.toThrow(/Cloudflare AI run 200: .*nope/);
  });

  test("local: posts uncompressed to JEV_LOCAL_URL/v1/systemone and reports provider local", async () => {
    const big = "x".repeat(5000); // over the SDK's 1 KiB compression floor
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("http://127.0.0.1:8011/v1/systemone");
      const h = new Headers(init?.headers);
      expect(h.get("content-encoding")).toBeNull();
      expect(h.get("authorization")).toBe("Bearer local");
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: "jev-latest", state: big });
      return jsonResponse({
        model: "laya-rl-agent",
        answers: { q: { type: "noul", noul: 0.3 } },
        usage: { input_tokens: 9, output_tokens: 0 },
      });
    });
    const ask = createAsk({
      provider: "local",
      model: "jev-latest",
      timeoutMs: 5000,
      env: { JEV_LOCAL_URL: "http://127.0.0.1:8011/" },
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(await ask(big, questions)).toMatchObject({ provider: "local", model: "laya-rl-agent" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("local: defaults to laya-serve's address and sends JEV_LOCAL_API_KEY when set", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("http://127.0.0.1:8000/v1/systemone");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer s3cret");
      return jsonResponse({ answers: { q: yes } });
    });
    const ask = createAsk({
      provider: "local",
      model: "jev-latest",
      timeoutMs: 5000,
      env: { JEV_LOCAL_API_KEY: "s3cret" },
      fetch: fetchMock as unknown as typeof fetch,
    });
    await ask("s", questions);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("local: images and long context stay TypeSafe-only", async () => {
    const ask = createAsk({
      provider: "local",
      model: "jev-latest",
      timeoutMs: 5000,
      env: {},
      longContext: true,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    await expect(ask("s", questions)).rejects.toThrow(/--long-context needs the typesafe provider/);
  });

  test("local: a server that is not running is named in the error", async () => {
    const refused = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const ask = createAsk({
      provider: "local",
      model: "jev-latest",
      timeoutMs: 5000,
      env: { JEV_LOCAL_URL: "http://127.0.0.1:8999" },
      fetch: refused as unknown as typeof fetch,
    });
    await expect(ask("s", questions)).rejects.toThrow(
      /Cannot reach the local server at http:\/\/127\.0\.0\.1:8999 .*laya-serve.*JEV_LOCAL_URL/,
    );
  });

  test("compression: zstd only for TypeSafe's own API", () => {
    expect(compressionFor(undefined)).toBeUndefined();
    expect(compressionFor("https://api.typesafe.ai")).toBeUndefined();
    expect(compressionFor("http://127.0.0.1:8000")).toBe(false);
    expect(compressionFor("https://proxy.example.com/jev")).toBe(false);
    expect(compressionFor("not a url")).toBe(false);
  });

  test("a server that truncates the input gets one warning per run", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        model: "laya-rl-agent",
        answers: { q: yes },
        usage: { input_tokens: 512, output_tokens: 0, truncated: true, state_tokens_dropped: 67 },
      }),
    );
    const notices: string[] = [];
    const ask = createAsk({
      provider: "local",
      model: "jev-latest",
      timeoutMs: 5000,
      env: {},
      fetch: fetchMock as unknown as typeof fetch,
      notify: (m) => notices.push(m),
    });
    await ask("s", questions);
    await ask("s", questions);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/laya-rl-agent truncated the input \(67 tokens dropped\)/);
    expect(truncationReport({ input_tokens: 1, output_tokens: 0 })).toBeNull();
    expect(truncationReport({ truncated: true })).toBe(0);
  });

  test("x_jev_confidence, when a server sends it, is reported as confidence", () => {
    const answers = withJevConfidence({
      c: {
        type: "choice",
        choice: "a",
        probabilities: { a: 0.76, b: 0.24 },
        confidence: 0.2,
        x_jev_confidence: 0.52,
      },
      n: { type: "noul", noul: 0.4 },
      plain: { type: "choice", choice: "a", confidence: 0.9 },
    });
    expect(answers.c.confidence).toBe(0.52);
    expect(answers.n).toEqual({ type: "noul", noul: 0.4 });
    expect(answers.plain.confidence).toBe(0.9);
  });

  test("the hop notice is silent for typesafe and for a deliberate --provider", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ answers: { q: yes } }));
    const notices: string[] = [];
    const notify = (m: string) => notices.push(m);
    createAsk({
      provider: "auto",
      model: "jev-latest",
      timeoutMs: 5000,
      env: { TYPESAFE_API_KEY: "ts-key" },
      fetch: fetchMock as unknown as typeof fetch,
      notify,
    });
    createAsk({
      provider: "openrouter",
      model: "jev-latest",
      timeoutMs: 5000,
      env: { OPENROUTER_API_KEY: "sk-or-abc" },
      fetch: fetchMock as unknown as typeof fetch,
      notify,
    });
    expect(notices).toEqual([]);
  });
});
