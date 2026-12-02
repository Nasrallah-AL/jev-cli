# jev classify

Assign labels from a set you define: one label, several labels, or a path through a hierarchy.

```bash
jev classify [text] (--labels <list> | --labels-json <ref> | --taxonomy <ref>) [--multi] [--other] [options]
```

## When to use

Label issues, route tickets, tag content, sort documents into a catalog. Prefer it over `ask --choice` when the task is "pick a bucket": it adds an `other` escape, confidence gating, multi-label, and hierarchies.

## Modes

| Mode | Flag | Returns |
| --- | --- | --- |
| Single (default) | `--labels a,b:description,c` | One `label`, its `probability`, `confidence`, full `probabilities`, `action` (`auto` or `review`) |
| Multi | `--multi` | One probability per label; `applied` lists those at or above `--threshold` |
| Taxonomy | `--taxonomy @tree.json` | A `path` decided one level per request, with per-level probability and confidence. The path's `probability` is the product of the steps' |

## Options

| Option | Meaning | Default |
| --- | --- | --- |
| `[text]` | Text, `@file`, or `-` | stdin |
| `-l, --labels <list>` | Comma-separated labels, optionally `label:description`. Escape a literal comma as `\,`. | |
| `--labels-json <ref>` | `["a","b"]`, `[{"label","description"}]`, or `{"label": "description"}` | |
| `-t, --taxonomy <ref>` | Nested JSON, e.g. `{"hardware": {"laptop": null, "phone": null}, "software": ["os", "app"]}` | |
| `--multi` | One yes/no probability per label instead of picking one | off |
| `--other` | Let the result be `other` when no label fits (single and taxonomy). Asked as a separate yes/no question next to the Choice, as TypeSafe recommends, not as an extra option. | off |
| `--check-order` | Single mode: ask a second time, in parallel, with the labels in reverse order. If the two answers differ, `action` is `review` and `order_check` says what the reversed order chose. Doubles the cost. | off |
| `-i, --instructions <text>` | Replace the default question | |
| `--min-confidence <p>` | Below this confidence the result is `review` | `0.6` |
| `--min-probability <p>` | Gate on the label's (or path's) probability instead of confidence. Recommended; `0.7` is a reasonable start. Not combinable with `--min-confidence`. | off |
| `--threshold <p>` | Multi: probability at or above which a label applies | `0.5` |
| `--state-json` | Treat the input as JSON | |
| `--image <path>` | Classify a PNG or JPEG. Sent in the state as `image`; text, if given, goes with it as `text`. Not batchable. TypeSafe direct only. | |
| `--fail-on <list>` | Exit 2 on `review`, `other`, or `unlabeled` (multi: nothing applied) | `none` |

## Example

```bash
jev classify "Login fails after the latest update" \
  -l "bug:defect in an existing feature,feature:new capability,question" --other
```

```text
bug  p 0.93  conf 0.91  auto
[bug 0.93, question 0.04, feature 0.02, other 0.01]
```

The JSON adds `min_confidence` and `min_probability`; `min_probability` is `null` unless the probability is the gate. Single mode also has `order_check`: `null`, or with `--check-order` `{label, probability, agreed}` from the reversed order.

With `--other`, one request carries two questions: the Choice over your labels, and a yes/no question asking whether any of them fits. Below 0.5 the result is `other`, with probability one minus the fit. Otherwise the label's probability is the fit times its Choice probability, so `probabilities` stays one distribution that includes `other`. Its confidence is the lower of the Choice's and the fit's (`|2 × fit − 1|`), so an unsure fit also sends the result to `review`.

## Tips

- Put your domain rules in the label descriptions, not in the label names.
- Always add `--other` unless every input is known to fit a label.
- Gate with `--min-probability` when `action` drives something. `confidence` measures how concentrated the answer is, so the same value means 0.75 on top with two labels but 0.55 with ten. The probability reads as risk: `0.7` means wrong about three times in ten.
- With `--taxonomy`, every level must be right, so the path probability compounds: three levels at 0.9 give 0.73.
- A taxonomy costs one request per level. Leaf lists (`["os", "app"]`) are shorthand for `{"os": null, "app": null}`.

Patterns: [classification using confidence](https://docs.typesafe.ai/cookbooks/classification_using_confidence), [hierarchical classification](https://docs.typesafe.ai/cookbooks/hierarchical_classification).
