"""The blog round (pipeline/blog/round/): the guards in code, the labeller's
request, a dry round over a small library, and the write path behind its
switch. micro.blog is a fake HTTP session under the real Micropub client,
so the gate that refuses writes is the one the round uses; no network."""

import contextlib
import io
import json
import sys
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import requests
from librarian_core.library import absorb_tree, connect, reindex

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [
    str(ROOT / "pipeline" / "blog" / "round"),
    str(ROOT / "pipeline" / "blog"),
    str(ROOT / "pipeline" / "library"),
]

import alt_text  # noqa: E402
import blog_round  # noqa: E402
import filing  # noqa: E402
import guards  # noqa: E402
from micropub import Micropub, MicropubError  # noqa: E402

TODAY = date(2026, 10, 17)
LAKE = "https://www.thingelstad.com/2026/10/10/lake-day.html"
COFFEE = "https://www.thingelstad.com/2026/10/16/coffee.html"
CHANGED = "https://www.thingelstad.com/2026/10/12/changed.html"
SHARED = "https://www.thingelstad.com/2000/01/01/shared.html"
LAKE_PHOTO = "https://www.thingelstad.com/uploads/2026/a.jpg"
LAKE_BODY = f'A day at the lake.\n\n<img src="{LAKE_PHOTO}" alt="">\n'


def _post(mid: int, url: str, title: str, published: str, categories: list[str], body: str) -> str:
    lines = [
        "---",
        f"microblog_id: {mid}",
        f'url: "{url}"',
        f'title: "{title}"' if title else 'title: ""',
        f'published: "{published}"',
        f"post_kind: {'post' if title else 'micropost'}",
        "categories:" if categories else "categories: []",
        *[f"  - {name}" for name in categories],
        "---",
        body,
    ]
    return "\n".join(lines)


TREE = {
    "blog/posts/2026/10/lake.md": _post(
        100, LAKE, "Lake day", "2026-10-10T15:00:00+00:00", ["Family"], LAKE_BODY
    ),
    "blog/posts/2026/10/coffee.md": _post(
        200, COFFEE, "", "2026-10-16T14:00:00+00:00", [], "Coffee on the North Shore.\n"
    ),
    "blog/posts/2026/10/changed.md": _post(
        300, CHANGED, "Changed", "2026-10-12T15:00:00+00:00", ["Coffee", "Family"], "A post.\n"
    ),
    "blog/posts/2000/01/shared.md": _post(
        377970, SHARED, "Shared", "2000-01-01T15:00:00+00:00", [], "An early post.\n"
    ),
    "blog/index.json": "{}\n",
    "librarian/media-descriptions.json": json.dumps(
        {LAKE_PHOTO: {"description": "A dock on a calm lake", "model": "m"}}
    ),
}

CATALOG = [
    ("Coffee", "coffee", "topic", "Posts about coffee: brewing, beans, cafés."),
    ("Family", "family", "topic", "Posts about Jamie's family."),
    ("North Shore 2025", "north-shore-2025", "trip", ""),
    ("Weekly Thing", "weekly-thing", "project", ""),
    ("Featured", "featured", "featured", ""),
    ("Gallery", "gallery", "kept", ""),
]


class FakeResponse:
    def __init__(self, status: int, body: dict | None = None):
        self.status_code = status
        self.ok = status < 400
        self._body = body or {}
        self.text = json.dumps(self._body)

    def json(self):
        return self._body


class FakeSession:
    """micro.blog's Micropub endpoint, holding each post's categories and body."""

    def __init__(self, posts: dict[str, dict]):
        self.posts = posts
        self.posted: list[dict] = []

    def get(self, url, params=None, headers=None, timeout=None):
        post = self.posts.get(params["url"])
        if post is None:
            return FakeResponse(404)
        return FakeResponse(
            200,
            {
                "properties": {
                    "uid": [post["uid"]],
                    "category": list(post["categories"]),
                    "content": [post["content"]],
                }
            },
        )

    def post(self, url, json=None, headers=None, timeout=None):
        self.posted.append(json)
        replace = json["replace"]
        if "content" in replace:
            self.posts[json["url"]]["content"] = replace["content"][0]
            # micro.blog empties a post's categories on a content-only replace.
            self.posts[json["url"]]["categories"] = []
        if "category" in replace:
            self.posts[json["url"]]["categories"] = list(replace["category"])
        return FakeResponse(202)


def _live() -> dict[str, dict]:
    return {
        LAKE: {"uid": "100", "categories": ["Family"], "content": LAKE_BODY},
        COFFEE: {"uid": "200", "categories": [], "content": "Coffee on the North Shore.\n"},
        CHANGED: {"uid": "300", "categories": ["Coffee", "Family"], "content": "A post.\n"},
        # Micropub answers for the earlier post at the same address.
        SHARED: {"uid": "377969", "categories": [], "content": "Another post.\n"},
    }


def _filing(source_id: str, picks: list[str], **extra) -> filing.Filing:
    labels = {
        "topics": ["coffee"],
        "subjects": [],
        "gist": "Coffee on the North Shore",
        "kind": "note",
        "place": "North Shore",
        "substance": 2,
        "evergreen": False,
    }
    return filing.Filing(
        source_id=source_id,
        labels=labels,
        picks=picks,
        new_trip=extra.get("new_trip", ""),
        missing=extra.get("missing", ""),
        reason="It is about coffee.",
        model="claude-opus-5-5",
        usage={"input_tokens": 1000, "output_tokens": 100},
        stop=extra.get("stop"),
    )


class Library(unittest.TestCase):
    """A small library: three blog posts, one sharing an address, a catalog."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        tmp = Path(self._tmp.name)
        for rel, text in TREE.items():
            path = tmp / "tree" / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")
        self.conn = connect(tmp / "library.db", create=True)
        absorb_tree(self.conn, tmp / "tree", seed=True)
        reindex(self.conn)
        for name, slug, kind, why in CATALOG:
            self.conn.execute(
                "INSERT INTO categories (name, slug, kind, why, made_by, created_at) "
                "VALUES (?, ?, ?, ?, 'jamie', '2026-10-21')",
                (name, slug, kind, why),
            )
        self.conn.execute(
            "INSERT INTO categories (name, slug, kind, made_by, created_at, retired_at) "
            "VALUES ('Book', 'book', 'kept', 'jamie', '2010-01-01', '2026-10-21')"
        )
        for source_id, cats in (("blog-100", ["Family"]), ("blog-300", ["Coffee"])):
            self.conn.execute(
                "INSERT INTO filings (source_id, categories, filed_by, filed_at) "
                "VALUES (?, ?, 'overhaul', '2026-10-21')",
                (source_id, json.dumps(cats)),
            )
        self.conn.execute(
            "INSERT INTO labels (source_id, gist, kind, substance, evergreen, model) "
            "VALUES ('blog-100', 'A day at the lake', 'essay', '4', 1, 'claude-opus-5-5')"
        )
        self.conn.commit()
        self.session = FakeSession(_live())
        self.micropub = Micropub(token="test", session=self.session)
        pause = mock.patch.object(guards, "PAUSE_FILE", tmp / "PAUSED")
        pause.start()
        self.addCleanup(pause.stop)
        self.pause_file = tmp / "PAUSED"
        self.labelled: list[str] = []
        self.picks = {"blog-200": ["Coffee"], "blog-100": ["Family"], "blog-300": ["Coffee"]}
        self.drafts: list[str] = []

    def tearDown(self):
        self.conn.close()
        self._tmp.cleanup()

    def labeller(self, catalog, source_id):
        self.labelled.append(source_id)
        return _filing(source_id, self.picks[source_id])

    def alt_writer(self, src, context):
        self.drafts.append(context)
        return "A dock on a calm lake at dusk"

    def round(self, **kwargs):
        return blog_round.run_round(
            self.conn,
            micropub=self.micropub,
            labeller=self.labeller,
            alt_writer=self.alt_writer,
            today=TODAY,
            **kwargs,
        )


class NameTests(unittest.TestCase):
    def test_names_compare_by_slug_without_accents(self):
        self.assertEqual(guards.slug("Pokémon"), "pokemon")
        self.assertEqual(
            guards.slug("Tammy's NYC Birthday Trip 2023"), "tammy-s-nyc-birthday-trip-2023"
        )
        self.assertTrue(guards.same_set(["Coffee", "Pokémon"], ["pokemon", "COFFEE"]))

    def test_twins_are_refused_but_another_year_is_a_new_trip(self):
        existing = ["Coffee", "Pokémon", "North Shore 2025", "Smart Home"]
        self.assertEqual(guards.twin_of("Coffees", existing), "Coffee")
        self.assertEqual(guards.twin_of("Pokemon", existing), "Pokémon")
        self.assertEqual(guards.twin_of("Smart-Home", existing), "Smart Home")
        self.assertIsNone(guards.twin_of("North Shore 2026", existing))
        self.assertIsNone(guards.twin_of("Lisbon 2026", existing))

    def test_new_names(self):
        self.assertIn("subfolder", guards.check_new_name("Food/Drink", []))
        self.assertIn("retired", guards.check_new_name("Travel Log", []))
        self.assertIn("twin", guards.check_new_name("coffee", ["Coffee"]))
        self.assertIsNone(guards.check_new_name("Switzerland & Italy 2027", ["Coffee"]))


class TargetTests(unittest.TestCase):
    KINDS = {"lisbon-2026": "trip", "coffee": "topic", "gallery": "kept", "weekly-thing": "project"}

    def test_order_is_trip_series_project_topics_kept_and_live_is_kept(self):
        target = guards.target_categories(
            ["Gallery", "Weekly Thing"], ["Coffee", "Lisbon 2026"], self.KINDS
        )
        self.assertEqual(target, ["Lisbon 2026", "Weekly Thing", "Coffee", "Gallery"])

    def test_weekly_thing_featured_and_retired_are_never_added(self):
        target = guards.target_categories(
            [], ["Weekly Thing", "Featured", "Book", "Coffee"], self.KINDS
        )
        self.assertEqual(target, ["Coffee"])

    def test_refusals(self):
        self.assertIn("empty", guards.check_target([], []))
        self.assertIn("remove", guards.check_target(["Coffee", "Family"], ["Coffee"]))
        self.assertIn("Weekly Thing", guards.check_target([], ["Weekly Thing"]))
        self.assertIn("retired", guards.check_target(["Coffee"], ["Coffee", "Book"]))
        self.assertIsNone(guards.check_target(["Coffee"], ["Pokémon", "coffee"]))


class AltSpliceTests(unittest.TestCase):
    SRC = "https://www.thingelstad.com/uploads/2026/a.jpg"

    def test_fills_an_empty_alt_and_nothing_else(self):
        body = f'Before.\n<img src="{self.SRC}" alt="" width="600">\nAfter.'
        edited, why = guards.splice_alt(body, self.SRC, "A dock")
        self.assertEqual(why, "ok")
        self.assertEqual(edited, body.replace('alt=""', 'alt="A dock"'))

    def test_adds_a_missing_alt_attribute_and_keeps_the_img_tag(self):
        body = f"<p><img src='{self.SRC}'></p>"
        edited, _why = guards.splice_alt(body, self.SRC, "A dock")
        self.assertEqual(edited, f"<p><img src='{self.SRC}' alt=\"A dock\"></p>")
        self.assertNotIn("![", edited)

    def test_markdown_image(self):
        edited, _why = guards.splice_alt(f"![]({self.SRC})", self.SRC, "A dock")
        self.assertEqual(edited, f"![A dock]({self.SRC})")

    def test_an_escaped_source_matches(self):
        src = "https://www.thingelstad.com/uploads/2026/a.jpg?w=1&h=2"
        body = '<img src="https://www.thingelstad.com/uploads/2026/a.jpg?w=1&amp;h=2" alt="">'
        edited, _why = guards.splice_alt(body, src, "A dock")
        self.assertIn('alt="A dock"', edited)

    def test_leaves_alt_jamie_wrote_and_images_shown_twice(self):
        filled = f'<img src="{self.SRC}" alt="Jamie wrote this">'
        self.assertEqual(guards.splice_alt(filled, self.SRC, "A dock")[0], None)
        twice = f'<img src="{self.SRC}" alt=""> and ![]({self.SRC})'
        self.assertEqual(
            guards.splice_alt(twice, self.SRC, "A dock")[1],
            "the image is in the post more than once",
        )

    def test_refuses_an_alt_that_would_break_the_markup(self):
        body = f'<img src="{self.SRC}" alt="">'
        self.assertIsNone(guards.splice_alt(body, self.SRC, 'A "dock"')[0])
        self.assertIsNone(guards.splice_alt(body, self.SRC, "A [dock]")[0])

    def test_refuses_an_apostrophe_inside_a_single_quoted_alt(self):
        body = f"<img src='{self.SRC}' alt=''>"
        edited, why = guards.splice_alt(body, self.SRC, "Jamie's dog")
        self.assertIsNone(edited)
        self.assertIn("single quotes", why)
        # The same alt is fine where the quotes are double, or there is no alt yet.
        double = f'<img src="{self.SRC}" alt="">'
        self.assertEqual(
            guards.splice_alt(double, self.SRC, "Jamie's dog")[0],
            f'<img src="{self.SRC}" alt="Jamie\'s dog">',
        )
        bare = f"<img src='{self.SRC}'>"
        self.assertEqual(
            guards.splice_alt(bare, self.SRC, "Jamie's dog")[0],
            f"<img src='{self.SRC}' alt=\"Jamie's dog\">",
        )
        # And a single-quoted alt takes an alt with no apostrophe as before.
        self.assertEqual(
            guards.splice_alt(body, self.SRC, "A dock")[0], f"<img src='{self.SRC}' alt='A dock'>"
        )

    def test_reads_src_and_alt_not_data_src_and_data_alt(self):
        placeholder = "https://www.thingelstad.com/uploads/2026/placeholder.gif"
        body = f'<img data-src="{placeholder}" data-alt="lazy" src="{self.SRC}" alt="">'
        edited, why = guards.splice_alt(body, self.SRC, "A dock")
        self.assertEqual(why, "ok")
        self.assertEqual(edited, body.replace('alt=""', 'alt="A dock"'))
        self.assertIsNone(guards.splice_alt(body, placeholder, "A dock")[0])

    def test_only_alt_changed(self):
        before = f'Hello.\n<img src="{self.SRC}" alt="">'
        self.assertTrue(
            guards.only_alt_changed(before, before.replace('alt=""', 'alt="A dock"'), "A dock")
        )
        self.assertFalse(
            guards.only_alt_changed(
                before, before.replace("Hello", "Hallo").replace('alt=""', 'alt="A dock"'), "A dock"
            )
        )
        self.assertFalse(
            guards.only_alt_changed(before, f"Hello.\n![A dock]({self.SRC})", "A dock")
        )


class GateTests(Library):
    def test_paused_stops_the_round(self):
        self.pause_file.write_text("")
        with self.assertRaises(guards.RoundStop):
            self.round()

    def test_writes_are_refused_while_off_and_nothing_is_posted(self):
        off = mock.patch.object(guards, "WRITES_ON", False)
        off.start()
        self.addCleanup(off.stop)
        with self.assertRaises(guards.RoundStop):
            self.micropub.replace_categories(COFFEE, ["Coffee"])
        with self.assertRaises(guards.RoundStop):
            self.micropub.replace_content(LAKE, "x", ["Family"])
        work = blog_round.Round(
            self.conn,
            micropub=self.micropub,
            labeller=self.labeller,
            alt_writer=self.alt_writer,
            today=TODAY,
        )
        with self.assertRaises(guards.RoundStop):
            work.write({"categories": [], "alt": []})
        self.assertEqual(self.session.posted, [])

    def test_a_read_for_another_post_is_not_trusted(self):
        self.assertIsNone(self.micropub.source(SHARED, "377970"))
        self.assertIsNone(self.micropub.source("https://www.thingelstad.com/nope.html", "1"))

    def test_the_round_never_empties_a_post(self):
        with self.assertRaises(MicropubError):
            self.micropub.replace_categories(COFFEE, [])


class DryRoundTests(Library):
    def test_proposes_for_new_posts_and_writes_nothing_to_micro_blog(self):
        work, result = self.round()
        self.assertEqual(self.session.posted, [])
        self.assertEqual(self.labelled, ["blog-200"])  # the shared-address post is left out
        [proposal] = result["categories"]
        self.assertEqual(proposal["source_id"], "blog-200")
        self.assertEqual(proposal["target"], ["Coffee"])
        self.assertIsNone(proposal["problem"])
        self.assertEqual([row["source_id"] for row in work.made.labels], ["blog-200"])
        [event] = [e for e in work.made.events if e["action"] == "categories"]
        self.assertEqual((event["dry_run"], event["result"]), (1, "proposed"))
        self.assertEqual(json.loads(event["after"]), ["Coffee"])

    def test_someone_elses_change_is_reported_not_adopted(self):
        work, result = self.round()
        [drift] = result["drift"]
        self.assertEqual(drift["source_id"], "blog-300")
        self.assertFalse(work.made.filings)

    def test_drafts_alt_from_the_description_and_the_post(self):
        _work, result = self.round()
        [alt] = result["alt"]
        self.assertEqual(alt["alt"], "A dock on a calm lake at dusk")
        self.assertIsNone(alt["problem"])
        self.assertIn("A dock on a calm lake", self.drafts[0])
        self.assertIn("A day at the lake", self.drafts[0])

    def test_a_dry_run_draft_is_reused_not_paid_twice(self):
        work, _result = self.round()
        blog_round.apply(self.conn, work.made)
        _work, result = self.round()
        self.assertEqual(len(self.drafts), 1)
        self.assertEqual(result["alt"][0]["context"], "drafted by an earlier dry run")

    def test_cached_drafts_still_count_toward_the_proposal_cap(self):
        work, _result = self.round()
        blog_round.apply(self.conn, work.made)
        _work, result = self.round(alt_limit=0)
        self.assertEqual(result["alt"], [])

    def test_a_gone_image_goes_to_alt_skips(self):
        with mock.patch.object(alt_text, "known_dead", return_value=True):
            work, result = blog_round.run_round(
                self.conn,
                micropub=self.micropub,
                labeller=self.labeller,
                alt_writer=lambda src, context: "",
                today=TODAY,
            )
        self.assertEqual([row["url"] for row in work.made.skips], [LAKE_PHOTO])
        blog_round.apply(self.conn, work.made)
        self.assertEqual(blog_round.Round.alt_candidates(work), [])

    def test_recheck_refiles_without_recording_labels_or_events(self):
        work, result = self.round(recheck=1)
        checks = [p for p in result["categories"] if p["check"]]
        self.assertEqual([p["source_id"] for p in checks], ["blog-300"])
        self.assertEqual([row["source_id"] for row in work.made.labels], ["blog-200"])
        self.assertFalse([e for e in work.made.events if e["target"] == "blog-300"])

    def test_a_missing_category_the_catalog_has_is_dropped(self):
        def labeller(catalog, source_id):
            return _filing(source_id, ["Coffee"], missing="Weekly Thing")

        _work, result = blog_round.run_round(
            self.conn,
            micropub=self.micropub,
            labeller=labeller,
            alt_writer=self.alt_writer,
            today=TODAY,
        )
        self.assertEqual(result["categories"][0]["missing"], "")

    def test_featured_candidates_are_a_week_old_titled_posts(self):
        _work, result = self.round()
        [candidate] = result["featured"]
        self.assertEqual(candidate["source_id"], "blog-100")
        self.assertEqual((candidate["substance"], candidate["evergreen"]), ("4", True))

    def test_weekly_featured_lists_cover_every_day_once(self):
        days = [date(2026, 10, 1) + timedelta(days=n) for n in range(21)]
        for n, day in enumerate(days):
            self.conn.execute(
                "INSERT INTO sources (id, kind, path, title, published, sha256, pulled_at) "
                "VALUES (?, 'post', '', 'A titled post', ?, '', '')",
                # 9 p.m. Central is the next day in UTC.
                (f"blog-9{n:02d}", f"{day + timedelta(days=1)}T02:00:00+00:00"),
            )

        def listed(today):
            work = blog_round.Round(
                self.conn,
                micropub=self.micropub,
                labeller=self.labeller,
                alt_writer=self.alt_writer,
                today=today,
            )
            return [
                c["source_id"] for c in work.featured_candidates() if c["source_id"] >= "blog-900"
            ]

        first, second = listed(date(2026, 10, 15)), listed(date(2026, 10, 22))
        self.assertEqual(sorted(first), [f"blog-9{n:02d}" for n in range(1, 8)])
        self.assertEqual(sorted(second), [f"blog-9{n:02d}" for n in range(8, 15)])

    def test_apply_records_what_the_round_made(self):
        work, result = self.round()
        blog_round.apply(self.conn, work.made)
        gist = self.conn.execute("SELECT gist FROM labels WHERE source_id = 'blog-200'").fetchone()
        self.assertEqual(gist["gist"], "Coffee on the North Shore")
        n = self.conn.execute("SELECT count(*) AS n FROM events WHERE dry_run = 1").fetchone()["n"]
        self.assertEqual(n, 2)  # one category write, one alt
        text = blog_round.report("2026-10-17", result)
        self.assertIn("nothing reaches micro.blog until `--write`", text)
        self.assertIn("blog-300", text)


class WriteTests(Library):
    """The write path, with writes switched on against the fake session."""

    def setUp(self):
        super().setUp()
        on = mock.patch.object(guards, "WRITES_ON", True)
        on.start()
        self.addCleanup(on.stop)
        self.work = blog_round.Round(
            self.conn,
            micropub=self.micropub,
            labeller=self.labeller,
            alt_writer=self.alt_writer,
            today=TODAY,
        )

    def _proposals(self):
        _work, result = blog_round.run_round(
            self.conn,
            micropub=self.micropub,
            labeller=self.labeller,
            alt_writer=self.alt_writer,
            today=TODAY,
        )
        return result

    def test_writes_categories_and_alt_and_reads_them_back(self):
        said = self.work.write(self._proposals())
        self.assertEqual(self.session.posts[COFFEE]["categories"], ["Coffee"])
        self.assertIn('alt="A dock on a calm lake at dusk"', self.session.posts[LAKE]["content"])
        self.assertEqual(len(said["written"]), 2)
        filings = {row["source_id"]: row for row in self.work.made.filings}
        self.assertEqual(json.loads(filings["blog-200"]["categories"]), ["Coffee"])
        self.assertEqual(filings["blog-200"]["filed_by"], "librarian")
        self.assertEqual(json.loads(filings["blog-100"]["alt_filled"]), [LAKE_PHOTO])
        self.assertEqual(filings["blog-100"]["filed_by"], "overhaul")

    def test_alt_can_follow_a_category_filing_in_the_same_round(self):
        self.conn.execute("DELETE FROM filings WHERE source_id = 'blog-100'")
        self.conn.commit()
        proposals = {
            "categories": [
                {
                    "source_id": "blog-100",
                    "url": LAKE,
                    "live": ["Family"],
                    "picks": ["Coffee"],
                    "new_trip": "",
                    "check": False,
                    "problem": None,
                }
            ],
            "alt": [
                {
                    "source_id": "blog-100",
                    "url": LAKE,
                    "src": LAKE_PHOTO,
                    "alt": "A dock on a calm lake at dusk",
                    "problem": None,
                }
            ],
        }
        said = self.work.write(proposals)
        self.assertEqual(self.session.posts[LAKE]["categories"], ["Coffee", "Family"])
        self.assertIn('alt="A dock on a calm lake at dusk"', self.session.posts[LAKE]["content"])
        self.assertEqual(len(said["written"]), 2)

    def test_a_post_already_filed_right_is_recorded_so_its_alt_can_follow(self):
        self.conn.execute("DELETE FROM filings WHERE source_id = 'blog-100'")
        self.conn.commit()
        proposals = self._proposals()
        proposal = next(p for p in proposals["categories"] if p["source_id"] == "blog-100")
        self.assertEqual(proposal["picks"], ["Family"])
        said = self.work.write(proposals)
        self.assertIn("blog-100: nothing to add; recorded as filed", said["left"])
        self.assertIn('alt="A dock on a calm lake at dusk"', self.session.posts[LAKE]["content"])
        # Only the alt edit reaches micro.blog, and nothing counts as a category write.
        sent = [p["replace"] for p in self.session.posted if p["url"] == LAKE]
        self.assertEqual([list(change) for change in sent], [["content", "category"]])
        events = [e for e in self.work.made.events if e["target"] == "blog-100"]
        self.assertEqual(events, [])
        blog_round.apply(self.conn, self.work.made)
        row = self.conn.execute(
            "SELECT categories, jamie_set, filed_by FROM filings WHERE source_id = 'blog-100'"
        ).fetchone()
        self.assertEqual(tuple(row), ('["Family"]', 0, "librarian"))
        self.assertNotIn("blog-100", self.work.unfiled(10))

    def test_an_alt_edit_keeps_the_posts_categories(self):
        self.work.write(self._proposals())
        self.assertEqual(self.session.posts[LAKE]["categories"], ["Family"])
        sent = [p for p in self.session.posted if "content" in p["replace"]]
        self.assertEqual(sent[0]["replace"]["category"], ["Family"])

    def test_an_alt_edit_that_loses_categories_is_not_ok(self):
        real_post = self.session.post

        def drops_categories(url, json=None, headers=None, timeout=None):
            answer = real_post(url, json=json, headers=headers, timeout=timeout)
            if "content" in json["replace"]:
                self.session.posts[json["url"]]["categories"] = []
            return answer

        self.session.post = drops_categories
        said = self.work.write({"alt": self._proposals()["alt"]})
        self.assertTrue(any("read-back differs" in line for line in said["left"]))

    def _emptied_by_alt(self) -> None:
        """blog-100 as the 10-28 round left it: its alt written, then its
        categories emptied by micro.blog."""
        self.conn.execute(
            "INSERT INTO events (at, run, action, target, before, after, dry_run, result) "
            "VALUES ('2026-10-28T10:09:40Z', 'r', 'alt', ?, ?, '{}', 0, 'ok')",
            (LAKE_PHOTO, json.dumps({"source_id": "blog-100", "alt": ""})),
        )
        self.conn.execute("UPDATE sources SET categories = '[]' WHERE id = 'blog-100'")
        self.conn.commit()
        self.session.posts[LAKE]["categories"] = []

    def test_restores_categories_the_alt_edit_emptied(self):
        self._emptied_by_alt()
        lost = self.work.lost_to_alt()
        self.assertEqual([d["source_id"] for d in lost], ["blog-100"])
        said = self.work.write({"restore": lost})
        self.assertEqual(self.session.posts[LAKE]["categories"], ["Family"])
        self.assertEqual(said["written"], ["blog-100: restored Family"])

    def test_restore_leaves_jamie_set_and_refilled_posts_alone(self):
        self._emptied_by_alt()
        lost = self.work.lost_to_alt()
        self.session.posts[LAKE]["categories"] = ["Coffee"]
        said = self.work.write({"restore": lost})
        self.assertEqual(self.session.posts[LAKE]["categories"], ["Coffee"])
        self.assertIn("categories again", said["left"][0])
        self.conn.execute("UPDATE filings SET jamie_set = 1 WHERE source_id = 'blog-100'")
        self.conn.commit()
        self.assertEqual(self.work.lost_to_alt(), [])
        said = self.work.write({"restore": lost})
        self.assertIn("left alone", said["left"][0])

    def test_restore_ignores_alt_edits_made_after_the_fix_and_restored_posts(self):
        self._emptied_by_alt()
        self.conn.execute("UPDATE events SET at = '2026-11-04T10:00:00Z' WHERE action = 'alt'")
        self.conn.commit()
        self.assertEqual(self.work.lost_to_alt(), [])
        self.conn.execute("UPDATE events SET at = '2026-10-28T10:09:40Z' WHERE action = 'alt'")
        self.conn.execute(
            "INSERT INTO events (at, run, action, target, before, after, dry_run, result) "
            "VALUES ('2026-11-03T15:00:00Z', 'r', 'categories', 'blog-100', '[]', "
            "'[\"Family\"]', 0, 'ok')"
        )
        self.conn.commit()
        self.assertEqual(self.work.lost_to_alt(), [])

    def test_restore_ignores_drift_with_no_alt_edit(self):
        self.conn.execute("UPDATE sources SET categories = '[]' WHERE id = 'blog-100'")
        self.conn.commit()
        self.assertEqual(self.work.lost_to_alt(), [])

    def _emptied_by_write_back(self) -> None:
        """blog-100 as WT Builder's write-back left a filed post: no alt
        edit of the round's, its categories gone on micro.blog."""
        self.conn.execute("UPDATE sources SET categories = '[]' WHERE id = 'blog-100'")
        self.conn.commit()
        self.session.posts[LAKE]["categories"] = []

    def test_restores_categories_the_write_back_emptied_only_for_named_posts(self):
        self._emptied_by_write_back()
        self.assertEqual(self.work.to_restore(), [])
        said = self.work.write({"restore": [{"source_id": "blog-100"}]})
        self.assertIn("left alone", said["left"][0])
        self.assertEqual(self.session.posts[LAKE]["categories"], [])
        with mock.patch.object(blog_round, "EMPTIED_BY_WRITE_BACK", frozenset({"blog-100"})):
            lost = self.work.to_restore()
            self.assertEqual([d["source_id"] for d in lost], ["blog-100"])
            said = self.work.write({"restore": lost})
        self.assertEqual(self.session.posts[LAKE]["categories"], ["Family"])
        self.assertEqual(said["written"], ["blog-100: restored Family"])

    def test_write_back_restore_leaves_jamie_set_refilled_and_restored_posts_alone(self):
        self._emptied_by_write_back()
        with mock.patch.object(blog_round, "EMPTIED_BY_WRITE_BACK", frozenset({"blog-100"})):
            lost = self.work.to_restore()
            self.session.posts[LAKE]["categories"] = ["Coffee"]
            said = self.work.write({"restore": lost})
            self.assertEqual(self.session.posts[LAKE]["categories"], ["Coffee"])
            self.assertIn("categories again", said["left"][0])
            self.conn.execute(
                "INSERT INTO events (at, run, action, target, before, after, dry_run, result) "
                "VALUES ('2026-12-01T14:00:00Z', 'r', 'categories', 'blog-100', '[]', "
                "'[\"Family\"]', 0, 'ok')"
            )
            self.conn.commit()
            self.assertEqual(self.work.to_restore(), [])
            self.conn.execute("DELETE FROM events WHERE at = '2026-12-01T14:00:00Z'")
            self.conn.execute("UPDATE filings SET jamie_set = 1 WHERE source_id = 'blog-100'")
            self.conn.commit()
            self.assertEqual(self.work.to_restore(), [])

    def test_featured_go_adds_featured_last_and_keeps_the_rest(self):
        said = self.work.write({"featured_go": [{"source_id": "blog-100", "url": LAKE}]})
        self.assertEqual(self.session.posts[LAKE]["categories"], ["Family", "Featured"])
        self.assertEqual(said["written"], ["blog-100: Family, Featured"])
        filings = {row["source_id"]: row for row in self.work.made.filings}
        self.assertEqual(json.loads(filings["blog-100"]["categories"]), ["Family", "Featured"])
        said = self.work.write({"featured_go": [{"source_id": "blog-100", "url": LAKE}]})
        self.assertEqual(len(self.session.posted), 1)

    def test_featured_writes_count_toward_the_category_cap(self):
        self.conn.execute(
            "INSERT INTO events (at, action, target, dry_run, result) "
            "VALUES (?, 'featured', 'blog-300', 0, 'ok')",
            (f"{TODAY.isoformat()}T18:00:00Z",),
        )
        self.assertEqual(self.work.done_today()["categories"], 1)

    def test_candidates_alone_write_no_featured(self):
        proposals = {"featured": [{"source_id": "blog-100", "url": LAKE}]}
        self.work.write(proposals)
        self.assertEqual(self.session.posted, [])

    def test_featured_go_refuses_a_kind_never_featured(self):
        self.conn.execute("UPDATE labels SET kind = 'link' WHERE source_id = 'blog-100'")
        said = self.work.write({"featured_go": [{"source_id": "blog-100", "url": LAKE}]})
        self.assertEqual(self.session.posted, [])
        self.assertIn("never Featured", said["left"][0])

    def test_featured_go_leaves_a_post_someone_else_changed(self):
        self.session.posts[LAKE]["categories"] = ["Coffee"]
        said = self.work.write({"featured_go": [{"source_id": "blog-100", "url": LAKE}]})
        self.assertEqual(self.session.posted, [])
        self.assertIn("someone else changed", said["left"][0])

    def test_featured_go_refuses_a_url_that_is_not_the_post(self):
        said = self.work.write({"featured_go": [{"source_id": "blog-100", "url": COFFEE}]})
        self.assertEqual(self.session.posted, [])
        self.assertIn("not that post", said["left"][0])

    def test_compare_and_set_adopts_a_change_made_since_the_proposal(self):
        proposals = self._proposals()
        self.session.posts[COFFEE]["categories"] = ["Family"]
        said = self.work.write(proposals)
        self.assertEqual(self.session.posts[COFFEE]["categories"], ["Family"])
        self.assertTrue(any("someone else changed" in line for line in said["left"]))
        filings = {row["source_id"]: row for row in self.work.made.filings}
        self.assertEqual(
            (filings["blog-200"]["jamie_set"], filings["blog-200"]["filed_by"]), (1, "jamie")
        )

    def test_a_pick_outside_the_catalog_is_never_written(self):
        proposals = self._proposals()
        proposals["categories"][0]["picks"] = ["Cofee"]
        said = self.work.write(proposals)
        self.assertEqual(self.session.posts[COFFEE]["categories"], [])
        self.assertTrue(any("not in the catalog" in line for line in said["left"]))

    def test_a_new_trip_needs_acceptance_and_a_description(self):
        self.picks["blog-200"] = ["Coffee"]
        proposals = self._proposals()
        proposals["categories"][0]["new_trip"] = "North Shore 2026"
        entry = {"name": "North Shore 2026", "kind": "trip", "description": "", "accept": True}
        proposals["new_categories"] = [entry]
        said = self.work.write(dict(proposals, alt=[]))
        self.assertEqual(self.session.posts[COFFEE]["categories"], ["Coffee"])
        self.assertTrue(any("description" in line for line in said["left"]))

        self.session.posts[COFFEE]["categories"] = []
        entry["description"] = "Jamie's 2026 trip up the North Shore of Lake Superior."
        self.work.write(dict(proposals, alt=[]))
        self.assertEqual(self.session.posts[COFFEE]["categories"], ["North Shore 2026", "Coffee"])
        self.assertEqual([row["name"] for row in self.work.made.categories], ["North Shore 2026"])

    def _unanswered(self, *, landed: bool):
        """The next write times out; ``landed`` says whether it was made."""
        send = self.session.post

        def post(*args, **kwargs):
            if landed:
                send(*args, **kwargs)
            raise requests.Timeout("read timed out")

        return mock.patch.object(self.session, "post", post)

    def test_a_write_that_landed_without_an_answer_is_the_librarians(self):
        with self._unanswered(landed=True):
            said = self.work.write(dict(self._proposals(), alt=[]))
        self.assertEqual(self.session.posts[COFFEE]["categories"], ["Coffee"])
        self.assertTrue(any(line.startswith("blog-200") for line in said["written"]))
        (row,) = [r for r in self.work.made.filings if r["source_id"] == "blog-200"]
        self.assertEqual((json.loads(row["categories"]), row["jamie_set"]), (["Coffee"], 0))

    def test_a_write_that_never_landed_records_nothing(self):
        with self._unanswered(landed=False):
            said = self.work.write(dict(self._proposals(), alt=[]))
        self.assertTrue(any("did not take the write" in line for line in said["left"]))
        self.assertEqual([r for r in self.work.made.filings if r["source_id"] == "blog-200"], [])

    def test_a_dropped_connection_is_a_micropub_error(self):
        with mock.patch.object(self.session, "get", side_effect=requests.ConnectionError("x")):
            with self.assertRaises(MicropubError):
                self.work.write(dict(self._proposals(), alt=[]))

    def test_the_pace_cap_stops_and_asks_jamie(self):
        proposals = self._proposals()
        with mock.patch.object(guards, "CATEGORY_CAP", 0):
            said = self.work.write(proposals)
        self.assertEqual(self.session.posts[COFFEE]["categories"], [])
        self.assertEqual(said["needs_jamie"], ["past 0 category writes today"])

    def test_an_already_filled_alt_does_not_trip_the_pace_cap_on_retry(self):
        self.session.posts[LAKE]["content"] = LAKE_BODY.replace(
            'alt=""', 'alt="A dock on a calm lake at dusk"'
        )
        proposals = {
            "categories": [],
            "alt": [
                {
                    "source_id": "blog-100",
                    "url": LAKE,
                    "src": LAKE_PHOTO,
                    "alt": "A dock on a calm lake at dusk",
                    "problem": None,
                }
            ],
        }
        with mock.patch.object(guards, "ALT_CAP", 0):
            said = self.work.write(proposals)
        self.assertEqual(said["needs_jamie"], [])
        self.assertEqual(self.session.posted, [])

    def test_alt_waits_for_a_post_to_be_filed(self):
        proposals = {
            "categories": [],
            "alt": [
                {
                    "source_id": "blog-200",
                    "url": COFFEE,
                    "src": LAKE_PHOTO,
                    "alt": "x",
                    "problem": None,
                }
            ],
        }
        said = self.work.write(proposals)
        self.assertEqual(self.session.posted, [])
        self.assertIn("file it first", said["left"][0])


class FailureAfterWriteTests(Library):
    """A write that reached micro.blog keeps its event and filing rows,
    whatever fails after it: without them the day's cap undercounts and a
    later round adopts the round's own write as Jamie's."""

    def setUp(self):
        super().setUp()
        on = mock.patch.object(guards, "WRITES_ON", True)
        on.start()
        self.addCleanup(on.stop)
        self.work = blog_round.Round(
            self.conn,
            micropub=self.micropub,
            labeller=self.labeller,
            alt_writer=self.alt_writer,
            today=TODAY,
        )

    PROPOSALS = {
        "categories": [
            {
                "source_id": source_id,
                "url": url,
                "live": live,
                "picks": ["Coffee"],
                "new_trip": "",
                "check": False,
                "problem": None,
            }
            for source_id, url, live in (("blog-200", COFFEE, []), ("blog-100", LAKE, ["Family"]))
        ]
    }

    def _fail_reads_after(self, count: int):
        """micro.blog answers ``count`` reads, then 503 to every later one."""
        real_get, seen = self.session.get, []

        def get(url, params=None, headers=None, timeout=None):
            seen.append(params["url"])
            if len(seen) > count:
                return FakeResponse(503)
            return real_get(url, params=params, headers=headers, timeout=timeout)

        self.session.get = get

    def test_a_failed_read_back_still_records_the_write(self):
        self._fail_reads_after(1)
        with contextlib.redirect_stderr(io.StringIO()) as err:
            said = self.work.write({"categories": self.PROPOSALS["categories"][:1]})
        self.assertEqual(self.session.posts[COFFEE]["categories"], ["Coffee"])
        self.assertEqual(said["left"], ["blog-200: the read-back differs"])
        self.assertIn("the read-back failed", err.getvalue())
        filings = {row["source_id"]: row for row in self.work.made.filings}
        self.assertEqual(json.loads(filings["blog-200"]["categories"]), ["Coffee"])
        self.assertEqual(
            [(row["target"], row["result"]) for row in self.work.made.events],
            [("blog-200", "mismatch")],
        )

    def _main(self, saved: list):
        proposals = Path(self._tmp.name) / "proposals.json"
        proposals.write_text(json.dumps(self.PROPOSALS), encoding="utf-8")

        @contextlib.contextmanager
        def library_conn():
            yield self.conn

        with (
            mock.patch.object(blog_round, "load_dotenv"),
            mock.patch.object(blog_round, "Micropub", return_value=self.micropub),
            mock.patch.object(blog_round, "_labeller", return_value=self.labeller),
            mock.patch.object(blog_round.library, "_library", library_conn),
            mock.patch.object(blog_round, "OUT_DIR", Path(self._tmp.name) / "out"),
            mock.patch.object(blog_round, "_save", lambda made, sync: saved.append((made, sync))),
            contextlib.redirect_stdout(io.StringIO()),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            return blog_round.main(["--write", str(proposals), "--no-sync"])

    def test_a_failure_later_in_the_round_still_saves_what_was_written(self):
        # The first post is read, written and read back; micro.blog then
        # fails the second post's first read, which stops the round.
        self._fail_reads_after(2)
        saved: list = []
        self.assertEqual(self._main(saved), 1)
        self.assertEqual(self.session.posts[COFFEE]["categories"], ["Coffee"])
        self.assertEqual(len(saved), 1)
        made, sync = saved[0]
        self.assertFalse(sync)
        self.assertEqual(
            [(row["target"], row["result"]) for row in made.events], [("blog-200", "ok")]
        )
        self.assertEqual([row["source_id"] for row in made.filings], ["blog-200"])

    def test_a_clean_round_saves_once(self):
        saved: list = []
        self.assertEqual(self._main(saved), 0)
        self.assertEqual(len(saved), 1)
        self.assertEqual(len(saved[0][0].events), 2)


class LabellerTests(Library):
    def test_the_schema_offers_only_the_catalog_and_never_weekly_thing_or_featured(self):
        catalog = filing.load_catalog(self.conn)
        schema = filing.schema(catalog)
        props = schema["properties"]
        self.assertEqual(props["project"]["enum"], [""])
        self.assertEqual(props["topics_filed"]["items"]["enum"], ["Coffee", "Family"])
        self.assertEqual(props["trip"]["enum"], ["", "North Shore 2025"])
        self.assertNotIn("Book", json.dumps(schema))
        self.assertFalse(schema["additionalProperties"])
        self.assertEqual(sorted(schema["required"]), sorted(props))
        self.assertIn("Coffee: Posts about coffee", catalog.text)

    def test_request_and_answer(self):
        catalog = filing.load_catalog(self.conn)
        request = filing.request(self.conn, catalog, "blog-100")
        self.assertEqual(request["model"], "claude-opus-5-6")
        self.assertEqual(request["fallbacks"], "default")
        self.assertEqual(request["system"][0]["cache_control"], {"type": "ephemeral"})
        self.assertIn("[Photo: A dock on a calm lake]", request["messages"][0]["content"])
        answer = {
            "topics": ["lakes"],
            "subjects": [],
            "gist": "A day at the lake",
            "kind": "photo",
            "place": "",
            "substance": 2,
            "evergreen": True,
            "trip": "",
            "new_trip": "",
            "series": "",
            "project": "",
            "topics_filed": ["Family"],
            "others": ["Gallery"],
            "missing": "",
            "reason": "A family day out.",
        }
        message = SimpleNamespace(
            model="claude-opus-5-6",
            stop_reason="end_turn",
            content=[SimpleNamespace(type="text", text=json.dumps(answer))],
            usage=SimpleNamespace(input_tokens=10, output_tokens=5),
        )
        client = SimpleNamespace(
            beta=SimpleNamespace(messages=SimpleNamespace(create=lambda **kwargs: message))
        )
        result = filing.file_post(client, self.conn, catalog, "blog-100")
        self.assertEqual(result.picks, ["Family", "Gallery"])
        self.assertEqual(result.labels["kind"], "photo")
        message.stop_reason = "refusal"
        self.assertEqual(filing.file_post(client, self.conn, catalog, "blog-100").picks, [])
        # Opus 5.6 can stop with JSON that never matched the schema: not an answer.
        message.stop_reason = "schema_enforcement_failed"
        message.content = [SimpleNamespace(type="text", text='{"topics": ["la')]
        stopped = filing.file_post(client, self.conn, catalog, "blog-100")
        self.assertEqual((stopped.stop, stopped.picks), ("schema_enforcement_failed", []))


if __name__ == "__main__":
    unittest.main()
