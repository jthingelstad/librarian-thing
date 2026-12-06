# The thingelstad.com MCP at mcp.thingelstad.com

Plan, 2026-12-06. Phases 0 to 4 were built the same day (see "Phases"); the
"Where it stands today" section is the state before them. Jamie asked for the shape, then
answered the first round of calls the same day:

> I'd like to frame up moving it to a standalone capability, still with
> authentication by email ... authenticated independent of Thingy, and it would
> be at mcp.thingelstad.com.

> I really like this direction -- it makes the MCP endpoint independent of ANY
> project I have, it's own project… and that means I can enhance and improve it
> easier.

> Lets also use this as a time to create an MCP "next gen"… MCP has evolved…
> what is the BEST representation of MCP I could have?

## Decided (Jamie, 2026-12-06)

1. **The gate stays.** An active or premium Weekly Thing subscriber, or Jamie.
2. **Mail comes from `mcp@thingelstad.com`, sent through SES.** Jamie: "do this
   right and finally add SES as a sender of email for thingelstad.com… using
   Fastmail for automated email isn't great."
3. **Separate sign-ins.** The MCP has its own accounts. It does not share
   Thingy's.
4. **Listed** in `sites.json` and as a thing on Things I've built. It stays out
   of the sites strip.
5. **Renamed.** `serverInfo.name` changes from `librarian` to `thingelstad`
   (section 5 explains why that name).

The second round, the same day:

- **A.** The new repo is public.
- **B.** The first two MCP Apps are the source card and the photo strip.
- **C.** The MCP Registry listing comes after phase 4.
- **D.** SES goes ahead ("Approved: add SES DKIM and bounce.thingelstad.com MAIL
  FROM records to the thingelstad.com zone stack, apex SPF unchanged"). Phase 0
  is done; section 3 has what was built.
- **thingelstad.com has four senders**, all to be kept: Fastmail (people),
  Buttondown through Mailgun and Postmark (the newsletter), and now SES (sites
  and services). `mcp@thingelstad.com` is handled in Fastmail.

## In one paragraph

The thingelstad.com MCP becomes its own project. It gets its own repo
(`thingelstad.com/mcp.thingelstad.com`), its own stack, its own accounts and
sign-in, and its own mail. `mcp.thingelstad.com` has a page saying what the MCP
is, the connect guide, the tool reference and an account page.
`mcp.thingelstad.com/mcp` is the endpoint, built on the current protocol
(2026-07-28) and still answering older clients. The Librarian stops being an MCP
server. It becomes a backend the MCP calls through a versioned, IAM-signed tool
contract, the same way WT Builder calls `/retrieve`. Protocol upgrades, sign-in,
accounts, UI and listings then ship in the MCP's repo without touching the
corpus deploy gate. Later, the MCP can put other backends behind the same door.

## Where it stands today

- **Endpoint.** `librarian.thingelstad.com/mcp`, a hand-written stateless
  JSON-RPC server inside the Librarian's archive Lambda (`shared/mcp.mts`).
- **Protocol.** It speaks 2025-06-18 and 2025-03-26. Two revisions have shipped
  since: 2025-11-25 and 2026-07-28.
- **Sign-in.** An OAuth server on the Librarian's auth Lambda, with issuer
  `librarian.thingelstad.com`, dynamic registration and PKCE. The email step
  checks Buttondown for an active Weekly Thing subscription and sends a
  six-digit code through Fastmail from `thingy@`. The pages say "Sign in to
  Thingy".
- **Account.** It is Thingy's: the `user#<email hash>` partition holds the
  conversations, quotas, MCP connections and MCP audit rows. Connections are
  managed in Thingy under Profile > MCP connections.
- **Size.** About 4,200 lines are MCP-only: `mcp.mts`, `mcp-resources`,
  `mcp-prompts`, `mcp-connections`, `mcp-registered-clients`,
  `mcp-audit-store`, `photo-view`, `oauth-store`, `oauth-routes` and
  `authorize-turnstile`.
- **Already done.** The tool registry is the Librarian's own. Thingy's chat runs
  it in-process. The 2.14.0 rename (2026-12-05) gave the server its public name,
  and Linking Things retired its own MCP into this one the same day.

## 1. Architecture: its own project

| | `mcp.thingelstad.com` (new repo, own stack) | librarian-thing |
|---|---|---|
| Owns | The protocol, the OAuth server, accounts, sign-in mail, quotas, audit, the pages, the server card, UI apps, registry listing, server instructions and prompts | The library, corpora, retrieval, and the tools themselves: their behaviour, specs and limits |
| Serves | `/`, `/connect/`, `/tools/`, `/account/` (static, S3) · `/mcp`, `/authorize`, `/token`, `/register`, `/.well-known/*`, `/api/*` (its own Lambda) | `/retrieve`, `/auth`, `/chat`, `/welcome`, `/feedback`, and the new tool contract |
| Data | Its own DynamoDB table: accounts, OAuth clients, codes and token families, connections, audit, quotas | Unchanged, except that MCP rows go away at retirement |

**The seam is the Librarian's tool contract.** The Librarian already has a
list/call door over its registry: `/tools`, which Thingy's WebMCP page tools
use. It gains a service mode, `tools/v1`:

- `list` returns the published specs and their fingerprint.
- `call` takes a tool name, its arguments, and a caller with an opaque account
  id and entitlements. It returns the tool's structured result or a coded
  error.

The Librarian keeps doing what it does today for each call: argument
validation, `TOOL_LIMITS`, the matcher and the corpora. Requests are signed with
IAM (SigV4). The MCP Lambda's role is allowed to invoke the archive endpoint, so
there is no shared secret to keep. Versioning follows `/retrieve`: additions are
minor, breaking changes are major, and pinned tests on both sides.

**What moves across the seam:**

- **To the MCP project:** the protocol layer; result rendering (the 48,000
  character cut, `structuredContent`); `view_photo` (MCP presentation: it returns
  image blocks from the allowlisted archive hosts); resources and prompts; server
  instructions; quotas and the audit census. Improve Thingy's `mcp-census` reads
  the MCP's table instead.
- **Stays in the Librarian:** every archive tool, its spec text (the Librarian
  knows what its tools do) and its eval gate.

**As built (phase 1, 2026-12-06): rendering stayed in the Librarian.** The
structural cut is tool knowledge: which list pages, the narrowing hint for each
tool, `next_offset`, the absolute URLs. Written again in the MCP it would drift
from the tools it describes. So `call` takes `render: {max_chars,
server_version}` from the MCP and returns the rendered text and
`structuredContent` under that budget, stamped with the MCP's version; the MCP
still decides the budget and serves the result as is. `call` also returns an
`outcome` (`ok`, `tool_error`, `invalid_arguments`, `failed`), so the MCP spends
no quota on a call whose arguments were refused. The contract is in
`apps/librarian/lambda/shared/tools-v1.mts`, and `apps/librarian/AGENTS.md`
("tools/v1") describes it.

**What this buys.** A protocol revision, a new sign-in method, MCP Apps or a
registry listing becomes a deploy of a small repo, not a Librarian release
behind the corpus gate. The MCP can later front other backends through their own
contracts (Things I've built, Linking Things), so "everything on
thingelstad.com" never routes through the archive.

**What it costs:**

- One network hop per tool call. That is milliseconds against a retrieval that
  embeds and reranks.
- One more stack, made of one Lambda, one table, one distribution, one
  certificate and one record. Pennies a month.
- No new alarm. The MCP's health joins otto-ops `config/cloud-metrics.yaml`
  only if it is ever really needed.

**Lambda shape.** Copy the Librarian's native HTTP pattern and its protected
rollback revisions, so both stacks release the same way. The repo is public like
librarian-thing (call A): nothing in it is secret, and secrets live in the
stack's runtime secret.

## 2. Sign-in: its own accounts

- **Account id.** A hash of the verified email, in the MCP's own table. It
  shares nothing with Thingy's partition. Deleting a Thingy profile no longer
  touches MCP connections, and the reverse is also true.
- **Membership.** The same Buttondown check as today: `active` or `premium`, or
  Jamie, who is never sent to Buttondown. The nine-day re-check on refresh
  carries over unchanged. Quotas carry over as they are: 500 calls a day,
  doubled for supporting members, Jamie exempt. The MCP gets its own Buttondown
  API key in its runtime secret, which Jamie places. No agent reads a secret
  value.
- **The email step.** A six-digit code from `mcp@thingelstad.com` through SES,
  on pages that say "Sign in to the thingelstad.com MCP" in the shared
  `tokens.css` look. The page uses Turnstile: a widget on
  `mcp.thingelstad.com` with actions `mcp-signin` and `mcp-account`, and an
  `observe` then `enforce` mode, as the other sites have.
- **The account page.** Signed in with the same code flow and a
  `__Host-mcp_session` cookie on `mcp.thingelstad.com`. It lists connections
  with a request log for each, a way to disconnect, apps set up by hand with a
  client ID (AWS DevOps Agent), and "delete my account".
- **Not carried.** Thingy's MCP panel and `delete_profile`'s MCP sweep. Thingy
  points to `mcp.thingelstad.com` instead.

## 3. Mail: SES for thingelstad.com (done 2026-12-06)

SES already sent in production for poapkings.com, roadsignmath.xyz and
yourversionnumber.com: 50,000 a day, healthy. thingelstad.com is now the fourth
domain identity. It joins Fastmail and Buttondown (Mailgun and Postmark), which
both stay.

- **Owner.** The `EmailIdentity` resource in projects-sysadmin's
  `dns-thingelstad-com-stack.yaml` (commit a4ab2d7). It uses Easy DKIM (RSA
  2048) and MAIL FROM `bounce.thingelstad.com`. It has no configuration set yet,
  like the other three domains. It lives in the zone stack, not a new stack:
  the domain is shared, so no site stack should own it, and projects-sysadmin
  adds no stack without a concrete need.
- **DNS.** In the zone stack's `MailRecords`:
  - three `<token>._domainkey` CNAMEs to `dkim.amazonses.com`, taken from the
    identity's attributes;
  - `bounce` MX `10 feedback-smtp.us-east-1.amazonses.com`;
  - `bounce` TXT `v=spf1 include:amazonses.com -all`.

  The explicit `bounce` MX overrides the zone's wildcard `*` MX for that name.
  SES reported DKIM `SUCCESS` and MAIL FROM `SUCCESS`. 8.8.8.8, 1.1.1.1 and
  9.9.9.9 answered the new records, and the apex MX, SPF and DMARC were
  unchanged.
- **The apex SPF stays as it is.** SES mail passes DMARC (`p=reject`, relaxed)
  on its aligned DKIM signature and on SPF through `bounce`, so
  `v=spf1 … -all` is not touched.
- **Sending.** The MCP role gets `ses:SendEmail` on the identity, conditioned on
  `ses:FromAddress` = `mcp@thingelstad.com`.
- **Replies.** Fastmail receives thingelstad.com mail, and `mcp@thingelstad.com`
  is handled there.
- **Not yet checked.** A real send from SES to Jamie's inbox, confirming that
  DKIM and DMARC pass in the headers. This happens in phase 2 with the first
  sign-in code, or earlier if Jamie wants a test message.
- **Follow-up, not in this plan.** Move the Librarian's `thingy@` codes and
  magic links from Fastmail JMAP to SES as well.

## 4. Next gen: the best MCP we can have

The target is the 2026-07-28 revision, done fully, plus the extensions that
matter for a read-only archive. Everything in this section is spec-driven; the
spec pages were read 2026-12-06.

**Protocol (2026-07-28, dual-era).**

- **Modern requests.** Stateless, with no `initialize`. The version and client
  capabilities arrive in each request's `_meta` and the `MCP-Protocol-Version`
  header, and a mismatch is a 400. `server/discover` is required.
- **Legacy too.** A client that opens with `initialize` gets 2025-11-25 or
  2025-06-18 semantics on the same endpoint. The versioning page calls this
  "dual-era". claude.ai, ChatGPT and Codex are not all on 2026-07-28 yet, so
  legacy support stays for at least the spec's 12-month deprecation window.
- **Results.** Every result carries `resultType: "complete"`. The list results
  and `server/discover` carry `ttlMs` and `cacheScope: "public"`. This replaces
  the current workaround of `serverInfo.version` as a cache key with
  `listChanged: true`.
- **Request headers.** Validate `Mcp-Method` and `Mcp-Name`. A mismatch is a
  400 with error -32020.
- **Other HTTP rules.** Validate `Origin`. GET and DELETE on `/mcp` answer 405.
  No session ids and no SSE resumption. Send `X-Accel-Buffering: no` and SSE
  keep-alive comments on long answers.
- **Ordering and errors.** `tools/list` comes back in a deterministic order.
  Resource-not-found becomes -32602.
- **Deliberately not built.** `subscriptions/listen`: the lists are cacheable
  and the archive has no live events worth pushing. Tasks: tools answer in
  seconds. MRTR elicitation: no tool needs to ask the user anything. Each of
  these is easy to add later in the new repo.

**Authorization (2026-07-28).**

- **Client ID Metadata Documents first.** The server advertises
  `client_id_metadata_document_supported`. A client's id is the https URL of its
  metadata, so claude.ai, ChatGPT and Codex connect with nothing stored per
  client.
- **Dynamic registration stays as a fallback.** The spec deprecates it but keeps
  it, and older clients need it. New registrations must carry
  `application_type`.
- **Clients set up by hand** (DevOps Agent) come from the account page.
- **Tokens are bound to the resource** (RFC 8707). Every token records
  `resource = https://mcp.thingelstad.com/mcp`, and the server refuses any
  token issued for another audience. This is also why the old door's tokens
  are never honoured here, and every client signs in fresh.
- **Challenges and metadata.** The 401 challenge carries `scope="archive:read"`
  and `resource_metadata`. `scopes_supported` is `["archive:read"]`, without
  `offline_access`, which is accepted and dropped as today. The response
  carries RFC 9207 `iss`. Protected-resource metadata follows RFC 9728, and
  authorization-server metadata follows RFC 8414.

**Tools.**

- **Annotations.** Every archive tool is marked `readOnlyHint: true`,
  `idempotentHint: true` and `openWorldHint: false`: it reads a closed archive.
  `fetch_page` stays the one tool with `openWorldHint: true`, even though it is
  limited to Jamie's sites.
- **Schemas.** `outputSchema` and `structuredContent` on every tool, which 2.0.0
  started. JSON Schema 2020-12 is now allowed.
- **Links instead of copies.** Results point at full sources with
  `resource_link` entries (`thingelstad://wt/351`) rather than pasting them.
- **Completions** (`completion/complete`) for the resource templates and prompt
  arguments: issue numbers, topic slugs, years.

**MCP Apps (`io.modelcontextprotocol/ui`, stable since 2026-01-26).** This is
the largest visible step: answers that render as UI inside Claude and ChatGPT,
not as JSON for the model to retell. All of it is read-only, `ui://` resources
with a strict CSP that allows only Jamie's own hosts:

- **Source card.** A Weekly Thing issue, post, episode or saved link, with its
  title, date, image and a link out.
- **Photo strip** for `media_search` and `view_photo`: real images in a gallery
  instead of base64 blocks.
- **Timeline** for `archive_lens`, `compare_eras` and `on_this_day`: years
  across, sources as marks.
- **Issue reader** for one Weekly Thing issue, laid out as it reads on weekly.

These are hand-built in the MCP repo with the shared tokens. Tools keep their
text and structured results, so hosts without Apps lose nothing. The first two
apps are call B.

**Discovery.**

- **Server card** (`io.modelcontextprotocol/server-card`, Final 2026-10-06) at
  `mcp.thingelstad.com/mcp/server-card`. It carries the name, title,
  description, icons, website, repository, the endpoint and the supported
  versions. It never lists tools.
- **The MCP Registry** as `com.thingelstad/mcp`: a `server.json` with one
  `streamable-http` remote. The registry is still in preview. Verifying the
  namespace takes either a TXT on the thingelstad.com apex
  (`v=MCPv1; k=ed25519; p=…`) or a file at
  `https://thingelstad.com/.well-known/mcp-registry-auth`, served with no
  redirect. Listing it publicly is call C.
- **Also published:** `/llms.txt` on the site, and `/.well-known/ai-catalog.json`
  once its format settles. The server-card SEP points to it, but the format is
  not final.

**Observability.** Each call's audit row carries the client (from its CIMD
`client_name`), the protocol era and version, the tool, the argument keys,
timings and the size of the result. It never holds argument values or the
client's conversation, and rows expire after 45 days, as today. W3C
`traceparent` from `_meta` passes through to the Librarian call, so one trace
spans both stacks.

## 5. Names

- **`serverInfo.name` / server-card `name`: `thingelstad`.** It is the domain,
  it matches the claude.ai connector's name, and it reads well as a tool prefix
  (`mcp__thingelstad__search_archive`).
- **Names considered and rejected:**
  - `thingelstad-archive`: it narrows the server just as it grows past the
    archive.
  - `jamie`: it is about a person, not a place.
  - `librarian`: it is the backend's name.
- **Title:** "thingelstad.com MCP".
- **Registry name:** `com.thingelstad/mcp`.
- **Resource scheme:** `librarian://` becomes `thingelstad://`, because every
  client reconnects at the cutover anyway.
- **Unchanged:** source ids (`wt-351`, `blog-…`, `link-…`), because citations
  carry them, and the `archive:read` scope.
- **The Librarian** stays the name of the archive system behind the MCP.

## 6. What else changes

| Where | Change |
|---|---|
| librarian-thing | Add the `tools/v1` service contract (phase 1). At retirement: delete the MCP and OAuth code, the `/mcp` and `/authorize` behaviours and `McpChallengeHeaders`, and the MCP and Turnstile `mcp` settings; turn `/` into a pointer; sweep the `user#` MCP rows; update AGENTS, README, ALIGNMENT and `reference/librarian.md` |
| thingy | Connect pages become 301s to `mcp.thingelstad.com`; the Profile MCP panel is removed (a pointer stays); About, `llms.txt`, the vendored `mcp-surface.json` and `THINGY_SURFACES.md` are updated |
| links.thingelstad.xyz | `THINGELSTAD_MCP` and the `/mcp/` pointer page |
| thingelstad.xyz | A new thing for the MCP; the Thingy and Linking Things records' links |
| shared | A `sites.json` entry (`mcp`, out of the strip); the MCP rows in `flows.json` |
| projects-sysadmin | SES identity and records (done); zone records (`mcp` alias, ACM validation); `ssl-hosts.toml`; edge WAF on the new distribution (the `/register` rule moves with it); `AWS-ACCOUNT.md` |
| otto-ops | The Grafana `edge-waf`, `publishing` and `websites` dashboards |
| Outside git | The Turnstile widget; the Fastmail `mcp@` alias; the Buttondown API key in the runtime secret; a Tinylytics site for the pages (never on the OAuth pages); Jamie's clients: claude.ai, Claude Code, Codex, ChatGPT, OpenClaw and DevOps Agent |
| Unchanged | WT Builder `/retrieve`; weekly's forms; the blog signup form; Release Notes' membership check; Thingy chat and its WebMCP `/tools` |

## Phases

0. **SES for thingelstad.com: done 2026-12-06** (projects-sysadmin a4ab2d7).
   The identity is verified. A real send's DKIM and DMARC are still to be read
   from Jamie's inbox.
1. **The Librarian's `tools/v1` contract** (librarian-thing PR, deploy). It has
   tests pinning list and call, IAM auth and the caller fields. Nothing changes
   for any reader. Built 2026-12-06.
2. **The new project** (new repo, PRs reviewed by Codex). It contains:
   - the stack, DNS and certificate;
   - the dual-era server over `tools/v1`;
   - the OAuth server with CIMD and DCR, and accounts with SES mail;
   - the pages, the account page and the server card.

   Before cutover it must pass the MCP Inspector and a real connect from
   claude.ai, Claude Code and Codex, each on its own protocol era.
3. **Cutover.** Jamie re-points his clients. Thingy, Linking Things, xyz,
   `sites.json` and `flows.json` switch to the new address.
4. **Retire the Librarian's MCP** once Jamie confirms his clients have moved.
   The old `/mcp` answers with a short "moved" page and error, never a redirect:
   MCP clients follow redirects on POST inconsistently.
   **Done 2026-12-06** (Jamie: "Approved: phase 4 of the mcp.thingelstad.com
   plan, retire the Librarian's 'MCP'"). `/mcp` answers 410 (a JSON-RPC error
   naming https://mcp.thingelstad.com/mcp, or a short page for a browser),
   `/authorize` and `/register` 410, `/token` 400 `invalid_grant`, the
   `.well-known` OAuth metadata 404, and `/` is a pointer page. The MCP and
   OAuth code, the `/mcp` and `/authorize` behaviors, `McpChallengeHeaders`,
   the `mcp` quota pool and Turnstile site went, and the MCP rows were swept
   (`apps/librarian/AGENTS.md`, "The retired MCP"). Thingy's Profile meter
   went first. tools/v1 is unchanged.
5. **Next-gen extras in the new repo:** MCP Apps (call B), the registry listing
   (call C), completions and the AI catalog.

## Calls

All answered on 2026-12-06 (see "Decided"). Calls that come up while the
phases are built go here.
