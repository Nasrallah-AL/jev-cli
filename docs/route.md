# jev route

Pick a handler for a request and fill that handler's arguments from closed sets, in one call.

```bash
jev route [request] (--handlers <list> | --handlers-json <ref>) [options]
```

## When to use

Turn free text into a typed call: a chat message into a bot command, a support request into a queue plus fields, a voice transcript into an action. Argument questions for every handler are asked in the same request; only the chosen handler's answers come back. The model can always decline: a separate yes/no question in the same request asks whether any handler applies (TypeSafe's advice over a "none of the above" option), and `handler` is `null` with `action: none` when it says no.

## Options

| Option | Meaning | Default |
| --- | --- | --- |
| `[request]` | Text, `@file`, or `-` | stdin |
| `-H, --handlers <list>` | Handlers without arguments: `refund:money back,cancel:stop an order,support` | |
| `--handlers-json <ref>` | Handlers with arguments, see below | |
| `-i, --instructions <text>` | Replace the default routing question | |
| `--min-confidence <p>` | Below this confidence the route is `review` | `0.6` |
| `--min-probability <p>` | Gate on the chosen handler's probability instead of confidence. Recommended; `0.7` is a reasonable start. Not combinable with `--min-confidence`. | off |
| `--check-order` | Ask the routing question a second time, in parallel, with the handlers in reverse order (argument questions are not repeated). If the answers differ, including one routing and one declining, `action` is `review`. | off |
| `--state-json` | Parse the request as JSON | |
| `--fail-on <list>` | Exit 2 on `review` or `unrouted` (no handler fits) | `none` |

## Handlers JSON

Each value is a description string, `null`, or `{"description", "args"}`. Each arg is one of:

```json
{"type": "choice", "options": ["full", "partial"]}
{"type": "choice", "options": {"full": "entire order", "partial": "some items"}, "instructions": "optional"}
{"type": "noul",   "instructions": "Does the customer need this immediately?"}
{"type": "score",  "levels": ["calm", "annoyed", "furious"]}
```

## Output

`handler` (or `null`), `probability` (of the chosen handler, or of `none`), `confidence`, `action` (`auto`, `review`, `none`), `probabilities` over handlers and `none`, `args` with a typed `value` per argument (`null` when the request does not say), `min_confidence`, `min_probability` (`null` unless the probability is the gate), and `order_check` (`null`, or with `--check-order` `{handler, probability, agreed}` from the reversed order).

How the two questions combine: below 0.5 on "does any handler apply?" the result is `none` with probability one minus that answer. Otherwise the handler's probability is the fit times its Choice probability, and its confidence is the lower of the Choice's and the fit's (`|2 × fit − 1|`). With a single handler there is nothing to choose, so only the yes/no question is asked.

Different handlers can carry different risks. To gate each one separately, read `probability` from `--json` and apply your own threshold per handler, as in [routing by probability](https://docs.typesafe.ai/patterns/probability-routing).

## Example

```bash
jev route "cancel order 4411 and refund the whole thing, today please" --handlers-json @handlers.json
```

```text
refund  p 0.90  conf 0.87  auto
[refund 0.90, cancel 0.08, support 0.01, none 0.01]
  scope = full  conf 0.93
  urgent = yes  p 0.88
```

```bash
jev route "$message" --handlers-json @handlers.json --fail-on unrouted --json | jq '{handler, args}'
```

Patterns: [function calling](https://docs.typesafe.ai/cookbooks/function_calling), [intent routing](https://docs.typesafe.ai/patterns/intent-routing).
