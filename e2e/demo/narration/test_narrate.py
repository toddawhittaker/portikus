#!/usr/bin/env python3
"""Tests for narrate.py. They never call ElevenLabs and never run Kokoro."""

import array
import io
import json
import os
import tempfile
import unittest
import wave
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


BEATS = len(narrate.beats_of(narrate.load_scenes()))


class Beats(unittest.TestCase):
    def test_each_paragraph_is_a_beat_numbered_from_one(self):
        scene = narrate.Scene("s09", "Plan", ["First.", "Second.", "Third."])
        beats = narrate.beats_of([scene])
        self.assertEqual([b.id for b in beats], ["s09.1", "s09.2", "s09.3"])
        self.assertEqual([b.paragraph for b in beats], ["First.", "Second.", "Third."])

    def test_cards_have_one_beat_each(self):
        scenes = {s.id: s for s in narrate.load_scenes()}
        self.assertEqual([b.id for b in narrate.beats_of([scenes["title"], scenes["end"]])],
                         ["title.1", "end.1"])

    def test_draft_cache_name_is_per_beat_text(self):
        scene = narrate.Scene("s01", "A", ["One two.", "Three four."])
        first, second = narrate.beats_of([scene])
        self.assertNotEqual(narrate.draft_hash(first), narrate.draft_hash(second))
        moved = narrate.beats_of([narrate.Scene("s02", "B", ["One two."])])[0]
        self.assertEqual(narrate.draft_hash(first), narrate.draft_hash(moved))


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
        self.assertEqual(narrate.kokoro_paragraph("**Chat options** runs `make install`."),
                         '"[Chat options](+2)," runs make install.')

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

    def test_sentences_split_on_sentence_ends(self):
        self.assertEqual(narrate.split_sentences("One. Two! Three? Four"),
                         ["One.", "Two!", "Three?", "Four"])


class Pronunciation(unittest.TestCase):
    def test_readme_is_read_me_for_both_voices(self):
        raw = "Open `README.md`, then the README."
        self.assertEqual(narrate.eleven_paragraph(raw), "Open read me dot M D, then the read me.")
        self.assertEqual(narrate.kokoro_paragraph(raw),
                         "Open [read me](/ɹˈid mˌi/) dot M D, then the [read me](/ɹˈid mˌi/).")

    def test_resume_file_is_a_resume_not_continue(self):
        raw = "It lives in `resume.ts`."
        self.assertEqual(narrate.eleven_paragraph(raw), "It lives in résumé dot T S.")
        self.assertEqual(narrate.kokoro_paragraph(raw), "It lives in [résumé](/ɹˈɛzumˌA/) dot T S.")

    def test_any_ts_or_md_file_has_its_extension_spelled(self):
        self.assertEqual(narrate.eleven_paragraph("Notice `main.ts` and notes.md."),
                         "Notice main dot T S and notes dot M D.")

    def test_initech_is_in_uh_tek(self):
        raw = "Interning at Initech, fixing bugs."
        self.assertEqual(narrate.eleven_paragraph(raw), "Interning at Innuh-tek, fixing bugs.")
        self.assertEqual(narrate.kokoro_paragraph(raw), "Interning at [Innuh-tek](/ˈɪnətˌɛk/), fixing bugs.")
        self.assertEqual(narrate.plain_paragraph(raw), raw)

    def test_sudo_rhymes_with_voodoo(self):
        raw = "Install programs with sudo, just as at home."
        self.assertEqual(narrate.eleven_paragraph(raw), "Install programs with soo-doo, just as at home.")
        self.assertEqual(narrate.kokoro_paragraph(raw), "Install programs with [soo-doo](/sˈudu/), just as at home.")
        self.assertEqual(narrate.plain_paragraph(raw), raw)

    def test_github_is_stressed_on_git_for_kokoro_only(self):
        raw = "Let's check that GitHub has the commit."
        self.assertEqual(narrate.eleven_paragraph(raw), raw)
        self.assertEqual(narrate.kokoro_paragraph(raw), "Let's check that [GitHub](/ɡˈɪthʌb/) has the commit.")

    def test_slash_commands_say_slash(self):
        self.assertEqual(narrate.eleven_paragraph("`/compact` or `/clear`, not and/clear."),
                         "slash compact or slash clear, not and/clear.")

    def test_elevenlabs_text_has_no_phoneme_markup(self):
        for scene in narrate.load_scenes():
            for paragraph in scene.paragraphs:
                text = narrate.eleven_paragraph(paragraph)
                self.assertNotIn("](", text, scene.id)
                self.assertNotIn("/ɹ", text, scene.id)

    def test_subtitles_and_manifest_keep_the_written_words(self):
        raw = "Open the README and `resume.ts`."
        self.assertEqual(narrate.plain_paragraph(raw), "Open the README and resume.ts.")

    def test_bold_names_still_get_kokoro_stress_beside_a_pronunciation(self):
        self.assertEqual(narrate.kokoro_paragraph("**Files** shows the README."),
                         '"[Files](+2)," shows the [read me](/ɹˈid mˌi/).')

    def test_spoken_text_changes_the_draft_cache_name(self):
        written = narrate.beats_of([narrate.Scene("s05", "A", ["Open the README."])])[0]
        respelled = narrate.beats_of([narrate.Scene("s05", "A", ["Open the read me."])])[0]
        self.assertNotEqual(narrate.draft_hash(written), narrate.draft_hash(respelled))

    def test_final_mode_sends_the_spoken_text(self):
        scenes = [narrate.Scene(i, i, ["Open the README."]) for i in narrate.EXPECTED_IDS]
        sent = []
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(narrate, "CACHE", Path(tmp)), \
                mock.patch.object(narrate, "COMMITTED_FINAL", Path(tmp) / "committed"), \
                mock.patch.object(narrate, "load_scenes", return_value=scenes), \
                mock.patch.object(narrate, "read_api_key", return_value="k"), \
                mock.patch.object(narrate, "remaining_characters", return_value=20000), \
                mock.patch.object(narrate, "synthesize", side_effect=lambda k, t: sent.append(t) or b""), \
                mock.patch.object(narrate, "run_ffmpeg", side_effect=lambda *a, **k: Path(str(a[-1])).write_bytes(b"x")), \
                mock.patch.object(narrate, "probe_seconds", return_value=1.0), \
                mock.patch.object(narrate, "speech_end", return_value=0.5), \
                mock.patch.dict(os.environ, {"NARRATION": "final"}), \
                redirect_stdout(io.StringIO()):
            self.assertEqual(narrate.cmd_final(yes=True, dry_run=False), 0)
            manifest = (Path(tmp) / "final" / "manifest.json").read_text()
        self.assertEqual(set(sent), {"Open the read me."})
        self.assertIn('"text": "Open the README."', manifest)


class SpeechEnd(unittest.TestCase):
    def clip(self, tmp, loud_until, seconds, rate=24000):
        path = Path(tmp) / "clip.wav"
        with wave.open(str(path), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(rate)
            loud = int(loud_until * rate)
            w.writeframes(array.array("h", (8000 if i < loud and i % 2 else 0
                                            for i in range(int(seconds * rate)))).tobytes())
        return path

    def test_speech_ends_where_the_trailing_silence_starts(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertAlmostEqual(narrate.speech_end(self.clip(tmp, 1.2, 1.7)), 1.2, delta=0.011)

    def test_a_silent_clip_ends_at_zero(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(narrate.speech_end(self.clip(tmp, 0, 1.0)), 0.0)


class Subtitles(unittest.TestCase):
    def test_short_sentences_are_one_cue_each(self):
        self.assertEqual(narrate.beat_cues("One. Two. Three."), ["One.", "Two.", "Three."])

    def test_long_sentence_splits_at_a_comma_and_every_cue_fits_two_lines(self):
        sentence = ("When you close the tab, your workspace keeps running for a while, "
                    "then stops to save resources and keeps your files safe.")
        cues = narrate.beat_cues(sentence)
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
        cues = narrate.beat_cues(sentence)
        self.assertGreater(len(cues), 1)
        self.assertEqual(" ".join(cues), sentence)
        self.assertTrue(all(narrate.wrap_cue(c) for c in cues))

    def test_real_storyboard_cues_all_fit(self):
        for beat in narrate.beats_of(narrate.load_scenes()):
            for cue in narrate.beat_cues(narrate.plain_paragraph(beat.paragraph)):
                wrapped = narrate.wrap_cue(cue)
                self.assertIsNotNone(wrapped, cue)
                self.assertTrue(all(len(line) <= 42 for line in wrapped.split("\n")), cue)

    def test_wrap_balances_two_lines(self):
        self.assertEqual(narrate.wrap_cue("aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj"),
                         "aaaa bbbb cccc dddd eeee\nffff gggg hhhh iiii jjjj")

    def test_srt_time_format(self):
        self.assertEqual(narrate.srt_time(3723045), "01:02:03,045")

    def test_cues_are_timed_by_character_count_inside_each_beat(self):
        timeline = [{"id": "a", "start": 10.0, "end": 60.0,
                     "beats": [{"n": 1, "start": 10.0}, {"n": 2, "start": 40.0}]}]
        clips = {"a": {"title": "A", "beats": [
            {"n": 1, "text": "Aaaa. Bbbbbbbbbbbbb.", "seconds": 18.0},
            {"n": 2, "text": "Cc.", "seconds": 2.0}]}}
        srt = narrate.build_srt(timeline, clips)
        # 5 and 14 characters share the first beat's 18 seconds; the second beat starts at its own time.
        first_end = narrate.srt_time(round((10 + 18 * 5 / 19) * 1000))
        self.assertEqual(srt, f"1\n00:00:10,000 --> {first_end}\nAaaa.\n\n"
                              f"2\n{first_end} --> 00:00:28,000\nBbbbbbbbbbbbb.\n\n"
                              f"3\n00:00:40,000 --> 00:00:42,000\nCc.\n")

    def test_cues_never_pass_their_beat_and_are_consecutive(self):
        scenes = narrate.load_scenes()[:4]
        clips = {s.id: {"title": s.title, "beats": [
            {"n": n, "text": narrate.plain_paragraph(p), "seconds": 9.5}
            for n, p in enumerate(s.paragraphs, 1)]} for s in scenes}
        timeline, start = [], 1.234
        for s in scenes:
            beats = []
            for n in range(1, len(s.paragraphs) + 1):
                beats.append({"n": n, "start": start})
                start += 10.0
            timeline.append({"id": s.id, "start": beats[0]["start"], "end": start, "beats": beats})
        srt = narrate.build_srt(timeline, clips)
        stamps = [[_seconds(t) for t in line.split(" --> ")] for line in srt.splitlines() if " --> " in line]
        for (start, end), (next_start, _) in zip(stamps, stamps[1:]):
            self.assertLessEqual(start, end)
            self.assertLessEqual(end, next_start + 1e-9)
        for entry in timeline:
            for beat in entry["beats"]:
                ends = [e for s, e in stamps if beat["start"] - 1e-9 <= s < beat["start"] + 9.5]
                self.assertAlmostEqual(max(ends), beat["start"] + 9.5, places=3)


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
    def test_title_card_opens_scene_ones_chapter_and_end_card_is_wrapping_up(self):
        entries, clips = timeline_of([5, 30, 65, 20])
        entries[-1]["id"] = "end"
        clips["end"] = {"title": "End card"}
        chapters = narrate.build_chapters(entries, clips)
        self.assertEqual([narrate.chapter_line(s, t) for s, t in chapters],
                         ["0:00 Title s01", "0:35 Title s02", "1:40 Wrapping up"])

    def test_short_scene_merges_into_the_one_before(self):
        entries, clips = timeline_of([20, 30, 6, 30, 30])
        chapters = narrate.build_chapters(entries, clips)
        self.assertEqual([t for _, t in chapters], ["Title s01", "Title s03", "Title s04"])

    def test_short_first_scene_merges_into_the_next(self):
        entries, clips = timeline_of([5, 3, 40, 40, 40])
        chapters = narrate.build_chapters(entries, clips)
        self.assertEqual(chapters[0], (0, "Title s01"))
        self.assertEqual([s for s, _ in chapters], [0, 48, 88])

    def test_short_last_scene_merges_into_the_one_before(self):
        entries, clips = timeline_of([5, 20, 30, 40, 7])
        entries[-1]["id"] = "end"
        clips["end"] = {"title": "End card"}
        chapters = narrate.build_chapters(entries, clips)
        self.assertEqual(len(chapters), 3)
        self.assertNotIn("Wrapping up", [t for _, t in chapters])

    def test_fewer_than_three_chapters_fails(self):
        entries, clips = timeline_of([5, 20, 30])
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
                mock.patch.object(narrate, "COMMITTED_FINAL", Path(tmp) / "committed"), \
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
        self.assertIn(f"{BEATS} of {BEATS} beats to voice", out)
        self.assertIn("20000 characters left", out)
        self.assertIn("--yes", err)

    def test_dry_run_shows_the_cost_and_sends_nothing(self):
        code, out, _ = self.final_with_fake_account(["--dry-run"])
        self.assertEqual(code, 0)
        self.assertIn(f"{BEATS} of {BEATS} beats to voice", out)

    def test_it_stops_when_the_account_has_too_few_characters(self):
        with mock.patch.object(narrate, "remaining_characters", return_value=100):
            out, err = io.StringIO(), io.StringIO()
            with tempfile.TemporaryDirectory() as tmp, \
                    mock.patch.object(narrate, "CACHE", Path(tmp)), \
                    mock.patch.object(narrate, "COMMITTED_FINAL", Path(tmp) / "committed"), \
                mock.patch.object(narrate, "COMMITTED_FINAL", Path(tmp) / "committed"), \
                    mock.patch.object(narrate, "read_api_key", return_value="k"), \
                    mock.patch.object(narrate, "synthesize", side_effect=AssertionError("credit spent")), \
                    mock.patch.dict(os.environ, {"NARRATION": "final"}), \
                    redirect_stdout(out), redirect_stderr(err):
                self.assertEqual(narrate.main(["final", "--yes"]), 1)

    def test_a_clip_that_exists_is_not_requested_again(self):
        scenes = narrate.load_scenes()
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(narrate, "CACHE", Path(tmp)), \
                mock.patch.object(narrate, "COMMITTED_FINAL", Path(tmp) / "committed"), \
                mock.patch.object(narrate, "synthesize", side_effect=AssertionError("requested again")), \
                mock.patch.dict(os.environ, {"NARRATION": "final"}):
            store = Path(tmp) / "final" / "by-hash"
            store.mkdir(parents=True)
            for beat in narrate.beats_of(scenes):
                (store / f"{narrate.final_hash(narrate.eleven_paragraph(beat.paragraph))}.wav").write_bytes(b"x")
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(narrate.cmd_final(yes=False, dry_run=True), 0)
            self.assertIn(f"0 of {BEATS} beats to voice: 0 characters", out.getvalue())

    def test_a_committed_clip_is_copied_into_the_cache_instead_of_bought(self):
        scenes = narrate.load_scenes()
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(narrate, "CACHE", Path(tmp) / "cache"), \
                mock.patch.object(narrate, "COMMITTED_FINAL", Path(tmp) / "committed"), \
                mock.patch.object(narrate, "read_api_key", side_effect=AssertionError("key read")), \
                mock.patch.object(narrate, "synthesize", side_effect=AssertionError("credit spent")), \
                mock.patch.dict(os.environ, {"NARRATION": "final"}):
            committed = Path(tmp) / "committed"
            committed.mkdir()
            entries = []
            for beat in narrate.beats_of(scenes):
                name = f"{beat.id}.wav"
                (committed / name).write_bytes(beat.id.encode())
                entries.append({"n": beat.n, "file": name,
                                "hash": narrate.final_hash(narrate.eleven_paragraph(beat.paragraph))})
            # A clip for text the script no longer has must not stand in for anything.
            (committed / "old.wav").write_bytes(b"old")
            entries.append({"n": 99, "file": "old.wav", "hash": narrate.final_hash("Old words.")})
            (committed / "manifest.json").write_text(
                json.dumps({"mode": "final", "scenes": [{"id": "all", "beats": entries}]}))
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(narrate.cmd_final(yes=False, dry_run=True), 0)
            self.assertIn(f"0 of {BEATS} beats to voice: 0 characters", out.getvalue())
            store = Path(tmp) / "cache" / "final" / "by-hash"
            first = narrate.beats_of(scenes)[0]
            copied = store / f"{narrate.final_hash(narrate.eleven_paragraph(first.paragraph))}.wav"
            self.assertEqual(copied.read_bytes(), first.id.encode())
            self.assertEqual(len(list(store.glob("*.wav"))), BEATS)

    def test_every_committed_clip_is_in_the_repository(self):
        manifest = json.loads((narrate.COMMITTED_FINAL / "manifest.json").read_text())
        for scene in manifest["scenes"]:
            for beat in scene["beats"]:
                self.assertTrue(beat["hash"])
                self.assertTrue((narrate.COMMITTED_FINAL / beat["file"]).is_file(), beat["file"])


if __name__ == "__main__":
    unittest.main()
