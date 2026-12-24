# librarian — project memory

Operational notes for the Thingy Lambda stack. Human-facing overview lives in [`README.md`](README.md). The full runtime guide (env vars, IAM cleanup plan, retrieval architecture in depth, Tinylytics events, deployment checklist) is at [`../../reference/librarian.md`](../../reference/librarian.md). This file is the "what to keep in mind when editing here" memory.

## Native HTTP migration

The native release model is documented in [`infra/NATIVE-WEB.md`](infra/NATIVE-WEB.md).
Two Node HTTP servers (`lambda/web/`) serve the existing auth/archive routes;
`NativeWebEnabled` creates their private candidates, live endpoints and protected
rollback revisions. The evaluator stays event-driven.
HTTP is native-only. API Gateway, the legacy auth/stream Event Functions and the raw Function URL were retired on 2026-10-13. Rollback uses protected native revisions.
Preserve native pin parameters on every deploy; `pipeline/deploy/native_release.py`
and the sole endpoint-policy writer implement preparation and promotion.

## Architecture: native HTTP and Event workers, one CloudFormation stack

The Lambda code is **Node.js** (Node 24 runtime, arm64). Everything else in this monorepo is Python — that's intentional: the Lambda needs the AWS SDK v3 + response-streaming primitives, both of which are smoother in Node.

The native auth/archive servers call the same route functions as the legacy
handlers described below. Auth allows eight requests per environment and two
environments; archive allows four requests per environment and five environments
(measured 2026-11-04, numbers in `infra/NATIVE-WEB.md`).
Both have the fixed Web Function memory allocation; their timeouts are 35s and
300s. The evaluator stays an Event Function.

HTTP servers and evaluator in `infra/cloudformation.yaml`:

- **`NativeAuthFunction`** (`lambda/web/auth.mts` → `lambda/auth/handler.mts`) — private native HTTP server. Handles Buttondown subscriber lookup, Fastmail/JMAP magic-link login, HMAC session mint/redeem, user conversation list/get/create/rename/share/unshare/delete, the public GET /share/{token} snapshot, profile updates, the pointer page at `/`, and the "moved" answers at the retired MCP's addresses (`auth/mcp-moved.mts`). Eight requests per environment, two environments, timeout 35s.
- **`NativeArchiveFunction`** (`lambda/web/archive.mts` → `lambda/chat/runtime.mts`) — private native HTTP server with SSE streaming. Handles `/chat` (SSE-streamed agent loop with server-side history; without a valid session it falls through to the guest lane - `handleGuestChat`: no persistence/memory/profile, client-supplied sanitized history, WEB_TOOLS only, IP-keyed rate limit + strict per-visitor and global daily quotas), `/welcome`, `/feedback`, `/retrieve` (hybrid JSON-only retrieval for wt-builder), `/tools/v1` (the thingelstad.com MCP's IAM-signed tool contract; see "tools/v1" below), and `/tools` (the WebMCP page-tool door: house-style list/call actions over WEB_TOOLS - the launch set minus fetch_page - session-authenticated via resolveSessionToken, per-user daily web_tools quota, reached by the web app same-origin as /api/tools; deliberately not routed on librarian.thingelstad.com). The Librarian's own `/mcp` retired on 2026-12-06 (see "The retired MCP" below). One request per environment, five environments, timeout 300s.
- **`LibrarianEvalFunction`** (`lambda/eval/handler.mts`) — DynamoDB Stream consumer. Reviews server-side conversations out of band and writes summary/quality/flags back to canonical conversation rows. Memory 1024 MB, timeout 180s, ReservedConcurrentExecutions = 1.

All functions share the same IAM role (`LibrarianFunctionRole`) and `shared/`
helpers. Both Event and native packages include the `prompts/` directory.

### The `/chat` agent loop

`lambda/chat/runtime.mts` is the main request loop. On each turn:

1. Resolve the session credential (`resolveSessionToken`: explicit Bearer wins, else the `__Host-thingy_session` HttpOnly cookie when the request carries the `X-Thingy-Origin` marker and contract header) and verify it (`verifyToken`, `SESSION_SECRET`).
2. Rate-limit per subscriber hash (DynamoDB, hourly).
3. Resolve requested conversation mode from token entitlements and existing conversation metadata.
4. Load the relevant server-side conversation turns and the basic user profile (preferred name, turn count).
5. Load scoped corpus artifacts from S3 (cached on warm starts).
6. Run prompt preflight for privacy/scope handling.
7. Run the Claude agent loop (Anthropic Messages API, streamed) with tool use against the 25-tool `ARCHIVE_TOOLS` registry (`shared/archive-tools.mts`), through `THINGY_ARCHIVE_TOOLS`, the same tools without the saved links of Linking Things (see "Thingy without the saved links" below); 21 tools carry published specs (`prompts/tool-specs.json`) and display titles (`prompts/tool-titles.json`); the launch set is served over `tools/v1` to the thingelstad.com MCP and - minus the outbound-network `fetch_page` - over `/tools` for the WebMCP page module. The tool door (`shared/tool-door.mts`) holds what both share: argument validation before quota (`validateToolArguments`) and the result renderer (`renderToolCallResult`: `isError` + `code` on errors, compact JSON cut structurally to `MCP_RESULT_MAX_CHARS` = 48,000; limits live in `TOOL_LIMITS`, which `tests/mcp-conventions.test.mjs` holds to the specs). `/tools` calls go through one audited invoker (`archiveToolInvoker`), with audit rows stamped `surface: 'web'` and `server_version` and no client; tools/v1 writes no audit rows (the MCP keeps its own). Until 2026-12-06 the Librarian's own `/mcp` used the same invoker, with `surface: 'mcp'` rows carrying the OAuth client. The chat loop holds its own calls to the same door rules: `validateToolArguments` refuses an undeclared or out-of-schema argument as a `bad_request` naming `accepted_arguments`, and every `{error}` result reaches the model through `toolErrorRecord` with a `code` and one `next` step (results stay uncapped there; model context is cheap). Four tools are registry-internal with no published spec: `get_issue`, `get_section`, `domain_history`, `list_issues`. All lexical filtering goes through the canonical matcher (`shared/matcher.mts`, spec in [`MATCHER.md`](MATCHER.md)).
8. Stream answer deltas, archive-work status, final citations, and the done event's receipt ({duration_ms, total_tokens, tool_steps}, contract 4.8) via SSE; record the turn to DynamoDB; bump the per-user profile counters. A `share_token` in the body (contract 4.7) seeds the context with a shared conversation's active chain - the guest lane and a signed-in first turn both use it, and the reader context marks the seeded turns as another reader's.

The retrieval pipeline lives in `lambda/shared/retrieval.mts`:

- **`embedQuery`** — Bedrock Cohere embed (us-east-1), with the model and vector length the corpus records (`embedding_model`, `embedding_dimensions`; `BEDROCK_EMBEDDING_MODEL` only when a corpus names none). One query vector per signature, so corpora on different models each get their own (`embeddingSignature`); a vector of the wrong length fails that corpus's semantic leg, logged as `semantic_retrieval_failed` with the corpus and model, and the other corpora keep theirs. Before 2026-11-01 one query vector served every corpus, so a corpus on another model scored 0 or scored wrong, silently.
- **`semanticScore`** — cosine similarity against pre-embedded corpus chunks; year/section filters run inside the scan (before the top-K slice), not as a post-filter.
- **The keyword leg** (`retrieveKeyword`, since 2.12.0, 2026-11-02) — bm25 over the keyword index (`shared/keyword-index.mts`): one SQLite full-text (FTS5) file over the rows every corpus's keyword scan reads (the Weekly Thing's and the blog's own rows, the podcast, the reference base, the saved links), `porter unicode61`, one table so bm25 shares one set of word counts across corpora. `ftsQuery` turns a reader's words into the query: stopwords dropped, each word quoted (never FTS5 syntax), OR'd; a quoted span, or with none the whole query of two or more words, is a phrase, and rows holding it rank first. Each pool asks `MATCH ? AND kind = ?` and maps the ids back to the rows the container loaded, then applies the scan's filters and limit. The deploy builds the file from the corpora it ships (`scripts/build-keyword-index.mjs`, checked by `scripts/keyword-index-coverage.mjs`) and uploads it to `artifacts/keyword_index.db`; a container downloads it to `/tmp` once and opens it read-only. Not a fallback: it always runs (free, and carries proper nouns dense retrieval misses).
- **`retrieveLexical`** — the TF-IDF scan the keyword leg replaced, kept for this release as the fallback: a container with no `KEYWORD_INDEX_KEY` logs `keyword_index_disabled` (info) and scans; one whose index will not download or open, or was built from other corpora than it loaded (each corpus's row count and `generated_at` against the index's meta), logs `keyword_index_unavailable` (error, with the reason) and scans, for the rest of its life. `/health?probe=keyword` asks the served engine "the mini minnebar" (`keywordIndexProbe`), and the native release refuses a candidate whose answer is not `engine: fts5`. Remove the scan after a week of serving.
- **`fuseCandidates`** — reciprocal-rank fusion (RRF, k=60) of the semantic and lexical lists; rank-based because cosine and bm25 scores aren't on a comparable scale. `FusionOptions` (`semanticWeight`, `lexicalWeight`, `poolSize`) let the meaning eval measure other mixes; a weight of 0 leaves that list out.
- **`rerankSources`** — Bedrock Cohere `rerank-v3-5:0` (us-west-2 — only region with rerank) over the fused pool, capped at max(limit×5, 100) candidates.
- **`retrieve`** — orchestrator: both engines scan every query, RRF merges, one rerank orders the fused pool; degrades to lexical-only if the embedding call fails.

### The `/retrieve` endpoint

Added in May 2026. Same `retrieve()` function `/chat` uses, exposed as a JSON-only POST with service-retrieval auth (no per-user session token). Returns `{passages, embedding_model, rerank_model, request_id}`. Called by `wt-builder` (`src/server/integrations/librarian.ts`: Echoes, the link wand, the archive-leg verify). `at-builder` (hooks, prospecting) was a caller until it retired on 2026-10-11, and workshop_bot, the original client, retired with Studio on 2026-08-28. Since contract 4.11 each passage carries `id`, `label` (WT351 / AT3 / post title), an absolute `url` and a public `source_kind` (`shared/source-identity.mts`); requests take `filters.sourceKinds` / `excludeSourceKinds` / `excludeIssues` / `before` / `issueNumber` and a `caller` name that `retrieve_completed` logs with the scope and filter keys. Contract 4.12 adds `filters.sectionFamily`, `contentKind`, `voice` (`jamie` / `quoted` / `link`: each passage is cut to that voice's `spans` before the rerank, and one with under 40 characters of it is dropped) and `calendar` `{date, window_days}` (sources within `window_days`, capped at 7, of that month-day in an earlier year); an unknown voice or malformed calendar is a 400 (`retrievalFilterError`). `section` also matches the family exactly. Passages carry `section_family`, `content_kind`, and `voice` when filtered. Every filter holds on a corpus built without these fields (no family matches nothing; no spans is all Jamie), because CI runs eval-tools on the new Lambda against the previous corpora. Contract 4.18 (2026-10-23) adds the reference base (`reference_corpus.json`: the site pages, the FAQ, Things I've built and the reference documents): every retrieval searches it whatever the scope or `sourceKinds` / `excludeSourceKinds` say, it is in no `source_kind` enum, a request naming an unknown source kind (`reference` included) is a 400, and a document passage (`source_kind` `document`, id `doc-<name>`) carries `document_source` and `document_date`, its provenance as citation metadata, never a publish date. `excludeSourceKinds` still accepts `site_page`, `faq` and `thing` as a no-op so WT Builder's Echoes request stays valid. Contract 4.19 (2026-10-23) adds the links corpus (`links_corpus.json`: every public link Jamie has saved on Linking Things, links.thingelstad.xyz, one passage each, id `link-<id>` where the id is Linking Things' own, the first 12 hex characters of the md5 of the URL as saved, never recomputed). `link` is a `sourceKinds` value but in no scope, so a retrieval reads saved links only when `sourceKinds` names `link`, and then alongside whatever else it names; `excludeSourceKinds` accepts `link` too. A link passage's `label` is its title and its `url` is its page on Linking Things; it carries `link_id`, `link_url` (the saved page), `host`, `link_type` (page, video, paper and so on), `tags`, `note_voice` (`jamie`, `excerpt`, `mixed`, `agent` for a summary an agent wrote for Jamie's reading queue, read from Linking Things' `_agent` tag as its `voiceOf` does, or null for no note) and `shared_in_issues`. Its title and its head lines are in the `link` voice, its note in the note's own voice (an agent's note in the `agent` span voice, which no voice filter reads), so `voice: jamie` keeps only what Jamie wrote.

The `retrieveSecretOk` helper in `chat/runtime.mts` compares against `LIBRARIAN_RETRIEVE_SECRET` via `crypto.timingSafeEqual`. The request body still accepts the historical `bridge_secret` field so existing trusted clients keep the versioned `/retrieve` contract.

### The subscribe path (`/auth`, action `subscribe`)

The site's form calls this before anything reaches Buttondown. Since
2026-09-20 it is built so a reader who asked to subscribe is never lost:

- **The ledger first.** Every attempt is written to the Librarian table
  (`pk subscribe#attempt`, real address, 90-day TTL) before Buttondown is
  asked, and updated with the outcome (`shared/subscribe-ledger.mts`).
  Twelve addresses failed in the 30 days before this and the only trace was
  a hash in the log.
- **Suppressed addresses get the truth.** Buttondown's `GET /subscribers`
  answers 404 for an address on its suppression list, and the create then
  fails `subscriber_suppressed` (bare) or `subscriber_blocked` (with a client
  IP). The handler retries once with `X-Buttondown-Collision-Behavior: add`
  (revives a plain unsubscribe), and if that is refused too answers **200
  `needs_jamie`** with a sentence telling the reader to email Jamie — never a
  502, which made the site re-post the raw form to Buttondown and its
  dead-end page (Patrick, 2026-09-20).
- **The morning digest (retired 2026-12-19).** A daily email listed every
  subscribe attempt that did not end on the list. Jamie retired it with its
  rule and function: "I don't think they are needed anymore. Turnstile is
  working well." The ledger rows (90-day TTL), Buttondown's blocked list and
  the structured logs carry the same facts. Its log group was Retain and
  stays outside the stack.
- **Our-side failures metric.** The `LibrarianSubscribeFailures` metric
  counts lookup/create/reminder/ledger failures (not suppressions). Its alarm
  was retired 2026-11-03 with the rest of this stack's alarms; the structured
  logs carry them.
- **Sign-in alarm (2026-11-03).** The stack's one alarm,
  `weekly-thing-librarian-sign-in-failures`, watches web-auth's live 5xx
  count (`AWS/Lambda/Web` `HTTPResponseStatusClass5XX`): two five-minute
  windows with a 5xx inside an hour. Members sign in to Thingy and Release
  Notes through `/auth`, and each our-side failure there answers 5xx (the
  MCP connector's `/authorize` pages signed in here too until 2026-12-06);
  a Buttondown lookup failure on the redeem step and a failed sign-in email
  are in no metric filter, which is why it is the 5xx count and not
  `LibrarianButtondownFailures`.
- **Firewalled is not subscribed (2026-10-14).** Buttondown answers a create
  its firewall catches with 2xx and files the address as `type: blocked`.
  The ledger records `blocked` (it said `subscribed` before), and `subscriberStatus` maps `blocked` to
  `inactive`, so a firewalled address is never sent a Thingy sign-in. The
  reader is told the truth (Jamie, 2026-10-14): subscribe answers
  `needs_jamie` and check a 403 `under_review`, both saying the address was
  flagged as suspicious, is recorded for review and isn't subscribed yet. A
  real person caught there is unblocked by hand in Buttondown.

### The blog's form (2026-10-21)

The blog (www.thingelstad.com, the thing-hugo theme) carries the same
Weekly Thing form as the weekly site, posting the same `/auth` calls:
`https://www.thingelstad.com` is in `AllowedOrigin`, its placements are the
sources `blog-home` and `blog-post`, and it sends attribution `ref: blog`,
so Buttondown tags those subscribers `source:blog`. Turnstile treats it as
the weekly site. Tests: `lambda/tests/blog-signup.test.mjs`. Live since
thing-hugo 2.0.11 (2026-10-21).

### Release Notes asks like Thingy (2026-10-25)

Release Notes (notes.yourversionnumber.com, the `yvn-release-notes` repo)
comes with the Weekly Thing: a new account needs its address on the list,
and Supporting Members get warmer words. Its server posts the same `/auth`
calls Thingy's page does (Jamie: "Use the librarians api to see if a member.
It should be like Thingy and offer to sign people up directly in release
notes."): `check` with `source: release-notes` for an address it has
already proved with an emailed code (status only, nothing mailed; again
every nine days), and `subscribe` with `attribution: {ref: release-notes}`
when the person asks to be added, so Buttondown tags them
`source:release-notes` and the ledger names the
`release-notes form`. A server has no widget, so Turnstile gives the
source a site of its own, `release-notes`, that observes whatever any
setting says (2026-11-28; it was counted as `thingy` before, and was 16 of
Thingy's 24 checks in two weeks); its subscribes go ahead without a token. Nothing authenticates that server: any caller
can send `source: release-notes` (or `thingy`) and skip the weekly site's
enforcement, as before the split. Closing that needs the server to prove
who it is. Tests:
`lambda/tests/release-notes-signup.test.mjs`.

### `check` signs in only for Thingy (2026-10-14)

`/auth` `check` sends a sign-in link only when `source` is `thingy`. From
any other source (the Weekly Thing forms) it answers the subscriber status
(`active` / `premium`) and mails nothing. Until 2026-10-14 it mailed a
Thingy sign-in link to every subscriber who typed their address into a
weekly form and to every returning `/members/` visitor (that page checks a
remembered address on load).

### Turnstile on the email-sending actions (2026-10-14)

Subscription bombing: bots type victims' real addresses into the form so
our confirmation mail lands in their inboxes. Every public action that
mails a typed address checks a Cloudflare Turnstile token first
(`shared/turnstile.mts`): `/auth` `subscribe`, `resend_confirmation` and
`check` (and the MCP `/authorize` email step until the Librarian's own MCP
retired on 2026-12-06). The token arrives as
`turnstile_token` (JSON) or `cf-turnstile-response` (the widget's form
field); the widget `thingelstad.com sign-in and subscribe` (site key
`0x4AAAAAAFWqGqZVkNAWfIQn`, public, managed mode) lists weekly, thingy,
librarian and www .thingelstad.com (www added 2026-10-21 for the blog's
form: a page on an unlisted host gets no token; librarian drew the MCP
email step and draws nothing since 2026-12-06, and a pass from it is now a
`hostname-mismatch`). Its secret is `TURNSTILE_SECRET_KEY` in the
runtime secret; it was made with the `cf` CLI on Otto.

- **Mode is per site (2026-10-20).** A check belongs to one of two
  sites: `weekly` (the Weekly Thing website's forms: every `/auth` source
  but `thingy` and `release-notes`) and `thingy` (the sign-in page,
  `source: thingy`); a third, `mcp` (the connector's email step), went with
  the Librarian's own MCP on 2026-12-06. Release Notes' server,
  `source: release-notes`, is an exempt site that always observes
  (2026-11-28). `turnstileMode(site)` reads
  `TURNSTILE_MODE_<SITE>`, then `TURNSTILE_MODE`, then the site's default:
  `enforce` for `weekly` (Jamie, 2026-10-20: "On Weekly Thing website I
  think we should start enforcing turnstile") and for `thingy` (Jamie,
  2026-12-24: "with Turnstile enforced on Thingy now"),
  `DEFAULT_TURNSTILE_MODE` (`observe`) for a check with no site. The stack's `TurnstileModeWeekly` parameter
  (`--turnstile-mode-weekly`, default `enforce`) sets the weekly one;
  observe checks, records and never refuses; enforce refuses a missing or
  failed token (403 `turnstile_failed`, a sentence pointing at Jamie's
  email); a Cloudflare outage, a rejected secret or no secret always goes
  ahead; so does Cloudflare's `internal-error` (2026-11-28). The weekly
  forms post without a token after three seconds, so under enforce they
  wait longer and retry once when refused.
- **Hostname and action (2026-11-28).** A pass counts only for a hostname
  and action in `EXPECTED_WIDGETS` (weekly `subscribe` and `members`, www
  `subscribe`, thingy `thingy-signin`: every page that draws the widget, and
  every pair seen passing in 30 days of logs but librarian `mcp-signin`,
  which retired with the MCP's email step on 2026-12-06);
  anything else is `fail` with `hostname-mismatch` or `action-mismatch`. A
  page that adds a widget or renames its action goes in that table first,
  or the weekly site refuses its readers.
- **One token, one address, five minutes.** Tokens are single-use at
  Cloudflare and the forms check and then subscribe, so the verdict is kept
  in the table (`turnstile#<sha256 of token>`, bound to the email hash, three
  uses). A token presented for another address fails.
- **Evidence.** The ledger row carries `turnstile`; `turnstile#stats` /
  `<Central day>` counts `<site>_<surface>_<result>` (since 2026-11-28;
  `<surface>_<result>` before, read as site `unknown`); nothing reads the tally
  since the digest retired (2026-12-19). Each `turnstile_checked` log line carries `site`, `source` (a
  listed name, `none` or `unlisted`), `client` (`browser`, `headless`,
  `script`, `bot`, `empty` or `other`, from the user agent) and `origin`
  (`listed`, `other` or `none`), and never the address, token, IP or raw
  user agent.
- **Signing in follows the one sign-in standard** (Jamie, 2026-12-24: "I
  dont' want unique signin limit enforcement per"), the same numbers in
  Elixir, the thingelstad.com MCP, Release Notes and Road Sign Math
  (`lambda/shared/signin-limits.mts`; never change one here alone). Emails
  an hour: 5 to an address from one network (an IPv4 address or an IPv6
  /64), 20 to that address in all, 20 from one network, 200 to addresses
  with no Thingy memory row; a +tag, and dots at Gmail, count as the same
  address. A code lasts 15 minutes and has 5 tries; wrong codes for an
  address stop at 20 a day from one network and 100 in all, and the emailed
  link still works. The per-IP `/auth` cap leaves these two actions alone.
- **Limits beside it.** Subscribe and resend are capped per address
  (`SUBSCRIBE_ADDRESS_RATE_LIMIT_MAX`, 5/hour) on top of the per-IP `/auth`
  cap.
- The pages load Cloudflare's script only when someone starts typing an
  email (weekly forms, Thingy sign-in). Tests:
  `lambda/tests/turnstile.test.mjs`.
- **The MCP email step (2026-12-02 to 2026-12-06)** followed Cloudflare's
  guide for a sign-in form, as Road Sign Math's form does, with the owner's
  words for a check that can't run. It retired with the Librarian's own MCP;
  mcp.thingelstad.com draws its own sign-in. The design is in git history
  (`auth/authorize-turnstile.mts`).
- **Each site's mode is public on the auth door's `/health`** (2026-12-02):
  `turnstile_modes: {weekly, thingy}` (`mcp` too until 2026-12-06), each `off`, `observe` or
  `enforce`, so a page drawn elsewhere (Thingy's sign-in, through its
  `/api/health`) can hold its button in enforce and free it in observe. The
  mode is not a secret (a post learns it); nothing else rides along. It is
  read per request, not cached, and is not in the versioned `/auth` contract.

## Deploy

Normal deployments run in GitHub Actions after a verified commit/push.
`make librarian-deploy` queues a code-only deploy of remote `main` and prints its
run URL; it needs GitHub authentication but no local AWS CLI session. Wait for
the run before reporting acceptance. Direct
`uv run --locked python pipeline/deploy/aws.py` is an exceptional local operation
requiring valid AWS credentials.
The deploy script must run through the locked uv environment so dependencies such as
`boto3` and `python-dotenv` are available; do not invoke it with bare system Python.

```bash
# Default: skip corpus reupload — code+infra only
make librarian-deploy ARGS="--skip-corpus-upload"

# Full deploy (rebuilds + embeds + uploads Weekly Thing, blog, and podcast corpora)
make librarian-deploy-full

# Exceptional local deployment when bypassing make
uv run --locked python pipeline/deploy/aws.py --skip-corpus-upload
```

The `--skip-corpus-upload` flag is the **default for any code-only change**. Full corpus reupload is slow and paid (Bedrock embed cost); only do it when one or more corpus artifacts are stale (new source content, schema change, embed model change).

Deploy steps:

1. Smoke-test the three Thingy model buckets — refuses to deploy if any configured default/fast/advanced model isn't invokable from this account.
2. Package the shared modules for the evaluator Event Function and both native HTTP servers.
3. Upload the Event worker bundle under `code/auth-lambda/` and versioned immutable native bundles to `NativeSourceBucket`.
4. If not `--skip-corpus-upload`: upload all three API corpora — Weekly Thing corpus + graph, blog corpus, and podcast corpus.
5. CloudFormation `update-stack` with the new code keys and settings. No credential travels with a deploy: the Lambdas read them from the hand-kept `weekly-thing-librarian-runtime` secret.
6. Configure 30-day log retention on the auto-created log groups.
7. Update `.env` with the latest stack outputs (`LIBRARIAN_API_URL`, `LIBRARIAN_STREAM_URL`).

CI auto-detects code/infra changes in `apps/librarian/` and runs the deploy step (`.github/workflows/deploy.yml`). It also redeploys after any corpus upload: a container loads each corpus once and keeps it, so a new corpus is only served by fresh containers. New content enters the library through the library round (`.github/workflows/library-round.yml`), which starts the production workflow when a corpus is stale. Manual deploys are for local validation before commit.

## Tests

`lambda/tests/*.test.mjs` — Node tests for shared modules and native HTTP handling.
The native core integration tests call the actual auth/archive route functions
with SDK fakes; HTTP tests cover cookies, query strings, contract/refusal headers,
SSE cancellation and request isolation without reader records or model traffic.

```bash
npm --prefix apps/librarian/lambda test
# or from lambda/: npm test; make test-lambda runs the fuller `npm run verify`
```

Python tests don't cover this directory — the Lambda is pure Node.

## Env vars set in CloudFormation

These are set at deploy time from `.env`, written into the Lambda environment by CloudFormation. Don't try to read them from `process.env` outside the Lambda.

**Credentials are the exception.** `BUTTONDOWN_API_KEY`, `SESSION_SECRET`,
`THINGY_WEB_ORIGIN_TOKEN`, `FASTMAIL_JMAP_TOKEN`, `LIBRARIAN_RETRIEVE_SECRET`,
`LIBRARIAN_GOLDEN_RETRIEVE_SECRET`, `ANTHROPIC_API_KEY` and `TURNSTILE_SECRET_KEY` live in one Secrets
Manager secret, `weekly-thing-librarian-runtime` (a JSON object of those
names), and Secrets Manager is their source of truth (2026-10-07). Jamie keeps
the secret by hand in the console: the stack does not own it, no deploy
writes it, and no `.env` file or GitHub secret feeds it. Rotate a key by
editing the secret; containers started afterwards read the new value (force
it with any function update). The functions, the eval reviewer included, get
only `LIBRARIAN_RUNTIME_SECRET_ID`. Two values have a deliberate second copy:
`THINGY_WEB_ORIGIN_TOKEN` is also the `WebOriginToken` parameter of the Thingy
CloudFront stack (CloudFront cannot read Secrets Manager), and
`LIBRARIAN_RETRIEVE_SECRET` is in the `.env` of WT Builder and this repo
(local scripts); AT Builder, retired 2026-10-11, held a copy too. `LIBRARIAN_GOLDEN_RETRIEVE_SECRET` is a copy of the
stack-generated `weekly-thing-librarian-golden-retrieval`, which never
regenerates. Rotating any of these means changing every copy. `loadRuntimeSecrets()`
(`shared/runtime-secrets.mts`) reads it once per cold start into `process.env`
before the handler runs, so the readers below are unchanged. It logs
`runtime_secrets_loaded` with key names only (`keys`, `empty`, `missing`)
and fails closed: no secret, or a name missing or blank
(`runtime_secrets_incomplete`, names only), is a 503, never an unkeyed run
(an empty `THINGY_WEB_ORIGIN_TOKEN` would switch the origin check off; Codex
review, #71). The next invocation reads again, so a corrected secret
recovers on its own; retire a name from `RUNTIME_SECRET_KEYS` before
removing it from the secret. Do not put a
`{{resolve:secretsmanager}}` reference in a function's `Environment`: it is
resolved into plaintext configuration. A new credential goes into the secret (by hand) and
`RUNTIME_SECRET_KEYS`. The runtime boundary allows reading this secret only
(`pipeline/deploy/iam/runtime-boundary.json`, applied with `setup-oidc.sh`).

| Var | Used by | Notes |
|---|---|---|
| `ALLOWED_ORIGIN` | both | Comma-separated CORS origins |
| `TABLE_NAME` | both | DynamoDB conversation table |
| `CORPUS_BUCKET`, `CORPUS_KEY`, `GRAPH_KEY` | stream | S3 corpus/graph location |
| `BLOG_CORPUS_KEY`, `PODCAST_CORPUS_KEY` | stream | Optional source-specific corpora loaded lazily |
| `REFERENCE_CORPUS_KEY` | stream | Optional reference base (site pages, FAQ, Things I've built, reference documents), loaded lazily and searched by every retrieval |
| `LINKS_CORPUS_KEY` | stream | Optional links corpus (Linking Things' saved links), loaded lazily only when a request names source kind `link` or a `link-<id>` |
| `KEYWORD_INDEX_KEY` | stream | The keyword index (`artifacts/keyword_index.db`, the stack's `KeywordIndexKey`), downloaded to `/tmp` on the first retrieval; unset, retrieval scans with TF-IDF. `KEYWORD_INDEX_PATH` (a local file) wins over it, for tests and the eval |
| `BUTTONDOWN_API_KEY` | auth | Email subscriber verification |
| `SESSION_SECRET` | both | HMAC secret for session JWTs |
| `LIBRARIAN_RETRIEVE_SECRET` | stream | Trusted service auth for `/retrieve` |
| `THINGY_WEB_ORIGIN_TOKEN` | both | Marker the thingy.thingelstad.com distribution stamps as `X-Thingy-Origin`; cookie-based web sessions require it (empty disables cookie auth - the kill switch; Bearer unaffected) |
| `FASTMAIL_JMAP_TOKEN` | auth | Fastmail JMAP bearer token for sending magic links; aliases `THINGY_FASTMAIL_JMAP_TOKEN` / `THINGY_JMAP_TOKEN` also work locally |
| `THINGY_MAGIC_LINK_FROM_EMAIL` | auth | Magic-link From address, default `thingy@thingelstad.com` |
| `THINGY_MAGIC_LINK_BASE_URL` | auth | The SITE ROOT (default `https://thingy.thingelstad.com/`): `shareUrl()` derives `/c/<token>` links from it, and `magicLinkBaseWithReturnPath()` forces `/signin/` onto emailed magic links regardless - do not point this at a path |
| `THINGY_TINYLYTICS_EMAIL_SITE_UID` | auth | Optional Tinylytics site UID override for email tracking pixels; defaults to Thingy's public site UID |
| `LOG_LEVEL` | both | `INFO` default |
| `AUTH_RATE_LIMIT_MAX` | auth | Hourly cap per IP on every `/auth` action but signing in (`shared/signin-limits.mts`) |
| `SUBSCRIBE_ADDRESS_RATE_LIMIT_MAX` | auth | Optional; hourly subscribe + resend cap per address, default 5 |
| `TURNSTILE_MODE` | auth | Optional; `off` / `observe` / `enforce` for every site without its own setting, default `DEFAULT_TURNSTILE_MODE` in `shared/turnstile.mts` (`observe`) |
| `TURNSTILE_MODE_WEEKLY`, `TURNSTILE_MODE_THINGY` | auth | Optional per-site overrides; the stack sets `TURNSTILE_MODE_WEEKLY` from `TurnstileModeWeekly` (`enforce` since 2026-10-20). `TURNSTILE_MODE_MCP` went with the MCP's email step on 2026-12-06 |
| `TURNSTILE_SECRET_KEY` | auth | From the runtime secret; without it every check records `unconfigured` and goes ahead |
| `THINGY_DEFAULT_MODEL` | all | `claude-sonnet-5-5` (Anthropic API id); main chat/default persona work |
| `THINGY_FAST_MODEL` | all | `claude-haiku-5-5` (2026-10-08, was `claude-haiku-4-5`); small structured/background work (preflight, welcome, thank-you, the eval reviewer) |
| `THINGY_PREMIUM_MODEL` | all | `claude-opus-5-6`; chat answers for supporting members and the owner (entitlement-routed, 2026-09-02; replaces the never-invoked Dispatch-era THINGY_ADVANCED_MODEL) |
| `THINGY_EFFORT` | all | Effort for the chat agent on the 5.5 models (`low`/`medium`/`high`/`xhigh`/`max`). The stack's `ThingyEffort` parameter carries it (`--thingy-effort`, `.env` `THINGY_EFFORT`, default `medium`); setting it in `.env` alone reaches no Lambda |
| `ANTHROPIC_API_KEY` | all | From the runtime secret |
| `BEDROCK_EMBEDDING_MODEL` | stream | `us.cohere.embed-v4:0` (only for a corpus that names no model) |
| `BEDROCK_RERANK_MODEL` | stream | `cohere.rerank-v3-5:0` |
| `BEDROCK_RERANK_REGION` | stream | `us-west-2` (only region with the rerank model) |
| `LIBRARIAN_SOURCE_REVISION` | both | Set by CFN to `NativeBuildId` (a digest of the two native bundles and the corpus object versions: the six corpora and, once uploaded, the keyword index); stamped onto tool traces and reported by `/health` as `source_revision` |
| `LIBRARIAN_CORPUS_VERSIONS` | both | Set by CFN to `NativeCorpusVersions`, the corpus object versions `NativeBuildId` was computed from (`{"artifacts/<name>": "<VersionId>"}`); `/health` reports it as `corpus_versions` (`shared/build-info.mts`), and a reader compares it with the objects' current versions to say whether Thingy serves the newest corpus. Null when unset |
| `CHAT_DAILY_QUOTA`, `WEB_TOOLS_DAILY_QUOTA` | both | Optional overrides; defaults 50 / 200 per reader per day (doubled for supporting members, owner exempt). `MCP_DAILY_QUOTA` went with the Librarian's own MCP on 2026-12-06 |
| `THINGY_GUEST_CHAT`, `GUEST_DAILY_QUOTA`, `GUEST_GLOBAL_DAILY_QUOTA` | stream | Guest chat lane (2026-09): `off` is the kill switch; per-visitor (3) and global (25, lowered from 100 after the 2026-09-02 scraper fleet) daily caps, both FAIL-CLOSED (`consumeDailyQuotaStrict`) - the global cap is the dollar circuit breaker (it counts `LibrarianGuestBreakerTrips`; its alarm was retired 2026-11-03). Guest `/chat` additionally requires the `X-Thingy-Origin` marker when `THINGY_WEB_ORIGIN_TOKEN` is configured (`guestOriginOk`) - direct-to-Lambda guest traffic is rejected `guest_origin_required` before any quota spend |

## Model gotchas

- **Claude runs on the Anthropic API, Cohere on Bedrock (2026-10).** Bedrock would not offer the account the newer Claude models, so every Claude call (the chat loop, preflight, welcome, the thank-you, the eval reviewer) goes through `@anthropic-ai/sdk` via `shared/anthropic.mts`. The client is built on first use because `ANTHROPIC_API_KEY` arrives with the runtime secret. `prompts/tool-specs.json` keeps its published Converse shape for the MCP surface and evals; `anthropicTools()` binds it for the chat, turning the `cachePoint` entry into `cache_control` on the tool before it. A request carries three cache breakpoints: that tool, the static system prompt, and the newest message. The Bedrock Claude and Nova grants the stack kept as a cushion for a revert were removed on 2026-12-24, on Jamie's line (the role last called a Bedrock Claude model on 2026-10-06, and the runtime has no Bedrock Claude path left). A revert to Bedrock restores the grants in the same commit as the code, in the template and in `pipeline/deploy/iam/runtime-boundary.json`, and the boundary is applied (`setup-oidc.sh runtime-boundary`) before that deploy.

- **Rerank lives in us-west-2 only.** The rest of the stack is us-east-1. `BedrockAgentRuntimeClient` is constructed with explicit `region: 'us-west-2'` override. Don't move it.
- **Embedding model is Cohere Embed v4** at 1024 dimensions (since 2026-11-01, through the `us.cohere.embed-v4:0` cross-region profile; v3 before), and on v4 the query is embedded as a document (`embedQueryBody`). Changing the model or the dimensions re-embeds every corpus, because the build's cache matches on both: on Embed v4 that is 7.4M tokens, about $0.90, and at least 27 minutes of CI under its 300,000-a-minute limit (measured 2026-11-01), in a run of over an hour. Start it after a quiet 24 hours on the profile: a second full embed the same day throttled at about 11M tokens, below the 16.2M-a-day cap. Each corpus records its model, and the query is embedded to match, so the corpora can switch one at a time. `docs/PLAN-2026-11-01-embeddings.md` has the measurements. Plan for it; don't drift accidentally.
- **Thingy models (2026-10).** Default is Sonnet 5.5 for main chat/persona work (readers and guests), premium is Opus 5.6 (since 2026-12-22) for supporting members and the owner (entitlement-routed in the chat loop), and fast is Haiku 5.5 for structured/background work (from Haiku 4.5 on 2026-10-08). The deploy checks all three ids are Anthropic API ids before CloudFormation runs.
- **The fast calls on Haiku 5.5.** Haiku 5.5 thinks by default, returns a 400 for any temperature/top_p/top_k and for assistant prefill, and spends its thinking out of `max_tokens`. `oneShotInferenceConfig()` (`shared/anthropic.mts`) gives each one-shot call its shape: models on the `modelAcceptsSamplingParams()` allowlist (Claude 3, Haiku 4.5, Sonnet/Opus 4 through 4.6) keep the old text budget and temperature; every other id, including any new one, gets no sampling params, an explicit `output_config.effort`, and a budget with room for thinking. Preflight, welcome and thank-you run at `low` (4000 / 4000 / 2000 tokens, against the old 650 / 450 / 120); the eval reviewer at `medium` (8000, against 1100). The `BEDROCK_*_MAX_TOKENS` env vars still override either shape. `oneShotText()` reads text blocks only (a thinking block comes first) and throws `UnusableModelResponseError` on `stop_reason: refusal` or a `max_tokens` stop with no text, after a `model_response_unusable` log line, so each call's own failure path takes it: preflight passes through, the thank-you uses its fixed line, no welcome set is stored, and the eval counts a failure without writing the row. Haiku 5.5 also counts about 30% more tokens than Haiku 4.5 for the same text, at a tenth of the price.
- **The 5.5 models always think.** `agentInferenceConfig()` in `shared/anthropic.mts` sends them adaptive thinking, `output_config.effort` (`THINGY_EFFORT`, default `medium`), and `max_tokens` 16000, because the budget covers thinking as well as the answer. The notes they write between tool calls come back as thinking blocks, empty unless `thinking.display` is `updates`, a beta (`thinking-display-updates-2026-08-18`), so the chat loop runs on `client.beta.messages` and streams those notes the way it streamed text before. The answer is the text blocks only. Thinking blocks go back unchanged and the turn's messages stay append-only: these models reject a thinking block whose earlier conversation changed (moving a `cache_control` breakpoint does not count). Each chat request rebuilds its conversation from stored text, so no thinking block crosses requests or models. Older ids (`claude-sonnet-4-6` and the rest) get the old request shape, so rolling back is an env change.
- **The Claude 5 family rejects sampling params.** `modelAcceptsSamplingParams()` in `shared/aws-clients.mts` gates `temperature` out for sonnet-5/opus-5/opus-4.7/opus-4.8/fable - sending it is a 400, not a no-op. Every Claude call site uses the same gate.

## tools/v1 (the thingelstad.com MCP's door, 2026-12-06)

`POST /tools/v1` on the archive Web Function is the tool contract the
thingelstad.com MCP (mcp.thingelstad.com, its own repo) calls instead of
running tools itself (plan: `docs/PLAN-2026-12-06-mcp-thingelstad-com.md`).
The code is `lambda/shared/tools-v1.mts`, the route glue is in
`chat/runtime.mts`, and `tests/tools-v1.test.mjs` pins it.

- **Auth is IAM.** The caller signs with SigV4 straight to the live endpoint
  (`NativeArchiveLiveEndpoint`, IamAuth); its role holds
  `lambda:InvokeWebFunctionEndpoint` on that endpoint. No distribution routes
  the path, and the route refuses any request carrying `X-Amz-Cf-Id` (403), so
  it is never reachable through CloudFront whatever a behavior says.
- **`{action: 'list'}`** returns `contract`, the declarations of the MCP launch
  tools (not `view_photo`, which is the MCP's own),
  `retired_tools`, a 16-hex `fingerprint` of the declarations and
  `librarian_version`.
- **`{action: 'call', name, arguments, caller, render}`**: `caller.account` is
  required (opaque, logged), `caller.client` and `caller.entitlements` are
  logged; `render.max_chars` (4,000 to 48,000, default 48,000) and
  `render.server_version` (the MCP's) shape the rendered result. The answer is
  `{outcome, is_error, truncated, text, structured?, librarian_version}`;
  `outcome` is `ok`, `tool_error`, `invalid_arguments` (the tool never ran) or
  `failed`. Unknown and retired names are 404 `unknown_tool` (a retired name
  says its replacement); a bad body is 400 `bad_request`.
- It writes no audit rows (the MCP keeps its own), logs one
  `tools_v1_request_completed` line per request with the caller fields, and
  holds a service-wide hourly limit on calls (`TOOLS_V1_RATE_LIMIT_MAX`,
  default 6,000).
- Versioning follows `/retrieve`: additions are minor, a breaking change is a
  new path (`/tools/v2`) with both served until the MCP moves.

## Thingy without the saved links (2026-12-06)

The saved links of Linking Things are the thingelstad.com MCP's, not Thingy's
(Jamie, 2026-12-06: "links.thingelstad.xyz should be in the MCP but not in
Thingy. Thingy is blog, newsletter, podcast and things I've built. More
editorial stuff."). They stay in the Librarian; only the caller decides.

- **Two registries, one set of tools.** tools/v1 calls `ARCHIVE_TOOLS` and
  reads everything, as before. Thingy's chat loop (guest lane included) and
  the `/tools` page call `THINGY_ARCHIVE_TOOLS`: each tool wrapped to run
  under `profile: 'thingy'` (`ToolContext`). A call naming `source_kind`
  link (or `bookmarks`, `linking_things` and the other spellings), or a
  `link-<id>` or Linking Things page as the `id` of `get_source`,
  `source_neighborhood` or `find_links`, is a `bad_request` that says the
  saved links live on Linking Things and names its search. Under the
  profile a saved page's own address resolves to nothing (`not_found`, no
  hint about saved links), `find_links` names no `saved_link`, and
  `corpus_stats` lists no `link` entry.
- **Two wordings, one spec file.** `prompts/tool-specs.json`'s `toolSpec` is
  Thingy's and never names the saved links; `mcp.description` and
  `mcp.inputProperties` (the link-aware `source_kind` and `id` arguments,
  laid over toolSpec's with key order kept) are the MCP's.
  `mcpToolDeclarations` (tools/v1) applies them, so the MCP's declarations
  and fingerprint did not change; `thingyToolDeclarations` (the `/tools`
  list) does not. Every door validates against the MCP's schema, so a Thingy
  call naming `link` reaches the refusal in words rather than a bad enum.
- **The prompts** (`thingy-identity.md`, `agent-system.md`) name the blog and
  its pages, the Weekly Thing, Another Thing, Things I've built and the
  reference documents. When a reader asks what Jamie saved or bookmarked,
  Thingy says those live on Linking Things and links
  https://links.thingelstad.xyz/search/ (with `?q=`); the web client adds
  `?ref=thingy-source` itself.
- `tests/links-corpus.test.mjs` pins both paths, and `scripts/eval-tools.mjs`
  checks the Thingy path over the real corpora beside the MCP's. No
  `MCP_SERVER_VERSION` change: the tools the MCP is served are unchanged;
  `librarian_version`'s `+tools.` fingerprint moves with the prompt files, as
  always.

## The retired MCP (2026-12-06)

Until 2026-12-06 the Librarian ran its own MCP server at
librarian.thingelstad.com/mcp, with an OAuth 2.1 authorization server on the
auth door (`/authorize`, `/token`, `/register`, the `.well-known` metadata),
reader connections and hand-set-up apps as `/memory` actions (contract 4.13
to 4.15), MCP resources and prompts, a per-reader `mcp` quota pool and a
Turnstile site of its own. The thingelstad.com MCP at mcp.thingelstad.com
replaced it (plan: `docs/PLAN-2026-12-06-mcp-thingelstad-com.md`, phase 4):
it has its own sign-in, accounts, quotas and audit, and calls the tools over
tools/v1. The code is in git history before the retirement commit.

What is left answers the old addresses honestly and never redirects (a
redirect would carry an old bearer token or OAuth request to a server the
client never registered with). `auth/mcp-moved.mts` holds it and
`tests/mcp-moved.test.mjs` pins it:

- `/mcp`: 410. A browser gets a short page pointing at
  https://mcp.thingelstad.com/; an MCP client (a POST, or a GET for the event
  stream) gets a JSON-RPC error, code -32000, whose message and
  `data.moved_to` name https://mcp.thingelstad.com/mcp. No `WWW-Authenticate`,
  so no client starts a sign-in here.
- `/authorize` and `/register`: 410, the same page for a browser, else
  `{error: 'gone'}`.
- `/token`: 400 `invalid_grant` (RFC 6749 section 5.2), so a client refreshing
  an old connection learns the grant is over and stops.
- The OAuth and MCP discovery documents under `/.well-known`: 404.
- `/`: a pointer page, the archive API behind Thingy, and where the MCP is.

The distribution's `/mcp` and `/authorize` behaviors went with it, so those
paths reach the default behavior (the auth door). The `McpChallengeHeaders`
response headers policy was Retain, so it was deleted by hand after the
deploy. The `oauth*`, `mcpconn#`, `mcpclient#`, `rate#mcp…`/`rate#oauth…`
rows and the `surface: 'mcp'` audit rows were swept the same day.

## Evals gate the deploy

Three layers run in `.github/workflows/deploy.yml` and block it on failure:
`tests/matcher.test.mjs` (matcher fixtures - every shipped matching bug as a
negative), `scripts/eval-tools.mjs` (response invariants + known answers over
the real corpora from S3), and the committed recall baseline
(`lambda/eval/baseline.json`, 10% band; run `node scripts/eval-tools.mjs
--update-baseline` to accept a REVIEWED recall change, e.g. after corpus
growth). Locally: `EVAL_CORPUS_DIR=<dir-with-corpus.json>` runs it against
local corpus files; `EVAL_DIST_DIR` points it at an older build for
pre/post-change reports. The same eval also gates every corpus upload: each
upload script embeds into `.candidate/` with `--stage`, the "Corpus gate"
step evals those candidates (`EVAL_CORPUS_FALLBACK=s3` reads the live copy of
any corpus not rebuilt), and only then does `--upload-staged` ship the exact
files it checked. A corpus that fails never reaches S3. Tool responses carry `server_version`
(`2.15.0+tools.<prompt fingerprint>`), the cache key MCP clients use to detect
a stale tools/list. 2.15.0 (2026-12-06) carries the fixes from the outside review of the thingelstad.com MCP: a named `source_kind` (weekly_thing, blog, podcast) holds `results` to that source and returns the reference passages that ranked with it apart, in `reference` (at most 3; `retrieve`'s `referenceBase: 'apart'`), and `source_kind: link` leaves the reference base out (`'leave'`); `/retrieve` keeps the default, `'join'`; an authored alt is a photo's text and the vision description shows, and matches, only where there is none; `archive_lens` `first_last` returns the counts and the two ends only; `corpus_stats` names oldest and newest as pointers, lists the first `limit` reference documents beside `document_count`, defaults `limit` to 6 (it was 12; twelve years of `yearly_signals` were most of the default result), and its yearly terms drop stopwords; `source_neighborhood`'s outgoing links no longer repeat the source, and related sources weigh shared terms by rarity (`score`, at least 3.5); blog urls load as https://www.thingelstad.com (`withCanonicalBlogUrls`), and `get_source` still takes the old hosts; the archive server loads its corpora behind `listen` (`prewarmArchive`, `LIBRARIAN_PREWARM=off` turns it off); 2.14.0 (2026-12-05) gives the MCP its public name, the thingelstad.com MCP (Jamie): `serverInfo.title`, the server instructions, the prompts and the identity page at `/` say so; `serverInfo.name` stays `librarian` (the machine id clients key on), and the address, `librarian://` resources and source ids are unchanged; the Librarian stays the name of the system behind it; 2.13.1 (2026-12-05) labels a saved link's note `agent` when Linking Things tags the link `_agent` (a summary an agent wrote for Jamie's reading queue): it was `jamie` before, so `voice: jamie` could return it; the label lands with the next links corpus build; 2.13.0 (2026-12-05) lets `get_source` and `source_neighborhood` take the address of a page Jamie saved and answer with its `link-<id>`, matched as Linking Things' `links_get` matches it (as saved, then normalised: scheme, www, trailing slash, fragment and tracking parameters ignored; `shared/saved-link-url.mts`), from the `link_url` the links corpus already carries; an address that is neither is `not_found` pointing at `search_archive` with `source_kind: link`; 2.12.0 (2026-11-02) serves the keyword leg from the keyword index (one SQLite FTS5 file over every corpus, stemmed, phrase first; keyword set 0.60 to 0.94 alone, 0.92 reranked) with TF-IDF as the logged fallback; retrieval only, no tool, argument or field changes; 2.11.0 (2026-11-01) moves every corpus to Embed v4 at 1024 with the query embedded as a document, and rebuilds `similar_posts` on it (floor 0.4365); no tool, argument or field changes; 2.10.0 (2026-11-01) adds `similar_posts` to `source_neighborhood` for a blog post: its nearest other posts by meaning from the blog corpus build (`librarian_core/related_posts.py`), the candidates Thingy chooses related-post suggestions from; 2.9.0 (2026-10-23) adds the links corpus: `source_kind: "link"` on search_archive, find_evidence, quote_search, list_content, latest_content, on_this_day, corpus_stats, compare_eras and archive_lens reads Linking Things' saved links, and only then (no default search reads them, and naming `link` reads them alone); find_links, media_search, top_references and archive_gems refuse it; `get_source` and `source_neighborhood` take `link-<id>` (or the link's page URL); `find_links` names the saved link (`saved_link: link-<id>`) on any Weekly Thing or blog link that is one, and takes a `link-<id>` to list where Jamie linked it; `corpus_stats` with no source kind lists a `link` pointer entry, and with `source_kind: "link"` counts saved links by year, kind, note voice and host; the resource `librarian://link/{id}` attaches one saved link; 2.8.0 (2026-10-23) adds the reference base: site pages, the FAQ, Things I've built and reference documents (`doc-<name>`, cut by H2 section, each passage carrying `document_source` and `document_date`) are searched by every call whatever its source filter, `corpus_stats` shows them as one undated `reference` entry listing the documents, and the date tools never return them; 2.7.0 (2026-10-22) adds reader numbers: `get_source` shows a source's `readers` and `list_content` sorts by them (`shared/readers.mts`; every helper answers null on a corpus built without them); 2.6.0 (2026-10-07) limits `fetch_page` to Jamie's own sites; 2.5.1 (2026-10-07) removes the never-configured `web_search`; 2.5.0 (2026-10-01) carries Jamie's answers to the round-2
QA questions (`linked_from_issues`, per-passage Journal dedupe, related means
three shared distinctive terms) and the round-3 corpus fixes; 2.4.0 (2026-10-01) adds Jamie's micro.blog Pages to the
blog source (see "Pages" below); 2.3.0 (2026-10-01) is the second QA pass: Weekly Thing audio editions (`has_audio`, chapter starts on passages), and the round-2 completeness fixes; 2.2.0 (2026-10-01) carries Jamie's answers to the QA questions (Chicago days, editorial links, the blog post canonical over its Journal copy, whole-source reads with `offset`); 2.1.0 (2026-09-30) pages every list with `offset` and counts what it leaves out; 2.0.0 is the breaking consistency pass (id-only
`get_source`, grouped `search_archive`, `find_evidence`, one `truncated`
block, `outputSchema` and `structuredContent`); `reference/librarian.md` lists
it, and `tests/mcp-conventions.test.mjs` enforces it. Since 2026-12-06 the
version describes the tools the thingelstad.com MCP serves over tools/v1;
that MCP owns the protocol, its resources and prompts, and the page readers
connect from (mcp.thingelstad.com). The Librarian's own MCP served resources
(since 1.6.0) and five prompts until it retired.

## Pages (2.4.0, 2026-10-01)

Jamie's micro.blog Pages (About, Lists, Collections, Open Loop) are part of
the blog source. `pipeline/blog/ingest_blog.py` reads the Micropub `pages`
channel every night into `data/blog/pages/`; `data/blog/index.json` names
every page kept (`pages`) and every page left out with its reason
(`pages_excluded`: `/family/`, pages about the website, templates, empty
pages, redirect stubs, link-only navigation). Page uids are a separate number
space from posts (page 71862 shares its number with a post), so a page is
`page_id`, never `microblog_id`: its id is `page-<uid>`, its source key
`page:<uid>`, its chunks `page:<uid>:<n>:<hash>`, and a link to it resolves
as `target_page_id` (`shared/source-identity.mts` holds the helpers). A page's
micro.blog `published` is its last edit, so pages are undated
(`publish_date` null, `updated` shown): `latest_content`, `on_this_day`, year
filters and eras leave them out; `list_content` and `quote_search` list them
after every dated source; `corpus_stats` reports `page_count`. Tests:
`lambda/tests/blog-pages.test.mjs`, `tests/test_blog_pages.py`.

## Conventions

- **Prompts live in `prompts/`**: `agent-system.md`, `agent-user.md`, `answer-style.md`, `premium-thank-you.md`, `thingy-identity.md` (who Thingy is, rendered into `agent-system.md` and used by the quality bench) and `words-he-does-not-use.md` (the one banned-words list: the answer style, the preflight, the welcome and the thank-you all render it, and `../prompts/thingy-persona.md` repeats it verbatim), plus `tool-specs.json`/`tool-titles.json`. Thingy's identity comes from the persona, thingy.thingelstad.xyz `persona/THINGY.md`: change him there first. Loaders are in `shared/prompts.mts`; `tests/thingy-voice.test.mjs` holds the shared pieces together. Edits need a redeploy. `tests/chat-tool-routing.test.mjs` holds `agent-system.md` to the bound specs: every taught `tool(arg=...)` call must use a declared argument and enum value, and every bound tool must be named, so a schema change that strands the chat's routing fails CI.
- **All structured logging via `logEvent(level, message, fields)`** — JSON output, CloudWatch-Insights-readable.
- **A reader who leaves is not a failure (2026-12-19, #85).** The native server aborts a stream's signal with a reason (`shared/stream-cancel.mts`): `reader_closed` when the reader goes, `response_ended` when the stream closes after the route ended it itself (an answer, or the chat's own 180-second deadline), `server_timeout` at the function's limit. When the reader closed it, the chat route logs `request_cancelled` (info) and `request_completed` with 499 `reader_closed`, never `request_failed`, which the `LibrarianStreamHandledFailures` metric (and the morning digest's "Errors and refusals") counts. The other two stay as they were (a `request_failed`, if the work then throws).
- **Magic-link auth is mandatory.** Public `/auth` always sends a Fastmail/JMAP magic link before minting an email session; there is no direct session fallback after subscriber validation.
- **Session tokens are HMAC-signed** (not encrypted). The `sub` claim is the SHA256 hash of the subscriber email (`emailHash()`). Since 2026-09-01 the web app carries the token in the `__Host-thingy_session` HttpOnly cookie (`shared/web-session.mts`); Bearer remains the permanent path for qa-real, local dev, and non-browser clients, and always wins over the cookie. Sessions last 30 days (nine until 2026-09-29) and SLIDE server-side, capped at 90 days from the original sign-in; Buttondown entitlements stay trusted for only nine days (`ENTITLEMENT_VERIFICATION_SECONDS`), so a longer session never stretches a lapsed membership (`tokenEntitlements` reads them as a plain reader's after that, on every request, 2026-12-24): `/auth` `action=session` (the UI's signed-in probe; answers 200 `authenticated:false` when signed out) and `action=refresh_session` re-mint and re-set the cookie, re-verifying Buttondown entitlements near staleness (lapsed = cookie cleared / 401; Buttondown outages fail open). A cookie-sourced response never echoes the token into the JSON body. A privileged session whose verification expired with no self-bound email to re-verify against is signed out rather than silently downgraded to reader (owner exempt). `action=sign_out` clears the cookie and requires the contract header. Each mint writes a `session#<sid>` row, and the probe and the refresh require it: `action=sign_out` deletes the current row, and a refresh marks the row it replaces (`replaced_at`, with `expires_at` and `ttl` brought down to 60 seconds later, `SESSION_REPLACED_GRACE_SECONDS`; 2026-12-24. Before that every refresh left its old row active for its full 30 days, so an older copy of the token could still be refreshed after sign-out). Inside those 60 seconds the replaced token still refreshes, into a session of its own: two tabs that load together send the same cookie, and refusing the second cleared the cookie the first had just been given and signed the reader out of every tab. The cost is deliberate: a copied token can be refreshed for 60 seconds after the reader's own refresh, and sign-out deletes only the row of the token it is given. Past the window the row is an ended session by the clock (`sessionRowLive`), not by DynamoDB's TTL sweep, and the token gets the signed-out answer (probe: 200 `authenticated:false` with the cookie cleared; `refresh_session`: 401). The refresh writes the new row first and then marks the old one with a conditional update (the row exists and is not yet marked, so a later refresh cannot stretch the window), so a failure between the steps leaves the old session working, and a sign-out that lands between the check and the mark issues nothing; a Dynamo error on the mark fails open, like the row check. `tests/session-refresh.test.mjs` pins it. Other requests still verify the HMAC only, so a replaced token keeps working for `/chat` until it expires.
- **Privacy guarding** lives in `chat/runtime.mts#privacyGuardAnswer`. Don't bypass; readers ask questions that leak their own PII and we don't echo it.
- **Conversation modes are retired as a user-facing feature** (mode picker removed 2026-08; retirement confirmed 2026-09-01). Every new conversation is `thingy`. The entitlement gating in `conversation-modes.mts` stays as vestigial enforcement so old conversations keep their stored mode - do not extend it or add modes without an explicit product decision.
- **Tool traces are structured evidence (schema v2).** `shared/tool-evidence.mts` summarizes every tool call into allow-listed, bounded evidence refs; `toolTraceDynamoString` degrades per call to fit, never `{omitted: true}` for an oversized trace. Turn rows carry cumulative loop usage and `prompt_fingerprint`/`source_revision` stamps - keep those fields when touching turn persistence.
- **Citations use `WT<N>` for Weekly Thing sources** (never a bare `#N` - the prompt and client autolink agree on this). Blog and podcast sources should be cited by title/permalink because they do not have issue numbers.
- **Retrieval-secret checks use `crypto.timingSafeEqual`** in `chat/runtime.mts`; preserve constant-time comparison when changing `/retrieve` authentication.

## Known follow-ups

- **No end-to-end handler tests.** Mocking Bedrock + DynamoDB + S3 in Node test is non-trivial; the agent-loop path is exercised in production via real reader Q&A.
- **No automated live QA harness for chat.** Mode/auth/conversation checks are still run manually against the live API when needed. Retrieval has a live golden suite: `lambda/scripts/golden-retrieval.mjs` (`npm run golden` in `lambda/`). Improve Thingy does not call either HTTP surface during its scheduled review.
- **Codex conversation and MCP review.** `admin/conversation_review.py` is the private, read-only production-evidence path for Improve Thingy. `list` / `show <conversation-id>` review native conversations; `mcp-list` / `mcp-show <request-id>` review Thingy's WebMCP `/tools` calls (stored `surface: 'web'`; the Librarian's own MCP rows went with it on 2026-12-06, and the thingelstad.com MCP audits its calls in its own table) recorded with a 45-day TTL set at insert. `mcp-census --days N` aggregates the same rows per tool, client and surface: calls, owner/reader calls, distinct readers, tool errors, avg/p95/max ms, avg/max result chars, truncations, and argument keys per outcome, never values, hashes or emails. Tool arguments and result evidence are bounded, and the reviewer explicitly marks the external client's prompt/final synthesis/feedback unavailable. It never signs in, sends email, creates traffic, invokes a model grader, or writes evaluator state. Raw output stays only in the active Codex run; durable findings are aggregate and anonymous.
- **Operator reads are private.** Static conversation reports remain available locally (`admin/operator_report.py`). The Studio `/thingy/` dashboard route retired with Studio on 2026-08-28. Any public dashboard still needs stronger owner/admin auth first.
