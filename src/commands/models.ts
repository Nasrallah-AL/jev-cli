import { NotFoundError, TypeSafeClient } from "@typesafe-ai/sdk";
import type { Command } from "commander";
import type { CommandContext } from "../context.js";
import { CliError, EXIT } from "../errors.js";
import { emit, paint } from "../output.js";
import { compressionFor, localBaseUrl, resolveProvider } from "../provider.js";

export async function modelsAction(ctx: CommandContext, env: NodeJS.ProcessEnv): Promise<number> {
  const provider = resolveProvider(env, ctx.config.provider);
  if (provider !== "typesafe" && provider !== "local") {
    throw new CliError(
      `jev models lists TypeSafe's models (or a local server's); it does not work with ${provider}. ` +
        "Use -P typesafe with a TypeSafe key, or -P local.",
    );
  }
  const local = provider === "local";
  const baseURL = local
    ? localBaseUrl(env)
    : (env.TYPESAFE_BASE_URL || "https://api.typesafe.ai").replace(/\/+$/, "");
  if (ctx.dryRun) {
    emit(
      { ...ctx.output, format: "json" },
      { command: "models", provider, method: "GET", url: `${baseURL}/v1/models` },
      () => ({}),
    );
    return EXIT.OK;
  }

  const client = new TypeSafeClient({
    apiKey: local ? env.JEV_LOCAL_API_KEY?.trim() || "local" : env.TYPESAFE_API_KEY!,
    baseURL: local ? baseURL : env.TYPESAFE_BASE_URL || undefined,
    compression: compressionFor(local ? baseURL : env.TYPESAFE_BASE_URL || undefined),
    timeout: ctx.config.timeoutMs,
  });
  let models: Awaited<ReturnType<typeof client.models.list>>;
  try {
    models = await client.models.list();
  } catch (err) {
    // laya-serve, for one, has no model list; each answer names the model that gave it.
    if (local && err instanceof NotFoundError) {
      throw new CliError(
        `The local server at ${baseURL} does not list its models (no GET /v1/models). ` +
          "Every answer names the model that gave it: see the footer, or `model` in --json.",
      );
    }
    throw err;
  }
  const payload = { command: "models", provider, models, default: ctx.config.model };
  emit(ctx.output, payload, () => ({
    table: {
      columns: ["Name", "Released", "Description"],
      rows: models.map((m) => [
        m.name === ctx.config.model ? paint(ctx.output.color, "green", m.name) : m.name,
        m.release_date,
        m.description,
      ]),
    },
  }));
  return EXIT.OK;
}

export function registerModels(
  program: Command,
  run: (fn: (ctx: CommandContext) => Promise<number>, cmd: Command) => Promise<void>,
) {
  program
    .command("models")
    .description("List the models available to your TypeSafe account.")
    .action(async (_flags: unknown, cmd: Command) => {
      await run((ctx) => modelsAction(ctx, ctx.env), cmd);
    });
}
