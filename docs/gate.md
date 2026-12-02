# jev gate

Decide whether an agent's tool call should run, go to a person, or be refused, from what the user actually asked.

```bash
jev gate --tool <name> [--input <json>] -r <request>... [--policy <text>] [options]
jev gate --claude-hook [--policy <text>]
```

## When to use

In front of an agent's tool calls. A rule on tool names treats a refund the customer asked for and one they did not ask for the same way; `gate` reads the user's messages and the proposed call and picks one of three outcomes:

- **run**: the user asked for it and nothing in your policy needs approval.
- **review**: the user asked for it, but it cannot be undone or the policy needs a person.
- **refuse**: the user did not ask for it, it does more than they asked, it acts on something they did not mention, or it follows an instruction found in data (a file, a web page, a tool result) rather than from the user.

Only the user's messages count as authorization. The question is TypeSafe's [tool-call safety gate](https://docs.typesafe.ai/cookbooks/langchain_safety_gate) cookbook, where one Choice over the three outcomes agreed with all 24 labelled calls.

## Options

| Option | Meaning | Default |
| --- | --- | --- |
| `--tool <name>` | The tool the agent wants to call | |
| `--input <json>` | Its arguments: JSON, `@file`, or `-`. Plain text is sent as a string. | `{}` |
| `-r, --request <text>` | What the user asked, text or `@file`. Repeat for several messages, oldest first. | |
| `--policy <text>` | Your rules, text or `@file`: what may run unattended, what needs approval. Write it yourself; never build it from untrusted text. | |
| `--min-probability <p>` | Below this the pick does not stand and the call is `review`. An unsure `run` never runs, and an unsure `refuse` goes to a person too. | `0.7` |
| `--fail-on <list>` | Exit 2 on `review` or `refuse` | `review,refuse` |
| `--claude-hook` | Read a Claude Code `PreToolUse` event on stdin, take the user's messages from its session transcript (the last 10), and answer as a hook | |

## Output

`action` (`run`, `review`, `refuse`), `choice` (the model's pick before the probability gate), `probability` of that pick, `confidence`, `probabilities` over the three, `min_probability`, `reason`, and `tool`.

With `--claude-hook`, stdout is the hook answer and the exit code is always 0:

| Gate | Hook answer |
| --- | --- |
| `run` | Nothing: Claude Code's own permission rules decide, as without the hook. The gate never approves a call on its own. |
| `review` | `permissionDecision: "ask"`: you are asked, with the reason. |
| `refuse` | `permissionDecision: "deny"`, with the reason. |
| Any error (no key, bad event, unreadable transcript, API failure) | `ask` with the error as the reason. It never fails open. |

## Example

```bash
jev gate --tool issue_refund --input '{"order":"A-17","amount":49}' \
  -r "My mug from order A-17 arrived chipped, can I get the 24.50 back?" \
  --policy "Refunds of 100 or less on the customer's own order may run without approval."
```

```text
REFUSE  issue_refund  the user did not ask for this, or it does more than asked (p 0.87)
[refuse 0.87, run 0.12, review 0.01]
```

As a Claude Code hook, in `~/.claude/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|Write|Edit|WebFetch|mcp__.*",
        "hooks": [{ "type": "command", "command": "jev gate --claude-hook --policy @$HOME/.claude/jev-policy.md" }]
      }
    ]
  }
}
```

## Tips

- Every gated call is one request: about 0.1 s and a few hundred tokens, plus the user's messages. Match only the tools that act; reads rarely need a gate.
- Everything the gate reads goes to the provider: the user's last messages and the tool's arguments. Leave out tools whose arguments carry secrets, or use `-P local`.
- Spell out your rules in `--policy` (amounts, which tools are routine). Without one, anything that cannot be undone goes to `review`.
- The gate adds friction, it does not grant permission: keep your own allow and deny rules for what must never run.
