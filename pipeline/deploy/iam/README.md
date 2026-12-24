# Librarian deployment IAM

GitHub Actions deploys `main` using OIDC. No active AWS CLI session on the Mac
is required. To deploy the committed production code manually:

```sh
gh workflow run deploy.yml --ref main -f scope=code
# Equivalent shortcut (also accepts legacy ARGS="--skip-corpus-upload"):
make librarian-deploy
```

Use `scope=full` only when all corpora need rebuilding/uploading; embedding can
incur Bedrock charges. Pushes still rebuild only affected corpora.
`make librarian-deploy-full` dispatches that full workflow. These commands queue
a run and print its URL; use `gh run watch <run-id> --exit-status` to wait for
acceptance. Commit and push first: GitHub deploys remote `main`, never uncommitted
local files. Direct `uv run --locked python pipeline/deploy/aws.py` remains an
exceptional local operation requiring valid AWS credentials.

## Native HTTP grants

`native-cloudformation.json` is installed as `WeeklyThingLibrarianNativeCloudFormation`
on the existing CloudFormation role. It contains native compute, retained source
bucket, native log-group and edge-policy lifecycle, and since 2026-11-02 the
read, update and tagging (never creation or deletion) of librarian.thingelstad.com's
distribution, its `/mcp` headers policy and its access log, plus `wafv2:GetWebACL`
on the shared `edge` web ACL: CloudFront checks that as the caller on every update
that carries `WebACLId`. CloudFormation's log group read handler lists log groups
and resource policies at account level (`logs:DescribeLogGroups`,
`logs:DescribeIndexPolicies`, `logs:DescribeResourcePolicies`, which name no
single log group), so those three read-only lookups are on `*`. It is separate because
adding it to the existing inline policies exceeds the role's 10 KiB limit.
The OIDC policy adds immutable-source upload, the sole endpoint-policy writer and
candidate health invocation. Existing stateful resources and trust stay unchanged.
See `apps/librarian/infra/NATIVE-WEB.md` for release ordering and rollback.

## Authority

- `deploy.json`: private `code/*`, six corpus/graph objects and the library
  (`artifacts/library.db`, read and written by CI since 2026-10-22), bucket-security
  inspection, current embedding/model smoke checks, the rerank (`bedrock:Rerank`
  and `cohere.rerank-v3-5:0` in us-west-2, since 2026-11-01, so the corpus gate
  scores the order readers get), log retention, and updates to the one stack
  using the exact CloudFormation service role. No direct
  Lambda, DynamoDB, IAM-policy, or bucket-security administration.
- `cloudformation.json`: service control-plane operations for the existing
  Librarian resources. No table-item reads or writes. API and event-source
  mapping identifiers are deliberately pinned to production: replacing those
  resources or creating a CloudFront distribution needs a reviewed
  administrator policy update first.
- `cloudformation-iam.json`: only the application's one role-name family
  (`LibrarianFunctionRole`).
  New roles must have the corresponding reviewed permissions boundary. The
  service role cannot remove boundaries, edit boundary policies, edit itself,
  or edit the OIDC role. Passing roles is restricted to the intended services.
- `runtime-boundary.json`: caps the Lambdas' role at its existing runtime
  permissions. It followed the role down on 2026-12-24: no Bedrock Claude or
  Nova model and no `bedrock:InvokeModelWithResponseStream` (Claude runs on
  the Anthropic API; a revert to Bedrock restores the grants here and in the
  template with the code), and under `artifacts/dispatches/*` only the
  delete that profile deletion makes. `evaluation-boundary.json`, which
  capped `BedrockEvaluationRole`, is gone with that role (it left the stack
  on 2026-12-24, last used 2026-04-28 by a Bedrock model evaluation job
  nothing in the repo starts), and so are the role's three statements in
  `cloudformation-iam.json`. `iam_setup.py` lists its live managed policy,
  `WeeklyThingLibrarianEvaluationBoundary`, in `RETIRED_POLICIES`: `apply`
  deletes a retired policy that nothing is attached to, and `verify` fails
  while one exists. This policy is managed by
  an administrator, outside the application stack. New model permissions must
  be reflected here before a model rollout. The runtime boundary allows
  `secretsmanager:GetSecretValue` on `weekly-thing-librarian-runtime` only
  (the Lambdas' credentials, kept by hand since 2026-10-07). The
  CloudFormation service role may create and update the golden-retrieval
  secret. Its grants on the runtime secret and its read of
  `weekly-thing-librarian-anthropic` date from when the stack wrote the
  runtime secret and are no longer used.
- `github-trust.json`: exact repository/main subjects, including GitHub's
  immutable-ID form, and audience `sts.amazonaws.com`.

The OIDC role's scoped managed policy is also its permissions boundary, so
accidentally attaching a legacy broad policy cannot increase its permissions.

`deploy.json` grants nothing on the publishing bus. Its
`PublishingArrivalReceipts` statement (`librarian` or `thingy`, `received` or
`ping`), applied on 2026-11-02 for Sync's arrival receipts, was removed from
the source when Sync was retired on 2026-12-05, and from the live policy on
2026-12-06 with `setup-oidc.sh deploy-policy` (version v9; `verify` clean).
The service role and boundaries are installed directly in this personal AWS
account; they do not introduce an additional infrastructure stack.

## Apply and independently verify

An administrator session is needed for this one-time setup, not for deployment:

```sh
bash pipeline/deploy/setup-oidc.sh validate --profile cloud-engineer
bash pipeline/deploy/setup-oidc.sh apply --profile cloud-engineer --snapshot-dir /private/tmp/librarian-iam-rollback
bash pipeline/deploy/setup-oidc.sh verify --profile cloud-engineer
```

`apply` validates every permissions document with IAM Access Analyzer and fails
on any finding, saves private IAM rollback metadata outside the repository,
installs application boundaries before delegating their management, installs the
CloudFormation service role, and replaces the OIDC role's legacy attachments.
Last, it deletes each managed policy in `RETIRED_POLICIES` that still exists,
after writing its document to the snapshot, and refuses one that is attached
to anything. `validate` (and so every command that writes) also refuses a
boundary that takes away something the live role still grants, so a narrower
`runtime-boundary.json` is applied only after the deploy that narrowed the
role.
`deploy-policy` validates the same way, then installs only a changed
`deploy.json` as a new default version of `WeeklyThingLibrarianDeployScoped`
and verifies: the step for a reviewed change to CI's access, such as the
library's object on 2026-10-22.
`native-policy` does the same for `native-cloudformation.json`
(`WeeklyThingLibrarianNativeCloudFormation`, on the CloudFormation role), as for
the librarian.thingelstad.com import on 2026-11-02.
`runtime-boundary` does the same for `runtime-boundary.json`
(`WeeklyThingLibrarianRuntimeBoundary`, on the Lambdas' role), as for the
keyword index's read on 2026-11-02. A change to what the Lambdas read needs
both: `deploy-policy` so CI can upload the object, `runtime-boundary` so the
role the stack grants can read it.
`verify` compares live IAM policies and trust with source. Never widen the
standing auditor merely to get past an access denial; use an authorized reader.

Routine deployment checks public-access blocking, versioning, and AES256 bucket
encryption. Bucket creation/hardening is now an explicit administrator operation
(`aws.py --bootstrap-bucket`), rather than a permission available to CI.

## Rollback and acceptance

Before applying, ensure the production workflow is idle and preserve the IAM
snapshot path. Apply only alongside the workflow/script changes that pass the
service role. If a required operation is denied, use the exact CloudTrail action
and resource to correct the reviewed policy, validate again, and retry.

CloudFormation keeps its service role once associated with a stack. Do not delete
that role or try to roll back to a role-less stack. An administrator can restore
its prior inline documents from the snapshot (when it previously existed) or
correct the new service role. Preserve application boundaries and their policies.
As a last-resort recovery, an administrator can restore the old OIDC attachments
from the snapshot and its prior boundary; that temporarily reopens the original
security gap and must be followed by a scoped correction. Do not grant CI the
ability to execute this recovery.

Acceptance includes Access Analyzer, allow/deny IAM simulation, repository gates,
a successful production OIDC code deploy, normal corpus-upload acceptance,
source/live policy equality, healthy API/alarms, and a subsequent natural deploy.
Runtime policy boundaries require checking that the current Lambda
permissions remain allowed before applying them.

## Legacy credentials

Removing unused `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` GitHub secrets
is separate from disabling the `wt-archive` IAM access keys. CI no longer uses
them. The legacy keys must remain active until every actual consumer is migrated.

The September 6 metadata-only inventory found recent `wt-archive` activity from
local Boto3 stack inspection/deployment, AWS CLI log inspection, and Node.js
Bedrock Converse. Librarian's admin/review scripts load `.env`; local `.env`
files in Librarian, Thingy, WT Builder, and the weekly site contain AWS key
variable names. This does not establish that those files hold the same key.
No key values were inspected or compared. Exact consumer attribution and
replacement authentication remain prerequisites to IAM-key retirement.

This checkout's local `.env` now selects `AWS_PROFILE=cloud-engineer`, with its AWS key
settings removed. The example configuration uses the same pattern. Local Python
tools that load `.env` resolve that profile; for tools that do not load it (such
as the Node quality benchmark), explicitly prefix the command with
`AWS_PROFILE=cloud-engineer`. Verify the operator session with:

```sh
aws sts get-caller-identity --profile cloud-engineer
```

Local tools require a valid operator session. Avoid exporting AWS access-key
variables alongside the profile: those can override profile credentials in the
[AWS credential chain](https://docs.aws.amazon.com/boto3/latest/guide/credentials.html).
Do not copy the local profile setting into GitHub Actions, which supplies its
own temporary OIDC credentials. `make librarian-deploy` continues to work without
a local AWS session. Unattended local work needs its own approved authentication
path or migration to GitHub Actions; GitHub OIDC does not authenticate Mac
processes. Other repositories' credentials and the shared IAM key remain pending
consumer attribution and retirement.
