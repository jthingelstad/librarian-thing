"""describe_media.py --retry-errors: fetch the image locally, convert what the
API won't take inline, and record a precise error for what still fails.

Plan docs/PLAN-2026-10-01-qa-followups.md, plan 4 step 2.
"""

from __future__ import annotations

import base64
import contextlib
import importlib.util
import io
import json
import tempfile
import unittest
import unittest.mock
from pathlib import Path

import anthropic
import httpx
import requests
from librarian_core.paths import REPO
from PIL import Image

spec = importlib.util.spec_from_file_location(
    "test_describe_media_module", REPO / "pipeline" / "corpus" / "describe_media.py"
)
describe_media = importlib.util.module_from_spec(spec)
spec.loader.exec_module(describe_media)


def _image(fmt: str, size=(40, 30), mode="RGB") -> bytes:
    out = io.BytesIO()
    Image.new(mode, size, "red").save(out, format=fmt)
    return out.getvalue()


def _response(status: int, content: bytes = b"") -> unittest.mock.Mock:
    return unittest.mock.Mock(status_code=status, content=content)


class PrepareTest(unittest.TestCase):
    def test_small_jpeg_passes_through_untouched(self):
        data = _image("JPEG")
        self.assertEqual(describe_media.prepare(data), ("image/jpeg", data))

    def test_oversized_png_with_alpha_becomes_a_bounded_jpeg(self):
        media_type, data = describe_media.prepare(_image("PNG", (3000, 1000), "RGBA"))
        self.assertEqual(media_type, "image/jpeg")
        image = Image.open(io.BytesIO(data))
        self.assertEqual(image.format, "JPEG")
        self.assertEqual(max(image.size), describe_media.MAX_EDGE)

    def test_tiff_and_webp_are_converted(self):
        for fmt in ("TIFF", "WEBP"):
            media_type, data = describe_media.prepare(_image(fmt))
            self.assertEqual(media_type, "image/jpeg", fmt)
            self.assertEqual(Image.open(io.BytesIO(data)).format, "JPEG", fmt)

    def test_an_error_page_is_a_decode_error(self):
        with self.assertRaises(describe_media.ImageFailure) as caught:
            describe_media.prepare(b"<html>Not an image</html>")
        self.assertEqual(caught.exception.code, "decode_error")


class FetchTest(unittest.TestCase):
    def test_http_is_tried_over_https_first(self):
        with unittest.mock.patch.object(
            describe_media.requests, "get", return_value=_response(200, b"img")
        ) as get:
            self.assertEqual(describe_media.fetch("http://files.thingelstad.com/a.png"), b"img")
        self.assertEqual(get.call_args_list[0].args[0], "https://files.thingelstad.com/a.png")
        self.assertEqual(get.call_count, 1)

    def test_http_falls_back_when_https_fails(self):
        replies = [requests.ConnectionError("no tls"), _response(200, b"img")]
        with unittest.mock.patch.object(describe_media.requests, "get", side_effect=replies):
            self.assertEqual(describe_media.fetch("http://example.com/a.png"), b"img")

    def test_status_is_the_error_code(self):
        with unittest.mock.patch.object(
            describe_media.requests, "get", return_value=_response(404)
        ):
            with self.assertRaises(describe_media.ImageFailure) as caught:
                describe_media.fetch("https://www.thingelstad.com/gone.jpg")
        self.assertEqual(caught.exception.code, "fetch_404")

    def test_unreachable_host_is_fetch_error(self):
        with unittest.mock.patch.object(
            describe_media.requests, "get", side_effect=requests.Timeout("slow")
        ):
            with self.assertRaises(describe_media.ImageFailure) as caught:
                describe_media.fetch("https://blotcdn.com/a.jpg")
        self.assertEqual(caught.exception.code, "fetch_error")


class SourceTest(unittest.TestCase):
    def test_inline_source_is_base64_of_the_prepared_image(self):
        data = _image("PNG")
        with unittest.mock.patch.object(describe_media, "fetch", return_value=data):
            source = describe_media.inline_source("https://files.thingelstad.com/a.png")
        self.assertEqual(source["type"], "base64")
        self.assertEqual(source["media_type"], "image/png")
        self.assertEqual(base64.b64decode(source["data"]), data)

    def test_retry_mode_takes_hosts_the_url_pass_skips(self):
        self.assertFalse(describe_media.allowed("http://files.thingelstad.com/a.png"))
        self.assertFalse(describe_media.allowed("https://pbs.twimg.com/media/x.jpg"))
        self.assertTrue(describe_media.fetchable("http://files.thingelstad.com/a.png"))
        self.assertTrue(describe_media.fetchable("https://pbs.twimg.com/media/x.jpg"))
        self.assertFalse(describe_media.fetchable("data:image/png;base64,AAAA"))


class CollectUrlsTest(unittest.TestCase):
    def test_every_corpus_media_record_is_collected(self):
        # The pass reads the corpus builds' media, so a video poster (QA2
        # I2-5) and a blog Page photo (QA3 M11: 626 never tried) are taken
        # like any image; a posterless video's record is the video file.
        import tempfile
        from pathlib import Path

        from librarian_core.corpus import build_blog_corpus

        with tempfile.TemporaryDirectory() as tmp:
            post = Path(tmp) / "posts" / "2025" / "01" / "post.md"
            post.parent.mkdir(parents=True)
            post.write_text(
                "---\nmicroblog_id: 9\n"
                'url: "https://www.thingelstad.com/2025/01/02/post.html"\n'
                'title: ""\npublished: "2025-01-02T12:00:00+00:00"\n'
                "post_kind: micropost\ncategories: []\n---\n\n"
                '<img src="https://www.thingelstad.com/uploads/2025/a.jpg" alt="">\n'
                '<video src="https://www.thingelstad.com/uploads/2025/v.mov" '
                'poster="https://www.thingelstad.com/uploads/2025/still.png"></video>\n'
                '<video src="https://www.thingelstad.com/uploads/2025/w.mov" poster=""></video>\n'
            )
            page = Path(tmp) / "pages" / "art.md"
            page.parent.mkdir()
            page.write_text(
                '---\npage_id: 60161\nurl: "https://www.thingelstad.com/art/"\n'
                'title: "Art"\nupdated: "2026-09-12T18:07:35+00:00"\n'
                "post_kind: page\ncategories: []\n---\n\n"
                "An abstract.\n\n![](https://files.thingelstad.com/art/a-small.jpg)\n"
            )
            archive = Path(tmp) / "archive"
            archive.mkdir()
            blog = build_blog_corpus(
                blog_dir=Path(tmp) / "posts", archive_dir=archive, podcast_dir=archive
            )
            self.assertIn("video", {m.get("media_kind") for m in blog["media"]})
            with (
                unittest.mock.patch.object(describe_media, "build_blog_corpus", lambda: blog),
                unittest.mock.patch.object(describe_media, "build_corpus", lambda: {"media": []}),
            ):
                urls = describe_media.collect_urls(keep=describe_media.fetchable)
        self.assertEqual(
            sorted(urls),
            [
                "https://files.thingelstad.com/art/a-small.jpg",
                "https://www.thingelstad.com/uploads/2025/a.jpg",
                "https://www.thingelstad.com/uploads/2025/still.png",
            ],
        )


def _block(kind: str, text: str = "") -> unittest.mock.Mock:
    block = unittest.mock.Mock(type=kind)
    if kind == "text":
        block.text = text
    else:
        block.thinking = ""
    return block


def _client(stop_reason: str, *blocks) -> unittest.mock.Mock:
    client = unittest.mock.Mock()
    client.messages.create.return_value = unittest.mock.Mock(
        stop_reason=stop_reason, content=list(blocks)
    )
    return client


class DescribeTest(unittest.TestCase):
    """Haiku 5.5: effort set, no sampling params, text read by block type."""

    URL = "https://www.thingelstad.com/uploads/2025/a.jpg"

    def test_request_sets_effort_and_room_for_thinking(self):
        client = _client("end_turn", _block("text", "A red barn."))
        describe_media.describe(client, self.URL)
        kwargs = client.messages.create.call_args.kwargs
        self.assertEqual(kwargs["model"], "claude-haiku-5-5")
        self.assertEqual(kwargs["output_config"], {"effort": "low"})
        self.assertGreater(kwargs["max_tokens"], 120)
        for key in ("temperature", "top_p", "top_k", "thinking"):
            self.assertNotIn(key, kwargs)

    def test_text_after_a_thinking_block(self):
        client = _client("end_turn", _block("thinking"), _block("text", "A red barn in snow."))
        entry = describe_media.describe(client, self.URL)
        self.assertEqual(entry["description"], "A red barn in snow.")
        self.assertEqual(entry["model"], "claude-haiku-5-5")

    def test_refusal_is_recorded_as_its_own_error(self):
        client = _client("refusal", _block("text", "partial"))
        with self.assertRaises(describe_media.ImageFailure) as caught:
            describe_media.describe(client, self.URL)
        self.assertEqual(caught.exception.code, "refusal")

    def test_thinking_that_uses_the_budget_is_recorded(self):
        client = _client("max_tokens", _block("thinking"))
        with self.assertRaises(describe_media.ImageFailure) as caught:
            describe_media.describe(client, self.URL)
        self.assertEqual(caught.exception.code, "max_tokens")


def _api_error(cls, status: int):
    request = httpx.Request("POST", "https://api.anthropic.com/v1/messages")
    return cls("stubbed", response=httpx.Response(status, request=request), body=None)


class TransientFailureTest(unittest.TestCase):
    """A rate limit, a timeout or a 5xx is never an image's sidecar entry:
    the normal pass skips every URL the sidecar holds, so a stored transient
    error would keep the photo undescribed for good."""

    A = "https://www.thingelstad.com/uploads/2025/a.jpg"
    B = "https://www.thingelstad.com/uploads/2025/b.jpg"
    C = "https://www.thingelstad.com/uploads/2025/c.jpg"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.sidecar = Path(tmp.name) / "media-descriptions.json"

    def _run(self, outcomes: dict, *argv: str, urls=None):
        calls: dict[str, int] = {}

        def describe(client, url, source=None):
            calls[url] = calls.get(url, 0) + 1
            outcome = outcomes[url]
            if isinstance(outcome, Exception):
                raise outcome
            return {"description": outcome, "model": "m", "described_at": "now"}

        out = io.StringIO()
        with (
            unittest.mock.patch.object(describe_media, "SIDECAR", self.sidecar),
            unittest.mock.patch.object(describe_media, "load_dotenv"),
            unittest.mock.patch.object(
                describe_media, "collect_urls", return_value=urls or list(outcomes)
            ),
            unittest.mock.patch.object(describe_media, "describe", describe),
            unittest.mock.patch.object(describe_media.anthropic, "Anthropic"),
            unittest.mock.patch.dict("os.environ", {"ANTHROPIC_API_KEY": "test-key"}),
            unittest.mock.patch("sys.argv", ["describe_media.py", *argv]),
            contextlib.redirect_stdout(out),
        ):
            code = describe_media.main()
        return code, calls, out.getvalue(), json.loads(self.sidecar.read_text())

    def test_transient_failures_leave_no_entry(self):
        code, calls, said, sidecar = self._run(
            {
                self.A: "A red barn.",
                self.B: _api_error(anthropic.RateLimitError, 429),
                self.C: _api_error(anthropic.InternalServerError, 529),
            }
        )
        self.assertEqual(code, 0)
        self.assertEqual(
            sidecar, {self.A: {"description": "A red barn.", "model": "m", "described_at": "now"}}
        )
        # Each was tried on both passes before being left for the next run.
        self.assertEqual((calls[self.B], calls[self.C]), (2, 2))
        self.assertIn("left for the next run: 2 image(s)", said)

    def test_a_timeout_leaves_no_entry(self):
        request = httpx.Request("POST", "https://api.anthropic.com/v1/messages")
        _, _, _, sidecar = self._run({self.A: anthropic.APITimeoutError(request=request)})
        self.assertEqual(sidecar, {})

    def test_a_permanent_failure_is_still_recorded(self):
        _, calls, _, sidecar = self._run(
            {
                self.A: _api_error(anthropic.BadRequestError, 400),
                self.B: describe_media.ImageFailure("refusal"),
            }
        )
        self.assertEqual(sidecar[self.A]["error"], "api_400")
        self.assertEqual(sidecar[self.B]["error"], "refusal")
        self.assertEqual((calls[self.A], calls[self.B]), (1, 1))

    def test_a_transient_failure_keeps_the_entry_a_url_already_had(self):
        held = {self.A: {"description": "The old words.", "model": "m"}}
        self.sidecar.write_text(json.dumps(held))
        _, _, _, sidecar = self._run(
            {self.A: _api_error(anthropic.RateLimitError, 429)}, "--url", self.A
        )
        self.assertEqual(sidecar, held)

    def test_the_sidecar_is_replaced_whole(self):
        self._run({self.A: "A red barn."})
        self.assertEqual([path.name for path in self.sidecar.parent.iterdir()], [self.sidecar.name])


if __name__ == "__main__":
    unittest.main()
