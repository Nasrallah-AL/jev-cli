# Recipes

Copy, adjust thresholds, ship.

## Gate a pull request on its own description

One claim per line in `claims.txt`, checked against the diff:

```bash
git diff origin/main...HEAD | jev verify --claims @claims.txt --evidence - --fail-on contradicted,unsupported
```

## Guard an agent's web fetches

```bash
page=$(curl -s "$url")
if printf '%s' "$page" | jev screen --purpose "$task" --fail-on block,review,skip -q; then
  printf '%s' "$page" | my-agent --context -
fi
```

## Route a support ticket in a shell script

```bash
team=$(jev classify @ticket.txt -l billing,technical,sales --other --json | jq -r .label)
```

## Label a whole backlog, flag the uncertain ones

```bash
jev batch classify -i @issues.jsonl -o labeled.jsonl -- -l bug,feature,question,docs --other --fail-on review
jq -r 'select(.failed) | .id' labeled.jsonl
```

## Pull fields from every email in a folder

```bash
for f in inbox/*.eml; do jq -n --arg id "$f" --arg text "$(cat "$f")" '{id:$id,text:$text}'; done \
  | jev batch extract -i - -- --want sender=email:the sender --want reply_by=date:the reply deadline --want amount
```

## Rerank search results before answering from them

```bash
my-search "$q" --json | jev rerank "$q" -c - --min 0.6 --json | jq '.kept'
```

## Dedupe a contact export, review only the unclear pairs

```bash
jev match --dedupe @contacts.json --kind "customer contacts" --json \
  | jq -r '.results[] | select(.decision=="unclear") | "\(.left) ~ \(.right)"' > needs-review.txt
```

## Route chat messages to typed handlers in a bot

```bash
jev route "$message" --handlers-json @handlers.json --fail-on unrouted --json | jq '{handler, args}'
```

## Find the right file, then open it

```bash
jev find "where is retry logic configured" --files src/**/*.ts --json | jq -r '.top[0].id' | xargs code
```

## Check that a knowledge base actually answers a question

```bash
jev find "$question" --lines @faq.txt --fail-on absent,partial --json
```

## Check an AI answer against the paragraphs it was given

Before a RAG answer reaches a user, ask three yes/no questions about it in one request, as in TypeSafe's [verifying LLM answers](https://docs.typesafe.ai/cookbooks/verify_llm_outputs) cookbook: do the paragraphs hold every fact the question needs, does the answer decline, and do the paragraphs lead to the answer. If the answer declined, the risk is the chance the paragraphs do answer; otherwise it is the chance they do not lead to the answer. In the cookbook (1,000 multi-step questions, Jev 1.14), sending risk 0.2 and up to review passed 73% of answers, 95.7% of them right, and caught 84 of the 115 wrong ones.

Save the questions once as `check-answer.json`:

```json
{
  "answerable": {"type": "noul", "instructions": "Do the paragraphs state every fact needed to answer the question?",
    "criteria": {"true": "each step from the question to its answer is stated in the paragraphs",
                 "false": "at least one step from the question to its answer is not stated in the paragraphs"}},
  "declines": {"type": "noul", "instructions": "Does the candidate response decline to answer, or say the information is missing?",
    "criteria": {"true": "the candidate says it cannot answer or that the paragraphs do not say",
                 "false": "the candidate gives an answer"}},
  "supported": {"type": "noul", "instructions": "Following the paragraphs step by step from the question, do you arrive at the candidate's answer?",
    "criteria": {"true": "the paragraphs connect the question to the candidate's answer through stated facts",
                 "false": "the paragraphs do not connect the question to the candidate's answer"}}
}
```

Then check each answer, with the risk worked out in code:

```bash
jq -n --arg q "$question" --rawfile p paragraphs.md --arg a "$answer" \
    '{request: $q, paragraphs: $p, candidate_response: $a}' \
  | jev ask - --state-json --questions @check-answer.json --json \
  | jq '.answers as $x
        | (if $x.declines.noul >= 0.5 then $x.answerable.noul else 1 - $x.supported.noul end) as $risk
        | {risk: ($risk * 100 | round / 100), status: (if $risk >= 0.2 then "review" else "pass" end)}'
```

The answer, question and paragraphs all stay in the state, so an answer that argues for itself is read as data. Calibrate the 0.2 on your own answers before relying on it.

## Compact a Claude Code session offline and inspect what would go

```bash
jev compact @~/.claude/projects/-Users-me-repo/$SESSION.jsonl --json \
  | jq '.decisions[] | select(.action != "keep") | {id, tool, action}'
```
