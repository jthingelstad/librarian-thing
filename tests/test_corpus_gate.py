"""The archive checks in the corpus gate, the daily audio freshness pull, and
the 2026-10-01 Journal permalink repair they protect.

Plan docs/PLAN-2026-10-01-qa-followups.md, plans 2 and 5.
"""

from __future__ import annotations

import csv
import importlib.util
import json
import os
import re
import subprocess
import tempfile
import unittest
import unittest.mock
from pathlib import Path

import yaml
from librarian_core.paths import DATA, REPO

from tests.archive import requires_archive

AUDIO_URL = "https://files.thingelstad.com/weekly-thing/274/weekly-thing-274-aa.mp3"


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


gate = _load("test_corpus_gate_module", REPO / "pipeline" / "corpus" / "corpus_gate.py")
repair = _load(
    "test_repair_journal_permalinks", REPO / "pipeline" / "audits" / "repair_journal_permalinks.py"
)


def _page(directory: Path, number: int, audio: bool) -> None:
    lines = ["---", f"number: {number}", "layout: archive"]
    if audio:
        lines += [
            f"audio_url: {AUDIO_URL}",
            "audio_duration_seconds: 2537",
            "audio_chapters:",
            "  - start: 0",
            "    title: Featured",
            "  - start: 1697",
            "    title: Journal",
        ]
    directory.joinpath(f"{number}.md").write_text("\n".join(lines + ["---", "Body."]) + "\n")


# On the reviewed list (notes/audits/journal-permalinks-unmatched-2026-10-01.csv).
REVIEWED = {
    "issue_number": 4,
    "title": "Backed Turing Tumble",
    "url": "http://www.thingelstad.com/2017/05/30/backed-turing-tumble.html",
}


def _corpus(audio: dict | None, unmatched: list | None = None) -> dict:
    issue = {"number": 274}
    if audio is not None:
        issue["audio"] = audio
    return {
        "issues": [issue, {"number": 275}],
        "journal_unmatched": [REVIEWED] if unmatched is None else unmatched,
    }


RECORD = {
    "url": AUDIO_URL,
    "duration_seconds": 2537,
    "chapters": [{"start": 0, "title": "Featured"}, {"start": 1697, "title": "Journal"}],
}


class AudioDriftTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.site = Path(self.tmp.name)
        _page(self.site, 274, audio=True)
        _page(self.site, 275, audio=False)

    def tearDown(self):
        self.tmp.cleanup()

    def test_matching_record_is_fresh(self):
        self.assertEqual(gate.audio_drift(_corpus(RECORD), gate.site_audio(self.site)), [])

    def test_missing_record_is_drift(self):
        drift = gate.audio_drift(_corpus(None), gate.site_audio(self.site))
        self.assertEqual(len(drift), 1)
        self.assertIn("WT274", drift[0])

    def test_regenerated_chapters_are_drift(self):
        stale = {**RECORD, "chapters": RECORD["chapters"][:1]}
        self.assertEqual(len(gate.audio_drift(_corpus(stale), gate.site_audio(self.site))), 1)

    def test_page_without_audio_is_not_checked(self):
        site = gate.site_audio(self.site)
        self.assertNotIn(275, site)

    def test_gate_passes_clean_candidate(self):
        self.assertEqual(gate.gate_failures(_corpus(RECORD), self.site), [])

    def test_gate_fails_when_a_reviewed_issue_loses_its_match(self):
        lost = {"issue_number": 274, "title": "A post", "url": "https://www.thingelstad.com/x"}
        failures = gate.gate_failures(_corpus(RECORD, [REVIEWED, lost]), self.site)
        self.assertEqual(len(failures), 1)
        self.assertIn("wt-274: https://www.thingelstad.com/x", failures[0])

    def test_a_new_issue_waiting_on_the_blog_sync_only_warns(self):
        # WT352's Journal post of 2026-10-01 was not synced when it shipped.
        waiting = {"issue_number": 352, "title": "Beastbox", "url": "https://www.thingelstad.com/y"}
        corpus = _corpus(RECORD, [REVIEWED, waiting])
        self.assertEqual(gate.gate_failures(corpus, self.site), [])
        self.assertEqual(
            gate.journal_unmatched_new(corpus), ([], ["wt-352: https://www.thingelstad.com/y"])
        )

    def test_every_reviewed_entry_is_known(self):
        with gate.JOURNAL_UNMATCHED_REVIEWED.open(newline="", encoding="utf-8") as handle:
            rows = [
                {"issue_number": int(row["issue"]), "title": row["title"], "url": row["url"]}
                for row in csv.DictReader(handle)
            ]
        self.assertEqual(gate.journal_unmatched_new({"journal_unmatched": rows}), ([], []))

    def test_gate_fails_on_a_journal_copy_from_outside_the_week(self):
        # QA2 I2-1: WT212's Journal linked a 2021 post in prose; a copy is a
        # post from [previous issue - 3 days, this issue + 1 day].
        corpus = _corpus(RECORD)
        corpus["issues"] = [
            {"number": 211, "publish_date": "2022-02-05T13:00:00Z"},
            {"number": 212, "publish_date": "2022-02-12T13:00:00Z"},
        ]
        post = "https://www.thingelstad.com/{}.html"
        corpus["chunks"] = [
            {
                "issue_number": 212,
                "journal_posts": [
                    {"copy_of_microblog_id": "1", "canonical_url": post.format("2022/02/02/a")},
                    {"copy_of_microblog_id": "2", "canonical_url": post.format("2022/02/13/b")},
                ],
            }
        ]
        self.assertEqual(gate.gate_failures(corpus, self.site), [])
        corpus["chunks"][0]["journal_posts"].append(
            {"copy_of_microblog_id": "1464172", "canonical_url": post.format("2021/12/19/nfts")}
        )
        failures = gate.gate_failures(corpus, self.site)
        self.assertEqual(len(failures), 1)
        self.assertIn("wt-212:1464172", failures[0])

    def test_gate_fails_without_the_site_checkout(self):
        failures = gate.gate_failures(_corpus(RECORD), self.site / "missing")
        self.assertTrue(any("site archive unavailable" in f for f in failures))

    def test_gate_command_reads_the_staged_candidate(self):
        stage = self.site / "stage"
        stage.mkdir()
        (stage / "corpus.json").write_text(json.dumps(_corpus(None)))
        self.assertEqual(
            gate.main(["gate", "--candidate", str(stage), "--site-archive", str(self.site)]), 1
        )
        (stage / "corpus.json").write_text(json.dumps(_corpus(RECORD)))
        self.assertEqual(
            gate.main(["gate", "--candidate", str(stage), "--site-archive", str(self.site)]), 0
        )

    def test_freshness_sets_stale_output(self):
        corpus = self.site / "corpus.json"
        output = self.site / "github_output"
        corpus.write_text(json.dumps(_corpus(None)))
        argv = ["freshness", "--site-archive", str(self.site), "--corpus", str(corpus)]
        with unittest.mock.patch.dict("os.environ", {"GITHUB_OUTPUT": str(output)}):
            self.assertEqual(gate.main(argv), 0)
            corpus.write_text(json.dumps(_corpus(RECORD)))
            self.assertEqual(gate.main(argv), 0)
        self.assertEqual(output.read_text().splitlines(), ["stale=true", "stale=false"])


class WorkflowTest(unittest.TestCase):
    def setUp(self):
        self.workflow = yaml.safe_load((REPO / ".github" / "workflows" / "deploy.yml").read_text())
        self.steps = self.workflow["jobs"]["produce"]["steps"]
        self.names = [step.get("name", "") for step in self.steps]

    def test_the_round_starts_builds_not_a_schedule(self):
        # PyYAML reads the bare `on:` key as True.
        self.assertNotIn("schedule", self.workflow[True])
        self.assertIn(
            "library", self.workflow[True]["workflow_dispatch"]["inputs"]["scope"]["options"]
        )

    def test_the_library_is_exported_and_decides_before_detect_changes(self):
        export = self.names.index("Export the library to data/")
        stale = self.names.index("What the library moved past")
        self.assertLess(export, stale)
        self.assertLess(stale, self.names.index("Detect changes"))
        self.assertIn("library.py stale", self.steps[stale]["run"])
        self.assertIn("rm -rf data", self.steps[export]["run"])

    def detect_changes(
        self, *, event="push", scope="", before=None, forced=False, files=("x",), deployed=False
    ):
        """Run the workflow's real Detect changes script over a throwaway repo."""
        script = self.steps[self.names.index("Detect changes")]["run"]
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()

            def git(*args):
                return subprocess.run(
                    ["git", "-c", "user.name=t", "-c", "user.email=t@t", *args],
                    cwd=repo,
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout.strip()

            git("init", "-q")
            git("commit", "-q", "--allow-empty", "-m", "first")
            start = git("rev-parse", "HEAD")
            for name in files:
                path = repo / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("x")
            git("add", ".")
            git("commit", "-q", "--allow-empty", "-m", "change")
            output = Path(tmp) / "output"
            for expression, value in {
                "github.event_name": event,
                "inputs.scope": scope,
                "github.event.before": start if before is None else before,
                "github.event.forced": "true" if forced else "false",
            }.items():
                script = script.replace("${{ " + expression + " }}", value)
            # gh answers with the last push that deployed; "" is no answer.
            bin_dir = Path(tmp) / "bin"
            bin_dir.mkdir()
            gh = bin_dir / "gh"
            gh.write_text(f"#!/bin/sh\necho {start if deployed else ''}\n")
            gh.chmod(0o755)
            script = re.sub(r"\$\{\{ steps\.library\.outputs\.\w+ \}\}", "false", script)
            subprocess.run(
                ["bash", "-c", script],
                cwd=repo,
                check=True,
                capture_output=True,
                env={
                    **os.environ,
                    "GITHUB_OUTPUT": str(output),
                    "GITHUB_REPOSITORY": "o/r",
                    "PATH": f"{bin_dir}:{os.environ['PATH']}",
                },
            )
            return dict(line.split("=", 1) for line in output.read_text().splitlines())

    def test_a_push_builds_what_a_cancelled_deploy_did_not(self):
        # event.before is the commit whose run was cancelled: nothing changed
        # since it, but the last deploy is older.
        cancelled = {"before": "HEAD", "files": ("librarian-core/x.py",)}
        self.assertEqual(self.detect_changes(**cancelled)["blog_corpus"], "false")
        self.assertEqual(self.detect_changes(**cancelled, deployed=True)["blog_corpus"], "true")

    def rerank_eval(self, *files):
        return self.detect_changes(files=files)["rerank_eval"]

    def test_the_eval_turns_the_rerank_off_only_on_the_literal_false(self):
        env = self.steps[self.names.index("Tool-surface eval (invariants + known answers)")]["env"]
        self.assertEqual(
            env["LIBRARIAN_RERANK_ENABLED"],
            "${{ steps.changes.outputs.rerank_eval == 'false' && '0' || '1' }}",
        )
        gate = self.steps[self.names.index("Corpus gate (eval the candidate corpora)")]
        self.assertNotIn("LIBRARIAN_RERANK_ENABLED", gate["env"])
        self.assertNotIn("LIBRARIAN_RERANK_ENABLED", self.workflow.get("env", {}))
        self.assertNotIn(
            "LIBRARIAN_RERANK_ENABLED", self.workflow["jobs"]["produce"].get("env", {})
        )

    def test_a_push_away_from_search_skips_the_rerank(self):
        for path in (
            "apps/librarian/infra/cloudformation.yaml",
            "apps/librarian/lambda/auth/handler.mts",
            "apps/librarian/lambda/shared/prompts.mts",
            "apps/librarian/lambda/prompts/premium-thank-you.md",
            "AGENT-TEAM/run-librarian.md",
        ):
            self.assertEqual(self.rerank_eval(path), "false", path)

    def test_retrieval_code_and_corpus_inputs_rerank(self):
        for path in (
            "apps/librarian/lambda/shared/retrieval.mts",
            "apps/librarian/lambda/eval/baseline.json",
            "apps/librarian/lambda/prompts/tool-specs.json",
            ".github/workflows/deploy.yml",
            "pipeline/corpus/build.py",
            "pipeline/blog/round/blog_round.py",
            "librarian-core/librarian_core/corpus.py",
        ):
            self.assertEqual(self.rerank_eval(path), "true", path)

    def test_every_file_the_eval_imports_reranks(self):
        # A file that joins the eval's imports joins the list, so a change to
        # it cannot pass with the rerank off. prompts.mts is the one exception
        # (deploy.yml says why).
        lambda_dir = REPO / "apps" / "librarian" / "lambda"
        eval_tools = lambda_dir / "scripts" / "eval-tools.mjs"
        pending = [eval_tools]
        pending += [
            lambda_dir / "shared" / f"{name}.mts"
            for name in re.findall(r"distDir, 'shared/([\w-]+)\.mjs'", eval_tools.read_text())
        ]
        seen = set()
        while pending:
            path = pending.pop()
            if path in seen:
                continue
            seen.add(path)
            for spec in re.findall(
                r"""(?:from\s+|import\(\s*)['"](\.[^'"]+)['"]""", path.read_text()
            ):
                target = (path.parent / spec).resolve()
                if not target.exists():
                    target = target.with_suffix(".mts")
                self.assertTrue(target.exists(), f"{path}: {spec}")
                pending.append(target)
        self.assertIn(lambda_dir / "shared" / "retrieval.mts", seen)
        paths = [str(path.relative_to(REPO)) for path in seen]
        paths = [path for path in paths if path != "apps/librarian/lambda/shared/prompts.mts"]
        self.assertGreater(len(paths), 15)
        for path in paths:
            self.assertEqual(self.rerank_eval(path), "true", path)

    def test_an_unknown_diff_reranks(self):
        safe = ("apps/librarian/infra/cloudformation.yaml",)
        self.assertEqual(self.detect_changes(files=safe)["rerank_eval"], "false")
        for before in ("", "0" * 40, "f" * 40):
            self.assertEqual(
                self.detect_changes(files=safe, before=before)["rerank_eval"], "true", before
            )
        self.assertEqual(self.detect_changes(files=safe, forced=True)["rerank_eval"], "true")
        self.assertEqual(self.detect_changes(files=())["rerank_eval"], "true")

    def test_a_dispatch_always_reranks(self):
        for scope in ("code", "full", "library"):
            self.assertEqual(
                self.detect_changes(event="workflow_dispatch", scope=scope)["rerank_eval"],
                "true",
                scope,
            )

    def test_tests_require_the_exported_archive(self):
        tests = self.names.index("Run Python tests")
        self.assertLess(self.names.index("Export the library to data/"), tests)
        self.assertEqual(self.steps[tests]["env"]["LIBRARIAN_REQUIRE_ARCHIVE"], "1")

    def test_archive_gate_runs_before_the_upload(self):
        archive = self.names.index("Corpus gate (archive checks on the staged candidates)")
        upload = self.names.index("Upload Weekly Thing corpus + graph to S3")
        self.assertLess(archive, upload)
        self.assertIn("corpus_gate.py gate", self.steps[archive]["run"])
        self.assertIn("--site-archive data/weekly/archive", self.steps[archive]["run"])
        self.assertIn("blog_corpus == 'true'", self.steps[archive]["if"])
        self.assertIn("reference_corpus == 'true'", self.steps[archive]["if"])

    def test_keyword_index_is_built_from_the_candidates_and_uploaded_first(self):
        # The keyword index (shared/keyword-index.mts) is built on every
        # Lambda deploy after the last embed, from the candidates and the
        # live copy of the rest, with a fresh session; the gate evals the
        # file the upload ships, and it uploads before any corpus.
        build = self.names.index("Build keyword index (candidate)")
        step = self.steps[build]
        self.assertEqual(step["if"], "steps.changes.outputs.lambda == 'true'")
        self.assertIn("build-keyword-index.mjs .candidate/keyword_index.db", step["run"])
        self.assertEqual(
            step["env"], {"EVAL_CORPUS_DIR": ".candidate", "EVAL_CORPUS_FALLBACK": "s3"}
        )
        self.assertLess(self.names.index("Embed links corpus (candidate)"), build)
        refresh = self.steps[build - 1]
        self.assertEqual(refresh["name"], "Refresh AWS credentials (OIDC)")
        self.assertEqual(refresh["if"], step["if"])
        gate = self.names.index("Corpus gate (eval the candidate corpora)")
        self.assertLess(build, gate)
        self.assertEqual(
            self.steps[gate]["env"]["KEYWORD_INDEX_PATH"], ".candidate/keyword_index.db"
        )
        upload = self.names.index("Upload keyword index to S3")
        self.assertEqual(self.steps[upload]["if"], step["if"])
        self.assertIn(
            "upload_keyword_index.py --upload-staged .candidate", self.steps[upload]["run"]
        )
        self.assertEqual(self.names[upload - 1], "Refresh AWS credentials (OIDC)")
        self.assertLess(upload, self.names.index("Upload Weekly Thing corpus + graph to S3"))

    def test_corpora_are_packed_after_every_upload_and_before_the_deploy(self):
        # A pack names the corpus version it was made from, and new containers
        # read it: later than any upload, earlier than the Lambda deploy.
        pack = self.names.index("Pack corpora for cold starts")
        self.assertIn("pack_corpora.py", self.steps[pack]["run"])
        self.assertEqual(self.steps[pack]["if"], "steps.changes.outputs.lambda == 'true'")
        uploads = [i for i, name in enumerate(self.names) if name.startswith("Upload ")]
        self.assertEqual(len(uploads), 6)
        self.assertLess(max(uploads), pack)
        self.assertLess(pack, self.names.index("Deploy Thingy Lambda"))

    def test_every_long_step_starts_with_a_fresh_aws_session(self):
        # The OIDC session lasts an hour; the 2026-11-01 Embed v4 switch lost
        # it 60 minutes in, a third of the way through the blog embed.
        first = self.steps[self.names.index("Configure AWS credentials (OIDC)")]
        long_steps = [
            "Embed Weekly Thing corpus + graph (candidate)",
            "Embed blog corpus (candidate)",
            "Embed podcast corpus (candidate)",
            "Embed reference corpus (candidate)",
            "Embed links corpus (candidate)",
            "Corpus gate (eval the candidate corpora)",
        ]
        for name in long_steps:
            index = self.names.index(name)
            refresh = self.steps[index - 1]
            self.assertEqual(refresh["name"], "Refresh AWS credentials (OIDC)", name)
            self.assertEqual(refresh["uses"], first["uses"], name)
            self.assertEqual(refresh["with"], first["with"], name)
            self.assertEqual(refresh["if"], self.steps[index]["if"], name)
        # One fresh session covers the uploads and the deploy, unconditionally.
        before = self.steps[self.names.index("Upload keyword index to S3") - 1]
        self.assertEqual(before["name"], "Refresh AWS credentials (OIDC)")
        self.assertEqual(before["with"], first["with"])
        self.assertNotIn("if", before)
        self.assertLess(
            self.names.index("Corpus gate (archive checks on the staged candidates)"),
            self.names.index("Upload keyword index to S3"),
        )

    def test_the_reference_corpus_is_built_gated_and_uploaded_like_the_others(self):
        # Jamie, 2026-10-23: the reference base is its own corpus, staged,
        # gated and uploaded in the same order as the podcast's.
        build = self.names.index("Build reference corpus")
        embed = self.names.index("Embed reference corpus (candidate)")
        gate_eval = self.names.index("Corpus gate (eval the candidate corpora)")
        upload = self.names.index("Upload reference corpus to S3")
        deploy = self.names.index("Deploy Thingy Lambda")
        self.assertLess(build, embed)
        self.assertLess(embed, gate_eval)
        self.assertLess(gate_eval, upload)
        self.assertLess(upload, deploy)
        self.assertIn("--stage .candidate", self.steps[embed]["run"])
        self.assertIn("--upload-staged .candidate", self.steps[upload]["run"])
        for index in (build, embed, upload):
            self.assertEqual(
                self.steps[index]["if"], "steps.changes.outputs.reference_corpus == 'true'"
            )
        self.assertIn("reference_corpus == 'true'", self.steps[gate_eval]["if"])
        detect = self.steps[self.names.index("Detect changes")]["run"]
        self.assertIn("steps.library.outputs.reference_corpus", detect)
        self.assertIn('echo "reference_corpus=$reference_corpus"', detect)
        self.assertIn("'^apps/librarian/lambda/shared/faq\\.json$'", detect)


class RoundWorkflowTest(unittest.TestCase):
    """library-round.yml: the pulls, and the build it starts."""

    def setUp(self):
        self.workflow = yaml.safe_load(
            (REPO / ".github" / "workflows" / "library-round.yml").read_text()
        )
        self.steps = self.workflow["jobs"]["round"]["steps"]
        self.by_name = {step.get("name", ""): step for step in self.steps}

    def test_a_send_pulls_weekly_and_ends_the_hold(self):
        self.assertIn("issue-sent", self.workflow[True]["repository_dispatch"]["types"])
        plan = self.by_name["What to pull"]
        self.assertIn("repository_dispatch:issue-sent) only=weekly", plan["run"])
        self.assertIn("client_payload.issue", plan["env"]["ISSUE"])
        self.assertIn('--issue "$ISSUE"', self.by_name["What the library moved past"]["run"])

    def test_it_starts_the_build_only_for_a_stale_corpus(self):
        start = self.by_name["Start the corpus build"]
        self.assertIn("gh workflow run deploy.yml", start["run"])
        self.assertIn("scope=library", start["run"])
        for output in (
            "weekly_corpus",
            "blog_corpus",
            "podcast_corpus",
            "reference_corpus",
            "links_corpus",
        ):
            self.assertIn(f"steps.stale.outputs.{output} == 'true'", start["if"])

    def test_a_reference_document_merged_to_main_pulls_the_reference(self):
        self.assertEqual(self.workflow[True]["push"]["branches"], ["main"])
        self.assertEqual(self.workflow[True]["push"]["paths"], ["reference-documents/**"])
        plan = self.by_name["What to pull"]["run"]
        self.assertIn("push:*) only=reference ;;", plan)
        self.assertIn("*) only=blog,weekly,another,things,reference,links ;;", plan)

    def _plan(self, event: str, action: str = "", key: str = "", only: str = ""):
        """Run the "What to pull" step's script as the runner would."""
        script = self.by_name["What to pull"]["run"].replace("${{ github.event_name }}", event)
        self.assertNotIn("${{", script)
        with tempfile.TemporaryDirectory() as tmp:
            output, env_file = Path(tmp) / "output", Path(tmp) / "env"
            done = subprocess.run(
                ["bash", "-c", script],
                env={
                    "PATH": os.environ["PATH"],
                    "ACTION": action,
                    "ONLY": only,
                    "ISSUE": "",
                    "MICROBLOG_API_KEY": key,
                    "GITHUB_OUTPUT": str(output),
                    "GITHUB_ENV": str(env_file),
                },
                capture_output=True,
                text=True,
                check=False,
            )
            outputs = dict(
                line.split("=", 1) for line in output.read_text().splitlines() if "=" in line
            )
            return done, outputs, env_file.read_text() if env_file.exists() else ""

    def test_a_blog_only_round_without_the_key_plans_nothing_and_says_why(self):
        # grep -vx exits 1 when it prints nothing; under pipefail that ended
        # the step before it wrote its outputs.
        done, outputs, env = self._plan("repository_dispatch", action="blog-published")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(outputs["only"], "")
        self.assertIn("BLOG_PULL_SKIPPED=1", env)
        self.assertIn("Blog pull skipped", done.stdout)
        self.assertIn("Pulling: nothing", done.stdout)

    def test_without_the_key_the_other_sources_are_still_pulled(self):
        done, outputs, env = self._plan("schedule")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(outputs["only"], "weekly,another,things,reference,links")
        self.assertIn("BLOG_PULL_SKIPPED=1", env)

    def test_with_the_key_the_blog_is_pulled(self):
        done, outputs, env = self._plan("repository_dispatch", action="blog-published", key="k")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(outputs["only"], "blog")
        self.assertEqual(env, "")

    def test_it_never_pushes(self):
        self.assertEqual(self.workflow["permissions"]["contents"], "read")
        self.assertNotIn("STUDIO_PAT_TOKEN", json.dumps(self.workflow))


class BlogDateGateTest(unittest.TestCase):
    """QA2 I2-8, T2-2 and Q16: a blog post is filed by the Chicago day of
    ``published``, and a 05:00Z date-only placeholder reads as Chicago noon."""

    def post(self, **fields):
        return {
            "microblog_id": 1,
            "published": "2019-11-22T18:00:00+00:00",
            "publish_date": "2019-11-22",
            "post_year": 2019,
            "permalink_date": "2020-04-21",
            **fields,
        }

    def test_chicago_day_passes(self):
        self.assertEqual(gate.blog_date_failures({"posts": [self.post()]}), [])

    def test_permalink_day_fails(self):
        failures = gate.blog_date_failures(
            {"posts": [self.post(publish_date="2020-04-21", post_year=2020)]}
        )
        self.assertEqual(len(failures), 1)
        self.assertIn("is 2019-11-22 in Chicago", failures[0])

    def test_kept_placeholder_fails(self):
        # 23:00 the evening before in Chicago, filed on that day: the date
        # agrees, but the placeholder should have become noon on the 22nd.
        kept = self.post(
            published="2019-11-22T05:00:00+00:00", publish_date="2019-11-21", post_year=2019
        )
        failures = gate.blog_date_failures({"posts": [kept]})
        self.assertEqual(len(failures), 1)
        self.assertIn("placeholder", failures[0])

    def test_a_real_late_post_is_not_a_placeholder(self):
        # 4482285: 23:00 Chicago on Nov 22 2024, and its permalink says the 22nd.
        late = self.post(
            published="2024-11-23T05:00:00+00:00",
            publish_date="2024-11-22",
            post_year=2024,
            permalink_date=None,
        )
        self.assertEqual(gate.blog_date_failures({"posts": [late]}), [])

    def test_gate_command_reads_a_staged_blog_candidate(self):
        with tempfile.TemporaryDirectory() as tmp:
            stage = Path(tmp)
            blog = {"posts": [self.post(publish_date="2020-04-21", post_year=2020)]}
            (stage / "blog_corpus.json").write_text(json.dumps(blog))
            argv = ["gate", "--candidate", str(stage), "--site-archive", str(stage / "none")]
            # The ingest checks read the real blog markdown, which a one-post
            # candidate cannot match; they have their own tests.
            with unittest.mock.patch.object(gate, "ingest_failures", return_value=[]):
                self.assertEqual(gate.main(argv), 1)
                (stage / "blog_corpus.json").write_text(json.dumps({"posts": [self.post()]}))
                self.assertEqual(gate.main(argv), 0)


class JournalRepairTest(unittest.TestCase):
    OLD = "https://www.thingelstad.com/2019/05/25/ground-crew-out.html"
    NEW = "https://www.thingelstad.com/2019/05/25/minnesota-united-v.html"

    def test_repair_changes_only_link_targets(self):
        page = (
            "---\n"
            f"audio_url: {AUDIO_URL}\n"
            f"note: ]({self.OLD})\n"
            "---\n"
            f"### [Saturday @ 8:01 PM]({self.OLD})\n"
            f"Plain mention of {self.OLD} stays.\n"
        )
        fixed, changed = repair.repair(page, {self.OLD: self.NEW})
        self.assertEqual(changed, 1)
        self.assertIn(f"### [Saturday @ 8:01 PM]({self.NEW})", fixed)
        self.assertIn(f"note: ]({self.OLD})", fixed)  # front matter untouched
        self.assertIn(f"Plain mention of {self.OLD} stays.", fixed)
        self.assertEqual(repair.repair(fixed, {self.OLD: self.NEW}), (fixed, 0))

    def test_builder_issues_are_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "map.csv"
            with path.open("w", newline="") as handle:
                writer = csv.DictWriter(
                    handle, fieldnames=["issue", "old_url", "repair_to", "verdict"]
                )
                writer.writeheader()
                writer.writerow(
                    {
                        "issue": 350,
                        "old_url": self.OLD,
                        "repair_to": self.NEW,
                        "verdict": "confirmed",
                    }
                )
            with self.assertRaises(SystemExit):
                repair.confirmed_rows(path)

    @requires_archive
    def test_the_reviewed_map_is_applied_to_the_canonical_archive(self):
        rows = repair.confirmed_rows(repair.MAP)
        self.assertEqual(sum(len(pairs) for pairs in rows.values()), 432)
        for issue, pairs in rows.items():
            body = (DATA / "issues" / str(issue) / "archive.md").read_text()
            for old, new in pairs.items():
                self.assertNotIn(f"]({old})", body, f"WT{issue}")
                self.assertIn(f"]({new})", body, f"WT{issue}")


if __name__ == "__main__":
    unittest.main()
