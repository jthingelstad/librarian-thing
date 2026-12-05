# apps/librarian/ — Thingy

The AWS Lambda agent that answers reader questions against Jamie Thingelstad's published archive: The Weekly Thing, thingelstad.com, and Another Thing. "Librarian" is the system name in code; **Thingy** is the product name shown to users.

> Operational memory for editing this stack lives in [`AGENTS.md`](AGENTS.md). Full runtime guide — IAM cleanup plan, retrieval architecture, Tinylytics events, deployment checklist — is at [`../../reference/librarian.md`](../../reference/librarian.md).

## What it is

Three Lambdas behind one CloudFormation stack:

- **Auth Lambda** (REST via API Gateway) — handles Buttondown subscriber lookup, Fastmail/JMAP magic-link login, HMAC-signed session tokens, conversation list/get/create/rename/delete, profile updates, and per-answer feedback reactions.
- **Stream Lambda** (Function URL, response streaming) — handles `/chat` (SSE-streamed agent loop with server-side conversation history), `/welcome`, `/feedback`, `/retrieve` (hybrid JSON retrieval used by `wt-builder` for Echoes and other compose-time helpers), and `/mcp` (the MCP server binding the same tool registry for external AI clients).
- **Eval Lambda** (DynamoDB Stream trigger) — reviews updated server-side conversations out of band and writes summary/quality metadata back to DynamoDB.

> Historical note: the Dispatch feature was removed 2026-08; old dispatch rows expire via TTL.

The Q&A intelligence lives entirely here. Retrieval is **hybrid** against a pre-embedded corpus in S3: TF-IDF lexical and Bedrock Cohere cosine both run on every query (filters applied in-scan), reciprocal-rank fusion merges them, and Cohere rerank orders the fused pool (up to 100 candidates); it degrades to lexical-only if embedding fails. Generation is Claude Sonnet via Bedrock Converse (cross-region inference profile, tool use enabled).

## Layout

```
apps/librarian/
├── README.md         ← this file
├── AGENTS.md         ← operational memory
├── contracts/        ← generated, versioned client contract artifacts
├── lambda/           ← Node.js Lambda code (runtime: Node 24, arm64)
│   ├── chat/         ← Stream Lambda — /chat, /welcome, /retrieve
│   │   ├── handler.mts    (streaming entrypoint)
│   │   └── runtime.mts    (agent loop and routes)
│   ├── auth/         ← Auth Lambda — /auth, /feedback, conversations
│   ├── eval/         ← Eval Lambda — conversation reviews
│   ├── shared/       ← AWS clients, retrieval, Bedrock streaming, sessions
│   ├── prompts/      ← editable system prompts (packaged into both deployment artifacts)
│   └── tests/        ← Node tests
├── infra/
│   └── cloudformation.yaml   ← full stack: Lambdas, API Gateway, DynamoDB, IAM, CloudWatch
└── admin/            ← operator scripts for the live stack
```

## Deploy

Always via `make librarian-deploy` or `uv run --locked python pipeline/deploy/aws.py`.
The deploy script must run through the locked uv environment so dependencies such as
`boto3` and `python-dotenv` are available; do not invoke it with bare system Python.

```bash
# Code + infra only (skip the slow + paid corpus reupload) — the default for code changes
make librarian-deploy ARGS="--skip-corpus-upload"

# Full deploy (rebuilds + embeds + uploads Weekly Thing, blog, podcast, reference and links corpora)
make librarian-deploy

# Run Node tests
npm --prefix apps/librarian/lambda test
```

CI auto-detects code/infra changes in `apps/librarian/` and runs the deploy step from `.github/workflows/deploy.yml`. Manual deploys are for local validation before commit.

Corpus build/upload is source-specific but treated as one API concern:

- Weekly Thing corpus + graph: `pipeline/deploy/upload_corpus.py`
- thingelstad.com blog corpus: `pipeline/deploy/upload_blog_corpus.py`
- Another Thing podcast corpus: `pipeline/deploy/upload_podcast_corpus.py`
- Reference base (site pages, FAQ, Things I've built, thingelstad.com's pages,
  reference documents; searched by every retrieval, never a filter):
  `pipeline/deploy/upload_reference_corpus.py`
- Links corpus (Linking Things, every public link Jamie has saved; read only
  when a request names source kind `link`): `pipeline/deploy/upload_links_corpus.py`

New content arrives through the library round (`Librarian — Library Round` in
Actions, and the Library Agent on the Mac). It pulls micro.blog, weekly's issue
pages, the podcast, Things I've built, Linking Things' saved links and the reference documents in
`reference-documents/` into the library (`library.db` in S3), and starts the
production workflow when a corpus is stale. Unpublished reference documents
never pass through git: Jamie places them in the library's
`reference-unpublished/` folder by hand (see `reference-documents/README.md`).

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health` | none | Health check (returns model versions) |
| POST | `/chat` | session token (bearer or `__Host-thingy_session` cookie) | SSE-streamed agent answer with tool use and server-side history |
| POST | `/welcome` | session token (bearer or cookie) | Agentic contextual welcome for authenticated users |
| POST | `/mcp` | OAuth bearer token (`archive:read`) | MCP streamable HTTP endpoint binding the archive tool registry |
| POST | `/tools` | session token (bearer or cookie) | WebMCP page-tool door: `list`/`call` over the archive-read tools (no fetch_page), own `web_tools` quota; reached by the Thingy web app same-origin as `/api/tools` |
| POST | `/retrieve` | retrieval secret (body) | JSON hybrid retrieval — top-K archive passages, used by `wt-builder` |
| POST | `/feedback` | session token (bearer or cookie) | Per-answer reactions plus optional comments |
| POST | `/auth` | none / session token | Sign-in codes, subscriber checks/subscribe, session refresh, profile updates |
| POST | `/conversations` | session token (bearer or cookie) | Conversation list/get/create/list/get/create/rename/share/unshare/delete (plus the public `GET /share/{token}` snapshot) |
| POST | `/memory` | session token (bearer or cookie) | Thingy profile fetch and profile deletion (`get`, `delete_profile`; `refresh_profile` is a legacy no-op) |
| GET | `/.well-known/oauth-authorization-server` | none | OAuth 2.1 authorization-server metadata (RFC 8414) |
| GET | `/.well-known/oauth-protected-resource` | none | OAuth protected-resource metadata (RFC 9728) |
| POST | `/register` | none (rate limited) | OAuth dynamic client registration (RFC 7591 subset, public clients only) |
| GET/POST | `/authorize` | emailed sign-in code | OAuth authorization pages: email, code, consent, then redirect with an auth code |
| POST | `/token` | PKCE (public client) | OAuth token endpoint: `authorization_code` + PKCE and rotating `refresh_token` grants |
| GET | `/`, `/favicon.ico` | none | thingelstad.com MCP identity page and Thingy favicon (MCP clients fetch these for the connector icon) |

## OAuth authorization server (MCP surface)

The auth Lambda doubles as an OAuth 2.1 authorization server for the live MCP
server on the stream Lambda (`/mcp`, streamable HTTP, stateless).
Public clients register dynamically, authorize with PKCE (`S256` only), and
readers verify with the same emailed six-digit Thingy sign-in code before a
consent screen issues the code. Access tokens last an hour; refresh tokens
rotate with family-wide revocation on reuse. All records live in the shared
DynamoDB table with secrets stored as SHA-256 hashes; the supported scope is
`archive:read`. The issuer defaults to `https://librarian.thingelstad.com`
(override with `LIBRARIAN_OAUTH_ISSUER`).

## Versioned client contract

The backend source of truth is `lambda/shared/librarian-contract.mts`. It generates
`contracts/librarian-api.json` plus a SHA-256 sidecar. Thingy fetches the published
artifact, verifies the checksum, and generates its runtime validators and TypeScript
types from that single source. Both API front doors advertise
`x-librarian-contract-version`, and clients may send the same header to negotiate
compatibility. Requests without a version remain supported for older deployed clients;
an explicit unsupported version receives `409`.

```bash
npm --prefix apps/librarian/lambda run contract:generate
# In the Thingy checkout:
npm --prefix web run contract:sync
```

The current contract is `4.8.0`; the server still answers majors `2`, `3`, and `4`
during client transitions. Contract changes are additive within a major; a
breaking endpoint or SSE event change must introduce a new major artifact
rather than weakening the existing schema.

## Published MCP surface

`contracts/mcp-surface.json` (plus a SHA-256 sidecar) is the MCP server, publicly the
thingelstad.com MCP (serverInfo.title; the machine name `librarian` stays), as a client
sees it: the tools exactly as `tools/list` declares them, which doors offer each,
retired tools, resources and templates, prompts with their rendered call sequence,
error codes with next steps, the result cap, budgets, OAuth facts, and the server
instructions. `lambda/scripts/export-mcp-surface.mjs` builds it from the compiled
modules, and it carries the semver server version only (no `+tools.<fingerprint>`),
so it changes only when the surface does. Thingy vendors it and renders
`/connect/reference/` from it.

```bash
npm --prefix apps/librarian/lambda run mcp-surface:export
npm --prefix apps/librarian/lambda run mcp-surface:check   # part of verify
# In the Thingy checkout:
npm --prefix web run mcp-surface:sync
```

Re-export after any change to a tool spec, prompt, resource, error code, limit,
budget, or OAuth lifetime; `verify` fails while the artifact is stale.

## Tech stack

- **Node 24** (arm64) — Lambda runtime
- **AWS SDK v3** — `@aws-sdk/client-bedrock-runtime`, `client-bedrock-agent-runtime`, `client-dynamodb`, `client-s3`
- **Bedrock** — Cohere `embed-v4:0` at 1024 (the `us.` cross-region profile), Cohere `rerank-v3-5:0` (us-west-2), Claude Sonnet 4.6 (cross-region inference)
- **DynamoDB** — conversation log, rate limits, per-user profile row
- **S3** — pre-embedded corpus, graph artifacts
- **API Gateway** + **Lambda Function URL** (response streaming) — two HTTP front doors; the Eval Lambda is event-driven by DynamoDB Streams

## Environment

Settings are set in CloudFormation at deploy time. Credentials are not: they live in the `weekly-thing-librarian-runtime` secret, which Jamie keeps by hand in Secrets Manager, and the Lambdas read it at cold start. The full list is in [`AGENTS.md`](AGENTS.md). The headline secrets:

- `SESSION_SECRET` — HMAC signing key for session tokens
- `LIBRARIAN_RETRIEVE_SECRET` — shared secret for trusted `/retrieve` clients
- `BUTTONDOWN_API_KEY` — subscriber email verification
- `FASTMAIL_JMAP_TOKEN` — optional Fastmail JMAP token used to send Thingy magic-link login emails from `thingy@thingelstad.com`
- `THINGY_TINYLYTICS_EMAIL_SITE_UID` — optional Tinylytics site UID override for email tracking pixels; defaults to Thingy's public site UID

Public Thingy email sessions always require possession-based magic-link authentication before minting a token. There is no direct-session deploy flag. Session tokens last 30 days and slide (capped at 90 days from the original sign-in): every visit re-mints via `refresh_session`, which also re-verifies Buttondown entitlements when they near staleness (entitlements are trusted for nine days, independent of the session length) (a lapsed subscription gets 401 and must sign in again).

## Tools, matching, and evals

The agent binds a 23-tool registry (`lambda/shared/archive-tools.mts`); 18
tools carry published schemas and human display titles
(`prompts/tool-titles.json`) and are exposed identically over MCP. All
lexical filtering runs through one canonical matcher — semantics, the alias
table, and mode rules are specified in [`MATCHER.md`](MATCHER.md). A
three-layer eval (matcher fixtures, response invariants, known answers with
a committed recall baseline in `lambda/eval/baseline.json`) runs on every
deploy and blocks it on failure. Tool responses carry `server_version`
(`1.1.0+tools.<fingerprint>`) so clients can detect a stale cached
tools/list. Live reach: `fetch_page`, which reads only Jamie's own sites (www, weekly, another, thingy), for posts too new to be in the archive.
Per-reader daily quotas: chat 50, MCP tool calls 500, share links 20/hr
(doubled for supporting members; owner exempt).

## Conversation modes

Mode availability is encoded in the signed session token as entitlements and enforced by both conversation creation and chat:

| Mode | Entitlement | Who gets it |
|---|---|---|
| `thingy` | `reader` | Any active subscriber |
| `research_guide` | `supporting_member` | Premium/supporting subscribers or `thingy-supporting-member` tag |
| `thought_partner` | `owner` | Jamie's owner email/hash or `thingy-owner` tag |
| `trusted_circle` | `trusted_circle` | `thingy-trusted-circle`, `thingy-family`, or `thingy-close-friends` tag |

The `admin/` directory has its own [`README.md`](admin/README.md) for operator reporting and live-stack tooling.

## Related reading

- [`AGENTS.md`](AGENTS.md) — operational memory (Bedrock model gotchas, retrieve internals, conventions)
- [`../../reference/librarian.md`](../../reference/librarian.md) — full runtime guide
- `wt-builder`'s `src/server/integrations/librarian.ts` — WT Builder's client for the `/retrieve` endpoint (workshop_bot's client retired with Studio, 2026-08-28)
