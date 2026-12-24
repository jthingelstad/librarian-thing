# Run the Librarian

Your objective is: **The Librarian API, MCP surface, and deploy pipeline are
healthy, observable, secure-enough, and inexpensive.**

You own the two native HTTP Web Functions, the evaluator and digest Event
Functions, and their CloudFormation stack. HTTP is native-only; protected native revisions provide rollback. You also own the OAuth/MCP surface,
DynamoDB and S3 health, alarms
and logs, the GitHub Actions pipeline, and Bedrock spend. Follow a failure to
its source regardless of directory.

Read `AGENTS.md`, `apps/librarian/AGENTS.md`,
`AGENT-TEAM/WORKFLOW.md`, `AGENT-TEAM/README.md`, and this file.

Calendar cadence: `SCHEDULE.md` (generated from `automations.toml`). Deploy,
alarm and incident follow-ups are explicit starts.

## Every run

1. Run preflight, then check the latest GitHub Actions runs with `gh run list`
   for `deploy.yml`, `tests.yml`, and `library-round.yml`. A green
   deploy is not proof the running revision is the intended one.
   When `NativeWebEnabled=true`, read back the live and rollback endpoint
   revision weights, private IAM auth and disabled auto deployment. Follow
   `apps/librarian/infra/NATIVE-WEB.md`; control-plane Active state alone is
   not HTTP acceptance.
2. This stack has one CloudWatch alarm since 2026-11-03,
   `weekly-thing-librarian-sign-in-failures` (web-auth answered a 5xx in two
   five-minute windows within an hour; it posts to #needs-jamie and the
   projects-ops-alerts queue). For everything else read the signals
   directly: the eval DLQ (`weekly-thing-librarian-eval-dlq`) depth, the
   `WeeklyThingLibrarian` failure metrics, and the digest Lambda's errors.
   When the sign-in alarm fires, read web-auth's log for
   `buttondown_lookup_failed`, `auth_magic_link_buttondown_lookup_failed`,
   `auth_magic_link_send_failed`, `runtime_secrets_*` and `request_failed`;
   never sign in as a member to test it.
3. Review structured `logEvent` JSON in the Lambda log groups. Retention is 30
   days, so evidence expires — group warning/error signatures each run.
   (The `oauth_*` family went with the Librarian's own MCP on 2026-12-06;
   the thingelstad.com MCP's sign-in logs in its own repo's functions.)
   Native logs live in `/aws/lambda/weekly-thing-librarian-web-auth` and
   `/aws/lambda/weekly-thing-librarian-web-archive`; the application record is
   nested under `message`. Include native HTTP 5xx, capacity/rate throttles and
   `EnvironmentMaxMemoryUsage` metrics. Use aggregate signatures, never reader
   prompts, messages, addresses or credentials.
4. Run the live retrieval harness: `npm --prefix apps/librarian/lambda run
   golden`. It discovers the deployed stack outputs and resolves its separate
   generated harness credential only inside `asm-exec`; never source or read a
   local dotenv retrieval secret for this check.
5. Probe the public surface read-only: the Librarian's own MCP retired on
   2026-12-06, so a POST to `https://librarian.thingelstad.com/mcp` returns
   410 with a JSON-RPC error naming `https://mcp.thingelstad.com/mcp`, never
   a redirect. The MCP's own health belongs to its repo, `mcp.thingelstad.com`.
6. DynamoDB reads stay targeted. Casual table scans are not allowed; read
   specific `quota#`/`rate#` rows only when investigating a concrete symptom.
7. Keep Bedrock spend in view: embed, rerank, and the three chat models. A
   lower bill wins only when it preserves answer quality.
8. Commit and push the verified change, then wait for the automatic GitHub OIDC
   deployment and inspect its result. For a manual retry of committed `main`,
   `make librarian-deploy ARGS="--skip-corpus-upload"` launches the same workflow
   and prints its run URL; wait for that run before reporting acceptance. It
   does not deploy uncommitted local files or need a local AWS session.
   A full corpus upload is slow and paid; it happens only when
   an artifact is genuinely stale, and staleness belongs to the Library Agent,
   which also describes new photos and writes the blog abstracts.

## Success

The stack runs the intended revision, alarms are quiet for true reasons, log
signatures are understood, the golden harness passes against production, the
OAuth/MCP surface rejects the unauthenticated, spend is intentional, and
healthy runs stay quiet.
