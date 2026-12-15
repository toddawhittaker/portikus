"""Unit tests for packaging/rootjob/portikus_rootjob.py (docs/SPEC.md section 24).

Run: python3 -B -m unittest discover -s packaging/rootjob/tests
"""

import contextlib
import io
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import portikus_rootjob as rootjob  # noqa: E402

NAME = "request-0b8d7c1e-3f4a-4b5c-8d9e-0f1a2b3c4d5e.json"
real_write = os.write


def half_then_all(fd, data):
    """A disk that fills part way: the first call writes half and reports no error."""
    return real_write(fd, bytes(data)[: max(1, len(data) // 2)])


class TempDir(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.fd = os.open(self.tmp.name, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, self.fd)

    def path(self, name):
        return os.path.join(self.tmp.name, name)


class TakeTest(TempDir):
    def request(self):
        Path(self.path(NAME)).write_text('{"secret": 1}')

    def test_a_request_whose_file_cannot_be_removed_is_not_returned(self):
        self.request()
        err = io.StringIO()
        with mock.patch.object(rootjob, "remove_at", side_effect=OSError("read-only")), \
                contextlib.redirect_stderr(err):
            file_id, raw = rootjob.take(self.fd, NAME, 1024, os.geteuid())
        self.assertEqual(file_id, "0b8d7c1e-3f4a-4b5c-8d9e-0f1a2b3c4d5e")
        self.assertIsNone(raw)
        # One line, the file name only: never the bytes the request held.
        self.assertEqual(err.getvalue().count("\n"), 1)
        self.assertIn(NAME, err.getvalue())
        self.assertNotIn("secret", err.getvalue())

    def test_a_request_is_returned_once_its_file_is_gone(self):
        self.request()
        file_id, raw = rootjob.take(self.fd, NAME, 1024, os.geteuid())
        self.assertEqual(raw, b'{"secret": 1}')
        self.assertFalse(os.path.exists(self.path(NAME)))


class WriteAllTest(TempDir):
    def test_a_short_write_is_finished(self):
        with mock.patch("os.write", side_effect=half_then_all):
            rootjob.write_at(self.fd, "out", b"0123456789", 0o600, 0, 0, False)
        self.assertEqual(Path(self.path("out")).read_bytes(), b"0123456789")

    def test_a_write_that_makes_no_progress_is_an_error_and_keeps_the_old_file(self):
        Path(self.path("out")).write_text("old")
        with mock.patch("os.write", return_value=0), self.assertRaises(OSError):
            rootjob.write_at(self.fd, "out", b"0123456789", 0o600, 0, 0, False)
        self.assertEqual(Path(self.path("out")).read_text(), "old")


if __name__ == "__main__":
    unittest.main()
