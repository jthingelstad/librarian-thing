"""What WT357 and the 2026-12-24 review showed: a Journal photo's words, an
issue's click tags, and other people's words inside Jamie's posts."""

from __future__ import annotations

import unittest

from librarian_core import corpus as core

JOURNAL = """## Journal

### Wednesday

[12:50 PM](https://www.thingelstad.com/2026/12/09/jim.html) — Happy Birthday to my friend Jim!

<img src="https://x.test/jim.jpg" alt="Two men by a rooster.">

[10:00 PM](https://www.thingelstad.com/2026/12/09/movie.html) — We saw a movie.

<img src="https://x.test/movie-1.jpg" alt="">

<img src="https://x.test/movie-2.jpg" alt="">

---

## Briefly
"""


class PhotoContextTests(unittest.TestCase):
    def test_a_journal_photo_has_its_own_entry(self):
        self.assertIn("friend Jim", core._media_context(JOURNAL, "https://x.test/jim.jpg"))
        for name in ("movie-1", "movie-2"):
            self.assertIn("saw a movie", core._media_context(JOURNAL, f"https://x.test/{name}.jpg"))

    def test_an_entry_under_its_date_line_and_a_heading_after(self):
        text = (
            "[Sunday @ 7:01 PM](https://www.thingelstad.com/2022/10/09/a.html)\n\nVictory!\n\n"
            "![](https://x.test/a.jpg)\n\n### [Next](https://www.thingelstad.com/b)\n"
        )
        self.assertEqual(core._media_context(text, "https://x.test/a.jpg"), "Victory!")

    def test_a_cover_keeps_the_caption_below_it(self):
        text = "Thanks!\n\n---\n\n![](https://x.test/c.jpg)\n\nTwo barges.\n\nMay 5, 2018"
        self.assertEqual(core._media_context(text, "https://x.test/c.jpg"), "Two barges.")


class IssueTagTests(unittest.TestCase):
    TAGS = (
        "ref=weekly-thing-357&utm_source=weekly-thing&utm_medium=web&utm_campaign=weekly-thing-357"
    )

    def test_the_tags_go_and_the_rest_of_the_query_stays(self):
        for tagged, clean in (
            (f"https://a.test/x?{self.TAGS}", "https://a.test/x"),
            (f"https://a.test/x?id=7&{self.TAGS}#part", "https://a.test/x?id=7#part"),
            (
                f"https://a.test/x?id=7&{self.TAGS}".replace("&", "&amp;"),
                "https://a.test/x?id=7",
            ),
        ):
            self.assertEqual(core.without_issue_tags(f"[t]({tagged}) y"), f"[t]({clean}) y")

    def test_another_site_s_own_campaign_is_left_alone(self):
        text = "[t](https://a.test/x?ref=friend&utm_source=mail&utm_campaign=launch)"
        self.assertEqual(core.without_issue_tags(text), text)


class VoiceTests(unittest.TestCase):
    def jamie(self, text):
        return "".join(
            text[s["start"] : s["end"]] for s in core.voice_spans(text) if s["voice"] == "jamie"
        )

    def test_the_family_s_reviews_are_theirs(self):
        text = (
            "We went.\n\n**Jamie**  \nMine.\n\n**Mazie**  \nHers.\n\n**Tyler**: His.\n\nMine too."
        )
        said = self.jamie(text)
        self.assertIn("Mine.", said)
        self.assertIn("Mine too.", said)
        self.assertNotIn("Hers", said)
        self.assertNotIn("His", said)

    def test_a_bold_name_in_jamie_s_sentence_is_jamie_s(self):
        text = "**Tyler turned two today!** A party.\n\n**Mazie:** Key Lime Pie on Day 4."
        self.assertEqual(self.jamie(text), text)

    def test_an_interview_s_answers_are_the_guest_s(self):
        text = "I asked Erik.\n\n**Q: Why?**\n\nA friend.\n\n**Q: How?**\n\nPixels.\n\n---\n\nThanks, Erik."
        said = self.jamie(text)
        self.assertIn("I asked Erik.", said)
        self.assertIn("**Q: How?**", said)
        self.assertNotIn("A friend", said)
        self.assertNotIn("Pixels", said)
        self.assertIn("Thanks, Erik.", said)
        self.assertFalse(core.interview_open([text]))
        self.assertTrue(core.interview_open([text.split("---")[0], "More."]))
        # The next passage of the same interview starts inside an answer.
        spans = core.voice_spans("More pixels.\n\n**Q: Next?**\n\nYes.", mid_interview=True)
        self.assertEqual([s["voice"] for s in spans], ["quoted", "jamie", "quoted"])

    def test_the_introduction_an_overlap_repeats_stays_jamie_s(self):
        intro = " ".join(f"I met Erik, sentence {n}." for n in range(38))
        answer = " ".join(f"We drew pixels, number {n}." for n in range(43))
        chunks = core.chunk_section(f"{intro}\n\n**Q: Why?**\n\n{answer}", max_chars=1600)
        self.assertGreater(len(chunks), 1)
        repeated = 0
        for index, chunk in enumerate(chunks):
            spans = core.voice_spans(chunk, mid_interview=core.starts_mid_interview(chunks, index))
            quoted = "".join(chunk[s["start"] : s["end"]] for s in spans if s["voice"] != "jamie")
            self.assertNotIn("I met Erik", quoted)
            self.assertNotIn("drew pixels", chunk.replace(quoted, "") if quoted else chunk)
            repeated += index > 0 and "I met Erik" in chunk
        self.assertTrue(repeated, "the case needs an overlap that reaches the introduction")


if __name__ == "__main__":
    unittest.main()
