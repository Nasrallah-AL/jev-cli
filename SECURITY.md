# Security

## Reporting a vulnerability

Please do not open a public issue for security problems. Use GitHub's private
vulnerability reporting on this repository ("Report a vulnerability" under the
Security tab), or email the maintainer listed in `package.json`. You should get
an acknowledgement within a few days.

## Scope and notes

- jev-cli sends the text you pass it (claims, evidence, screened content,
  candidates, state) to the configured provider: TypeSafe, OpenRouter,
  Cloudflare, or (with `-P local`) a server you run yourself. Do not pass secrets or data you are not allowed to send to those
  services. `--dry-run` shows exactly what would be sent.
- API keys come from environment variables or from `jev auth login`, which
  stores them in the OS keychain (macOS Keychain, Linux Secret Service) or, when
  no keychain is available, in `~/.config/jev/credentials.json` with mode 0600.
  The config file never stores keys. `jev config` and `jev auth status` print
  keys masked.
- Third-party proxies (OpenRouter, Cloudflare) add a hop; direct TypeSafe is
  the recommended default.
- Supported versions: the latest published minor release receives fixes.

## Untrusted input and decision hijacking

jev asks a model to judge the input you give it. If that input comes from
someone else (a web page, an email, a user message, a tool result, a document),
its author can write text aimed at the model and push the judgment their way.
The answer that comes back is still well-formed, typed, and often confident,
so nothing in the output marks it as steered. This is a property of every
model-based judgment, not a bug in jev, and jev cannot remove it. What you can
do:

- **Keep untrusted text in the input, never in the question.** jev sends your
  content as the request `state` and your instructions as `questions`. Do not
  build `--instructions`, `--labels` / handler descriptions, `--purpose`, or
  `ask` questions from untrusted text. Two commands also put part of what you
  pass inside the question, so treat those inputs with the same care:
  `verify` quotes each claim (referring to claims by id alone measured less
  accurate on Jev 1.14, and resisted steering claims no better), and `extract`
  offers the regex-matched spans as the answer options. Verifying claims that
  an AI wrote from untrusted sources is exactly this case. `find` and `rerank`
  keep the query in the input and refer to it by name.
- **Do not let one judgment trigger an irreversible or security-relevant
  action.** Use jev to sort, prioritise, and flag; put a person or a
  deterministic check in front of deleting, paying, sending, granting access,
  or running commands. `jev gate` is built this way: as a Claude Code hook it
  can deny a call or ask you about it, but never approves one by itself.
- **Check in code what code can check.** Amounts, ids, dates, allow-lists, and
  permissions belong in code. `extract` already limits answers to spans a regex
  found, but untrusted text can still steer which span is chosen.
- **Scale thresholds with the cost of being wrong**, and send the uncertain
  band to review (`--min-probability`, `--fail-on review`). A high probability
  is not proof that the input was benign.
- **Screen before acting.** `jev screen` flags instructions aimed at the model
  in fetched content, before an agent reads it. Treat it as one layer: it is a
  model judgment too, and can be targeted in the same way.

If you find a way that jev itself mixes untrusted input into the questions it
sends, or reports something other than what the model answered, please report
it privately as described above.
