"""Setup's sign-in switch guard in packaging/site/write-settings (SPEC.md section 24.13).

postinst asks write-settings to refuse a change of the sign-in provider's
namespace (provider, OIDC issuer, Entra tenant, or LDAP host and user base
DN) while Dex accounts that the new provider could sign in to are not yet
bound to it, so `dpkg-reconfigure portikus` cannot hand an account to a new
person. The admin page's own switch carries accounts over; setup never does.
Run: python3 -B -m unittest discover -s packaging/site/tests
"""

import base64
import contextlib
import importlib.machinery
import importlib.util
import io
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
KEYS = REPO / "packaging/debian/settings-keys"


def _load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(name, loader))
    loader.exec_module(module)
    return module


ws = _load("write_settings", REPO / "packaging/site/write-settings")


def varint(n):
    out = bytearray()
    while True:
        byte = n & 0x7F
        n >>= 7
        out.append(byte | (0x80 if n else 0))
        if not n:
            return bytes(out)


def dex_subject(user_id, connector):
    """Dex's IDTokenSubject{user_id, conn_id}, base64url without padding (ADR 0023)."""
    uid, conn = user_id.encode(), connector.encode()
    raw = b"\x0a" + varint(len(uid)) + uid + b"\x12" + varint(len(conn)) + conn
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def rows(kind):
    return [line.split() for line in KEYS.read_text().splitlines()
            if len(line.split()) == 3 and not line.startswith("#") and line.split()[2] == kind]


LDAP = {
    "public_host": "portikus.example.edu", "admin_email": "admin@example.edu", "tls": "internal", "storage": "file", "storage_size": "1",
    "provider": "ldap", "ldap_host": "ad.example.edu:636", "ldap_schema": "ad",
    "ldap_ip_allow": "10.0.0.5", "ldap_bind_dn": "cn=portikus,ou=Services,dc=example,dc=edu",
    "ldap_bind_password": "LDAP-PASSWORD-0123456789", "ldap_user_base_dn": "ou=People,dc=example,dc=edu",
    "ldap_user_filter": "(objectClass=person)",
}
OIDC = {
    "public_host": "portikus.example.edu", "admin_email": "admin@example.edu", "tls": "internal", "storage": "file", "storage_size": "1",
    "provider": "oidc", "oidc_issuer": "https://login.example.edu/realms/main", "client_id": "portikus",
    "client_secret": "OIDC-SECRET-0123456789abcdef",
}
NEW_DIRECTORY = "ldap:ad2.example.edu:636/ou=people,dc=example,dc=edu"


class Guard(unittest.TestCase):
    def setUp(self):
        self.etc = tempfile.mkdtemp(prefix="signinswitch-")
        self.addCleanup(shutil.rmtree, self.etc)
        self.queries = []
        self.subjects = []

    def fake_subjects(self, namespace):
        self.queries.append(namespace)
        return self.subjects

    def write(self, answers, check=True):
        """postinst's call; returns (exit code, stdout, stderr)."""
        env = {"PATH": os.environ["PATH"], "PK_OWNED": "\n".join(r[1] for r in rows("setting")),
               "PK_SECRET_KEYS": "\n".join(r[1] for r in rows("secret"))}
        for question, _, _ in rows("setting") + rows("secret"):
            env["PK_" + question] = answers.get(question, "")
        out, err = io.StringIO(), io.StringIO()
        argv = ["write-settings", "--etc", self.etc] + (["--check-accounts"] if check else [])
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(ws, "account_subjects", self.fake_subjects), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = ws.main(argv)
        return code, out.getvalue(), err.getvalue()

    def config(self):
        return Path(self.etc, "portikus.yaml").read_text()

    def installed(self, answers):
        code, _, _ = self.write(answers)
        self.assertEqual(code, 0)
        self.queries.clear()
        return self.config()

    def test_a_first_install_writes_without_reading_accounts(self):
        code, _, err = self.write(LDAP)
        self.assertEqual((code, err), (0, ""))
        self.assertIn("portikus_ldap_host: ad.example.edu:636\n", self.config())
        self.assertEqual(self.queries, [])

    def test_an_unchanged_directory_passes_even_written_another_way(self):
        self.installed(LDAP)
        self.subjects = [dex_subject("uid=ann,ou=People,dc=example,dc=edu", "ldap")]
        code, _, err = self.write({**LDAP, "ldap_host": "AD.Example.EDU",
                                   "ldap_user_base_dn": "OU=People, DC=example ,dc=edu"})
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(self.queries, [])
        self.assertIn("portikus_ldap_host: AD.Example.EDU\n", self.config())

    def test_a_new_directory_host_is_refused_while_its_accounts_are_not_carried_over(self):
        before = self.installed(LDAP)
        self.subjects = [dex_subject("uid=ann,ou=People,dc=example,dc=edu", "ldap"),
                         dex_subject("uid=bob,ou=People,dc=example,dc=edu", "ldap"),
                         dex_subject("0a1b2c3d-1111-4a5b-8c9d-000000000001", "local")]
        code, out, err = self.write({**LDAP, "ldap_host": "ad2.example.edu"})
        self.assertNotEqual(code, 0)
        self.assertEqual(out, "")
        self.assertEqual(self.queries, [NEW_DIRECTORY])
        self.assertIn("2 LDAP accounts are not yet carried over to the new directory", err)
        self.assertIn("Sign-in tab", err)
        self.assertIn("These are the same people", err)
        self.assertIn("Users tab", err)
        self.assertEqual(self.config(), before)

    def test_a_new_user_base_dn_is_refused_too(self):
        self.installed(LDAP)
        self.subjects = [dex_subject("uid=ann,ou=People,dc=example,dc=edu", "ldap")]
        code, _, err = self.write({**LDAP, "ldap_user_base_dn": "ou=Staff,dc=example,dc=edu"})
        self.assertNotEqual(code, 0)
        self.assertEqual(self.queries, ["ldap:ad.example.edu:636/ou=staff,dc=example,dc=edu"])
        self.assertIn("1 LDAP account is not yet carried over", err)

    def test_a_new_directory_passes_when_no_account_can_reach_it(self):
        self.installed(LDAP)
        self.subjects = [dex_subject("0a1b2c3d-1111-4a5b-8c9d-000000000001", "local")]
        code, _, err = self.write({**LDAP, "ldap_host": "ad2.example.edu"})
        self.assertEqual((code, err), (0, ""))
        self.assertIn("portikus_ldap_host: ad2.example.edu\n", self.config())

    def test_a_new_oidc_issuer_is_refused_while_accounts_are_on_its_connector(self):
        self.installed(OIDC)
        self.subjects = [dex_subject("1234", "oidc")]
        code, _, err = self.write({**OIDC, "oidc_issuer": "https://idp.example.org/"})
        self.assertNotEqual(code, 0)
        self.assertEqual(self.queries, ["oidc:https://idp.example.org"])
        self.assertIn("1 OIDC account is not yet carried over to the new provider", err)

    def test_a_cosmetic_issuer_edit_passes(self):
        self.installed(OIDC)
        self.subjects = [dex_subject("1234", "oidc")]
        code, _, _ = self.write({**OIDC, "oidc_issuer": "HTTPS://Login.Example.EDU:443/realms/main/"})
        self.assertEqual(code, 0)
        self.assertEqual(self.queries, [])

    def test_switching_from_local_accounts_counts_old_accounts_of_the_new_connector(self):
        self.installed({**LDAP, "provider": "dex"})
        self.subjects = [dex_subject("uid=ann,ou=People,dc=example,dc=edu", "ldap")]
        code, _, _ = self.write({**LDAP, "ldap_host": "ad2.example.edu"})
        self.assertNotEqual(code, 0)
        self.assertEqual(self.queries, [NEW_DIRECTORY])

    def test_switching_to_local_accounts_only_passes(self):
        self.installed(LDAP)
        self.subjects = [dex_subject("uid=ann,ou=People,dc=example,dc=edu", "ldap")]
        code, _, _ = self.write({**LDAP, "provider": "dex"})
        self.assertEqual(code, 0)
        self.assertEqual(self.queries, [])

    def test_accounts_that_cannot_be_counted_refuse_the_switch(self):
        before = self.installed(LDAP)
        self.subjects = None
        code, _, err = self.write({**LDAP, "ldap_host": "ad2.example.edu"})
        self.assertNotEqual(code, 0)
        self.assertIn("could not read the accounts", err)
        self.assertEqual(self.config(), before)

    def test_the_root_site_job_is_not_checked(self):
        # The admin page binds and carries accounts over itself (ADR 0059).
        self.installed(LDAP)
        self.subjects = [dex_subject("uid=ann,ou=People,dc=example,dc=edu", "ldap")]
        code, _, _ = self.write({**LDAP, "ldap_host": "ad2.example.edu"}, check=False)
        self.assertEqual(code, 0)
        self.assertEqual(self.queries, [])


class Namespaces(unittest.TestCase):
    """The same strings the API records in users.upstream_issuer (SPEC.md section 24.13)."""

    def ns(self, **settings):
        return ws.namespace_of(settings)

    def test_each_provider(self):
        self.assertEqual(self.ns(portikus_dex_upstream="none"), "local")
        self.assertEqual(self.ns(portikus_dex_upstream="google"), "google")
        self.assertEqual(self.ns(portikus_dex_upstream="entra", portikus_entra_tenant_id=" ABC-def "),
                         "entra:abc-def")
        self.assertEqual(self.ns(portikus_dex_upstream="oidc",
                                 portikus_dex_upstream_issuer="https://Login.example.edu:8443/a//?x=1"),
                         "oidc:https://login.example.edu:8443/a?x=1")
        self.assertEqual(self.ns(portikus_dex_upstream="oidc", portikus_dex_upstream_issuer="http://idp:80/"),
                         "oidc:http://idp")
        self.assertEqual(self.ns(portikus_dex_upstream="ldap", portikus_ldap_host="LDAP.example.edu:389",
                                 portikus_ldap_user_base_dn="OU = People , DC=example"),
                         "ldap:ldap.example.edu:389/ou=people,dc=example")


class Subjects(unittest.TestCase):
    def test_the_connector_inside_a_dex_subject(self):
        self.assertEqual(ws.dex_connector_id(dex_subject("abc", "local")), "local")
        long_dn = "uid=" + "x" * 200 + ",ou=People,dc=example,dc=edu"
        self.assertEqual(ws.dex_connector_id(dex_subject(long_dn, "ldap")), "ldap")
        for junk in ("", "not base64!", base64.urlsafe_b64encode(b"\x0a\x05ab").decode().rstrip("="),
                     dex_subject("abc", "local") + "A"):
            self.assertIsNone(ws.dex_connector_id(junk), junk)


class Database(unittest.TestCase):
    """How account_subjects reaches PostgreSQL: as postgres, through psql, read-only."""

    def test_no_database_on_this_server_yet_means_no_accounts(self):
        with mock.patch.object(ws.shutil, "which", return_value=None):
            self.assertEqual(ws.account_subjects(NEW_DIRECTORY), [])
        with mock.patch.object(ws.shutil, "which", return_value="/usr/bin/psql"), \
                mock.patch.object(ws.pwd, "getpwnam", side_effect=KeyError("postgres")):
            self.assertEqual(ws.account_subjects(NEW_DIRECTORY), [])

    def run_psql(self, done):
        calls = []

        def fake_run(argv, **kwargs):
            calls.append((argv, kwargs))
            return done
        with mock.patch.object(ws.shutil, "which", return_value="/usr/bin/psql"), \
                mock.patch.object(ws.pwd, "getpwnam", return_value=object()), \
                mock.patch.object(ws.subprocess, "run", fake_run):
            return ws.account_subjects(NEW_DIRECTORY), calls

    def test_the_subjects_psql_prints(self):
        subjects, calls = self.run_psql(subprocess.CompletedProcess([], 0, "abc\ndef\n", ""))
        self.assertEqual(subjects, ["abc", "def"])
        argv, kwargs = calls[0]
        self.assertEqual(argv[:4], ["runuser", "-u", "postgres", "--"])
        self.assertIn("namespace=" + NEW_DIRECTORY, argv)
        self.assertIn("upstream_issuer <> :'namespace'", kwargs["input"])
        self.assertIn("urn:portikus:dex", kwargs["input"])

    def test_a_failed_query_cannot_count(self):
        subjects, _ = self.run_psql(subprocess.CompletedProcess([], 2, "", "could not connect"))
        self.assertIsNone(subjects)


if __name__ == "__main__":
    unittest.main()
