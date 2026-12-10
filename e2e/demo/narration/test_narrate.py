#!/usr/bin/env python3
"""Tests for narrate.py. They never call ElevenLabs and never run Kokoro."""

import io
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

import narrate

def sample_ids(first_heading="### 1. First scene (50 s)"):
    """A storyboard with the right headings, each holding one line of narration."""
    lines = []
    for scene_id in narrate.EXPECTED_IDS:
        if scene_id == "title":
            lines.append("### Title card (5 s)")
        elif scene_id == "end":
            lines.append("### End card (10 s)")
        else:
            number = int(scene_id[1:])
            lines.append(first_heading if number == 1 else f"### {number}. Scene {number} (30 s)")
        lines.append(f"> Words for {scene_id}.")
    return "\n".join(lines)


class ParseStoryboard(unittest.TestCase):
    def test_real_storyboard_has_twenty_two_scenes_in_order(self):
        scenes = narrate.load_scenes()
        self.assertEqual([s.id for s in scenes], narrate.EXPECTED_IDS)
        self.assertEqual(len(scenes), 22)
        self.assertTrue(all(s.paragraphs for s in scenes))

    def test_real_storyboard_titles_have_no_number_or_length(self):
        titles = {s.id: s.title for s in narrate.load_scenes()}
        self.assertEqual(titles["title"], "Title card")
        self.assertEqual(titles["s01"], "The workspace at a glance")
        self.assertEqual(titles["s07"], "Set up and run checks, including the dev server")
        self.assertEqual(titles["s13"], "Keep the README current with @, and run a command with !")
        self.assertEqual(titles["end"], "End card")

    def test_paragraph_breaks_and_line_joining(self):
        text = sample_ids().replace(
            "> Words for title.", "*On screen:* x.\n\n> Hello **Portikus**, and `npm install`.")
        text = text.replace(
            "> Words for s01.",
            "> One sentence here. Two sentences here.\n>\n"
            "> A second paragraph, with **Ask** and `/compact`.\n> It continues on a second line.")
        scenes = narrate.parse_storyboard(text)
        self.assertEqual(scenes[0].paragraphs, ["Hello **Portikus**, and `npm install`."])
        self.assertEqual(scenes[1].paragraphs, [
            "One sentence here. Two sentences here.",
            "A second paragraph, with **Ask** and `/compact`. It continues on a second line.",
        ])

    def test_narration_after_the_scenes_is_ignored(self):
        text = sample_ids() + "\n\n## Running time\n\n> not narration\n"
        self.assertEqual(narrate.parse_storyboard(text)[-1].paragraphs, ["Words for end."])

    def test_wrong_heading_text_fails(self):
        with self.assertRaises(ValueError):
            narrate.parse_storyboard(sample_ids("### One. First scene (50 s)"))

    def test_missing_scene_fails(self):
        text = sample_ids().replace("### 7. Scene 7 (30 s)\n> Words for s07.\n", "")
        with self.assertRaises(ValueError):
            narrate.parse_storyboard(text)

    def test_scene_without_narration_fails(self):
        text = sample_ids().replace("> Words for s05.", "")
        with self.assertRaisesRegex(ValueError, "s05"):
            narrate.parse_storyboard(text)


class TextCleanUps(unittest.TestCase):
    def test_kokoro_marks_names_with_stress_quotes_and_comma(self):
        self.assertEqual(narrate.kokoro_paragraph("Choose **Ask** first."),
                         'Choose "[Ask](+2)," first.')

    def test_kokoro_does_not_double_a_following_comma(self):
        self.assertEqual(narrate.kokoro_paragraph("Open **Projects**, then go."),
                         'Open "[Projects](+2)," then go.')

    def test_kokoro_keeps_multi_word_names_and_drops_backticks(self):
        self.assertEqual(narrate.kokoro_paragraph("**Chat options** runs `npm install`."),
                         '"[Chat options](+2)," runs npm install.')

    def test_plain_removes_bold_and_backticks_only(self):
        self.assertEqual(narrate.plain_paragraph("Open **Projects**, then `/compact` it."),
                         "Open Projects, then /compact it.")

    def test_plain_text_keeps_paragraph_breaks(self):
        self.assertEqual(narrate.plain_text(["**A** one.", "Two."]), "A one.\n\nTwo.")

    def test_no_markdown_survives_in_the_real_storyboard(self):
        for scene in narrate.load_scenes():
            plain = narrate.plain_text(scene.paragraphs)
            self.assertNotIn("**", plain, scene.id)
            self.assertNotIn("`", plain, scene.id)
            for paragraph in scene.paragraphs:
                self.assertNotIn("**", narrate.kokoro_paragraph(paragraph), scene.id)
                self.assertNotIn(",,", narrate.kokoro_paragraph(paragraph), scene.id)

    def test_target_length_uses_quentins_measured_pace(self):
        sentence = " ".join(["word"] * 116)
        self.assertAlmostEqual(narrate.target_seconds(sentence), 40.594, places=6)
        self.assertAlmostEqual(narrate.target_seconds("one two"), 2 * 40.594 / 116, places=6)

    def test_target_length_counts_plain_words(self):
        self.assertAlmostEqual(narrate.target_seconds(narrate.plain_paragraph("**Ask** `npm install`")),
                               3 * narrate.SECONDS_PER_WORD)

    def test_sentences_split_on_sentence_ends(self):
        self.assertEqual(narrate.split_sentences("One. Two! Three? Four"),
                         ["One.", "Two!", "Three?", "Four"])


class Subtitles(unittest.TestCase):
    def test_short_sentences_are_one_cue_each_across_paragraphs(self):
        self.assertEqual(narrate.scene_cues("One. Two.\n\nThree."), ["One.", "Two.", "Three."])

    def test_long_sentence_splits_at_a_comma_and_every_cue_fits_two_lines(self):
        sentence = ("When you close the tab, your workspace keeps running for a while, "
                    "then stops to save resources and keeps your files safe.")
        cues = narrate.scene_cues(sentence)
        self.assertGreater(len(cues), 1)
        self.assertTrue(cues[0].endswith(","))
        for cue in cues:
            wrapped = narrate.wrap_cue(cue)
            self.assertIsNotNone(wrapped)
            lines = wrapped.split("\n")
            self.assertLessEqual(len(lines), 2)
            self.assertTrue(all(len(line) <= 42 for line in lines))
        self.assertEqual(" ".join(cues), sentence)

    def test_long_sentence_without_commas_splits_between_words(self):
        sentence = " ".join(["alpha"] * 30)
        cues = narrate.scene_cues(sentence)
        self.assertGreater(len(cues), 1)
        self.assertEqual(" ".join(cues), sentence)
        self.assertTrue(all(narrate.wrap_cue(c) for c in cues))

    def test_real_storyboard_cues_all_fit(self):
        for scene in narrate.load_scenes():
            for cue in narrate.scene_cues(narrate.plain_text(scene.paragraphs)):
                wrapped = narrate.wrap_cue(cue)
                self.assertIsNotNone(wrapped, cue)
                self.assertTrue(all(len(line) <= 42 for line in wrapped.split("\n")), cue)

    def test_wrap_balances_two_lines(self):
        self.assertEqual(narrate.wrap_cue("aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj"),
                         "aaaa bbbb cccc dddd eeee\nffff gggg hhhh iiii jjjj")

    def test_srt_time_format(self):
        self.assertEqual(narrate.srt_time(3723045), "01:02:03,045")

    def test_cues_are_timed_by_character_count_inside_the_clip(self):
        timeline = [{"id": "a", "start": 10.0, "end": 30.0}]
        clips = {"a": {"text": "Aaaa.\n\nBbbbbbbbbbbbb.", "seconds": 18.0, "title": "A"}}
        srt = narrate.build_srt(timeline, clips)
        # 5 and 14 characters share 18 seconds: the first cue takes 5/19 of them.
        first_end = narrate.srt_time(round((10 + 18 * 5 / 19) * 1000))
        self.assertEqual(srt, f"1\n00:00:10,000 --> {first_end}\nAaaa.\n\n"
                              f"2\n{first_end} --> 00:00:28,000\nBbbbbbbbbbbbb.\n")

    def test_cues_never_pass_the_clip_end_and_are_consecutive(self):
        scenes = narrate.load_scenes()[:4]
        clips = {s.id: {"text": narrate.plain_text(s.paragraphs), "seconds": 17.3, "title": s.title}
                 for s in scenes}
        timeline = [{"id": s.id, "start": 20.0 * i + 1.234, "end": 20.0 * (i + 1) + 1.234}
                    for i, s in enumerate(scenes)]
        srt = narrate.build_srt(timeline, clips)
        times = [line for line in srt.splitlines() if " --> " in line]
        stamps = [[_seconds(t) for t in line.split(" --> ")] for line in times]
        for (start, end), (next_start, _) in zip(stamps, stamps[1:]):
            self.assertLessEqual(start, end)
            self.assertLessEqual(end, next_start + 1e-9)
        for entry in timeline:
            ends = [e for s, e in stamps if entry["start"] - 1e-9 <= s < entry["start"] + 17.3]
            self.assertAlmostEqual(max(ends), entry["start"] + 17.3, places=3)


def _seconds(stamp):
    hms, ms = stamp.split(",")
    h, m, s = (int(x) for x in hms.split(":"))
    return h * 3600 + m * 60 + s + int(ms) / 1000


def timeline_of(durations):
    ids = narrate.EXPECTED_IDS[:len(durations)]
    start, entries = 0.0, []
    for scene_id, length in zip(ids, durations):
        entries.append({"id": scene_id, "start": start, "end": start + length})
        start += length
    clips = {i: {"title": f"Title {i}"} for i in ids}
    return entries, clips


class Chapters(unittest.TestCase):
    def test_one_line_per_scene_with_special_first_and_last_titles(self):
        entries, clips = timeline_of([12, 30, 65, 20])
        entries[-1]["id"] = "end"
        clips["end"] = {"title": "End card"}
        chapters = narrate.build_chapters(entries, clips)
        self.assertEqual([narrate.chapter_line(s, t) for s, t in chapters],
                         ["0:00 Introduction", "0:12 Title s01", "0:42 Title s02", "1:47 Wrapping up"])

    def test_short_scene_merges_into_the_one_before(self):
        entries, clips = timeline_of([20, 30, 6, 30, 30])
        chapters = narrate.build_chapters(entries, clips)
        self.assertEqual([t for _, t in chapters], ["Introduction", "Title s01", "Title s03", "Title s04"])

    def test_short_first_scene_merges_into_the_next(self):
        entries, clips = timeline_of([5, 40, 40, 40])
        chapters = narrate.build_chapters(entries, clips)
        self.assertEqual(chapters[0], (0, "Introduction"))
        self.assertEqual([s for s, _ in chapters], [0, 45, 85])

    def test_short_last_scene_merges_into_the_one_before(self):
        entries, clips = timeline_of([20, 30, 40, 7])
        entries[-1]["id"] = "end"
        clips["end"] = {"title": "End card"}
        chapters = narrate.build_chapters(entries, clips)
        self.assertEqual(len(chapters), 3)
        self.assertNotIn("Wrapping up", [t for _, t in chapters])

    def test_fewer_than_three_chapters_fails(self):
        entries, clips = timeline_of([20, 30])
        with self.assertRaises(SystemExit):
            narrate.build_chapters(entries, clips)

    def test_every_chapter_is_at_least_ten_seconds(self):
        durations = [5, 50, 8, 9, 30, 4, 12, 45, 3, 3, 40]
        entries, clips = timeline_of(durations)
        chapters = narrate.build_chapters(entries, clips)
        ends = [s for s, _ in chapters[1:]] + [entries[-1]["end"]]
        for (start, _), end in zip(chapters, ends):
            self.assertGreaterEqual(end - start, 10)

    def test_chapter_time_format(self):
        self.assertEqual(narrate.chapter_line(0, "Introduction"), "0:00 Introduction")
        self.assertEqual(narrate.chapter_line(605, "X"), "10:05 X")


class FinalMode(unittest.TestCase):
    def run_final(self, env, args=()):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(narrate, "read_api_key", side_effect=AssertionError("key read")), \
                mock.patch.object(narrate, "synthesize", side_effect=AssertionError("credit spent")), \
                mock.patch.object(narrate, "remaining_characters", side_effect=AssertionError("api called")), \
                redirect_stdout(out), redirect_stderr(err):
            code = narrate.main(["final", *args])
        return code, out.getvalue(), err.getvalue()

    def test_refuses_without_narration_final(self):
        for args in ([], ["--yes"], ["--dry-run"]):
            code, _, err = self.run_final({}, args)
            self.assertEqual(code, 2)
            self.assertIn("NARRATION=final", err)

    def test_refuses_when_narration_is_something_else(self):
        code, _, _ = self.run_final({"NARRATION": "draft"}, ["--yes"])
        self.assertEqual(code, 2)

    def test_cache_name_depends_on_text_voice_model_and_settings(self):
        base = narrate.final_hash("Hello.")
        self.assertEqual(base, narrate.final_hash("Hello."))
        self.assertNotEqual(base, narrate.final_hash("Hello!"))
        with mock.patch.object(narrate, "ELEVEN_VOICE", "other"):
            self.assertNotEqual(base, narrate.final_hash("Hello."))
        with mock.patch.object(narrate, "ELEVEN_MODEL", "other"):
            self.assertNotEqual(base, narrate.final_hash("Hello."))
        with mock.patch.object(narrate, "ELEVEN_SETTINGS", {**narrate.ELEVEN_SETTINGS, "speed": 1.1}):
            self.assertNotEqual(base, narrate.final_hash("Hello."))

    def final_with_fake_account(self, args):
        out, err = io.StringIO(), io.StringIO()
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(narrate, "CACHE", Path(tmp)), \
                mock.patch.object(narrate, "read_api_key", return_value="k"), \
                mock.patch.object(narrate, "remaining_characters", return_value=20000), \
                mock.patch.object(narrate, "synthesize", side_effect=AssertionError("credit spent")), \
                mock.patch.dict(os.environ, {"NARRATION": "final"}), \
                redirect_stdout(out), redirect_stderr(err):
            code = narrate.main(["final", *args])
        return code, out.getvalue(), err.getvalue()

    def test_without_yes_it_shows_the_cost_and_sends_nothing(self):
        code, out, err = self.final_with_fake_account([])
        self.assertEqual(code, 2)
        self.assertIn("22 of 22 scenes to voice", out)
        self.assertIn("20000 characters left", out)
        self.assertIn("--yes", err)

    def test_dry_run_shows_the_cost_and_sends_nothing(self):
        code, out, _ = self.final_with_fake_account(["--dry-run"])
        self.assertEqual(code, 0)
        self.assertIn("22 of 22 scenes to voice", out)

    def test_it_stops_when_the_account_has_too_few_characters(self):
        with mock.patch.object(narrate, "remaining_characters", return_value=100):
            out, err = io.StringIO(), io.StringIO()
            with tempfile.TemporaryDirectory() as tmp, \
                    mock.patch.object(narrate, "CACHE", Path(tmp)), \
                    mock.patch.object(narrate, "read_api_key", return_value="k"), \
                    mock.patch.object(narrate, "synthesize", side_effect=AssertionError("credit spent")), \
                    mock.patch.dict(os.environ, {"NARRATION": "final"}), \
                    redirect_stdout(out), redirect_stderr(err):
                self.assertEqual(narrate.main(["final", "--yes"]), 1)

    def test_a_clip_that_exists_is_not_requested_again(self):
        scenes = narrate.load_scenes()
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(narrate, "CACHE", Path(tmp)), \
                mock.patch.object(narrate, "synthesize", side_effect=AssertionError("requested again")), \
                mock.patch.dict(os.environ, {"NARRATION": "final"}):
            store = Path(tmp) / "final" / "by-hash"
            store.mkdir(parents=True)
            for scene in scenes:
                (store / f"{narrate.final_hash(narrate.plain_text(scene.paragraphs))}.wav").write_bytes(b"x")
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(narrate.cmd_final(yes=False, dry_run=True), 0)
            self.assertIn("0 of 22 scenes to voice: 0 characters", out.getvalue())


if __name__ == "__main__":
    unittest.main()
