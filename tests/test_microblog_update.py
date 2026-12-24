"""The older micro.blog helper never sends a content-only replace.

micro.blog empties a post's categories when an update replaces only its
content. ``microblog.update_post_content`` therefore writes through the
blog round's guarded client, which sends the live categories with the body.
Nothing here reaches micro.blog.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [
    str(ROOT / "pipeline" / "blog" / "round"),
    str(ROOT / "pipeline" / "blog"),
]

import guards  # noqa: E402
import microblog  # noqa: E402
from micropub import Micropub  # noqa: E402

URL = "https://www.thingelstad.com/2026/10/20/a-post.html"


class FakeResponse:
    status_code = 200
    text = ""


class FakeSession:
    def __init__(self):
        self.posts = []

    def post(self, url, json=None, headers=None, timeout=None):
        self.posts.append(json)
        return FakeResponse()


class UpdatePostContentTest(unittest.TestCase):
    def setUp(self):
        self.session = FakeSession()
        self.client = Micropub(token="test-token", session=self.session)
        paused = mock.patch.object(guards, "PAUSE_FILE", ROOT / "tmp" / "no-such-PAUSED")
        paused.start()
        self.addCleanup(paused.stop)

    def test_the_live_categories_go_with_the_body(self):
        microblog.update_post_content(
            URL, "new body", categories=["Photography", "Featured"], client=self.client
        )
        self.assertEqual(len(self.session.posts), 1)
        sent = self.session.posts[0]
        self.assertEqual(sent["action"], "update")
        self.assertEqual(sent["url"], URL)
        self.assertEqual(sent["mp-destination"], "https://jthingelstad.micro.blog/")
        self.assertEqual(
            sent["replace"],
            {"content": ["new body"], "category": ["Photography", "Featured"]},
        )

    def test_categories_are_required(self):
        with self.assertRaises(TypeError):
            microblog.update_post_content(URL, "new body", client=self.client)
        with self.assertRaises(TypeError):
            microblog.update_post_content(URL, "new body", categories=None, client=self.client)
        self.assertEqual(self.session.posts, [])

    def test_writes_off_stops_the_write(self):
        with mock.patch.object(guards, "WRITES_ON", False):
            with self.assertRaises(guards.RoundStop):
                microblog.update_post_content(URL, "new body", categories=[], client=self.client)
        self.assertEqual(self.session.posts, [])

    def test_a_paused_round_stops_the_write(self):
        with mock.patch.object(guards, "PAUSE_FILE", Path(__file__)):
            with self.assertRaises(guards.RoundStop):
                microblog.update_post_content(URL, "new body", categories=[], client=self.client)
        self.assertEqual(self.session.posts, [])

    def test_the_default_client_is_the_rounds(self):
        with mock.patch.dict("os.environ", {"MICROBLOG_API_KEY": "test-token"}):
            self.assertIsInstance(microblog._round_micropub(), Micropub)


class FillMissingAltsTest(unittest.TestCase):
    def test_write_back_reads_the_live_categories_first(self):
        session = FakeSession()
        client = Micropub(token="test-token", session=session)
        post = {
            "url": URL,
            "title": "A post",
            "content_md": '<img src="https://www.thingelstad.com/uploads/2026/a.jpg" alt="">',
            "categories": ["Stale"],
        }
        with (
            mock.patch.object(guards, "PAUSE_FILE", ROOT / "tmp" / "no-such-PAUSED"),
            mock.patch.object(
                microblog, "source_for_url", return_value={"category": ["Photography"]}
            ) as source,
        ):
            filled = microblog.fill_missing_alts(
                [post], vision_call=lambda **_: "A red barn", client=client
            )
        source.assert_called_once_with(URL)
        self.assertEqual(len(filled), 1)
        self.assertEqual(session.posts[0]["replace"]["category"], ["Photography"])
        self.assertIn('alt="A red barn"', session.posts[0]["replace"]["content"][0])


if __name__ == "__main__":
    unittest.main()
