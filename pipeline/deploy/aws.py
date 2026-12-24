"""Package and deploy Thingy to AWS with CloudFormation."""

from __future__ import annotations

import argparse
import hashlib
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

import boto3
import yaml
from botocore.exceptions import ClientError
from dotenv import load_dotenv

REPO = Path(__file__).resolve().parents[2]
STACK_NAME = "weekly-thing-librarian"
TEMPLATE = REPO / "apps" / "librarian" / "infra" / "cloudformation.yaml"
LAMBDA_DIR = REPO / "apps" / "librarian" / "lambda"
LAMBDA_DIST_DIR = LAMBDA_DIR / "dist"
BUILD_DIR = REPO / "tmp" / "librarian_lambda"
ZIP_PATH = REPO / "tmp" / "librarian_lambda.zip"
DEFAULT_LIBRARIAN_BUCKET = "weekly-thing-librarian"
PRIVATE_CODE_PREFIX = "code/auth-lambda"
PRIVATE_CORPUS_KEY = "artifacts/corpus.json"
PRIVATE_GRAPH_KEY = "artifacts/graph.json"
PRIVATE_BLOG_CORPUS_KEY = "artifacts/blog_corpus.json"
PRIVATE_PODCAST_CORPUS_KEY = "artifacts/podcast_corpus.json"
PRIVATE_REFERENCE_CORPUS_KEY = "artifacts/reference_corpus.json"
PRIVATE_LINKS_CORPUS_KEY = "artifacts/links_corpus.json"
PRIVATE_KEYWORD_INDEX_KEY = "artifacts/keyword_index.db"
DEFAULT_ALLOWED_ORIGINS = "https://weekly.thingelstad.com,https://thingy.thingelstad.com,https://www.thingelstad.com,http://localhost:8080,http://127.0.0.1:8080,http://localhost:4178,http://127.0.0.1:4178"


# The account tag standard (projects-sysadmin docs/AWS-TAGS.md). Stack tags
# propagate to every taggable stack resource, so the template carries none.
def standard_tags(managed_by: str) -> dict[str, str]:
    return {
        "Application": "Thingelstad",
        "Project": "librarian",
        "Environment": "production",
        "ManagedBy": managed_by,
        "Repository": "jthingelstad/librarian-thing",
    }


STACK_TAGS = standard_tags("cloudformation")
# The artifact bucket and Lambda log groups are made by this script, outside the stack.
REPOSITORY_TAGS = standard_tags("repository")
# AWS treats lowercase `project` as a different key from `Project`.
RETIRED_TAG_KEYS = frozenset({"project"})
# Replaced lifecycle rules, dropped from the bucket when bootstrap re-applies.
RETIRED_LIFECYCLE_RULE_IDS = frozenset({"transition-bedrock-invocation-logs"})

THINGY_MODEL_ENV_NAMES = (
    "THINGY_DEFAULT_MODEL",
    "THINGY_FAST_MODEL",
    "THINGY_PREMIUM_MODEL",
)
_lambda_dist_ready = False


def thingy_models_from_template() -> dict[str, str]:
    text = TEMPLATE.read_text()
    models: dict[str, str] = {}
    for name in THINGY_MODEL_ENV_NAMES:
        match = re.search(rf"{name}:\s*(\S+)", text)
        if not match:
            raise RuntimeError(f"Could not find {name} in {TEMPLATE}")
        models[name] = match.group(1).strip("'\"")
    return models


ANTHROPIC_MODEL_ID = re.compile(r"^claude-[a-z0-9]+(?:-[a-z0-9]+)*$")


def smoke_test_model(model_id: str, label: str = "model") -> None:
    """Check a Thingy model id before CloudFormation runs.

    Thingy calls the Anthropic API (2026-10), so a Bedrock id here is a
    mistake: refuse it. The CI deploy holds no Anthropic key, so the check
    is the id's shape; with ANTHROPIC_API_KEY set (a local deploy) it also
    looks the model up, a free read that spends no tokens.
    """
    print(f"Checking Anthropic model id for {label} {model_id}...")
    if not ANTHROPIC_MODEL_ID.match(model_id):
        raise RuntimeError(
            f"{label} {model_id!r} is not an Anthropic API model id (e.g. claude-sonnet-4-6). "
            "Re-run with --skip-smoke-test to override."
        )
    api_key = os.environ.get("ANTHROPIC_API_KEY", "")
    if not api_key:
        print("  OK (shape only; no ANTHROPIC_API_KEY to look it up)")
        return
    request = urllib.request.Request(
        f"https://api.anthropic.com/v1/models/{model_id}",
        headers={"x-api-key": api_key, "anthropic-version": "2023-06-01"},
    )
    try:
        with urllib.request.urlopen(request, timeout=15):
            pass
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            raise RuntimeError(
                f"The Anthropic API does not know model {model_id!r}. Re-run with --skip-smoke-test to override."
            ) from exc
        raise
    print("  OK")


def smoke_test_thingy_models(models: dict[str, str]) -> None:
    for label, model_id in models.items():
        smoke_test_model(model_id, label)


def run(args: list[str], cwd: Path = REPO, env: dict[str, str] | None = None) -> None:
    subprocess.run(args, cwd=cwd, check=True, env=env)


def ensure_lambda_dist() -> None:
    global _lambda_dist_ready
    if _lambda_dist_ready:
        return
    run(["npm", "ci", "--no-audit", "--no-fund"], cwd=LAMBDA_DIR)
    run(["npm", "run", "build"], cwd=LAMBDA_DIR)
    _lambda_dist_ready = True


def copy_lambda_source(build_dir: Path) -> None:
    ensure_lambda_dist()
    if build_dir.exists():
        shutil.rmtree(build_dir)
    build_dir.mkdir(parents=True)

    for name in ("package.json", "package-lock.json"):
        shutil.copy2(LAMBDA_DIR / name, build_dir / name)
    run(["npm", "ci", "--omit=dev", "--no-audit", "--no-fund"], cwd=build_dir)

    for name in ("auth", "chat", "eval", "web", "shared", "prompts"):
        shutil.copytree(LAMBDA_DIST_DIR / name, build_dir / name, dirs_exist_ok=True)


def zip_build_dir(build_dir: Path, zip_path: Path) -> None:
    zip_path.parent.mkdir(parents=True, exist_ok=True)
    if zip_path.exists():
        zip_path.unlink()
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in build_dir.rglob("*"):
            if path.is_file():
                archive.write(path, path.relative_to(build_dir))


def package_lambda() -> None:
    copy_lambda_source(BUILD_DIR)
    zip_build_dir(BUILD_DIR, ZIP_PATH)


def upload_file(bucket: str, key: str, path: Path, content_type: str) -> None:
    boto3.client("s3").upload_file(str(path), bucket, key, ExtraArgs={"ContentType": content_type})


def ensure_private_bucket(bucket: str) -> None:
    """Create and harden the private Librarian artifact bucket when needed."""
    s3 = boto3.client("s3")
    region = (
        boto3.session.Session().region_name or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1"
    )
    try:
        s3.head_bucket(Bucket=bucket)
    except s3.exceptions.ClientError as exc:
        status = exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
        code = str(exc.response.get("Error", {}).get("Code", ""))
        if status not in (301, 403, 404) and code not in {"404", "NoSuchBucket", "NotFound"}:
            raise
        if status == 403:
            raise RuntimeError(
                f"Cannot access s3://{bucket}; choose a bucket you own or fix IAM"
            ) from exc
        kwargs = {"Bucket": bucket}
        if region != "us-east-1":
            kwargs["CreateBucketConfiguration"] = {"LocationConstraint": region}
        s3.create_bucket(**kwargs)
        waiter = s3.get_waiter("bucket_exists")
        waiter.wait(Bucket=bucket)

    s3.put_public_access_block(
        Bucket=bucket,
        PublicAccessBlockConfiguration={
            "BlockPublicAcls": True,
            "IgnorePublicAcls": True,
            "BlockPublicPolicy": True,
            "RestrictPublicBuckets": True,
        },
    )
    s3.put_bucket_versioning(Bucket=bucket, VersioningConfiguration={"Status": "Enabled"})
    s3.put_bucket_encryption(
        Bucket=bucket,
        ServerSideEncryptionConfiguration={
            "Rules": [
                {
                    "ApplyServerSideEncryptionByDefault": {"SSEAlgorithm": "AES256"},
                    "BucketKeyEnabled": False,
                }
            ]
        },
    )
    try:
        current_tags = s3.get_bucket_tagging(Bucket=bucket).get("TagSet", [])
    except s3.exceptions.ClientError as exc:
        if exc.response.get("Error", {}).get("Code") != "NoSuchTagSet":
            raise
        current_tags = []
    s3.put_bucket_tagging(
        Bucket=bucket,
        Tagging={
            "TagSet": [
                *[
                    tag
                    for tag in current_tags
                    if tag.get("Key") not in REPOSITORY_TAGS
                    and tag.get("Key") not in RETIRED_TAG_KEYS
                ],
                *[{"Key": key, "Value": value} for key, value in REPOSITORY_TAGS.items()],
            ]
        },
    )
    managed_lifecycle_rules = [
        {
            "ID": "expire-old-lambda-packages",
            "Status": "Enabled",
            "Filter": {"Prefix": "code/"},
            "Expiration": {"Days": 30},
            "NoncurrentVersionExpiration": {"NoncurrentDays": 30},
        },
        # Bedrock writes every prompt and response here, Thingy chats included.
        # A month is enough to debug with; nothing keeps them longer (Jamie,
        # 2026-09-24).
        {
            "ID": "expire-bedrock-invocation-logs",
            "Status": "Enabled",
            "Filter": {"Prefix": "logs/invocations/"},
            "Expiration": {"Days": 30},
            "NoncurrentVersionExpiration": {"NoncurrentDays": 1},
        },
        {
            "ID": "expire-thingy-dispatch-artifacts",
            "Status": "Enabled",
            "Filter": {"Prefix": "artifacts/dispatches/"},
            "Expiration": {"Days": 90},
            "NoncurrentVersionExpiration": {"NoncurrentDays": 30},
        },
        # Every corpus build replaces corpus.json and blog_corpus.json; the
        # replaced copies had grown to 32 GB against 2 GB of current files.
        # Any build can be regenerated from source.
        {
            "ID": "expire-replaced-corpus-builds",
            "Status": "Enabled",
            "Filter": {"Prefix": "artifacts/"},
            "NoncurrentVersionExpiration": {"NoncurrentDays": 30},
        },
        {
            "ID": "clean-up-uploads-and-delete-markers",
            "Status": "Enabled",
            "Filter": {"Prefix": ""},
            "Expiration": {"ExpiredObjectDeleteMarker": True},
            "AbortIncompleteMultipartUpload": {"DaysAfterInitiation": 7},
        },
    ]
    try:
        current_lifecycle_rules = s3.get_bucket_lifecycle_configuration(Bucket=bucket).get(
            "Rules", []
        )
    except s3.exceptions.ClientError as exc:
        if exc.response.get("Error", {}).get("Code") != "NoSuchLifecycleConfiguration":
            raise
        current_lifecycle_rules = []
    managed_ids = {rule["ID"] for rule in managed_lifecycle_rules} | RETIRED_LIFECYCLE_RULE_IDS
    s3.put_bucket_lifecycle_configuration(
        Bucket=bucket,
        LifecycleConfiguration={
            "Rules": [
                *[rule for rule in current_lifecycle_rules if rule.get("ID") not in managed_ids],
                *managed_lifecycle_rules,
            ]
        },
    )


def verify_private_bucket(bucket: str) -> None:
    """Routine deployment inspects security settings without changing them."""
    s3 = boto3.client("s3")
    s3.head_bucket(Bucket=bucket)
    block = s3.get_public_access_block(Bucket=bucket)["PublicAccessBlockConfiguration"]
    required = ("BlockPublicAcls", "IgnorePublicAcls", "BlockPublicPolicy", "RestrictPublicBuckets")
    if not all(block.get(key) is True for key in required):
        raise RuntimeError("Librarian bucket must block all public access; repair as administrator")
    if s3.get_bucket_versioning(Bucket=bucket).get("Status") != "Enabled":
        raise RuntimeError("Librarian bucket versioning must be enabled; repair as administrator")
    rules = s3.get_bucket_encryption(Bucket=bucket)["ServerSideEncryptionConfiguration"]["Rules"]
    if not any(
        rule.get("ApplyServerSideEncryptionByDefault", {}).get("SSEAlgorithm") == "AES256"
        for rule in rules
    ):
        raise RuntimeError("Librarian bucket must use AES256 encryption; repair as administrator")


def stack_template(body: str, bucket: str) -> dict[str, str]:
    """Use the private code bucket above CloudFormation's 51,200-byte inline limit."""
    data = body.encode("utf-8")
    if len(data) <= 51_200:
        return {"TemplateBody": body}
    key = f"code/templates/{hashlib.sha256(data).hexdigest()}.yaml"
    boto3.client("s3").put_object(
        Bucket=bucket, Key=key, Body=data, ContentType="application/x-yaml"
    )
    # Content-addressed templates use the existing artifact permissions. The
    # CloudFormation execution role reads them; no public or presigned URL.
    return {"TemplateURL": f"https://{bucket}.s3.us-east-1.amazonaws.com/{key}"}


def deploy_stack(
    *,
    stack_name: str,
    bucket: str,
    code_key: str,
    corpus_key: str,
    graph_key: str,
    blog_corpus_key: str,
    podcast_corpus_key: str,
    reference_corpus_key: str,
    links_corpus_key: str,
    keyword_index_key: str,
    allowed_origin: str,
    thingy_magic_link_from_email: str,
    thingy_magic_link_base_url: str,
    thingy_effort: str,
    log_level: str,
    auth_rate_limit_max: str,
    turnstile_mode_weekly: str,
    cloudformation_role_arn: str | None,
    native_parameters: list[dict] | None = None,
) -> dict[str, str]:
    cloudformation = boto3.client("cloudformation")
    body = TEMPLATE.read_text(encoding="utf-8")

    # Credentials are not parameters: the Lambdas read them from the
    # hand-kept weekly-thing-librarian-runtime secret, so a deploy carries none.
    try:
        existing = cloudformation.describe_stacks(StackName=stack_name)["Stacks"][0]
        previous_keys = {p["ParameterKey"] for p in existing.get("Parameters", [])}
        exists = True
    except cloudformation.exceptions.ClientError:
        exists = False

    parameters = [
        {"ParameterKey": "AllowedOrigin", "ParameterValue": allowed_origin},
        {"ParameterKey": "CodeBucket", "ParameterValue": bucket},
        {"ParameterKey": "CodeKey", "ParameterValue": code_key},
        {"ParameterKey": "CorpusBucket", "ParameterValue": bucket},
        {"ParameterKey": "CorpusKey", "ParameterValue": corpus_key},
        {"ParameterKey": "GraphKey", "ParameterValue": graph_key},
        {"ParameterKey": "BlogCorpusKey", "ParameterValue": blog_corpus_key},
        {"ParameterKey": "PodcastCorpusKey", "ParameterValue": podcast_corpus_key},
        {"ParameterKey": "ReferenceCorpusKey", "ParameterValue": reference_corpus_key},
        {"ParameterKey": "LinksCorpusKey", "ParameterValue": links_corpus_key},
        {"ParameterKey": "KeywordIndexKey", "ParameterValue": keyword_index_key},
        {"ParameterKey": "LogLevel", "ParameterValue": log_level},
        {"ParameterKey": "AuthRateLimitMax", "ParameterValue": auth_rate_limit_max},
        {"ParameterKey": "TurnstileModeWeekly", "ParameterValue": turnstile_mode_weekly},
        {
            "ParameterKey": "ThingyMagicLinkFromEmail",
            "ParameterValue": thingy_magic_link_from_email,
        },
        {"ParameterKey": "ThingyMagicLinkBaseUrl", "ParameterValue": thingy_magic_link_base_url},
        {"ParameterKey": "ThingyEffort", "ParameterValue": thingy_effort},
    ]
    # Preserve every native setting on routine code/corpus deployments. Omitting
    # a parameter resets it to its template default and can disable compute.
    supplied = {entry["ParameterKey"] for entry in native_parameters or []}
    if exists:
        for key in yaml.safe_load(body.split("Conditions:")[0])["Parameters"]:
            if key.startswith("Native") and key not in supplied and key in previous_keys:
                parameters.append({"ParameterKey": key, "UsePreviousValue": True})
    parameters.extend(native_parameters or [])
    stack_options = {
        **stack_template(body, bucket),
        "Parameters": parameters,
        "Capabilities": ["CAPABILITY_IAM"],
        # The full set: UpdateStack replaces the stack's tags, dropping retired keys.
        "Tags": [{"Key": key, "Value": value} for key, value in STACK_TAGS.items()],
    }
    if cloudformation_role_arn:
        stack_options["RoleARN"] = cloudformation_role_arn

    if exists:
        try:
            cloudformation.update_stack(
                StackName=stack_name,
                **stack_options,
            )
            waiter_name = "stack_update_complete"
        except cloudformation.exceptions.ClientError as exc:
            if "No updates are to be performed" in str(exc):
                return stack_outputs(cloudformation, stack_name)
            raise
    else:
        cloudformation.create_stack(
            StackName=stack_name,
            **stack_options,
        )
        waiter_name = "stack_create_complete"

    try:
        cloudformation.get_waiter(waiter_name).wait(StackName=stack_name)
    except Exception:
        # Surface the actual resource failures - the waiter error alone only
        # says the stack rolled back, which is undiagnosable from CI logs.
        try:
            events = cloudformation.describe_stack_events(StackName=stack_name)["StackEvents"]
            for event in events[:40]:
                status = event.get("ResourceStatus", "")
                if "FAILED" in status or "ROLLBACK" in status:
                    print(
                        f"CFN {status} {event.get('LogicalResourceId')}: "
                        f"{event.get('ResourceStatusReason', '')}"
                    )
        except Exception as inner:
            print(f"Could not fetch stack events: {inner}")
        raise
    return stack_outputs(cloudformation, stack_name)


def stack_output(cloudformation, stack_name: str, key: str) -> str:
    return stack_outputs(cloudformation, stack_name).get(key, "")


def stack_outputs(cloudformation, stack_name: str) -> dict[str, str]:
    stack = cloudformation.describe_stacks(StackName=stack_name)["Stacks"][0]
    result = {}
    for output in stack.get("Outputs", []):
        if output.get("OutputKey"):
            result[str(output["OutputKey"])] = str(output.get("OutputValue", ""))
    return result


def stack_resource_physical_id(cloudformation, stack_name: str, logical_id: str) -> str:
    resource = cloudformation.describe_stack_resource(
        StackName=stack_name, LogicalResourceId=logical_id
    )["StackResourceDetail"]
    return str(resource.get("PhysicalResourceId", ""))


def configure_log_retention(stack_name: str, days: int = 30) -> None:
    cloudformation = boto3.client("cloudformation")
    logs = boto3.client("logs")
    session = boto3.session.Session()
    region = session.region_name or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1"
    account_id = boto3.client("sts").get_caller_identity()["Account"]
    # Native log groups are owned by CloudFormation. Only the
    # evaluator's auto-created group needs this setup after HTTP retirement.
    for logical_id in ("LibrarianEvalFunction",):
        function_name = stack_resource_physical_id(cloudformation, stack_name, logical_id)
        if not function_name:
            continue
        log_group_name = f"/aws/lambda/{function_name}"
        try:
            logs.create_log_group(logGroupName=log_group_name)
        except logs.exceptions.ResourceAlreadyExistsException:
            pass
        logs.put_retention_policy(logGroupName=log_group_name, retentionInDays=days)
        log_group_arn = f"arn:aws:logs:{region}:{account_id}:log-group:{log_group_name}"
        try:
            logs.tag_resource(resourceArn=log_group_arn, tags=REPOSITORY_TAGS)
        except ClientError:
            logs.tag_log_group(logGroupName=log_group_name, tags=REPOSITORY_TAGS)
    # Lambda Web Functions also write a copy of every native log line to a
    # `.local` group the platform creates on its own, outside the stack, with
    # no retention (2026-10-16 audit). Cap it like the stack's groups; never
    # create one that is not there.
    for server in ("auth", "archive"):
        log_group_name = f"/aws/lambda/{stack_name}-web-{server}.local"
        try:
            logs.put_retention_policy(logGroupName=log_group_name, retentionInDays=days)
        except logs.exceptions.ResourceNotFoundException:
            continue


def update_env_file(values: dict[str, str]) -> None:
    env_path = REPO / ".env"
    lines = env_path.read_text(encoding="utf-8").splitlines() if env_path.exists() else []
    remaining = {key: value for key, value in values.items() if value}
    updated: list[str] = []
    for line in lines:
        key = line.split("=", 1)[0] if "=" in line else ""
        if key in remaining:
            updated.append(f"{key}={remaining.pop(key)}")
        else:
            updated.append(line)
    for key, value in remaining.items():
        updated.append(f"{key}={value}")
    env_path.write_text("\n".join(updated).rstrip() + "\n", encoding="utf-8")


def upload_librarian_corpora(args: argparse.Namespace, bucket: str) -> None:
    """Build/embed/upload every corpus the Librarian API can load.

    The stream Lambda answers over five independent S3 artifacts: Weekly
    Thing (plus graph), thingelstad.com blog, Another Thing podcast, the
    reference base (site pages, FAQ, things, the blog's pages and reference
    documents) and the links Jamie saved (Linking Things). A "full" deploy
    should refresh all five so code/schema changes don't leave the optional
    corpora on an older shape.
    """
    tmp_dir = REPO / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    run(
        [
            sys.executable,
            "pipeline/deploy/upload_corpus.py",
            "--bucket",
            bucket,
            "--key",
            args.corpus_key,
            "--graph-key",
            args.graph_key,
            "--keep-output",
            str(tmp_dir / "librarian_embedded_corpus.json"),
        ]
    )
    run(
        [
            sys.executable,
            "pipeline/deploy/upload_blog_corpus.py",
            "--bucket",
            bucket,
            "--key",
            args.blog_corpus_key,
            "--keep-output",
            str(tmp_dir / "librarian_embedded_blog_corpus.json"),
        ]
    )
    run(
        [
            sys.executable,
            "pipeline/deploy/upload_podcast_corpus.py",
            "--bucket",
            bucket,
            "--key",
            args.podcast_corpus_key,
            "--keep-output",
            str(tmp_dir / "librarian_embedded_podcast_corpus.json"),
        ]
    )
    run(
        [
            sys.executable,
            "pipeline/deploy/upload_reference_corpus.py",
            "--bucket",
            bucket,
            "--key",
            args.reference_corpus_key,
            "--keep-output",
            str(tmp_dir / "librarian_embedded_reference_corpus.json"),
        ]
    )
    run(
        [
            sys.executable,
            "pipeline/deploy/upload_links_corpus.py",
            "--bucket",
            bucket,
            "--key",
            args.links_corpus_key,
            "--keep-output",
            str(tmp_dir / "librarian_embedded_links_corpus.json"),
        ]
    )
    # The keyword index, from the five corpora just uploaded: a corpus
    # uploaded without it leaves retrieval on the TF-IDF scan. The build
    # checks it covers every row before anything is uploaded.
    index_dir = tmp_dir / "keyword-index"
    env = {k: v for k, v in os.environ.items() if not k.startswith("EVAL_")}
    env["CORPUS_BUCKET"] = bucket
    ensure_lambda_dist()
    run(
        [
            "node",
            str(LAMBDA_DIR / "scripts" / "build-keyword-index.mjs"),
            str(index_dir / "keyword_index.db"),
        ],
        env=env,
    )
    run(
        [
            sys.executable,
            "pipeline/deploy/upload_keyword_index.py",
            "--bucket",
            bucket,
            "--key",
            args.keyword_index_key,
            "--upload-staged",
            str(index_dir),
        ]
    )
    # Last: a pack names the corpus version it was made from.
    run([sys.executable, "pipeline/deploy/pack_corpora.py", "--bucket", bucket])


def main() -> int:
    sys.path.insert(0, str(REPO))
    from pipeline.deploy.native_release import prepare, promotion, run_owner

    load_dotenv()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stack-name", default=STACK_NAME)
    parser.add_argument(
        "--bucket", default=os.environ.get("LIBRARIAN_BUCKET") or DEFAULT_LIBRARIAN_BUCKET
    )
    parser.add_argument(
        "--allowed-origin",
        default=os.environ.get("LIBRARIAN_ALLOWED_ORIGIN", DEFAULT_ALLOWED_ORIGINS),
    )
    parser.add_argument(
        "--corpus-key", default=os.environ.get("LIBRARIAN_CORPUS_KEY", PRIVATE_CORPUS_KEY)
    )
    parser.add_argument(
        "--graph-key", default=os.environ.get("LIBRARIAN_GRAPH_KEY", PRIVATE_GRAPH_KEY)
    )
    parser.add_argument(
        "--blog-corpus-key",
        default=os.environ.get("LIBRARIAN_BLOG_CORPUS_KEY", PRIVATE_BLOG_CORPUS_KEY),
    )
    parser.add_argument(
        "--podcast-corpus-key",
        default=os.environ.get("LIBRARIAN_PODCAST_CORPUS_KEY", PRIVATE_PODCAST_CORPUS_KEY),
    )
    parser.add_argument(
        "--reference-corpus-key",
        default=os.environ.get("LIBRARIAN_REFERENCE_CORPUS_KEY", PRIVATE_REFERENCE_CORPUS_KEY),
    )
    parser.add_argument(
        "--links-corpus-key",
        default=os.environ.get("LIBRARIAN_LINKS_CORPUS_KEY", PRIVATE_LINKS_CORPUS_KEY),
    )
    parser.add_argument(
        "--keyword-index-key",
        default=os.environ.get("LIBRARIAN_KEYWORD_INDEX_KEY", PRIVATE_KEYWORD_INDEX_KEY),
    )
    parser.add_argument(
        "--cloudformation-role-arn",
        default=os.environ.get("LIBRARIAN_CLOUDFORMATION_ROLE_ARN")
        or "arn:aws:iam::999153317627:role/weekly-thing-librarian-cloudformation",
    )
    parser.add_argument("--log-level", default=os.environ.get("LIBRARIAN_LOG_LEVEL", "INFO"))
    parser.add_argument(
        "--auth-rate-limit-max", default=os.environ.get("LIBRARIAN_AUTH_RATE_LIMIT_MAX", "30")
    )
    parser.add_argument(
        "--turnstile-mode-weekly",
        choices=["off", "observe", "enforce"],
        # The Weekly Thing website's forms enforce Turnstile (Jamie,
        # 2026-10-20). Thingy sign-in and the MCP email step observe.
        default=os.environ.get("LIBRARIAN_TURNSTILE_MODE_WEEKLY", "enforce"),
    )
    parser.add_argument(
        "--thingy-magic-link-from-email",
        default=os.environ.get("THINGY_MAGIC_LINK_FROM_EMAIL", "thingy@thingelstad.com"),
    )
    parser.add_argument(
        "--thingy-magic-link-base-url",
        # This is the SITE ROOT, not the sign-in page: shareUrl() derives
        # /c/<token> links from it, and magicLinkBaseWithReturnPath()
        # already forces /signin/ onto emailed links regardless.
        default=os.environ.get("THINGY_MAGIC_LINK_BASE_URL", "https://thingy.thingelstad.com/"),
    )
    parser.add_argument(
        "--thingy-effort",
        choices=["low", "medium", "high", "xhigh", "max"],
        # The chat agent's effort on the 5.5 models. Before the stack's
        # ThingyEffort parameter carried it, the documented .env override
        # never reached a Lambda (Codex review, #70).
        default=os.environ.get("THINGY_EFFORT", "medium"),
    )
    parser.add_argument("--skip-corpus-upload", action="store_true")
    parser.add_argument(
        "--native",
        action="store_true",
        help="Create native candidates; existing native releases update automatically",
    )
    parser.add_argument(
        "--native-prepare-only",
        action="store_true",
        help="Keep the current live revision while preparing a candidate",
    )
    parser.add_argument("--skip-bucket-bootstrap", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument(
        "--bootstrap-bucket",
        action="store_true",
        help="Administrator only: create/harden the artifact bucket",
    )
    parser.add_argument("--skip-smoke-test", action="store_true")
    args = parser.parse_args()

    bucket = args.bucket
    if not bucket:
        raise RuntimeError("Provide --bucket or LIBRARIAN_BUCKET")

    if not args.skip_smoke_test:
        smoke_test_thingy_models(thingy_models_from_template())

    if args.bootstrap_bucket:
        ensure_private_bucket(bucket)
    verify_private_bucket(bucket)

    package_lambda()
    code_key = f"{PRIVATE_CODE_PREFIX}/{int(time.time())}.zip"
    upload_file(bucket, code_key, ZIP_PATH, "application/zip")
    print(f"Uploaded Lambda package to s3://{bucket}/{code_key}")

    if not args.skip_corpus_upload:
        upload_librarian_corpora(args, bucket)

    current = boto3.client("cloudformation").describe_stacks(StackName=args.stack_name)["Stacks"][0]
    current_outputs = {o["OutputKey"]: o["OutputValue"] for o in current.get("Outputs", [])}
    native_active = any(
        p["ParameterKey"] == "NativeWebEnabled" and p["ParameterValue"] == "true"
        for p in current["Parameters"]
    )
    pins = run_owner("snapshot", current_outputs, REPO) if native_active else {}
    native = (
        prepare(boto3.client("s3"), current_outputs, pins, BUILD_DIR, REPO, zip_build_dir)
        if args.native or native_active
        else None
    )
    outputs = deploy_stack(
        stack_name=args.stack_name,
        bucket=bucket,
        code_key=code_key,
        corpus_key=args.corpus_key,
        graph_key=args.graph_key,
        blog_corpus_key=args.blog_corpus_key,
        podcast_corpus_key=args.podcast_corpus_key,
        reference_corpus_key=args.reference_corpus_key,
        links_corpus_key=args.links_corpus_key,
        keyword_index_key=args.keyword_index_key,
        allowed_origin=args.allowed_origin,
        thingy_magic_link_from_email=args.thingy_magic_link_from_email,
        thingy_magic_link_base_url=args.thingy_magic_link_base_url,
        thingy_effort=args.thingy_effort,
        log_level=args.log_level.upper(),
        auth_rate_limit_max=str(args.auth_rate_limit_max),
        turnstile_mode_weekly=args.turnstile_mode_weekly,
        cloudformation_role_arn=args.cloudformation_role_arn,
        native_parameters=native,
    )
    if native:
        run_owner("grant", outputs, REPO)
        run_owner("probe", outputs, REPO)
        if not args.native_prepare_only:
            # Preserve every non-routing parameter from the candidate deployment.
            cloudformation = boto3.client("cloudformation")
            promoted = promotion(outputs, pins)
            supplied = {p["ParameterKey"] for p in promoted}
            stack = cloudformation.describe_stacks(StackName=args.stack_name)["Stacks"][0]
            parameters = [
                {"ParameterKey": p["ParameterKey"], "UsePreviousValue": True}
                for p in stack["Parameters"]
                if p["ParameterKey"] not in supplied
            ] + promoted
            cloudformation.update_stack(
                StackName=args.stack_name,
                UsePreviousTemplate=True,
                Parameters=parameters,
                Capabilities=["CAPABILITY_IAM"],
                RoleARN=args.cloudformation_role_arn,
            )
            cloudformation.get_waiter("stack_update_complete").wait(StackName=args.stack_name)
            outputs = stack_outputs(cloudformation, args.stack_name)
            actual = run_owner("snapshot", outputs, REPO)
            if any(actual[p["ParameterKey"]] != p["ParameterValue"] for p in promoted):
                raise RuntimeError("Native promotion readback differs")
    for key, value in sorted(outputs.items()):
        print(f"{key}={value}")
    configure_log_retention(args.stack_name)
    update_env_file(
        {
            "LIBRARIAN_API_URL": outputs.get("LibrarianApiUrl", ""),
            "LIBRARIAN_STREAM_URL": outputs.get("LibrarianStreamUrl", ""),
        }
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
