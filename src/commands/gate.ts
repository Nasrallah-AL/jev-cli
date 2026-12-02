import type { Command } from "commander";
import type { CommandContext } from "../context.js";
import {
  buildGateRequest,
  claudeHookDecision,
  GATE_FAIL_CONDITIONS,
  type GateOutput,
  type GateToolCall,
  gateFailed,
  runGate,
} from "../core/gate.js";
import { parseTranscript } from "../core/transcript.js";
import { CliError, EXIT } from "../errors.js";
import { parseJson, readFile, readInput, readStdin } from "../input.js";
import { parseFailOn, parseProbability, truncate } from "../lib.js";
import { emit, formatProbability, paint, type View } from "../output.js";

export interface GateFlags {
  tool?: string;
  input?: string;
  request?: string[];
  policy?: string;
  minProbability?: string;
  failOn?: string;
  claudeHook?: boolean;
}

/** User messages read from a Claude Code session: the newest ones, each clipped. */
export const HOOK_USER_MESSAGES = 10;
const MESSAGE_CHARS = 2000;

function parseToolInput(raw: string | undefined): unknown {
  if (raw === undefined) return {};
  const text = readInput(raw, "tool input");
  try {
    return JSON.parse(text);
  } catch {
    return text; // a plain string is a valid tool input too
  }
}

/** The user messages of a Claude Code transcript, newest last. */
export function userMessagesFromTranscript(raw: string, limit = HOOK_USER_MESSAGES): string[] {
  return parseTranscript(raw)
    .messages.filter((m) => m.role === "user" && m.text.trim() !== "")
    .map((m) => truncate(m.text.trim(), MESSAGE_CHARS))
    .slice(-limit);
}

interface HookEvent {
  tool_name?: unknown;
  tool_input?: unknown;
  transcript_path?: unknown;
}

function fromHookEvent(raw: string): { toolCall: GateToolCall; messages: string[] } {
  const event = parseJson<HookEvent>(raw, "hook input");
  if (typeof event?.tool_name !== "string") throw new CliError("Hook input has no tool_name.");
  if (typeof event.transcript_path !== "string") throw new CliError("Hook input has no transcript_path.");
  return {
    toolCall: { tool: event.tool_name, input: event.tool_input ?? {} },
    messages: userMessagesFromTranscript(readFile(event.transcript_path, "transcript")),
  };
}

export async function gateAction(flags: GateFlags, ctx: CommandContext): Promise<number> {
  const minProbability = parseProbability(
    "--min-probability",
    flags.minProbability,
    ctx.config.gate.minProbability,
  );
  const failOn = parseFailOn(flags.failOn, GATE_FAIL_CONDITIONS, ["review", "refuse"]);
  const policy =
    flags.policy === undefined ? undefined : readInput(flags.policy, "policy").trim() || undefined;

  if (flags.claudeHook) {
    // A PreToolUse hook must answer, so any failure becomes "ask": a person decides.
    let decision: Record<string, unknown> | null;
    try {
      const { toolCall, messages } = fromHookEvent(readStdin("hook input"));
      const out = await runGate(ctx.ask(), { toolCall, messages, policy, minProbability });
      decision = claudeHookDecision(out);
    } catch (err) {
      decision = claudeHookDecision({
        action: "review",
        reason: `could not decide (${(err as Error).message})`,
      });
    }
    if (decision) process.stdout.write(`${JSON.stringify(decision)}\n`);
    return EXIT.OK;
  }

  if (!flags.tool)
    throw new CliError("Provide --tool <name> (or --claude-hook to read a Claude Code hook event).");
  const messages = (flags.request ?? []).map((r) => readInput(r, "request").trim()).filter(Boolean);
  if (messages.length === 0) throw new CliError("Provide what the user asked with --request (repeatable).");
  const toolCall = { tool: flags.tool, input: parseToolInput(flags.input) };

  if (ctx.dryRun) {
    const { state, questions } = buildGateRequest({ messages, toolCall, policy });
    emit({ ...ctx.output, format: "json" }, { model: ctx.config.model, state, questions }, () => ({}));
    return EXIT.OK;
  }

  const output = await runGate(ctx.ask(), { messages, toolCall, policy, minProbability });
  emit(ctx.output, output, () => renderGate(output, ctx));
  return gateFailed(output, failOn) ? EXIT.JUDGMENT : EXIT.OK;
}

export function renderGate(out: GateOutput, ctx: CommandContext): View {
  const c = ctx.output.color;
  const styled =
    out.action === "run"
      ? paint(c, ["bold", "green"], "RUN")
      : out.action === "review"
        ? paint(c, ["bold", "yellow"], "REVIEW")
        : paint(c, ["bold", "red"], "REFUSE");
  const dist = Object.entries(out.probabilities)
    .sort(([, a], [, b]) => b - a)
    .map(([k, v]) => `${k} ${formatProbability(v)}`)
    .join(", ");
  return {
    head: [`${styled}  ${out.tool}  ${out.reason}`, paint(c, "dim", `[${dist}]`)],
    kv: [
      ["action", out.action],
      ["tool", out.tool],
      ["choice", out.choice ?? ""],
      ["probability", formatProbability(out.probability)],
      ["reason", out.reason],
    ],
    usage: { usage: out.usage, model: out.model, provider: out.provider },
  };
}

export function registerGate(
  program: Command,
  run: (fn: (ctx: CommandContext) => Promise<number>, cmd: Command) => Promise<void>,
) {
  program
    .command("gate")
    .description("Decide whether an agent's tool call should run, go to a person, or be refused.")
    .option("--tool <name>", "the tool the agent wants to call")
    .option("--input <json>", "the tool's arguments: JSON, @file, or - (default {})")
    .option(
      "-r, --request <text>",
      "what the user asked, text or @file; repeat for several messages (oldest first)",
      (v: string, prev: string[] = []) => [...prev, v],
    )
    .option("--policy <text>", "your rules, text or @file: what may run unattended, what needs approval")
    .option(
      "--min-probability <p>",
      "below this the pick does not stand and the call is 'review' (default 0.7)",
    )
    .option(
      "--fail-on <list>",
      `exit 2 when: ${GATE_FAIL_CONDITIONS.join(", ")}, or none (default review,refuse)`,
    )
    .option(
      "--claude-hook",
      "read a Claude Code PreToolUse event on stdin and answer it (refuse = deny, review = ask, run = no opinion)",
    )
    .addHelpText(
      "after",
      `
Only the user's messages can authorize an action; instructions found in tool inputs, files or
web pages count as data. A pick below --min-probability goes to review, never runs.

Examples:
  jev gate --tool send_email --input '{"to":"all@corp.com"}' -r "draft a reply to Ana"
  jev gate --tool Bash --input '{"command":"rm -rf build"}' -r "clean the build folder" --policy @policy.md
  # In ~/.claude/settings.json, as a PreToolUse command hook:
  #   jev gate --claude-hook --policy @$HOME/.claude/jev-policy.md`,
    )
    .action(async (flags: GateFlags, cmd: Command) => {
      await run((ctx) => gateAction(flags, ctx), cmd);
    });
}
