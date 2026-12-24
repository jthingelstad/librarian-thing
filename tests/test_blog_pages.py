"""micro.blog Pages join the blog corpus as their own sources (2026-10-01).

Jamie: "it is currently not pulling in my Pages from micro.blog. It is only
looking at Posts." Pages come from the Micropub ``pages`` channel. Their uids
are a separate number space from posts (page 71862 shares its number with a
post), so a page is keyed ``page_id`` and never ``microblog_id``. A page's
``published`` is its last edit, so pages are undated: ``updated``, never
``publish_date``. Family pages and pages about the website are left out.
"""

import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from librarian_core.corpus import body_hash, build_blog_corpus, build_reference_corpus
from librarian_core.paths import REPO

# ingest_blog imports its sibling microblog.py, as it does when run as a script.
sys.path.insert(0, str(REPO / "pipeline" / "blog"))
spec = importlib.util.spec_from_file_location(
    "test_ingest_blog_module", REPO / "pipeline" / "blog" / "ingest_blog.py"
)
ingest_blog = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ingest_blog)

PAGE_URL = "https://www.thingelstad.com/charlie-brown-tree/"
POST_URL = "https://www.thingelstad.com/2019/12/01/tree-post.html"


def _item(uid, url, content, *, name="A page", template=None, status="published"):
    props = {
        "uid": [uid],
        "url": [url],
        "name": [name],
        "content": [content],
        "published": ["2024-12-15T10:00:00-06:00"],
        "post-status": [status],
    }
    if template is not None:
        props["microblog-template"] = [template]
    return {"type": ["h-entry"], "properties": props}


class PagesFloorTests(unittest.TestCase):
    """An empty or short pages answer deletes no page file: the same 90%
    floor as the posts, held before anything is written."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.blog = Path(tmp.name) / "blog"
        self.pages_dir = self.blog / "pages"
        self.pages_dir.mkdir(parents=True)
        self.index_path = self.blog / "index.json"
        self.known = {}
        for n in range(10):
            (self.pages_dir / f"page-{n}.md").write_text("kept\n", encoding="utf-8")
            self.known[str(n)] = {"path": f"pages/page-{n}.md"}
        self.index = {"highest_id": 0, "post_count": 0, "posts": {}, "pages": self.known}
        self.index_path.write_text(json.dumps(self.index), encoding="utf-8")
        for name, value in (
            ("BLOG_DIR", self.blog),
            ("PAGES_DIR", self.pages_dir),
            ("INDEX_PATH", self.index_path),
        ):
            patcher = mock.patch.object(ingest_blog, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def _run(self, items, *argv):
        with (
            mock.patch.object(ingest_blog, "iter_posts", return_value=[]),
            mock.patch.object(ingest_blog, "fetch_pages", return_value=items),
            mock.patch.object(sys, "argv", ["ingest_blog.py", *argv]),
            contextlib.redirect_stdout(io.StringIO()),
            contextlib.redirect_stderr(io.StringIO()) as err,
        ):
            return ingest_blog.main(), err.getvalue()

    def _files(self):
        return sorted(path.name for path in self.pages_dir.rglob("*.md"))

    def _items(self, count):
        return [
            _item(n, f"https://www.thingelstad.com/page-{n}/", f"Page {n} body.")
            for n in range(count)
        ]

    def test_an_empty_answer_deletes_nothing(self):
        before = self._files()
        code, err = self._run([])
        self.assertEqual(code, 1)
        self.assertIn("refusing to write", err)
        self.assertEqual(self._files(), before)
        self.assertEqual(json.loads(self.index_path.read_text(encoding="utf-8")), self.index)

    def test_a_short_answer_deletes_nothing(self):
        before = self._files()
        code, _ = self._run(self._items(8))
        self.assertEqual(code, 1)
        self.assertEqual(self._files(), before)

    def test_an_answer_at_the_floor_is_written(self):
        code, _ = self._run(self._items(9))
        self.assertEqual(code, 0)
        self.assertEqual(len(self._files()), 9)
        written = json.loads(self.index_path.read_text(encoding="utf-8"))
        self.assertEqual(written["page_count"], 9)

    def test_a_first_ingest_with_no_known_pages_is_written(self):
        for path in self.pages_dir.glob("*.md"):
            path.unlink()
        self.index_path.write_text(json.dumps({"posts": {}}), encoding="utf-8")
        code, _ = self._run(self._items(2))
        self.assertEqual(code, 0)
        self.assertEqual(len(self._files()), 2)


class PageIngestTests(unittest.TestCase):
    def test_page_path_collapses_double_slashes(self):
        self.assertEqual(ingest_blog._page_path("https://www.thingelstad.com/about//"), "/about")
        self.assertEqual(ingest_blog._page_path("https://www.thingelstad.com/"), "/")

    def test_exclusion_reasons(self):
        excl = ingest_blog.page_exclusion
        self.assertEqual(excl("/family/kids", "Hi.", template=False), "family page")
        self.assertEqual(excl("/family", "Hi.", template=False), "family page")
        self.assertIsNone(excl("/familyish", "Real words.", template=False))
        self.assertEqual(
            excl("/pagefind", "Search.", template=False), "about the website, not content"
        )
        self.assertEqual(excl("/x", "Body.", template=True), "micro.blog template page")
        self.assertEqual(excl("/x", "  \n", template=False), "empty")
        self.assertEqual(
            excl("/x", "https://example.com/elsewhere", template=False), "redirect stub"
        )
        self.assertEqual(
            excl("/x", "- [Books](/books/)\n- [Movies](/movies/)", template=False),
            "navigation only",
        )
        self.assertIsNone(excl("/x", "- [Books](/books/)\n\nSome words of my own.", template=False))

    def test_render_page_normalises_url_and_path(self):
        page, skipped = ingest_blog.render_page(
            _item(
                71862,
                "https://www.thingelstad.com/lists//charlie-brown-tree",
                "The tree.",
                name="Charlie Brown Tree",
            )
        )
        self.assertIsNone(skipped)
        self.assertEqual(page["id"], 71862)
        self.assertEqual(page["url"], "https://www.thingelstad.com/lists/charlie-brown-tree/")
        self.assertEqual(page["path"], "pages/lists/charlie-brown-tree.md")
        self.assertEqual(page["updated"], "2024-12-15T10:00:00-06:00")

    def test_render_page_reports_exclusions_and_skips_drafts(self):
        page, skipped = ingest_blog.render_page(
            _item(5, "https://www.thingelstad.com/family/us/", "Us.")
        )
        self.assertIsNone(page)
        self.assertEqual(skipped["reason"], "family page")
        self.assertEqual(
            ingest_blog.render_page(_item(6, PAGE_URL, "Draft.", status="draft")), (None, None)
        )

    def test_colliding_paths_are_disambiguated_by_id(self):
        pages, _ = ingest_blog.render_pages(
            [
                _item(1, "https://www.thingelstad.com/books/", "One."),
                _item(2, "https://www.thingelstad.com/books//", "Two."),
            ]
        )
        self.assertEqual(sorted(p["path"] for p in pages), ["pages/books-2.md", "pages/books.md"])


class PageCorpusTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        posts = root / "posts" / "2019" / "12"
        posts.mkdir(parents=True)
        (posts / "2019-12-01-tree-post.md").write_text(
            "---\n"
            "microblog_id: 71862\n"
            f'url: "{POST_URL}"\n'
            'title: "A post about the tree"\n'
            'published: "2019-12-01T10:00:00+00:00"\n'
            "post_kind: post\n"
            "categories: []\n"
            "---\n\n"
            "We put up the [little tree](https://www.thingelstad.com/charlie-brown-tree/) again.\n",
            encoding="utf-8",
        )
        pages = root / "pages"
        pages.mkdir()
        (pages / "charlie-brown-tree.md").write_text(
            "---\n"
            "page_id: 71862\n"
            f'url: "{PAGE_URL}"\n'
            'title: "Charlie Brown Tree"\n'
            'updated: "2024-12-15T10:00:00-06:00"\n'
            "post_kind: page\n"
            "categories: []\n"
            "---\n\n"
            "The Charlie Brown tree has stood in our window every December since 2009.\n\n"
            '<img src="https://www.thingelstad.com/uploads/2020/tree.jpg" alt="The tree">\n',
            encoding="utf-8",
        )
        archive = root / "archive"
        archive.mkdir()
        self.corpus = build_blog_corpus(blog_dir=root / "posts", archive_dir=archive)
        # A page's passages are the reference corpus's (2026-10-23); its
        # record, links and media stay in the blog corpus.
        self.reference = build_reference_corpus(
            archive_dir=archive,
            site_dir=root / "no-site",
            faq_path=root / "no-faq.json",
            things_path=root / "no-things.json",
            pages_dir=pages,
            reference_dir=root / "no-reference",
            unpublished_dir=root / "no-unpublished",
        )

    def test_page_is_its_own_source(self):
        self.assertEqual(self.corpus["page_count"], 1)
        page = next(p for p in self.corpus["posts"] if p.get("page_id"))
        self.assertEqual(page["page_id"], 71862)
        self.assertNotIn("microblog_id", {k for k, v in page.items() if v is not None})
        self.assertIsNone(page.get("publish_date"))
        self.assertEqual(page["updated"], "2024-12-15T10:00:00-06:00")
        self.assertEqual(page["post_kind"], "page")

    def test_page_chunks_and_media_key_by_page_id(self):
        self.assertEqual([c for c in self.corpus["chunks"] if c.get("page_id")], [])
        chunks = [c for c in self.reference["chunks"] if c.get("page_id")]
        self.assertTrue(chunks)
        self.assertEqual(self.reference["page_count"], 1)
        for chunk in chunks:
            self.assertEqual(
                chunk["id"], f"page:71862:{chunk['id'].split(':')[2]}:{body_hash(chunk['text'])}"
            )
            self.assertIsNone(chunk.get("microblog_id"))
            self.assertEqual(chunk["section"], "Page")
        media = [m for m in self.corpus["media"] if m["url"].endswith("tree.jpg")]
        self.assertEqual([m.get("page_id") for m in media], [71862])
        self.assertIsNone(media[0].get("microblog_id"))
        rows = self.corpus["posts"] + self.corpus["chunks"] + self.corpus["media"] + chunks
        for row in rows:
            self.assertFalse(row.get("page_id") and row.get("microblog_id"), row)

    def test_a_post_link_to_a_page_resolves_to_the_page(self):
        link = next(link for link in self.corpus["links"] if link.get("url") == PAGE_URL)
        self.assertEqual(link["microblog_id"], 71862)
        self.assertEqual(link["target_page_id"], 71862)
        self.assertIsNone(link.get("target_microblog_id"))


if __name__ == "__main__":
    unittest.main()
