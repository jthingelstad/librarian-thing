# apps/librarian/ — Thingy

The AWS Lambda agent that answers reader questions against Jamie Thingelstad's published archive: The Weekly Thing, thingelstad.com, and Another Thing. "Librarian" is the system name in code; **Thingy** is the product name shown to users.

> Operational memory for editing this stack lives in [`AGENTS.md`](AGENTS.md). Full runtime guide — IAM cleanup plan, retrieval architecture, Tinylytics events, deployment checklist — is at [`../../reference/librarian.md`](../../reference/librarian.md).

## What it is

Three Lambda functions in one CloudFormation stack. HTTP is served by two native Lambda Web Functions behind CloudFront; API Gateway, the older auth and stream functions and the raw Function URL were retired on 2026-10-13:

- **Auth function** (`web-auth`) — handles Buttondown subscriber lookup, Fastmail/JMAP magic-link login, HMAC-signed session tokens, conversation list/get/create/rename/delete, profile updates, and per-answer feedback reactions.
- **Archive function** (`web-archive`, response streaming) — handles `/chat` (SSE-streamed agent loop with server-side conversation history), `/welcome`, `/feedback`, `/retrieve` (hybrid JSON retrieval used by `wt-builder` for Echoes and other compose-time helpers), and `/tools/v1` (the IAM-signed door the thingelstad.com MCP at mcp.thingelstad.com calls for the same tool registry). The Librarian's own `/mcp` retired on 2026-12-06 and answers 410.
- **Eval function** (DynamoDB Stream trigger) — reviews updated server-side conversations out of band and writes summary/quality metadata back to DynamoDB.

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
│   └── cloudformation.yaml   ← full stack: Lambdas, DynamoDB, IAM, CloudWatch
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
| POST | `/tools` | session token (bearer or cookie) | WebMCP page-tool door: `list`/`call` over the archive-read tools (no fetch_page), own `web_tools` quota; reached by the Thingy web app same-origin as `/api/tools` |
| POST | `/retrieve` | retrieval secret (body) | JSON hybrid retrieval — top-K archive passages, used by `wt-builder` |
| POST | `/feedback` | session token (bearer or cookie) | Per-answer reactions plus optional comments |
| POST | `/auth` | none / session token | Sign-in codes, subscriber checks/subscribe, session refresh, profile updates |
| POST | `/conversations` | session token (bearer or cookie) | Conversation list/get/create/list/get/create/rename/share/unshare/delete (plus the public `GET /share/{token}` snapshot) |
| POST | `/memory` | session token (bearer or cookie) | Thingy profile fetch and profile deletion (`get`, `delete_profile`; `refresh_profile` is a legacy no-op) |
| GET | `/`, `/favicon.ico` | none | A pointer page (the archive API behind Thingy; the MCP is at mcp.thingelstad.com) and Thingy's favicon |
| any | `/mcp`, `/authorize`, `/register`, `/token` | none | Retired with the Librarian's own MCP (2026-12-06): 410 naming https://mcp.thingelstad.com/mcp (a JSON-RPC error for MCP clients, a short page for browsers), `/token` 400 `invalid_grant`; never a redirect |
| POST | `/tools/v1` | IAM (SigV4 to the archive live endpoint; never through CloudFront) | The thingelstad.com MCP's door to the tools (`apps/librarian/AGENTS.md`, "tools/v1") |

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

The current contract is `4.20.0`; the server still answers majors `2`, `3`, and `4`
during client transitions. Contract changes are additive within a major; a
breaking endpoint or SSE event change must introduce a new major artifact
rather than weakening the existing schema.

## The retired MCP surface

Until 2026-12-06 `contracts/mcp-surface.json` published the Librarian's own MCP
server as a client saw it, and Thingy vendored it for `/connect/reference/`.
Both went with that server; the thingelstad.com MCP documents itself at
mcp.thingelstad.com. The tool declarations it serves come from `/tools/v1`.

## Tech stack

- **Node 24** (arm64) — Lambda runtime
- **AWS SDK v3** — `@aws-sdk/client-bedrock-runtime`, `client-bedrock-agent-runtime`, `client-dynamodb`, `client-s3`
- **Bedrock** — Cohere `embed-v4:0` at 1024 (the `us.` cross-region profile), Cohere `rerank-v3-5:0` (us-west-2), Claude Sonnet 4.6 (cross-region inference)
- **DynamoDB** — conversation log, rate limits, per-user profile row
- **S3** — pre-embedded corpus, graph artifacts
- **Lambda Web Functions** behind CloudFront (auth, and archive with response streaming) — the two HTTP front doors; the Eval function is event-driven by DynamoDB Streams

## Environment

Settings are set in CloudFormation at deploy time. Credentials are not: they live in the `weekly-thing-librarian-runtime` secret, which Jamie keeps by hand in Secrets Manager, and the Lambdas read it at cold start. The full list is in [`AGENTS.md`](AGENTS.md). The headline secrets:

- `SESSION_SECRET` — HMAC signing key for session tokens
- `LIBRARIAN_RETRIEVE_SECRET` — shared secret for trusted `/retrieve` clients
- `BUTTONDOWN_API_KEY` — subscriber email verification
- `FASTMAIL_JMAP_TOKEN` — optional Fastmail JMAP token used to send Thingy magic-link login emails from `thingy@thingelstad.com`
- `THINGY_TINYLYTICS_EMAIL_SITE_UID` — optional Tinylytics site UID override for email tracking pixels; defaults to Thingy's public site UID

Public Thingy email sessions always require possession-based magic-link authentication before minting a token. There is no direct-session deploy flag. Session tokens last 30 days and slide (capped at 90 days from the original sign-in): every visit re-mints via `refresh_session`, which also re-verifies Buttondown entitlements when they near staleness (entitlements are trusted for nine days, independent of the session length) (a lapsed subscription gets 401 and must sign in again). A refresh marks the session row it replaces to end 60 seconds later; after that the older token refreshes nothing and gets the same answer as a signed-out one. Inside the 60 seconds it still refreshes, so two tabs loading together both stay signed in (`tests/session-refresh.test.mjs`).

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
