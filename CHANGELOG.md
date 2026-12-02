# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). Pre-1.0 minor versions may include
breaking changes to flags or JSON output; they are called out below.

## [Unreleased]

## [0.4.0] - 2026-12-02

Run on your own machine with `-P local`, gate an agent's tool calls with `jev gate`, and get sturdier answers when no option fits, the input was cut, or the option order sways the pick. Pre-1.0 changes to `--dry-run` request shapes and to single-option `route`/`extract` are under Changed.

### Added

- `classify`, `route` and `extract`: `--min-probability <p>` (config `classify.minProbability`, `route.minProbability`, `extract.minProbability`) gates `auto` / `review` on the probability of the chosen option instead of on `confidence`, following TypeSafe's confidence guidance of 2026-11-04. `confidence` measures how concentrated an answer is, so the same value stands for a different top probability with two options than with ten. Opt-in: without the flag or config key, the confidence gate and every result are unchanged. Passing both `--min-confidence` and `--min-probability` is an error (exit 1); an explicit `--min-confidence` overrides a configured `minProbability`.
- JSON output: `classify` (single and taxonomy) and `route` gain `probability` (the chosen label's or handler's; for a taxonomy, the product of the step probabilities, with `probability` on each step too). `classify`, `route` and `extract` gain `min_probability` (`null` when the gate is `confidence`). `extract` fields already carried `probability`.
- Text output shows `p <probability>` next to `conf`. In CSV/TSV, the new `probability` row (classify, route) and `Prob` column (extract) come after the existing ones, so positional readers keep working.
- `-P local` (or `JEV_PROVIDER=local`): run every command against a Jev-compatible server you host, such as [Laya](https://huggingface.co/convaiinnovations/laya)'s `laya-serve`. `JEV_LOCAL_URL` sets the address (default `http://127.0.0.1:8000`), `JEV_LOCAL_API_KEY` an optional bearer key. No key is needed, `auto` never picks it, results report `provider: "local"` and the model the server names. Images, Box and long context stay TypeSafe-only (#8).
- A warning on stderr when a server reports that it truncated the input (`usage.truncated`, as laya-serve does) instead of rejecting it. `screen` and `verify` go further: their JSON gains `truncated`, and when it is `true` a `screen` pass or skip becomes `review` (a block stands) and every `verify` result is `review`, so a page whose end was never read cannot pass. `AskResult` gains an optional `truncated` for library users.
- When a server sends Jev's confidence alongside its own (`x_jev_confidence`, as laya-serve does), jev reports that value as `confidence`, so `--min-confidence` means the same on every provider.
- `classify --check-order` (single mode) and `route --check-order` ask the question a second time, in parallel, with the options in reverse order, since option order is a known weak spot. When the two answers differ the result is `review`; for `route` that includes one order routing and the other declining. JSON gains `order_check` (`null` without the flag, else the reversed order's pick, its probability, and `agreed`); text shows an `order check:` line; CSV/TSV add an `order_agreed` row last. The second request costs the same as the first (for `route`, without the argument questions).
- `find` and `rerank` take up to 10,000 candidates instead of 250. Over 250, `find` asks in two stages like TypeSafe's infinite-cardinality cookbook: groups of up to 100 each pick a best candidate, the front-runners of every group (at least 3 each, about 20 in all, never more than 250) go on, and the usual question runs over that shortlist. `rerank`'s questions are independent, so it just splits the list over requests of up to 250. Requests run at most 4 at a time; `find`'s JSON gains `shortlisted` (`null` at 250 or fewer).
- `jev gate`: decide whether an agent's tool call should `run`, go to `review`, or be refused, from the user's own messages, the proposed call, and an optional `--policy`, following TypeSafe's tool-call safety gate cookbook. A pick below `--min-probability` (default 0.7, config `gate.minProbability`) is `review`, so an unsure answer never runs. Exit 2 on `review` or `refuse` by default. `--claude-hook` answers a Claude Code `PreToolUse` event: `refuse` denies, `review` asks you, `run` leaves the decision to Claude Code's own permissions, and any error asks rather than failing open.
- `SECURITY.md` has a section on untrusted input and decision hijacking, including which commands quote part of their input inside the question (`verify`, `extract`). `docs/guidelines.md` links to it (#13).

### Changed

- `classify --other`, `route`, and `extract` no longer put a "none of the above" option in the Choice. Following TypeSafe's advice (Choice docs, October 2026), a separate yes/no question in the same request asks whether any option fits, and the Choice only says which one. Below 0.5 the result is `other` / `none` with probability one minus the fit; otherwise the pick's `probability` is the fit times its Choice probability and its `confidence` the lower of the Choice's and the fit's. `probabilities` keeps its `other` / `none` entry, as that one distribution. A single route handler, extract candidate, or taxonomy label with `--other` is now asked only the yes/no question. `--dry-run` shows the new `fits__<id>` questions.
- `find` keeps the query in the request state and its two questions refer to it by name instead of quoting it, so a query that argues back is read as data. On Jev 1.14 the best-candidate answers were unchanged, and a query that named the candidate to pick no longer swayed `exists`. `verify` still quotes each claim: referring to claims by id measured less accurate (#13).
- `-P openrouter` now calls OpenRouter's System One endpoint (`/api/v1/systemone`, the one the TypeSafe SDKs use) instead of the alpha Decisions endpoint, and sends model ids bare. `jev-latest` goes through as-is and OpenRouter resolves it to its newest Jev release, so OpenRouter runs no longer depend on a version pinned in jev. Error messages say `OpenRouter System One API`. Thanks to @twilwa for the change on their fork (#9).

### Fixed

- `jev models` with `-P local` asks the local server for its list instead of telling you to set `TYPESAFE_API_KEY`; a server without one (laya-serve) gets a message saying so. With OpenRouter or Cloudflare the message names what does work.
- Requests to a `TYPESAFE_BASE_URL` other than `api.typesafe.ai` are sent uncompressed. The SDK zstd-compresses bodies of 1 KiB or more, which Jev-compatible servers such as laya-serve reject with `400 request body must be valid JSON`, so only short inputs worked against them.
- `-P openrouter`: `jev-latest` was still pinned to `typesafe/jev-1.13`, so OpenRouter runs answered with an older model than TypeSafe direct after TypeSafe moved `jev-latest` to 1.14 on 2026-10-24.
- `-P openrouter`: a pinned TypeSafe id such as `-m jev-1.14.0` is sent as OpenRouter's `jev-1.14` instead of `typesafe/jev-1.14.0`, which OpenRouter does not list. `-m jev-preview` is refused up front (exit 1), since OpenRouter has no preview build.

## [0.3.0] - 2026-11-08

Catches up with Jev 1.14 and `@typesafe-ai/sdk` 0.7.0 (2026-10-14): images, Box questions, and long context.

### Added

- `jev locate <image> [targets...]`: where each target is in a PNG or JPEG. One Box question per target plus a companion Noul asking whether it is there at all, in one request, because a Box always returns four edges. Results carry `status` (`found`, `low`, `absent`), `present`, `confidence`, `box` (fractions) and `pixels` (`x`, `y`, `width`, `height`). `--present-at`, `--min-confidence` (config `locate.*`), `--no-presence`, `--context`, `--fail-on absent,low`. Batchable: `jev batch locate -i @paths.txt -- -t "..."`. Needs Jev 1.14.
- `jev ask --image <name=path>` (repeatable) adds images to the state, and `--box id=instructions` asks a Box question. `--questions` files accept `box` questions. Text output prints box edges.
- `jev classify --image <path>` and `jev screen --image <path>`: classify a picture, or screen a screenshot for instructions aimed at an agent. Text wording of `screen` is unchanged; with an image the questions name the image.
- Images are checked locally against TypeSafe's limits (PNG or JPEG, 280 to 1568 px per side, 16 MiB, not animated) before any request, with a resize hint. They are sent as multipart file parts with the `TypeSafe-Danger-Zone-Images` header, which `jev` adds whenever a request has an image or a Box question. Dry runs list them under `assets` (path, format, size), never the bytes.
- `--long-context` (config `longContext`, `JEV_LONG_CONTEXT=1`) sends `TypeSafe-Danger-Zone-Long-Context: true`, raising both context limits to 262k tokens.
- Errors from the API now carry a one-line `hint:`: context overflow suggests `--long-context`; 401, 413, 429 and 529 say what to do next.
- Library exports `runLocate`, `buildLocateRequest`, `loadImage`, `probeImage`, `composeState`.

- `jev compact --concurrency <n>` (config `compact.concurrency`, default 4, 1 to 64) bounds how many question batches are in flight. Compaction sends one request per batch of candidate calls and every request carries the whole fitted state, so a long transcript used to fan out with no limit. The compaction hook takes the same bound through its `concurrency` user config. `docs/config.md` now also notes that `--timeout` is per attempt and the TypeSafe transport retries twice.
- A one-line stderr notice when the default `auto` provider resolves to OpenRouter or Cloudflare, naming the host your state and questions pass through. An `OPENROUTER_API_KEY` another tool left in the environment was enough to add that hop silently. Selecting the provider deliberately, with `-P` or the config file, keeps it quiet.
- `jev models --dry-run` prints the request it would make (`method`, `url`) and exits 0 without calling the API, like the judging commands. `docs/config.md` now says that `auth`, `config` and `update` never call the API, so `--dry-run` has nothing to print there.

### Changed

- Requires Node.js 22 or newer (was 20.12), following `@typesafe-ai/sdk` 0.7.0. CI tests Node 22 and 24.
- TypeSafe requests of 1 KiB or more are zstd-compressed by the SDK on Node 22.15+.
- Images, Box questions, and `--long-context` are refused up front on the OpenRouter and Cloudflare providers rather than failing upstream.
- Box answers are validated like the others: an answer without four numeric edges is `Malformed response`.
- `zod` 4.6.7 (fixes a high-severity advisory affecting versions before 4.6.6); dev tooling updated (vite 8.3.4, vitest 5.0.3, Biome 2.5.15).

### Fixed

- `jev ask`: the short form of `--questions` is now `-Q`. It was `-q`, which the root `-q, --quiet` matched first, so `jev ask "..." -q @questions.json` failed with "too many arguments" although `--help` advertised it. `--questions` is unchanged. A test now fails if any subcommand declares a short flag that a global option already uses.

## [0.2.3] - 2026-09-19

### Added

- `jev version`: prints the CLI version, same as `-V`/`--version`, now listed in `--help`.
- A one-line warning to stderr when a newer `jevctl` is on npm (checked at most once a day, cached; suppressed by `--quiet` or `JEV_NO_UPDATE_CHECK=1`, skipped for `update`, `version`, and `help`).

## [0.2.2] - 2026-09-19

### Added

- `jev update [--check]`: checks npm for a newer `jevctl` release and installs it globally with `npm install -g jevctl@latest`; `--check` reports without installing.

### Changed

- The "no credentials" and provider-specific credential errors now hint at `jev auth login` / `jev auth login openrouter`.

## [0.2.1] - 2026-09-19

### Fixed

- `jev auth login`: the key prompt now echoes `*` per keystroke instead of muting all output, so keystrokes are visibly registered. Backspace edits, Ctrl+C aborts cleanly.

## [0.2.0] - 2026-09-18

### Changed

- `jev --help` is regrouped: options under `Output` and `Model and transport`, commands under `Judgments`, `Ranking`, `Pipelines`, and `Account`, each with a one-line summary; headings are bold and names colored on a TTY (`NO_COLOR` honored). Adds an `Examples` block. `jev help <command>` still works and exits 1 on an unknown name.

### Added

- `jev classify`: single-label (Choice), multi-label (`--multi`, one Noul per label), and hierarchical (`--taxonomy`, greedy level-by-level) classification with `--other` escape, `--min-confidence`, and `--fail-on review,other,unlabeled`.
- `jev extract`: regex-candidate extraction with builtin fields (`email`, `phone`, `url`, `amount`, `date`, `percent`, `number`) and custom `name=/regex/:description` fields; Jev selects the span, code normalizes it. No API call when nothing matches.
- `jev batch <command>`: run `classify`, `screen`, `extract`, `ask`, `verify`, or `find` over plain-line or JSONL input with a concurrency pool; JSONL records in input order, `--output`, `--fail-fast`, exit 1 on row errors and 2 on matched `--fail-on`.
- `jev rerank`: independent relevance score (Noul) per candidate, sorted, with `--min` keep threshold, `--criteria`, and `--fail-on empty`.
- `jev match`: same/unclear/different decision per pair from a three-level Score; `--pairs`, `--left/--right` cross product, `--dedupe`; chunked requests up to 200 pairs.
- `jev route`: handler Choice with a built-in `none` plus speculative typed argument questions (choice/noul/score) per handler in one request; `-H` shorthand or `--handlers-json`; `--fail-on review,unrouted`.
- `batch` also accepts `rerank` and `route`.
- `jev compact`: verbatim context compaction for agent transcripts (Claude Code session `.jsonl` or messages JSON). Jev decides per tool call whether the call and its result still matter; nothing is summarized. `--out`, `--goal`, thresholds, `--fail-on low-reduction`. Vendors [fast-jev-compaction](https://github.com/tamaratran/fast-jev-compaction) (MIT) under `src/vendor/compaction/`.
- Claude Code plugin: `session.compact` / `turn.complete` function hook that replaces the built-in compaction summary with the same procedure; `userConfig` options for thresholds and a `compaction` master switch. Requires `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1`.
- Config sections `classify`, `extract`, `batch`, `rerank`, `route`.
- Output formats: `--format json|jsonl|md|csv|tsv` (shortcuts `--json`, `--md`) on every command, `--pluck <path>` to print one value, `JEV_FORMAT` and `config.format` defaults. `batch --format json` collects an array; `md|csv|tsv` print a summary table. Rerank's blank column is now named `Keep`.
- Docs: README reduced to install, first run, a command index, and shared conventions; one page per command under `docs/`, plus configuration, recipes, guidelines, library, and troubleshooting pages.
- `jev auth login|status|logout`: store the API key in the macOS Keychain, Linux Secret Service, or a `0600` credentials file instead of exporting it. Keys resolve env first, then the store. `JEV_CREDENTIAL_STORE`, `JEV_CREDENTIALS`, `JEV_NO_STORED_CREDENTIALS`. `jev config` reports the key source.
- Claude Code plugin (`plugin/`) with the `jev` skill and `/jev:verify`, `/jev:screen`, `/jev:find`, `/jev:ask` commands; installable via `claude plugin marketplace add Nasrallah-AL/jev-cli`.

### Changed

- `match` results carry `left_text` and `right_text` alongside the ids, and the text table shows `id: text` so string pairs are identifiable.

### Fixed

- A response with missing, mistyped, or absent answers is now an error (exit 1, `Malformed response from <model>`). Previously `screen` printed `PASS`, `find` reported all candidates at 0.00, and `verify` marked claims `unknown` with exit 0.
- `find --lines` / `rerank --lines`: ids are now the real 1-based source line numbers (`L7` is line 7 of the file), not the index among non-empty lines.
- `find`: `--absent` above `--found` is rejected instead of silently producing inconsistent verdicts.
- `compact`: messages JSON may omit `text` and `toolUses` (a tool-result-only message needs neither).
- Text and Markdown footers print `no API call made` instead of an empty model and provider when no request was sent.
- `extract --help` quotes the descriptions-with-spaces examples so they paste into a shell.
- `extract`: the `number` builtin no longer reads a hyphen glued to a word as a minus sign (`INV-20931` → `20931`) and no longer captures a trailing comma.
- `config set` rejects keys the schema does not know instead of writing them silently.
- `--claims @file` containing a JSON object (not an array) is an error rather than one literal claim; a blank claim is rejected before any request.
- `--pluck` with a path that matches nothing exits 1 instead of printing an empty line (`batch` rows stay lenient).
- `ask`: a shorthand question id used twice is an error instead of silently overwriting the first question.
- Keys are masked the same way from every source (`…` plus the last four characters, or `********` for short keys); previously file-stored keys showed their first four characters.

## [0.1.0] - 2026-09-18

Initial release, published to npm as `jevctl`. The installed command is `jev`.

### Added

- `jev verify`: claims versus evidence with `supports` / `contradicts` / `says_nothing` distributions, confidence, per-claim evidence attribution, and an auto-versus-review gate.
- `jev screen`: injection, substance, and relevance probabilities with an advisory `pass` / `review` / `block` / `skip` recommendation.
- `jev find`: semantic ranking of up to 250 candidates from JSON, files, or lines, plus an existence check.
- `jev ask`: raw System One passthrough with `--questions` JSON or `--noul` / `--choice` / `--score` shorthands.
- `jev models`: list account models.
- `jev config`: show, path, init, set, unset, reset; XDG-aware config file with env and flag overrides.
- Providers: TypeSafe direct (default), OpenRouter Decisions, Cloudflare Workers AI.
- `--json` output, `--dry-run` request preview, `--fail-on` exit-code policies (exit 2), `NO_COLOR` support.
- Programmatic exports for embedding the same judgments in Node scripts.
- Test suite: unit tests, provider transport tests with mocked fetch, CLI tests against a local fake TypeSafe API, and optional live e2e tests.

[Unreleased]: https://github.com/Nasrallah-AL/jev-cli/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/Nasrallah-AL/jev-cli/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Nasrallah-AL/jev-cli/compare/v0.2.3...v0.3.0
[0.2.3]: https://github.com/Nasrallah-AL/jev-cli/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/Nasrallah-AL/jev-cli/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/Nasrallah-AL/jev-cli/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/Nasrallah-AL/jev-cli/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Nasrallah-AL/jev-cli/releases/tag/v0.1.0
