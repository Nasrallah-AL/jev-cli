// Jev transport: TypeSafe direct (default), OpenRouter System One, Cloudflare
// Workers AI, or a local Jev-compatible server (Laya and others). All speak the
// {state, questions} -> answers contract; URL, auth, and model slugs differ.
// Proxies add hops, so direct TypeSafe is the recommended default.

import { APIConnectionError, APITimeoutError, type Questions, TypeSafeClient } from "@typesafe-ai/sdk";
import type { ProviderName } from "./config.js";
import { CliError } from "./errors.js";
import { containsAsset } from "./image.js";

export type ResolvedProvider = Exclude<ProviderName, "auto">;

export interface Usage {
  input_tokens: number;
  output_tokens: number;
}

export interface AskResult {
  /** One answer per question id, validated by `validateAnswers`; commands narrow by question type. */
  // biome-ignore lint/suspicious/noExplicitAny: answers are a discriminated union the SDK types loosely
  answers: Record<string, any>;
  usage: Usage;
  provider: ResolvedProvider;
  model: string;
  /**
   * The server cut the input to fit its context instead of rejecting it (it said so in
   * `usage.truncated`), so the answers never saw all of it. Absent when it did not.
   */
  truncated?: boolean;
}

/** The single dependency every command needs: ask Jev questions about state. */
export type AskFn = (state: unknown, questions: Record<string, unknown>) => Promise<AskResult>;

export interface ProviderOptions {
  provider: ProviderName;
  model: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Where the third-party hop notice goes; defaults to stderr. */
  notify?: (message: string) => void;
  /** Send `TypeSafe-Danger-Zone-Long-Context: true` (262k-token limits; slower, less accurate). */
  longContext?: boolean;
}

/** Opt-in headers for TypeSafe's experimental ("danger zone") features. */
export const IMAGES_HEADER = "TypeSafe-Danger-Zone-Images";
export const LONG_CONTEXT_HEADER = "TypeSafe-Danger-Zone-Long-Context";

/** Whether a request uses images or Box questions, which need the images header. */
export function usesImages(state: unknown, questions: Record<string, unknown>): boolean {
  const hasBox = Object.values(questions).some((q) => (q as { type?: string })?.type === "box");
  return hasBox || containsAsset(state) || containsAsset(questions);
}

/**
 * Headers a request needs. Images, Box, and long context exist only on TypeSafe
 * direct; refusing them on a proxy beats a confusing upstream 400.
 */
export function requestHeaders(
  provider: ResolvedProvider,
  state: unknown,
  questions: Record<string, unknown>,
  longContext = false,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (usesImages(state, questions)) {
    if (provider !== "typesafe") {
      throw new CliError(
        `Images and box questions need the typesafe provider (resolved: ${provider}). ` +
          "Run `jev auth login` or pass -P typesafe.",
      );
    }
    headers[IMAGES_HEADER] = "true";
  }
  if (longContext) {
    if (provider !== "typesafe") {
      throw new CliError(`--long-context needs the typesafe provider (resolved: ${provider}).`);
    }
    headers[LONG_CONTEXT_HEADER] = "true";
  }
  return headers;
}

const USER_AGENT = "jevctl";

interface ProxyBody {
  answers?: unknown;
  usage?: { input_tokens?: number; output_tokens?: number };
  model?: string;
}
interface CloudflareBody extends ProxyBody {
  success?: boolean;
  errors?: unknown;
  result?: ProxyBody & { state?: string; result?: ProxyBody };
}
const REFERER = "https://github.com/Nasrallah-AL/jev-cli";

/**
 * What `jev-latest` is sent as to OpenRouter. Its System One endpoint maps bare
 * ids onto its `typesafe/` namespace, and `jev-latest` onto the moving
 * `~typesafe/jev-latest` alias, so no version needs pinning here.
 */
export const OPENROUTER_LATEST = "jev-latest";

const OPENROUTER_SYSTEM_ONE_URL = "https://openrouter.ai/api/v1/systemone";

/** `laya-serve`'s default address; override with JEV_LOCAL_URL. */
export const DEFAULT_LOCAL_URL = "http://127.0.0.1:8000";

/** Base URL of the local Jev-compatible server (the SDK appends `/v1/systemone`). */
export function localBaseUrl(env: NodeJS.ProcessEnv): string {
  return (env.JEV_LOCAL_URL?.trim() || DEFAULT_LOCAL_URL).replace(/\/+$/, "");
}

/**
 * The SDK zstd-compresses bodies of 1 KiB or more. Only TypeSafe's own API is
 * known to accept that; Jev-compatible servers (laya-serve, test doubles,
 * proxies) answer a compressed body with a 400, so send plain JSON to them.
 */
export function compressionFor(baseURL: string | undefined): "zstd" | false | undefined {
  if (!baseURL) return undefined; // api.typesafe.ai: the SDK's default (zstd when the runtime has it)
  try {
    return new URL(baseURL).hostname === "api.typesafe.ai" ? undefined : false;
  } catch {
    return false;
  }
}

/** Decide which transport to use from explicit choice plus available credentials. */
export function resolveProvider(env: NodeJS.ProcessEnv, explicit: ProviderName = "auto"): ResolvedProvider {
  const hasTypesafe = Boolean(env.TYPESAFE_API_KEY?.trim());
  const hasOpenRouter = /^sk-or-/.test(env.OPENROUTER_API_KEY ?? "");
  const cfToken = env.JEV_CLOUDFLARE_API_TOKEN || env.CLOUDFLARE_API_TOKEN;
  const hasCloudflare = Boolean(cfToken && env.CLOUDFLARE_ACCOUNT_ID);

  switch (explicit) {
    case "typesafe":
      if (!hasTypesafe) {
        throw new CliError(
          "Provider is typesafe but TYPESAFE_API_KEY is not set. Run `jev auth login` to store a key.",
        );
      }
      return "typesafe";
    case "openrouter":
      if (!hasOpenRouter) {
        throw new CliError(
          "Provider is openrouter but OPENROUTER_API_KEY is not set or is not an sk-or- key. " +
            "Run `jev auth login openrouter` to store one.",
        );
      }
      return "openrouter";
    case "cloudflare":
      if (!hasCloudflare) {
        throw new CliError(
          "Provider is cloudflare but CLOUDFLARE_API_TOKEN (or JEV_CLOUDFLARE_API_TOKEN) and CLOUDFLARE_ACCOUNT_ID are not both set.",
        );
      }
      return "cloudflare";
    case "local":
      // A server you run; JEV_LOCAL_URL (or the default) is all it needs. Never chosen by auto.
      return "local";
    case "auto":
      if (hasTypesafe) return "typesafe";
      if (hasOpenRouter) return "openrouter";
      if (hasCloudflare) return "cloudflare";
      throw new CliError(
        "No credentials found. Run `jev auth login` to store a key, or set TYPESAFE_API_KEY " +
          "(https://console.typesafe.ai/settings/keys), OPENROUTER_API_KEY (sk-or-...), " +
          "or CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID.",
      );
    default: {
      const never: never = explicit;
      throw new CliError(`Unknown provider ${String(never)}`);
    }
  }
}

/** Model slug as each proxy expects it. */
export function providerModel(provider: ResolvedProvider, model: string): string {
  if (provider === "openrouter") {
    if (model.startsWith("typesafe/") || model.startsWith("~typesafe/")) return model;
    if (model === "jev-preview") {
      throw new CliError(
        "OpenRouter has no jev-preview build. Use -m jev-latest, a pinned version, " +
          "or -P typesafe for the preview alias.",
      );
    }
    if (model === "jev-latest") return OPENROUTER_LATEST;
    // TypeSafe's pinned ids carry a patch number (`jev-1.14.0`); OpenRouter's ids stop at the minor.
    return model.replace(/^(jev-\d+\.\d+)\.0$/, "$1");
  }
  if (provider === "cloudflare") {
    if (model.startsWith("typesafe/")) return model;
    return `typesafe/${model === "jev-latest" ? "jev" : model}`;
  }
  // typesafe and local: as given. A local server picks its own default for ids it does not know.
  return model;
}

/**
 * Reject a response that is not the answers the request asked for. Jev either
 * answers every question or the request fails; a missing or mistyped answer
 * means a proxy or transport problem, and treating it as "probability 0" would
 * let a screen pass or a claim verify by accident.
 */
export function validateAnswers(
  questions: Record<string, unknown>,
  answers: unknown,
  model: string,
  // biome-ignore lint/suspicious/noExplicitAny: see AskResult.answers
): Record<string, any> {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    throw new CliError(
      `Malformed response from ${model}: no answers object. Retry, or check TYPESAFE_BASE_URL.`,
    );
  }
  const got = answers as Record<string, Record<string, unknown>>;
  const missing = Object.keys(questions).filter((id) => !(id in got));
  if (missing.length > 0) {
    const shown = missing.slice(0, 5).join(", ") + (missing.length > 5 ? `, … (${missing.length})` : "");
    throw new CliError(`Malformed response from ${model}: no answer for ${shown}.`);
  }
  for (const [id, q] of Object.entries(questions)) {
    const asked = (q as { type?: string })?.type;
    const a = got[id];
    const problem =
      !a || typeof a !== "object"
        ? "is not an object"
        : asked && a.type !== asked
          ? `has type ${String(a.type)} but the question was ${asked}`
          : a.type === "noul" && typeof a.noul !== "number"
            ? "has a non-numeric noul probability"
            : a.type === "choice" && typeof a.choice !== "string"
              ? "has no choice"
              : a.type === "score" && typeof a.score !== "number"
                ? "has a non-numeric score"
                : a.type === "box" && !isBox(a.box)
                  ? "has no valid box edges"
                  : null;
    if (problem) throw new CliError(`Malformed response from ${model}: answer "${id}" ${problem}.`);
  }
  return got;
}

function isBox(b: unknown): boolean {
  if (!b || typeof b !== "object") return false;
  const e = b as Record<string, unknown>;
  return ["top", "bottom", "left", "right"].every((k) => typeof e[k] === "number" && Number.isFinite(e[k]));
}

const HOP_HOSTS: Record<ResolvedProvider, string> = {
  typesafe: "api.typesafe.ai",
  openrouter: "openrouter.ai",
  cloudflare: "api.cloudflare.com",
  local: "your local server",
};

/**
 * `auto` falls back to a proxy when no TypeSafe key is present, and an
 * OPENROUTER_API_KEY another tool left in the environment is enough to trigger
 * it. Say so on stderr, so a third party is never in the path unannounced.
 * One `AskFn` is built per command, so this prints once per run.
 */
export function noticeThirdPartyHop(
  provider: ResolvedProvider,
  requested: ProviderName,
  notify: (message: string) => void,
): void {
  if (requested !== "auto" || provider === "typesafe") return;
  notify(
    `jev: no TypeSafe key found, using ${provider}: your state and questions pass through ` +
      `${HOP_HOSTS[provider]}. Run \`jev auth login\` for TypeSafe direct, or pass -P ${provider} ` +
      "to choose it deliberately and silence this.\n",
  );
}

/** Build an `AskFn` bound to the resolved provider. */
export function createAsk(opts: ProviderOptions): AskFn {
  const env = opts.env ?? process.env;
  const provider = resolveProvider(env, opts.provider);
  noticeThirdPartyHop(provider, opts.provider, opts.notify ?? ((m) => process.stderr.write(m)));
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const model = providerModel(provider, opts.model);

  if (provider === "typesafe" || provider === "local") {
    const baseURL = provider === "local" ? localBaseUrl(env) : env.TYPESAFE_BASE_URL || undefined;
    const client = new TypeSafeClient({
      // A local server usually takes no key; the SDK still needs a non-empty one to send.
      apiKey: provider === "local" ? env.JEV_LOCAL_API_KEY?.trim() || "local" : env.TYPESAFE_API_KEY!,
      baseURL,
      compression: compressionFor(baseURL),
      defaultModel: model,
      timeout: opts.timeoutMs,
      // biome-ignore lint/suspicious/noExplicitAny: the SDK declares its own fetch type
      fetch: fetchImpl as any,
      defaultHeaders: { "User-Agent": USER_AGENT },
    });
    const notify = opts.notify ?? ((m: string) => process.stderr.write(m));
    let warnedTruncation = false;
    return async (state, questions) => {
      const headers = requestHeaders(provider, state, questions, opts.longContext);
      const response = await client
        .systemOne(
          {
            state: state as Parameters<typeof client.systemOne>[0]["state"],
            questions: questions as Questions,
            model,
          },
          { signal: opts.signal, headers },
        )
        .catch((err: unknown) => {
          // A local server that is not running is the common first-run failure; say where we looked.
          if (
            provider === "local" &&
            err instanceof APIConnectionError &&
            !(err instanceof APITimeoutError)
          ) {
            throw new CliError(
              `Cannot reach the local server at ${baseURL} (${(err as Error).message}). ` +
                "Start it (e.g. `laya-serve`) or point JEV_LOCAL_URL at it.",
            );
          }
          throw err;
        });
      const dropped = truncationReport(response.usage);
      if (dropped !== null && !warnedTruncation) {
        warnedTruncation = true;
        notify(
          `jev: ${response.model ?? model} truncated the input${dropped ? ` (${dropped} tokens dropped)` : ""}; ` +
            "its answers only saw the start. Shorten the input, or use a model with a longer context.\n",
        );
      }
      return {
        answers: withJevConfidence(validateAnswers(questions, response.answers, response.model ?? model)),
        usage: {
          input_tokens: response.usage?.input_tokens ?? 0,
          output_tokens: response.usage?.output_tokens ?? 0,
        },
        provider,
        model: response.model ?? model,
        ...(dropped !== null ? { truncated: true } : {}),
      };
    };
  }

  if (provider === "openrouter") {
    return async (state, questions) => {
      requestHeaders(provider, state, questions, opts.longContext);
      const response = await fetchWithTimeout(
        fetchImpl,
        OPENROUTER_SYSTEM_ONE_URL,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
            "Content-Type": "application/json",
            "HTTP-Referer": REFERER,
            "X-Title": USER_AGENT,
          },
          body: JSON.stringify({ model, state, questions }),
        },
        opts.timeoutMs,
        opts.signal,
      );
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new CliError(`OpenRouter System One API ${response.status}: ${body.slice(0, 300)}`);
      }
      const body = (await response.json()) as ProxyBody;
      return {
        answers: validateAnswers(questions, body.answers, body.model ?? model),
        usage: { input_tokens: body.usage?.input_tokens ?? 0, output_tokens: body.usage?.output_tokens ?? 0 },
        provider,
        model: body.model ?? model,
      };
    };
  }

  // Cloudflare Workers AI wraps the same contract in {model, input} and the
  // v4 {result, success} envelope. Single alias; no version pinning.
  return async (state, questions) => {
    requestHeaders(provider, state, questions, opts.longContext);
    const response = await fetchWithTimeout(
      fetchImpl,
      `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/run`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.JEV_CLOUDFLARE_API_TOKEN || env.CLOUDFLARE_API_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model, input: { state, questions } }),
      },
      opts.timeoutMs,
      opts.signal,
    );
    const body = (await response.json().catch(() => ({}))) as CloudflareBody;
    if (!response.ok || body.success === false) {
      throw new CliError(
        `Cloudflare AI run ${response.status}: ${JSON.stringify(body.errors ?? body).slice(0, 300)}`,
      );
    }
    const outer = body.result;
    if (outer && typeof outer.state === "string" && outer.state !== "Completed") {
      throw new CliError(
        `Cloudflare AI run state ${outer.state}: ${JSON.stringify(body.errors ?? []).slice(0, 300)}`,
      );
    }
    const payload = outer?.result ?? outer ?? body;
    return {
      answers: validateAnswers(questions, payload.answers, payload.model ?? model),
      usage: {
        input_tokens: payload.usage?.input_tokens ?? 0,
        output_tokens: payload.usage?.output_tokens ?? 0,
      },
      provider,
      model: payload.model ?? model,
    };
  };
}

/**
 * Jev rejects input over its limit; some Jev-compatible servers (laya-serve)
 * cut it instead and say so only in `usage.truncated`. Returns the dropped token
 * count (0 when unknown) if the input was cut, else null. A screen that never
 * saw the end of a page is not a clean screen, so callers warn.
 */
export function truncationReport(usage: unknown): number | null {
  const u = usage as { truncated?: unknown; state_tokens_dropped?: unknown } | undefined;
  if (u?.truncated !== true) return null;
  return typeof u.state_tokens_dropped === "number" ? u.state_tokens_dropped : 0;
}

/**
 * Some Jev-compatible servers define `confidence` differently (laya-serve:
 * normalized entropy) and send Jev's own value as `x_jev_confidence`. Report
 * that one, so `confidence` and `--min-confidence` mean the same on every provider.
 */
// biome-ignore lint/suspicious/noExplicitAny: see AskResult.answers
export function withJevConfidence(answers: Record<string, any>): Record<string, any> {
  for (const a of Object.values(answers)) {
    if (a && typeof a === "object" && typeof a.x_jev_confidence === "number")
      a.confidence = a.x_jev_confidence;
  }
  return answers;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  outer?: AbortSignal,
): Promise<Response> {
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (outer) signals.push(outer);
  try {
    return await fetchImpl(url, { ...init, signal: AbortSignal.any(signals) });
  } catch (err) {
    if ((err as Error).name === "TimeoutError")
      throw new CliError(`Request timed out after ${timeoutMs} ms.`);
    throw err;
  }
}
