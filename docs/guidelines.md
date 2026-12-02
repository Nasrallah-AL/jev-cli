# Guidelines for good results

**Write claims as single, checkable statements.** "The API returns JSON and supports pagination" is two claims. Split them so each gets its own verdict.

**Give the model everything it needs, and only that.** Evidence should contain the passages the claims depend on. Very long, unrelated evidence dilutes accuracy and costs more. For quote-level checks, locate the passage in code first.

**Put domain rules in descriptions.** For `classify`, `route`, and `ask --choice`, the option descriptions are where your rules go, not the label names. Always allow for "nothing fits" (`classify --other`; `route` and `extract` always do) unless every input is known to fit. jev asks it as a separate yes/no question rather than a "none of the above" option, which TypeSafe found works poorly in a Choice; do the same in `ask` and in your own questions.

**Treat thresholds as starting points.** Run `jev` over a sample of your own data with `--json`, look at the distributions, and set thresholds that match the cost of a wrong answer, without fitting them closely to a handful of cases. Then pin a model version with `-m jev-1.14.0` (what `jev-latest` points at today) so an alias update does not silently shift results.

TypeSafe's starting point for yes/no (Noul) answers is 0.7 for yes and 0.3 for no, with the band between them going to a person; for Choice answers it is the probability of the option acted on. jev's defaults predate that advice and are kept so results do not shift between releases. Where they differ, this is why:

| Default | What it gates | Against 0.7 / 0.3 |
| --- | --- | --- |
| `screen` block `0.75`, review `0.25` | Injection probability | Already a band, with the review edge lower on purpose: a missed injection costs more than a look. |
| `find` found `0.7`, absent `0.35` | Whether any candidate answers | Same yes edge; `partial` is the band. |
| `verify` auto-accept `0.8`; `classify` / `route` / `extract` min confidence `0.6` | Choice `confidence` | Not a probability. Prefer `--min-probability 0.7` (see below). |
| `classify --multi` threshold `0.5` | Each label's yes | No band. When code acts on `applied`, pass `--threshold 0.7` and send labels between 0.3 and 0.7 to review from `labels[].probability`. |
| `rerank` min `0.5`, `locate` present at `0.5` | Keeping a candidate, a target being there | The ranking or the box is the output; the cut only trims it. Raise to `0.7` when a kept item triggers an action. |
| `compact` keep `0.5` | Keeping a tool result | Errs toward keeping: dropping a needed result costs more than a longer transcript. |
| `route` noul arguments: `yes` at `0.5` | An argument's value | The probability comes with it in `args.<name>.probability`; apply 0.7 / 0.3 there when it matters. |
| "Does any option fit?" (`classify --other`, `route`, `extract`) | `other` / `none` below `0.5` | The pick's probability is the fit times its Choice probability, so a fit below 0.7 fails `--min-probability 0.7`, and its confidence gate (2 × fit − 1 against `0.6`) needs a fit of at least 0.8. |

**Read confidence correctly.** For `choice` and `score` answers, confidence measures how concentrated the distribution is, which is not the probability that the chosen answer is right. The same confidence of `0.5` means `0.75` on top with two options and `0.55` with ten. Low confidence means the options were close, not that the model is wrong; look at `probabilities` before deciding. `noul` answers carry no separate confidence; a value near `0.5` means "as likely yes as no".

**Gate Choice results on probability.** When `classify`, `route` or `extract` decide `auto` versus `review`, pass `--min-probability` (or set `minProbability` in the config): the gate is then the probability of the option acted on, which reads directly as risk. `0.7` is a reasonable start. The default `--min-confidence` gate stays for compatibility. `confidence` is still the right check for whether a Score answer is settled at all, following [TypeSafe's confidence guide](https://docs.typesafe.ai/confidence#when-to-act-on-confidence).

**Keep policy in your code.** `jev` reports judgments. Whether to block, retry, escalate, or ignore is your decision, expressed through `--fail-on` or by reading the JSON.

**Treat the input as able to argue back.** Whatever you pass as text, evidence, or candidates can contain wording aimed at the model, and a steered answer is still a well-formed, confident answer. Never put untrusted text into `--instructions`, label or handler descriptions, or `--purpose`; keep it in the input. `verify` claims and `extract` matches are quoted inside the question, so the same care applies to them. Do not let a single judgment trigger an irreversible or security-relevant action. See [Untrusted input](../SECURITY.md#untrusted-input-and-decision-hijacking) for the full list.

**Mind what you send.** Everything you pass goes to the configured provider. Do not include secrets or data you are not permitted to share. `--dry-run` shows the exact payload.

**Batch.** Several questions in one `ask` call, or many rows through `batch`, cost less and finish sooner than separate calls. Only input tokens are billed; the usage footer shows them.

**Prefer direct TypeSafe.** Proxies add latency and lag behind on model versions.
