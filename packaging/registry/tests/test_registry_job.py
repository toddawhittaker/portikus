"""Unit tests for packaging/registry/registry-job (ADR 0045).

systemctl, mkfs, the mount check and the health probes are replaced by
FakeHost, so no test touches the host.
Run: python3 -m unittest discover -s packaging/registry/tests
"""

import contextlib
import datetime
import importlib.machinery
import importlib.util
import io
import json
import os
import signal
import stat
import sys
import http.server
import shutil
import tempfile
import threading
import time
import unittest
import urllib.parse
from unittest import mock
from pathlib import Path

sys.dont_write_bytecode = True
_PATH = Path(__file__).resolve().parents[1] / "registry-job"
_loader = importlib.machinery.SourceFileLoader("registry_job", str(_PATH))
_spec = importlib.util.spec_from_loader("registry_job", _loader)
rj = importlib.util.module_from_spec(_spec)
_loader.exec_module(rj)

ID = "0b8d7c1e-3f4a-4b5c-8d9e-0f1a2b3c4d5e"
ID2 = "1b8d7c1e-3f4a-4b5c-8d9e-0f1a2b3c4d5e"
USER = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"
TOKEN = "dckr_pat_Secret-Token_0123456789"
# Nothing listens on the discard port, so a test that forgets its fake Hub never reaches Docker Hub.
UNREACHABLE = "http://127.0.0.1:9"


class FakeHub:
    """A fake Docker Hub API on 127.0.0.1 with public and private repositories.

    accounts maps (username, token) to what that credential sees: its organizations and,
    by namespace, its repositories' privacy.  Paging follows page and page_size.
    """

    def __init__(self, test):
        self.accounts = {}
        self.requests = []
        self.override = {}
        self.delay = 0
        fake = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def answer(self, status, doc=None, raw=None, headers=()):
                body = raw if raw is not None else json.dumps(doc).encode()
                self.send_response(status)
                for key, value in headers:
                    self.send_header(key, value)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    pass  # the check gave up waiting

            def handle_one(self, method):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                url = urllib.parse.urlsplit(self.path)
                fake.requests.append((method, self.path, self.headers.get("Authorization"), body))
                if fake.delay:
                    time.sleep(fake.delay)
                if url.path in fake.override:
                    return self.answer(*fake.override[url.path])
                if method == "POST" and url.path == "/v2/auth/token":
                    doc = json.loads(body)
                    account = fake.accounts.get((doc.get("identifier"), doc.get("secret")))
                    if account is None:
                        return self.answer(401, {"detail": "incorrect username or password"})
                    return self.answer(200, {"access_token": account["bearer"]})
                account = next((a for a in fake.accounts.values()
                                if self.headers.get("Authorization") == f"Bearer {a['bearer']}"), None)
                if account is None:
                    return self.answer(401, {"detail": "authentication required"})
                query = urllib.parse.parse_qs(url.query)
                page, size = int(query["page"][0]), int(query["page_size"][0])
                if url.path == "/v2/user/orgs/":
                    items = [{"orgname": name} for name in account["orgs"]]
                elif url.path.startswith("/v2/namespaces/") and url.path.endswith("/repositories"):
                    namespace = url.path.split("/")[3]
                    items = [{"name": f"r{n}", "namespace": namespace, "is_private": private}
                             for n, private in enumerate(account["repos"].get(namespace, []))]
                else:
                    return self.answer(404, {"detail": "not found"})
                chunk = items[(page - 1) * size:page * size]
                more = page * size < len(items)
                return self.answer(200, {"count": len(items),
                                         "next": "https://elsewhere.invalid/next" if more else None,
                                         "previous": None, "results": chunk})

            def do_GET(self):
                self.handle_one("GET")

            def do_POST(self):
                self.handle_one("POST")

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True).start()
        test.addCleanup(self.server.server_close)
        test.addCleanup(self.server.shutdown)

    def account(self, username, token, orgs=(), repos=None):
        self.accounts[(username, token)] = {"bearer": f"jwt-{username}", "orgs": list(orgs), "repos": repos or {}}


def _too_slow(_signum, _frame):
    raise AssertionError("the job did not finish")


def _unlink_refused(prefix):
    """os.unlink that fails for names starting with prefix, as on a request the job cannot remove."""
    real = os.unlink

    def unlink(path, *args, **kwargs):
        if os.path.basename(str(path)).startswith(prefix):
            raise PermissionError(1, "Operation not permitted", path)
        return real(path, *args, **kwargs)
    return mock.patch.object(os, "unlink", unlink)


class FakeStatvfs:
    def __init__(self, blocks, free, frsize=4096):
        self.f_blocks = blocks
        self.f_bfree = free
        self.f_frsize = frsize


class FakeHost:
    def __init__(self):
        self.calls = []
        self.mounted = True
        self.mount_point = None
        # For each cache unit started: whether its storage folder was there first.
        self.storage_at_start = []
        self.fail_unmount = False
        self.vfs = FakeStatvfs(1000, 900)
        self.up = {"hub": True, "ghcr": True}
        self.ids = {}

    def systemctl(self, *args):
        self.calls.append(("systemctl",) + args)
        for name, cache in rj.CACHES.items():
            if args[0] in ("start", "enable") and args[-1] == cache["unit"] and self.mount_point:
                self.storage_at_start.append((name, (Path(self.mount_point) / name).is_dir()))
        if args == ("stop", rj.MOUNT_UNIT):
            if self.fail_unmount:
                return 1
            self.mounted = False
        if args == ("start", rj.MOUNT_UNIT):
            self.mounted = True
        return 0

    def mkfs(self, image):
        self.calls.append(("mkfs", image))
        # A new filesystem holds nothing, not even the caches' folders.
        if self.mount_point:
            for entry in Path(self.mount_point).iterdir():
                shutil.rmtree(entry)

    def is_mount(self, path):
        return self.mounted

    def statvfs(self, path):
        return self.vfs

    def registry_ids(self, name):
        """Each cache's uid and gid; the tests' own unless a test sets others."""
        return self.ids.get(name, (os.getuid(), os.getgid()))

    def answers(self, name):
        return self.up[name]

    def sleep(self, seconds):
        self.calls.append(("sleep", seconds))


def request_doc(request, file_id=ID):
    return {"id": file_id, "requestedAt": "2026-09-30T10:00:00.000Z", "requestedBy": USER, "request": request}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.jobs = root / "registry-jobs"
        self.config = root / "registry"
        self.mount = root / "mnt"
        for d in (self.jobs, self.config, self.mount):
            d.mkdir()
        (self.config / "events-token").write_text("t0ken\n")
        self.worker_env = root / "worker.env"
        self.worker_env.write_text("LOG_LEVEL=info\nREGISTRY_EVENTS_PORT=8799\n")
        self.host = FakeHost()
        self.helper = rj.Helper(
            host=self.host, jobs_dir=str(self.jobs), config_dir=str(self.config),
            mount_point=str(self.mount), image_file=str(root / "cache.img"),
            worker_env=str(self.worker_env), hub_api=UNREACHABLE)
        self.lock = str(root / "lock")

    def tearDown(self):
        self.tmp.cleanup()

    def write_request(self, request, file_id=ID, name=None, doc=None):
        path = self.jobs / (name or f"request-{file_id}.json")
        path.write_text(json.dumps(doc if doc is not None else request_doc(request, file_id)))
        os.chmod(path, 0o600)
        return path

    def status(self):
        return json.loads((self.jobs / "status.json").read_text())

    def systemctl_calls(self):
        return [c[1:] for c in self.host.calls if c[0] == "systemctl"]


class WriteFileTest(unittest.TestCase):
    """Config files are written in full even when the disk takes only part of each write (SPEC.md section 24)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.target = Path(self.tmp.name, "events-token")

    def test_a_short_write_is_finished(self):
        real = os.write
        with mock.patch("os.write", side_effect=lambda fd, data: real(fd, bytes(data)[: max(1, len(data) // 2)])):
            rj.write_file(str(self.target), "0123456789", 0o600)
        self.assertEqual(self.target.read_text(), "0123456789")

    def test_no_progress_is_an_error_and_keeps_the_old_file(self):
        self.target.write_text("old")
        with mock.patch("os.write", return_value=0), self.assertRaises(OSError):
            rj.write_file(str(self.target), "0123456789", 0o600)
        self.assertEqual(self.target.read_text(), "old")


class AddressTest(unittest.TestCase):
    """The caches' address and ports are the ones the API, the firewall and setup use."""

    def test_the_gateway_and_ports_match_the_contracts_and_setup(self):
        repo = _PATH.parents[2]
        contracts = (repo / "packages/contracts/src/docker-cache.ts").read_text()
        site = (repo / "infra/ansible/site.yml").read_text()
        role = (repo / "infra/ansible/roles/registry_cache/defaults/main.yml").read_text()
        self.assertIn(f'export const REGISTRY_GATEWAY_ADDR = "{rj.GATEWAY}";', contracts)
        self.assertIn(f"export const HUB_CACHE_PORT = {rj.CACHES['hub']['port']};", contracts)
        self.assertIn(f"export const GHCR_CACHE_PORT = {rj.CACHES['ghcr']['port']};", contracts)
        self.assertIn(f"registry_cache_gateway: {rj.GATEWAY}\n", role)
        self.assertIn(f"registry_cache_hub_port: {rj.CACHES['hub']['port']}\n", site)
        self.assertIn(f"registry_cache_ghcr_port: {rj.CACHES['ghcr']['port']}\n", site)
        self.assertIn(f"    portikus_registry_jobs_dir: {rj.JOBS_DIR}\n", site)


class ValidationTest(unittest.TestCase):
    def check(self, doc, file_id=ID):
        return rj.validate_request(json.dumps(doc).encode(), file_id)

    def test_accepts_each_kind(self):
        for request in ({"kind": "clear"}, {"kind": "set-ghcr", "enabled": True},
                        {"kind": "set-hub-credential", "username": "portikus", "token": TOKEN},
                        {"kind": "remove-hub-credential"}):
            self.assertEqual(self.check(request_doc(request)), request)

    def test_refuses_unknown_kinds_and_extra_keys(self):
        bad = [
            {"kind": "rm"},
            {"kind": "clear", "path": "/"},
            {"kind": "set-ghcr"},
            {"kind": "set-ghcr", "enabled": "true"},
            {"kind": "set-ghcr", "enabled": 1},
            {"kind": "set-hub-credential", "username": "portikus"},
            {"kind": "set-hub-credential", "username": "Portikus", "token": TOKEN},
            {"kind": "set-hub-credential", "username": "abc", "token": TOKEN},
            {"kind": "set-hub-credential", "username": "portikus", "token": "short"},
            {"kind": "set-hub-credential", "username": "portikus", "token": "has space in it"},
            {"kind": "set-hub-credential", "username": "portikus", "token": "line\nbreak-0123"},
            {"kind": "set-hub-credential", "username": "portikus", "token": TOKEN, "extra": 1},
        ]
        for request in bad:
            with self.assertRaises(rj.Refused, msg=json.dumps(request)):
                self.check(request_doc(request))

    def test_refuses_a_bad_envelope(self):
        good = request_doc({"kind": "clear"})
        for doc in (
            {**good, "extra": 1},
            {k: v for k, v in good.items() if k != "requestedBy"},
            {**good, "requestedAt": "yesterday"},
            {**good, "requestedBy": "admin"},
            {**good, "request": "clear"},
            [good],
        ):
            with self.assertRaises(rj.Refused):
                self.check(doc)
        with self.assertRaises(rj.Refused):
            self.check(good, file_id=ID2)
        with self.assertRaises(rj.Refused):
            rj.validate_request(b"{not json", ID)
        with self.assertRaises(rj.Refused):
            rj.validate_request(b'{"id": "a", "id": "b"}', ID)


class RequestFileTest(Base):
    def test_a_request_is_deleted_before_it_is_applied(self):
        path = self.write_request({"kind": "clear"})
        seen = []
        real_mkfs = self.host.mkfs
        self.host.mkfs = lambda image: (seen.append(path.exists()), real_mkfs(image))
        self.assertEqual(self.helper.run_pending(self.lock), 0)
        self.assertEqual(seen, [False])
        self.assertEqual(list(self.jobs.glob("request-*")), [])

    def test_a_refused_request_is_deleted_and_nothing_runs(self):
        self.write_request({"kind": "rm", "path": "/"})
        self.write_request({"kind": "clear"}, doc={"id": ID2}, file_id=ID2)
        self.write_request({"kind": "clear"}, name="request-not-a-uuid.json")
        self.helper.run_pending(self.lock)
        self.assertEqual(list(self.jobs.glob("request-*")), [])
        self.assertEqual([c for c in self.host.calls if c[0] == "mkfs"], [])

    def test_a_symlink_or_hard_link_is_not_read(self):
        secret = Path(self.tmp.name) / "secret.json"
        secret.write_text(json.dumps(request_doc({"kind": "clear"})))
        (self.jobs / f"request-{ID}.json").symlink_to(secret)
        os.link(secret, self.jobs / f"request-{ID2}.json")
        self.helper.run_pending(self.lock)
        self.assertEqual([c for c in self.host.calls if c[0] == "mkfs"], [])
        self.assertTrue(secret.exists())
        self.assertEqual(list(self.jobs.glob("request-*")), [])

    def test_an_oversized_request_is_refused(self):
        self.write_request(None, doc={**request_doc({"kind": "clear"}), "pad": "x" * 5000})
        self.helper.run_pending(self.lock)
        self.assertEqual([c for c in self.host.calls if c[0] == "mkfs"], [])

    def test_the_log_names_only_the_kind(self):
        self.write_request({"kind": "set-hub-credential", "username": "portikus", "token": TOKEN})
        import contextlib
        import io
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.helper.run_pending(self.lock)
        self.assertIn("applying set-hub-credential", err.getvalue())
        self.assertNotIn(TOKEN, err.getvalue())
        self.assertNotIn("portikus\"", err.getvalue())


class RequestAcceptanceTest(Base):
    """Only a regular file the API user owns, with one link, is read; every request name is removed."""

    def setUp(self):
        super().setUp()
        self.name = self.jobs / f"request-{ID}.json"
        self.doc = json.dumps(request_doc({"kind": "clear"}))
        self.err = io.StringIO()
        signal.signal(signal.SIGALRM, _too_slow)
        signal.alarm(10)
        self.addCleanup(signal.alarm, 0)

    def run_pending(self):
        with contextlib.redirect_stderr(self.err):
            return self.helper.run_pending(self.lock)

    def mkfs_calls(self):
        return [c for c in self.host.calls if c[0] == "mkfs"]

    def assert_refused_and_removed(self, reason="is not a regular file"):
        self.assertFalse(os.path.lexists(self.name))
        self.assertIn(f"refused a request: the request {reason}", self.err.getvalue())
        self.assertEqual(self.mkfs_calls(), [])

    def test_a_request_another_user_owns_is_refused_and_removed(self):
        self.name.write_text(self.doc)
        self.helper.api_uid = lambda: os.geteuid() + 1
        self.run_pending()
        self.assert_refused_and_removed()

    def test_a_hard_link_is_refused_and_removed(self):
        target = Path(self.tmp.name) / "target.json"
        target.write_text(self.doc)
        os.link(target, self.name)
        self.run_pending()
        self.assert_refused_and_removed()
        self.assertEqual(target.read_text(), self.doc)

    def test_a_symlink_is_refused_and_removed(self):
        target = Path(self.tmp.name) / "target.json"
        target.write_text(self.doc)
        self.name.symlink_to(target)
        self.run_pending()
        self.assert_refused_and_removed()
        self.assertEqual(target.read_text(), self.doc)

    def test_a_directory_with_a_request_name_is_removed(self):
        self.name.mkdir()
        (self.name / "inside").write_text(self.doc)
        self.run_pending()
        self.assert_refused_and_removed()

    def test_a_fifo_is_removed_without_hanging(self):
        os.mkfifo(self.name, 0o600)
        self.run_pending()
        self.assert_refused_and_removed()

    def test_one_byte_over_the_limit_is_refused(self):
        self.name.write_text(self.doc + " " * (rj.MAX_REQUEST_BYTES + 1 - len(self.doc)))
        self.run_pending()
        self.assert_refused_and_removed("file is too large")

    def test_a_duplicate_key_is_refused(self):
        self.name.write_text(self.doc.replace('{"id"', '{"id": "x", "id"', 1))
        self.run_pending()
        self.assert_refused_and_removed("is not valid JSON")

    def test_a_request_that_cannot_be_removed_is_dropped_unacted(self):
        self.name.write_text(self.doc)
        with _unlink_refused("request-"), contextlib.redirect_stderr(io.StringIO()):
            self.run_pending()
        self.assertEqual(self.mkfs_calls(), [])


class ClearTest(Base):
    def test_clear_stops_unmounts_remakes_mounts_and_starts(self):
        self.write_request({"kind": "clear"})
        self.helper.run_pending(self.lock)
        order = [c for c in self.host.calls if c[0] in ("systemctl", "mkfs")]
        self.assertEqual(order, [
            ("systemctl", "stop", "portikus-registry-ghcr.service"),
            ("systemctl", "stop", "portikus-registry-hub.service"),
            ("systemctl", "stop", rj.MOUNT_UNIT),
            ("mkfs", self.helper.image_file),
            ("systemctl", "start", rj.MOUNT_UNIT),
            ("systemctl", "start", "portikus-registry-hub.service"),
        ])
        status = self.status()
        self.assertEqual(status["lastClearReason"], "admin")
        self.assertIsNotNone(status["lastClearedAt"])

    def test_a_clear_makes_each_caches_folder_before_it_starts_the_cache(self):
        # Each unit's sandbox needs its storage folder before anything in the unit runs.
        self.host.mount_point = str(self.mount)
        for name in ("hub", "ghcr"):
            (self.mount / name / "docker").mkdir(parents=True)
        (self.config / "ghcr-enabled").write_text("on\n")
        self.assertTrue(self.helper.clear("admin"))
        self.assertEqual(self.host.storage_at_start, [("ghcr", True), ("hub", True)])
        for name in ("hub", "ghcr"):
            self.assertEqual(stat.S_IMODE((self.mount / name).stat().st_mode), 0o700)
            self.assertEqual(list((self.mount / name).iterdir()), [])

    def test_a_clear_that_cannot_make_the_folders_fails_like_any_other(self):
        # Without its folder a cache cannot start, so the clear has failed, and the page must say so.
        (self.jobs / "status.json").write_text(json.dumps({"lastClearedAt": "2026-12-01T10:00:00.000Z",
                                                           "lastClearReason": "admin", "lastClearError": None}))
        (self.config / "ghcr-enabled").write_text("on\n")
        for failure in (SystemExit("registry-job: the folder is not a directory"),
                        KeyError("getpwnam(): name not found"), PermissionError(13, "Permission denied")):
            with self.subTest(failure=type(failure).__name__):
                self.host.calls.clear()
                with mock.patch.object(self.helper, "ensure_storage", side_effect=failure), \
                        contextlib.redirect_stderr(io.StringIO()) as err:
                    self.assertFalse(self.helper.clear("credential"))
                status = self.status()
                self.assertEqual(status["lastClearError"], "could not make the cache folders")
                self.assertEqual(status["lastClearedAt"], "2026-12-01T10:00:00.000Z")
                self.assertIn("could not make the cache folders", err.getvalue())
                # The usual failed-clear path: the Hub cache is held after a credential change.
                self.assertTrue((self.config / "hub-held").exists())
                self.assertIn(("start", "portikus-registry-ghcr.service"), self.systemctl_calls())
                self.assertNotIn(("start", "portikus-registry-hub.service"), self.systemctl_calls())

    def test_clear_starts_ghcr_when_it_is_on(self):
        (self.config / "ghcr-enabled").write_text("on\n")
        self.helper.clear("admin")
        self.assertIn(("start", "portikus-registry-ghcr.service"), self.systemctl_calls())

    def test_clear_waits_for_the_hub_cache_to_answer(self):
        answers = iter([False, False])
        self.host.answers = lambda name: next(answers, True) if name == "hub" else False
        self.helper.clear("admin")
        self.assertEqual([c for c in self.host.calls if c[0] == "sleep"], [("sleep", 1), ("sleep", 1)])
        self.assertTrue(self.status()["hubUp"])

    def test_no_mkfs_when_the_filesystem_stays_mounted(self):
        self.host.fail_unmount = True
        self.assertFalse(self.helper.clear("admin"))
        self.assertEqual([c for c in self.host.calls if c[0] == "mkfs"], [])
        self.assertIn(("start", "portikus-registry-hub.service"), self.systemctl_calls())

    def test_a_cache_turned_off_for_lack_of_disk_is_left_alone(self):
        (self.config / "cache-off").write_text("off\n")
        self.write_request({"kind": "set-hub-credential", "username": "portikus", "token": TOKEN})
        self.assertEqual(self.helper.run_pending(self.lock), 0)
        self.assertEqual([c for c in self.host.calls if c[0] in ("systemctl", "mkfs")], [])
        self.assertFalse((self.config / "hub-held").exists())

    def test_the_timer_clears_past_ninety_percent(self):
        self.host.vfs = FakeStatvfs(1000, 95)
        self.helper.run_status(self.lock)
        self.assertEqual(len([c for c in self.host.calls if c[0] == "mkfs"]), 1)
        self.assertEqual(self.status()["lastClearReason"], "full")

    def test_the_timer_leaves_a_cache_under_ninety_percent(self):
        self.host.vfs = FakeStatvfs(1000, 101)
        self.helper.run_status(self.lock)
        self.assertEqual([c for c in self.host.calls if c[0] == "mkfs"], [])


class HubCheckTest(unittest.TestCase):
    """A credential that can read any private repository is refused; any failure refuses too (SPEC.md 16.6)."""

    def setUp(self):
        self.hub = FakeHub(self)

    def reason(self, username="teacher01", token=TOKEN):
        return rj.hubcheck.private_reason(username, token, self.hub.base)

    def test_a_credential_that_sees_only_public_repositories_is_accepted(self):
        self.hub.account("teacher01", TOKEN, orgs=["course"],
                         repos={"teacher01": [False] * 150, "course": [False, False]})
        self.assertIsNone(self.reason())
        paths = [r[1].split("?")[0] for r in self.hub.requests]
        self.assertEqual(paths, ["/v2/auth/token", "/v2/user/orgs/", "/v2/namespaces/teacher01/repositories",
                                 "/v2/namespaces/teacher01/repositories", "/v2/namespaces/course/repositories"])
        # The token goes only in the sign-in body; every other request carries the bearer it bought.
        self.assertIsNone(self.hub.requests[0][2])
        self.assertIn(TOKEN.encode(), self.hub.requests[0][3])
        self.assertTrue(all(r[2] == "Bearer jwt-teacher01" and TOKEN not in r[1] for r in self.hub.requests[1:]))

    def test_a_private_repository_in_the_accounts_own_namespace_is_refused(self):
        self.hub.account("teacher01", TOKEN, repos={"teacher01": [False, True]})
        reason = self.reason()
        self.assertIn("private repository in teacher01", reason)
        self.assertNotIn(TOKEN, reason)

    def test_a_private_repository_seen_only_through_an_organization_is_refused(self):
        self.hub.account("teacher01", TOKEN, orgs=["openorg", "secretorg"],
                         repos={"teacher01": [False], "openorg": [False], "secretorg": [False] * 120 + [True]})
        self.assertIn("private repository in secretorg", self.reason())

    def test_a_wrong_username_or_token_is_refused(self):
        self.hub.account("teacher01", "some-other-token")
        self.assertEqual(self.reason(), "Docker Hub did not accept that username and access token.")

    def test_an_unreachable_hub_is_refused(self):
        self.assertIn("could not be reached while signing in",
                      rj.hubcheck.private_reason("teacher01", TOKEN, UNREACHABLE))

    def test_a_slow_hub_is_refused(self):
        self.hub.account("teacher01", TOKEN)
        self.hub.delay = 1
        with mock.patch.object(rj.hubcheck, "CHECK_SECONDS", 0.3):
            self.assertIn("could not be checked", self.reason())

    def test_unexpected_answers_are_refused(self):
        cases = {
            "/v2/auth/token": [(200, None, b"not json"), (200, {"token": "x"}), (500, {}),
                               (200, {"access_token": ""})],
            "/v2/user/orgs/": [(200, {"results": "none"}), (200, {"results": [{"orgname": "../x"}], "next": None}),
                               (200, {"results": [{"name": "noorgname"}], "next": None})],
            "/v2/namespaces/teacher01/repositories": [(200, {"results": [{"name": "r"}], "next": None}),
                                                      (200, {"results": [{"is_private": "no"}], "next": None}),
                                                      (404, {}), (200, [1, 2])],
        }
        self.hub.account("teacher01", TOKEN)
        for path, answers in cases.items():
            for answer in answers:
                with self.subTest(path=path, answer=answer):
                    self.hub.override = {path: answer}
                    self.assertIn("could not be checked", self.reason())

    def test_a_redirect_is_not_followed(self):
        self.hub.account("teacher01", TOKEN)
        self.hub.override = {"/v2/user/orgs/": (302, {}, None, [("Location", self.hub.base + "/elsewhere")])}
        self.assertIn("could not be checked", self.reason())
        self.assertNotIn("/elsewhere", [r[1] for r in self.hub.requests])

    def test_too_many_pages_are_refused(self):
        self.hub.account("teacher01", TOKEN, repos={"teacher01": [False] * (rj.hubcheck.PAGE_SIZE * 3)})
        with mock.patch.object(rj.hubcheck, "PAGES_MAX", 2):
            self.assertIn("too much to check", self.reason())

    def check(self, base=None):
        return rj.hubcheck.check("teacher01", TOKEN, base or self.hub.base)

    def test_check_says_accepted_refused_or_could_not_check(self):
        # The daily check removes a stored credential only on a real refusal (SPEC.md 24.5).
        self.hub.account("teacher01", TOKEN, repos={"teacher01": [False]})
        self.assertEqual(self.check(), (rj.hubcheck.ACCEPTED, None))
        self.hub.account("teacher01", TOKEN, repos={"teacher01": [True]})
        result, reason = self.check()
        self.assertEqual(result, rj.hubcheck.REFUSED)
        self.assertIn("private repository in teacher01", reason)
        self.hub.accounts.clear()
        self.assertEqual(self.check(), (rj.hubcheck.REFUSED,
                                        "Docker Hub did not accept that username and access token."))

    def test_a_refusal_while_listing_is_a_refusal(self):
        self.hub.account("teacher01", TOKEN)
        for status in (401, 403):
            with self.subTest(status=status):
                self.hub.override = {"/v2/user/orgs/": (status, {"detail": "no"})}
                result, reason = self.check()
                self.assertEqual(result, rj.hubcheck.REFUSED)
                self.assertIn("refused the account while listing the account's organizations", reason)

    def test_no_settled_answer_is_could_not_check(self):
        self.hub.account("teacher01", TOKEN)
        self.assertEqual(self.check(UNREACHABLE)[0], rj.hubcheck.UNCHECKED)
        for path, answer in {"/v2/auth/token": (500, {}),
                             "/v2/user/orgs/": (302, {}, None, [("Location", self.hub.base + "/elsewhere")]),
                             "/v2/namespaces/teacher01/repositories": (200, {"results": "none"})}.items():
            with self.subTest(path=path):
                self.hub.override = {path: answer}
                result, reason = self.check()
                self.assertEqual(result, rj.hubcheck.UNCHECKED)
                self.assertIn("could not be checked", reason)
        self.hub.override = {}
        self.hub.delay = 1
        with mock.patch.object(rj.hubcheck, "CHECK_SECONDS", 0.3):
            self.assertEqual(self.check()[0], rj.hubcheck.UNCHECKED)

    def test_too_many_organizations_are_refused(self):
        self.hub.account("teacher01", TOKEN, orgs=[f"org{n}" for n in range(4)])
        with mock.patch.object(rj.hubcheck, "ORGANIZATIONS_MAX", 3):
            self.assertIn("more than 3 organizations", self.reason())


class CredentialTest(Base):
    """A Hub credential is stored only when the check finds it reads no private repository (SPEC.md 16.6)."""

    def setUp(self):
        super().setUp()
        self.hub = FakeHub(self)
        self.helper.hub_api = self.hub.base

    def run_pending(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            code = self.helper.run_pending(self.lock)
        return code, err.getvalue()

    def mkfs_count(self):
        return len([c for c in self.host.calls if c[0] == "mkfs"])

    def hub_config(self):
        self.helper.render("hub")
        return json.loads((self.config / "hub.yml").read_text().split("\n", 1)[1])

    def store_unchecked(self):
        """A credential as an earlier release stored it, before the check."""
        (self.config / "hub-credential.json").write_text(json.dumps({"username": "portikus", "token": TOKEN}))

    def test_without_a_credential_the_hub_cache_pulls_anonymously(self):
        self.assertEqual(self.hub_config()["proxy"], {"remoteurl": "https://registry-1.docker.io"})
        self.assertEqual(self.hub.requests, [])

    def test_an_accepted_credential_is_stored_root_only_used_and_clears_the_cache(self):
        self.hub.account("portikus", TOKEN, repos={"portikus": [False]})
        self.write_request({"kind": "set-hub-credential", "username": "portikus", "token": TOKEN})
        code, err = self.run_pending()
        self.assertEqual(code, 0)
        cred = self.config / "hub-credential.json"
        self.assertEqual(stat.S_IMODE(cred.stat().st_mode), 0o600)
        self.assertEqual(self.mkfs_count(), 1)
        status = self.status()
        self.assertTrue(status["hubCredentialSet"])
        self.assertIsNone(status["hubCredentialRefusal"])
        self.assertEqual(status["lastClearReason"], "credential")
        self.assertNotIn(TOKEN, (self.jobs / "status.json").read_text())
        self.assertNotIn(TOKEN, err)
        self.assertEqual(self.hub_config()["proxy"], {"remoteurl": "https://registry-1.docker.io",
                                                      "username": "portikus", "password": TOKEN})
        self.assertEqual(stat.S_IMODE((self.config / "hub.yml").stat().st_mode), 0o640)

    def test_a_refused_credential_is_not_stored_and_says_why(self):
        self.hub.account("portikus", TOKEN, orgs=["school"], repos={"school": [True]})
        self.write_request({"kind": "set-hub-credential", "username": "portikus", "token": TOKEN})
        code, err = self.run_pending()
        self.assertEqual(code, 0)
        self.assertFalse((self.config / "hub-credential.json").exists())
        self.assertEqual(self.mkfs_count(), 0)
        self.assertNotIn(("stop", "portikus-registry-hub.service"), self.systemctl_calls())
        status = self.status()
        self.assertFalse(status["hubCredentialSet"])
        self.assertIsNone(status["lastClearReason"])
        self.assertIn("private repository in school", status["hubCredentialRefusal"]["reason"])
        self.assertRegex(status["hubCredentialRefusal"]["at"], rj.DATETIME_RE)
        self.assertIn("refused a Docker Hub credential: The account can read a private repository in school", err)
        self.assertNotIn(TOKEN, err)
        self.assertNotIn(TOKEN, (self.jobs / "status.json").read_text())
        self.assertEqual(self.hub_config()["proxy"], {"remoteurl": "https://registry-1.docker.io"})
        # The note stays across the timer's runs, until a credential is accepted or removed.
        self.helper.run_status(self.lock)
        self.assertIsNotNone(self.status()["hubCredentialRefusal"])
        self.hub.account("portikus", TOKEN, repos={"portikus": [False]})
        self.write_request({"kind": "set-hub-credential", "username": "portikus", "token": TOKEN}, file_id=ID2)
        self.run_pending()
        self.assertIsNone(self.status()["hubCredentialRefusal"])
        self.assertTrue(self.status()["hubCredentialSet"])

    def test_a_credential_that_cannot_be_checked_is_refused(self):
        self.helper.hub_api = UNREACHABLE
        self.write_request({"kind": "set-hub-credential", "username": "portikus", "token": TOKEN})
        self.run_pending()
        self.assertFalse((self.config / "hub-credential.json").exists())
        self.assertIn("could not be reached", self.status()["hubCredentialRefusal"]["reason"])

    def test_an_earlier_releases_credential_is_held_back_then_kept_when_it_passes(self):
        self.store_unchecked()
        with self.assertRaises(SystemExit):
            self.helper.render("hub")
        self.helper.render("ghcr")
        self.hub.account("portikus", TOKEN, repos={"portikus": [False]})
        self.assertEqual(self.helper.run_status(self.lock), 0)
        self.assertEqual(self.mkfs_count(), 0)
        self.assertTrue(json.loads((self.config / "hub-credential.json").read_text())["checked"])
        self.assertTrue(self.status()["hubCredentialSet"])
        self.assertEqual(self.hub_config()["proxy"]["password"], TOKEN)
        # Checked once: the next run does not ask Docker Hub again.
        asked = len(self.hub.requests)
        self.helper.run_status(self.lock)
        self.assertEqual(len(self.hub.requests), asked)

    def store_checked(self, hours_ago):
        """An accepted credential whose last check was `hours_ago` hours before now."""
        at = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=hours_ago)
        (self.config / "hub-credential.json").write_text(json.dumps({
            "username": "portikus", "token": TOKEN, "checked": True,
            "checkedAt": at.isoformat(timespec="milliseconds").replace("+00:00", "Z")}))

    def test_an_accepted_credential_records_when_it_was_checked(self):
        self.hub.account("portikus", TOKEN, repos={"portikus": [False]})
        self.write_request({"kind": "set-hub-credential", "username": "portikus", "token": TOKEN})
        self.run_pending()
        doc = json.loads((self.config / "hub-credential.json").read_text())
        self.assertRegex(doc["checkedAt"], rj.DATETIME_RE)

    def test_a_credential_checked_within_a_day_is_not_checked_again(self):
        self.store_checked(hours_ago=23)
        self.assertEqual(self.helper.run_status(self.lock), 0)
        self.assertEqual(self.hub.requests, [])
        self.assertTrue(self.status()["hubCredentialSet"])

    def test_a_credential_that_has_since_gained_private_access_is_removed_after_a_day(self):
        # SPEC.md 24.5 S5: the scope is checked again on a schedule, not only when it is set.
        self.store_checked(hours_ago=25)
        self.hub.account("portikus", TOKEN, repos={"portikus": [True]})
        self.assertEqual(self.helper.run_status(self.lock), 0)
        self.assertFalse((self.config / "hub-credential.json").exists())
        self.assertEqual(self.mkfs_count(), 1)
        status = self.status()
        self.assertFalse(status["hubCredentialSet"])
        self.assertEqual(status["lastClearReason"], "credential")
        self.assertIn("can read a private repository", status["hubCredentialRefusal"]["reason"])
        self.assertNotIn("password", self.hub_config()["proxy"])

    def test_a_credential_that_still_passes_after_a_day_is_kept_and_its_time_moves_on(self):
        self.store_checked(hours_ago=25)
        self.hub.account("portikus", TOKEN, repos={"portikus": [False]})
        self.assertEqual(self.helper.run_status(self.lock), 0)
        self.assertEqual(self.mkfs_count(), 0)
        self.assertTrue(self.status()["hubCredentialSet"])
        self.assertEqual(self.hub_config()["proxy"]["password"], TOKEN)
        asked = len(self.hub.requests)
        self.assertGreater(asked, 0)
        self.helper.run_status(self.lock)
        self.assertEqual(len(self.hub.requests), asked)

    def test_a_checked_credential_with_no_recorded_time_is_checked_once_more(self):
        (self.config / "hub-credential.json").write_text(
            json.dumps({"username": "portikus", "token": TOKEN, "checked": True}))
        self.hub.account("portikus", TOKEN, repos={"portikus": [True]})
        self.helper.run_status(self.lock)
        self.assertFalse((self.config / "hub-credential.json").exists())

    def test_a_daily_check_that_cannot_reach_docker_hub_keeps_the_credential_and_tries_again(self):
        # SPEC.md 24.5: an outage is not a refusal; the credential stays, unchanged, and the next run checks again.
        self.store_checked(hours_ago=25)
        before = (self.config / "hub-credential.json").read_text()
        self.helper.hub_api = UNREACHABLE
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(self.helper.run_status(self.lock), 0)
        self.assertEqual((self.config / "hub-credential.json").read_text(), before)
        self.assertEqual(self.mkfs_count(), 0)
        status = self.status()
        self.assertTrue(status["hubCredentialSet"])
        self.assertIsNone(status["hubCredentialRefusal"])
        self.assertIn("could not check the stored Docker Hub credential", err.getvalue())
        self.assertIn("could not be reached", err.getvalue())
        self.assertEqual(self.hub_config()["proxy"]["password"], TOKEN)
        self.helper.hub_api = self.hub.base
        self.hub.account("portikus", TOKEN, repos={"portikus": [True]})
        self.helper.run_status(self.lock)
        self.assertFalse((self.config / "hub-credential.json").exists())

    def test_a_daily_check_with_an_unexpected_answer_keeps_the_credential(self):
        self.store_checked(hours_ago=25)
        self.hub.account("portikus", TOKEN)
        self.hub.override = {"/v2/user/orgs/": (302, {}, None, [("Location", self.hub.base + "/elsewhere")])}
        self.helper.run_status(self.lock)
        self.assertTrue((self.config / "hub-credential.json").exists())
        self.assertEqual(self.mkfs_count(), 0)

    def test_a_daily_check_the_hub_refuses_removes_the_credential(self):
        # The token was revoked: Docker Hub answers 401 at sign-in.
        self.store_checked(hours_ago=25)
        self.assertEqual(self.helper.run_status(self.lock), 0)
        self.assertFalse((self.config / "hub-credential.json").exists())
        self.assertEqual(self.mkfs_count(), 1)
        self.assertIn("did not accept", self.status()["hubCredentialRefusal"]["reason"])

    def test_an_earlier_releases_credential_that_fails_is_removed_and_the_cache_cleared(self):
        self.store_unchecked()
        self.hub.account("portikus", TOKEN, repos={"portikus": [True]})
        self.assertEqual(self.helper.run_status(self.lock), 0)
        self.assertFalse((self.config / "hub-credential.json").exists())
        self.assertEqual(self.mkfs_count(), 1)
        self.assertIn(("start", "portikus-registry-hub.service"), self.systemctl_calls())
        status = self.status()
        self.assertFalse(status["hubCredentialSet"])
        self.assertEqual(status["lastClearReason"], "credential")
        reason = status["hubCredentialRefusal"]["reason"]
        self.assertTrue(reason.startswith("The stored Docker Hub account was removed when it was checked again."), reason)
        self.assertNotIn("password", self.hub_config()["proxy"])

    def test_an_earlier_releases_credential_is_removed_when_docker_hub_cannot_be_reached(self):
        self.store_unchecked()
        self.helper.hub_api = UNREACHABLE
        self.write_request({"kind": "set-ghcr", "enabled": True})
        self.assertEqual(self.run_pending()[0], 0)
        self.assertFalse((self.config / "hub-credential.json").exists())
        self.assertEqual(self.mkfs_count(), 1)

    def test_a_failed_clear_after_a_credential_change_keeps_the_hub_cache_stopped(self):
        self.hub.account("portikus", TOKEN)
        self.host.fail_unmount = True
        self.write_request({"kind": "set-hub-credential", "username": "portikus", "token": TOKEN})
        self.assertEqual(self.run_pending()[0], 1)
        self.assertNotIn(("start", "portikus-registry-hub.service"), self.systemctl_calls())
        self.assertEqual(self.status()["lastClearError"], "could not unmount the cache")
        with self.assertRaises(SystemExit):
            self.helper.render("hub")
        # The timer's status run keeps the error; an admin clear that fails keeps the hold.
        self.helper.write_status()
        self.assertEqual(self.status()["lastClearError"], "could not unmount the cache")
        self.assertFalse(self.helper.clear("admin"))
        self.assertNotIn(("start", "portikus-registry-hub.service"), self.systemctl_calls())

        self.host.fail_unmount = False
        self.assertTrue(self.helper.clear("admin"))
        self.assertIn(("start", "portikus-registry-hub.service"), self.systemctl_calls())
        self.assertIsNone(self.status()["lastClearError"])
        self.helper.render("hub")

    def test_a_failed_admin_clear_records_the_error_but_starts_the_hub_cache(self):
        self.host.fail_unmount = True
        self.assertFalse(self.helper.clear("admin"))
        self.assertIn(("start", "portikus-registry-hub.service"), self.systemctl_calls())
        self.assertEqual(self.status()["lastClearError"], "could not unmount the cache")

    def test_remove_deletes_it_clears_once_and_drops_a_refusal_note(self):
        (self.config / "hub-credential.json").write_text(
            json.dumps({"username": "portikus", "token": TOKEN, "checked": True}))
        self.helper.note_refusal("an older refusal")
        self.write_request({"kind": "remove-hub-credential"})
        self.run_pending()
        self.assertFalse((self.config / "hub-credential.json").exists())
        self.assertEqual(self.mkfs_count(), 1)
        status = self.status()
        self.assertFalse(status["hubCredentialSet"])
        self.assertEqual(status["lastClearReason"], "credential")
        self.assertIsNone(status["hubCredentialRefusal"])
        self.assertNotIn("password", self.hub_config()["proxy"])

    def test_remove_with_none_stored_changes_nothing(self):
        self.write_request({"kind": "remove-hub-credential"})
        self.assertEqual(self.helper.run_pending(self.lock), 0)
        self.assertEqual(self.mkfs_count(), 0)
        self.assertIsNone(self.status()["lastClearReason"])

    def test_a_malformed_refusal_note_is_dropped(self):
        (self.jobs / "status.json").write_text(
            json.dumps({"hubCredentialRefusal": {"reason": "x" * 400, "at": "now"}}))
        self.helper.write_status()
        self.assertIsNone(self.status()["hubCredentialRefusal"])


class IdentityTest(Base):
    """Each cache runs as its own user and reaches only its own config and storage (SPEC.md 24.5 S1, S5)."""

    HUB = (4101, 4201)
    GHCR = (4102, 4202)

    def setUp(self):
        super().setUp()
        self.host.ids = {"hub": self.HUB, "ghcr": self.GHCR}
        self.owned = {}

        def fchown(fd, uid, gid):
            self.owned[os.readlink(f"/proc/self/fd/{fd}")] = (uid, gid)

        def chown(path, uid, gid, *, dir_fd=None, follow_symlinks=True):
            self.assertFalse(follow_symlinks, "a chown under the cache must not follow links")
            base = os.readlink(f"/proc/self/fd/{dir_fd}") if dir_fd is not None else ""
            full = os.path.join(base, path)
            if not os.path.lexists(full):
                raise FileNotFoundError(2, "No such file or directory", full)
            self.owned[full] = (uid, gid)

        for patch in (mock.patch.object(os, "geteuid", lambda: 0),
                      mock.patch.object(os, "fchown", fchown),
                      mock.patch.object(os, "chown", chown)):
            patch.start()
            self.addCleanup(patch.stop)

    def test_each_cache_has_its_own_user_and_unit(self):
        users = {name: cache["user"] for name, cache in rj.CACHES.items()}
        self.assertEqual(users, {"hub": "portikus-registry-hub", "ghcr": "portikus-registry-ghcr"})
        units = _PATH.parents[1] / "systemd"
        for name, user in users.items():
            text = (units / f"portikus-registry-{name}.service").read_text()
            self.assertIn(f"\nUser={user}\n", text)
            self.assertIn(f"\nGroup={user}\n", text)
            # Only its own storage is writable; the other cache's and the filesystem's top are not.
            # A missing folder leaves the unit with nothing writable rather than failing to start it.
            self.assertIn(f"\nReadWritePaths=-/var/lib/portikus-registry/{name}\n", text)
            self.assertNotIn("ReadWritePaths=/var/lib/portikus-registry\n", text)
            self.assertNotIn("ReadWritePaths=-/var/lib/portikus-registry\n", text)

    def test_setup_makes_the_caches_folders_before_it_starts_either_cache(self):
        repo = _PATH.parents[2]
        role = (repo / "infra/ansible/roles/registry_cache/tasks/main.yml").read_text()
        own = role.index("argv: [/usr/lib/portikus/registry-job, own]")
        mount = role.index("- name: Mount the cache's filesystem")
        for start in ("- name: Enable and start the Docker Hub cache",
                      "- name: Enable and start the ghcr.io cache while its switch is on"):
            self.assertLess(mount, own)
            self.assertLess(own, role.index(start), start)

    def test_each_config_is_readable_by_its_own_cache_only(self):
        for name, ids in (("hub", self.HUB), ("ghcr", self.GHCR)):
            self.helper.render(name)
            config = self.config / f"{name}.yml"
            self.assertEqual(stat.S_IMODE(config.stat().st_mode), 0o640)
            owners = [v for k, v in self.owned.items() if os.path.basename(k).startswith(f".{name}.yml.")]
            self.assertEqual(owners, [(0, ids[1])])
            self.assertEqual(self.owned[str(self.mount / name)], ids)

    def test_render_hands_over_storage_another_user_left_behind(self):
        hub = self.mount / "hub"
        (hub / "docker" / "registry").mkdir(parents=True)
        (hub / "docker" / "registry" / "data").write_text("x")
        outside = Path(self.tmp.name) / "outside"
        outside.mkdir()
        (outside / "secret").write_text("x")
        (hub / "docker" / "link").symlink_to(outside)
        self.helper.render("hub")
        for path in (hub, hub / "docker", hub / "docker" / "registry", hub / "docker" / "registry" / "data",
                     hub / "docker" / "link"):
            self.assertEqual(self.owned[str(path)], self.HUB, path)
        self.assertNotIn(str(outside), self.owned)
        self.assertNotIn(str(outside / "secret"), self.owned)
        self.assertFalse(any(k.startswith(str(self.mount / "ghcr")) for k in self.owned))

    def test_storage_its_own_user_holds_is_not_walked(self):
        self.host.ids = {"hub": (os.getuid(), os.getgid())}
        (self.mount / "hub" / "docker").mkdir(parents=True)
        self.helper.render("hub")
        self.assertEqual(list(k for k in self.owned if k.startswith(str(self.mount))), [str(self.mount / "hub")])

    def test_own_hands_each_cache_its_config_and_storage(self):
        for name in ("hub", "ghcr"):
            (self.config / f"{name}.yml").write_text("{}")
            (self.mount / name / "docker").mkdir(parents=True)
        self.assertEqual(self.helper.own(), 0)
        for name, ids in (("hub", self.HUB), ("ghcr", self.GHCR)):
            self.assertEqual(self.owned[str(self.config / f"{name}.yml")], (0, ids[1]))
            self.assertEqual(self.owned[str(self.mount / name)], ids)
            self.assertEqual(self.owned[str(self.mount / name / "docker")], ids)

    def test_own_touches_only_configs_while_the_cache_is_off_or_unmounted(self):
        (self.config / "ghcr.yml").write_text("{}")
        self.host.mounted = False
        self.assertEqual(self.helper.own(), 0)
        self.assertEqual(self.owned, {str(self.config / "ghcr.yml"): (0, self.GHCR[1])})


class GhcrTest(Base):
    def test_on_and_off_round_trip(self):
        self.write_request({"kind": "set-ghcr", "enabled": True})
        self.helper.run_pending(self.lock)
        self.assertEqual((self.config / "ghcr-enabled").read_text(), "on\n")
        self.assertIn(("enable", "--now", "portikus-registry-ghcr.service"), self.systemctl_calls())
        self.assertTrue(self.status()["ghcrEnabled"])
        self.assertTrue(self.status()["ghcrUp"])
        self.assertIn(("start", "portikus-egress-apply.service"), self.systemctl_calls())

        self.write_request({"kind": "set-ghcr", "enabled": False}, file_id=ID2)
        self.helper.run_pending(self.lock)
        self.assertEqual((self.config / "ghcr-enabled").read_text(), "off\n")
        self.assertIn(("disable", "--now", "portikus-registry-ghcr.service"), self.systemctl_calls())
        self.assertFalse(self.status()["ghcrEnabled"])
        self.assertFalse(self.status()["ghcrUp"])

    def test_the_egress_helper_is_started_after_the_switch_on_and_off(self):
        self.helper.set_ghcr(False)
        calls = self.systemctl_calls()
        # Twice: the first may only wait for a run that read the old switch.
        self.assertEqual(calls[-2:], [("start", "portikus-egress-apply.service")] * 2)
        self.assertLess(calls.index(("disable", "--now", "portikus-registry-ghcr.service")), len(calls) - 2)


class RenderTest(Base):
    def config_for(self, name):
        self.helper.render(name)
        text = (self.config / f"{name}.yml").read_text()
        return json.loads(text.split("\n", 1)[1])

    def test_hub_listens_on_the_gateway_only_with_no_access_log_or_debug(self):
        config = self.config_for("hub")
        self.assertEqual(config["http"]["addr"], "10.200.0.1:5000")
        self.assertNotIn("debug", config["http"])
        self.assertEqual(config["log"]["accesslog"], {"disabled": True})
        self.assertIn(config["log"]["level"], ("warn", "error"))
        self.assertEqual(config["storage"]["filesystem"]["rootdirectory"], str(self.mount / "hub"))
        self.assertEqual(stat.S_IMODE((self.mount / "hub").stat().st_mode), 0o700)

    def test_ghcr_serves_tls_on_5001(self):
        config = self.config_for("ghcr")
        self.assertEqual(config["http"]["addr"], "10.200.0.1:5001")
        self.assertEqual(config["http"]["tls"]["certificate"], str(self.config / "ghcr.crt"))
        self.assertEqual(config["proxy"], {"remoteurl": "https://ghcr.io"})

    def test_notifications_carry_the_token_to_the_workers_port(self):
        endpoint = self.config_for("hub")["notifications"]["endpoints"][0]
        self.assertEqual(endpoint["url"], "http://127.0.0.1:8799/registry/events")
        self.assertEqual(endpoint["headers"], {"X-Portikus-Registry-Token": ["t0ken"]})
        self.assertIn("application/octet-stream", endpoint["ignore"]["mediatypes"])

    def test_ghcr_notifications_name_their_registry(self):
        endpoint = self.config_for("ghcr")["notifications"]["endpoints"][0]
        self.assertEqual(endpoint["url"], "http://127.0.0.1:8799/registry/events?registry=ghcr.io")
        self.assertEqual(endpoint["headers"], {"X-Portikus-Registry-Token": ["t0ken"]})

    def test_the_default_port_without_one_in_worker_env(self):
        self.worker_env.write_text("LOG_LEVEL=info\n")
        endpoint = self.config_for("hub")["notifications"]["endpoints"][0]
        self.assertEqual(endpoint["url"], "http://127.0.0.1:8792/registry/events")

    def test_no_notifications_without_a_token(self):
        (self.config / "events-token").unlink()
        self.assertNotIn("notifications", self.config_for("hub"))

    def test_render_refuses_while_unmounted(self):
        self.host.mounted = False
        with self.assertRaises(SystemExit):
            self.helper.render("hub")

    def test_render_refuses_a_planted_link(self):
        (self.mount / "hub").symlink_to(self.tmp.name)
        with self.assertRaises(SystemExit):
            self.helper.render("hub")

    def test_unknown_cache(self):
        with self.assertRaises(SystemExit):
            self.helper.render("quay")


class StatusTest(Base):
    def test_status_matches_the_contract(self):
        status = self.helper.write_status()
        self.assertEqual(set(status), {"sizeBytes", "usedBytes", "hubUp", "ghcrEnabled", "ghcrUp",
                                       "hubCredentialSet", "lastClearedAt", "lastClearReason", "lastClearError",
                                       "hubCredentialRefusal", "cacheOff", "imageSizes", "updatedAt"})
        self.assertIsNone(status["cacheOff"])
        self.assertEqual(status["imageSizes"], {})
        self.assertEqual(status["sizeBytes"], 1000 * 4096)
        self.assertEqual(status["usedBytes"], 100 * 4096)
        self.assertEqual(stat.S_IMODE((self.jobs / "status.json").stat().st_mode), 0o644)
        self.assertRegex(status["updatedAt"], rj.DATETIME_RE)

    def test_status_while_unmounted(self):
        self.host.mounted = False
        self.host.up["hub"] = False
        status = self.helper.write_status()
        self.assertEqual((status["sizeBytes"], status["usedBytes"], status["hubUp"]), (0, 0, False))

    def test_status_keeps_the_last_clear(self):
        self.helper.clear("admin")
        first = self.status()["lastClearedAt"]
        self.helper.write_status()
        self.assertEqual(self.status()["lastClearedAt"], first)


class CacheOffTest(Base):
    """The status says setup turned the cache off, and why (SPEC.md section 16.6)."""

    def test_the_marker_gives_the_reason(self):
        reason = "When setup ran, the main disk had 9.5 GiB free and setup keeps 10 GiB free."
        (self.config / "cache-off").write_text(reason + "\n")
        self.assertEqual(self.helper.write_status()["cacheOff"], reason)

    def test_an_old_marker_or_an_odd_one_gets_the_plain_reason(self):
        for text in ("off\n", "", "\x1b[31mred\n", "x" * 301, "café\n"):
            with self.subTest(text=text):
                (self.config / "cache-off").write_text(text)
                self.assertEqual(self.helper.write_status()["cacheOff"], rj.CACHE_OFF_DEFAULT)

    def test_only_the_first_line_is_read(self):
        (self.config / "cache-off").write_text("No room.\nsecond line\n")
        self.assertEqual(self.helper.write_status()["cacheOff"], "No room.")

    def test_no_marker_means_on(self):
        self.assertIsNone(self.helper.write_status()["cacheOff"])


def digest_of(n):
    return "sha256:" + f"{n:064x}"


class ImageSizesTest(Base):
    """Download sizes from the caches' own storage."""

    def store(self, cache, doc, n):
        """Put a manifest blob into CACHE's storage under digest n."""
        digest = digest_of(n)
        hex_digest = digest.split(":")[1]
        blob = self.mount / cache / "docker/registry/v2/blobs/sha256" / hex_digest[:2] / hex_digest
        blob.mkdir(parents=True, exist_ok=True)
        (blob / "data").write_text(json.dumps(doc))
        return digest

    def tag(self, cache, repo, tag, digest):
        link = self.mount / cache / "docker/registry/v2/repositories" / repo / "_manifests/tags" / tag / "current"
        link.mkdir(parents=True, exist_ok=True)
        (link / "link").write_text(digest)

    def image(self, cache, n, layers):
        return self.store(cache, {
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.manifest.v1+json",
            "config": {"size": 1000},
            "layers": [{"size": s} for s in layers],
        }, n)

    def index(self, cache, n, children):
        return self.store(cache, {
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.index.v1+json",
            "manifests": [{"digest": d, "platform": {"os": "linux", "architecture": a}} for a, d in children],
        }, n)

    def test_a_tagged_image_reports_config_plus_layers(self):
        self.tag("hub", "library/redis", "7", self.image("hub", 1, [100, 200]))
        self.assertEqual(self.helper.scan_sizes(), {"docker.io/library/redis:7": 1300})

    def test_an_index_counts_this_hosts_platform_only(self):
        mine = self.image("hub", 2, [5000])
        other = self.image("hub", 3, [9])
        arch = rj.imagesizes.host_arch()
        self.tag("hub", "library/python", "3.12", self.index("hub", 4, [("other", other), (arch, mine)]))
        self.assertEqual(self.helper.scan_sizes(), {"docker.io/library/python:3.12": 6000})

    def test_an_index_whose_platform_manifest_is_not_stored_is_not_known(self):
        self.tag("hub", "library/node", "22",
                 self.index("hub", 5, [(rj.imagesizes.host_arch(), digest_of(99))]))
        self.assertEqual(self.helper.scan_sizes(), {})

    def test_ghcr_names_keep_their_registry_and_path(self):
        self.tag("ghcr", "owner/tools/cli", "1.0", self.image("ghcr", 6, [10]))
        self.assertEqual(self.helper.scan_sizes(), {"ghcr.io/owner/tools/cli:1.0": 1010})

    def test_bad_manifests_and_links_are_skipped(self):
        self.tag("hub", "library/a", "1", "not a digest")
        self.tag("hub", "library/b", "1", self.store("hub", {"layers": [{"size": -1}]}, 7))
        self.tag("hub", "library/c", "1", self.store("hub", {"layers": [{"size": True}]}, 8))
        self.tag("hub", "library/d", "1", self.store("hub", {"schemaVersion": 1, "fsLayers": []}, 9))
        self.tag("hub", "library/e", "1", digest_of(404))
        self.assertEqual(self.helper.scan_sizes(), {})

    def test_a_planted_link_is_never_followed(self):
        outside = Path(self.tmp.name) / "outside"
        outside.mkdir()
        (outside / "link").write_text(self.image("hub", 10, [1]))
        repo = self.mount / "hub/docker/registry/v2/repositories/library/x/_manifests/tags/1"
        repo.mkdir(parents=True)
        os.symlink(outside, repo / "current")
        linked = self.mount / "hub/docker/registry/v2/repositories/evil"
        os.symlink(self.mount / "hub/docker/registry/v2/repositories/library", linked)
        self.assertEqual(self.helper.scan_sizes(), {})

    def test_manifest_digests_get_sizes_for_digest_pinned_names(self):
        child = self.image("hub", 1, [100])
        top = self.index("hub", 2, [(rj.imagesizes.host_arch(), child)])
        for digest in (top, child):
            rev = (self.mount / "hub/docker/registry/v2/repositories/library/python/_manifests/revisions"
                   / digest.replace(":", "/"))
            rev.mkdir(parents=True, exist_ok=True)
            (rev / "link").write_text(digest)
        (self.mount / "hub/docker/registry/v2/repositories/library/python/_manifests/revisions/sha256/not-hex").mkdir()
        sizes = self.helper.scan_sizes()
        self.assertEqual(sizes, {f"docker.io/library/python@{top}": 1100,
                                 f"docker.io/library/python@{child}": 1100})

    def revision(self, repo, digest):
        rev = (self.mount / "hub/docker/registry/v2/repositories" / repo / "_manifests/revisions"
               / digest.replace(":", "/"))
        rev.mkdir(parents=True, exist_ok=True)
        (rev / "link").write_text(digest)

    def test_a_busy_cache_spends_the_scan_budget_on_tags_first(self):
        # "library/a" is walked first; its revisions alone would use the whole budget.
        for n in range(1, 5):
            self.revision("library/a", self.image("hub", n, [1]))
        self.tag("hub", "library/z", "1", self.image("hub", 9, [100]))
        with mock.patch.object(rj.imagesizes, "TAGS_SCANNED_MAX", 3):
            sizes = self.helper.scan_sizes()
        self.assertEqual(sizes["docker.io/library/z:1"], 1100)
        self.assertEqual(len(sizes), 3)

    def test_on_a_tie_tag_names_outrank_digest_names(self):
        scanned = {f"docker.io/library/i@{digest_of(n)}": n for n in range(5)}
        scanned.update({f"docker.io/library/i{n}:1": n for n in range(3)})
        with mock.patch.object(rj.imagesizes, "IMAGE_SIZES_MAX", 3), \
                mock.patch.object(self.helper, "scan_sizes", return_value=scanned):
            sizes = self.helper.image_sizes({})
        self.assertEqual(set(sizes), {f"docker.io/library/i{n}:1" for n in range(3)})

    def test_nothing_while_unmounted(self):
        self.tag("hub", "library/redis", "7", self.image("hub", 1, [100]))
        self.host.mounted = False
        self.assertEqual(self.helper.scan_sizes(), {})

    def test_sizes_outlive_the_cache_for_the_kept_days_then_go(self):
        now = rj.datetime.datetime.now(rj.datetime.timezone.utc)

        def ago(days):
            return (now - rj.datetime.timedelta(days=days)).isoformat(timespec="milliseconds").replace("+00:00", "Z")

        previous = {
            "docker.io/library/kept:1": {"bytes": 5, "seenAt": ago(rj.imagesizes.IMAGE_SIZES_KEEP_DAYS - 1)},
            "docker.io/library/gone:1": {"bytes": 5, "seenAt": ago(rj.imagesizes.IMAGE_SIZES_KEEP_DAYS + 1)},
            "docker.io/library/redis:7": {"bytes": 1, "seenAt": ago(3)},
            "docker.io/library/bad:1": {"bytes": "5", "seenAt": ago(1)},
        }
        self.tag("hub", "library/redis", "7", self.image("hub", 1, [100]))
        sizes = self.helper.image_sizes(previous)
        self.assertEqual(set(sizes), {"docker.io/library/kept:1", "docker.io/library/redis:7"})
        self.assertEqual(sizes["docker.io/library/redis:7"]["bytes"], 1100)
        self.assertRegex(sizes["docker.io/library/redis:7"]["seenAt"], rj.DATETIME_RE)

    def test_only_the_newest_are_kept(self):
        now = rj.datetime.datetime.now(rj.datetime.timezone.utc)

        def minutes_ago(n):
            return (now - rj.datetime.timedelta(minutes=n)).isoformat(timespec="milliseconds").replace("+00:00", "Z")

        previous = {f"docker.io/library/i{n}:1": {"bytes": n, "seenAt": minutes_ago(n)}
                    for n in range(rj.imagesizes.IMAGE_SIZES_MAX + 50)}
        sizes = self.helper.image_sizes(previous)
        self.assertEqual(set(sizes), {f"docker.io/library/i{n}:1" for n in range(rj.imagesizes.IMAGE_SIZES_MAX)})

    def test_the_status_keeps_sizes_across_a_clear(self):
        self.tag("hub", "library/redis", "7", self.image("hub", 1, [100]))
        self.helper.write_status()
        # A clear remakes the filesystem; the fake leaves the files, so take them away by hand.
        import shutil
        shutil.rmtree(self.mount / "hub")
        self.helper.clear("admin")
        self.assertEqual(self.status()["imageSizes"]["docker.io/library/redis:7"]["bytes"], 1100)


class HostMkfsTest(unittest.TestCase):
    def test_mkfs_reserves_the_whole_file_before_making_the_filesystem(self):
        with tempfile.NamedTemporaryFile() as f:
            f.truncate(4096)
            runs = []
            real_run = rj.subprocess.run
            rj.subprocess.run = lambda argv, **kw: runs.append(argv)
            try:
                rj.Host().mkfs(f.name)
            finally:
                rj.subprocess.run = real_run
        self.assertEqual(runs[0], ["fallocate", "--length", "4096", f.name])
        self.assertEqual(runs[1][0], "mkfs.ext4")
        self.assertIn("nodiscard", runs[1])

if __name__ == "__main__":
    unittest.main()
