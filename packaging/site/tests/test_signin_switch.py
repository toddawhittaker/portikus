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
import json
import os
import secrets
import shutil
import sqlite3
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


# Built at run time so the secret scan sees no secret-shaped literal.
SYNTHETIC_SECRET = secrets.token_hex(16)
LDAP = {
    "public_host": "portikus.example.edu", "admin_email": "admin@example.edu", "tls": "internal", "storage": "file", "storage_size": "1",
    "provider": "ldap", "ldap_host": "ad.example.edu:636", "ldap_schema": "ad",
    "ldap_ip_allow": "10.0.0.5", "ldap_bind_dn": "cn=portikus,ou=Services,dc=example,dc=edu",
    "ldap_bind_password": SYNTHETIC_SECRET, "ldap_user_base_dn": "ou=People,dc=example,dc=edu",
    "ldap_user_filter": "(objectClass=person)",
}
OIDC = {
    "public_host": "portikus.example.edu", "admin_email": "admin@example.edu", "tls": "internal", "storage": "file", "storage_size": "1",
    "provider": "oidc", "oidc_issuer": "https://login.example.edu/realms/main", "client_id": "portikus",
    "client_secret": SYNTHETIC_SECRET,
}
NEW_DIRECTORY = "ldap:ad2.example.edu:636/ou=people,dc=example,dc=edu"


class GuardCase(unittest.TestCase):
    """postinst's call to write-settings, with the account query faked."""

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


class Guard(GuardCase):
    def test_a_first_install_has_no_accounts_to_carry_over(self):
        code, _, err = self.write(LDAP)
        self.assertEqual((code, err), (0, ""))
        self.assertIn("portikus_ldap_host: ad.example.edu:636\n", self.config())
        self.assertEqual(self.queries, ["ldap:ad.example.edu:636/ou=people,dc=example,dc=edu"])

    def test_settings_lost_with_the_database_kept_still_check_the_accounts(self):
        # A reinstall that kept or restored the database but not portikus.yaml.
        self.subjects = [dex_subject("uid=ann,ou=People,dc=example,dc=edu", "ldap")]
        code, _, err = self.write(LDAP)
        self.assertEqual(code, 1)
        self.assertIn("1 LDAP account is not yet carried over", err)
        self.assertFalse(Path(self.etc, "portikus.yaml").exists())

    def test_settings_lost_but_the_site_view_kept_compare_with_the_view(self):
        self.subjects = [dex_subject("uid=ann,ou=People,dc=example,dc=edu", "ldap")]
        Path(self.etc, "site-view.json").write_text(json.dumps(
            {"provider": "ldap", "ldapHost": "ad.example.edu", "ldapUserBaseDn": "ou=People,dc=example,dc=edu"}))
        self.assertEqual(self.write(LDAP)[0], 0)
        self.assertEqual(self.queries, [])
        Path(self.etc, "portikus.yaml").unlink()
        self.assertEqual(self.write({**LDAP, "ldap_host": "ad2.example.edu"})[0], 1)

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

    def test_a_host_outside_ascii_is_refused_with_its_xn_form_asked_for(self):
        self.installed(OIDC)
        code, _, err = self.write({**OIDC, "oidc_issuer": "https://straße.example/"})
        self.assertEqual(code, 1)
        self.assertIn("xn--", err)
        self.assertEqual(self.queries, [])
        code, _, err = self.write({**OIDC, "oidc_issuer": "https://xn--strae-oqa.example/"})
        self.assertEqual((code, err), (0, ""))

    def test_a_settings_file_outside_ascii_does_not_block_its_xn_form(self):
        Path(self.etc, "portikus.yaml").write_text(
            "portikus_dex_upstream: ldap\nportikus_ldap_host: dc.straße.example\n"
            "portikus_ldap_user_base_dn: ou=People,dc=example\n")
        code, _, err = self.write({**LDAP, "ldap_host": "dc.xn--strae-oqa.example"})
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(self.queries, ["ldap:dc.xn--strae-oqa.example:636/ou=people,dc=example,dc=edu"])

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


def unbound_subjects(accounts, namespace):
    """Run the guard's own query on `accounts`, (subject, upstream_issuer) pairs, in SQLite: the
    same SQL with psql's :'namespace' as a bound parameter."""
    query = ws.ACCOUNTS_SQL.split("\\if :has_users\n")[1].split("\\endif")[0]
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE users (oidc_issuer TEXT, oidc_subject TEXT, upstream_issuer TEXT)")
    db.executemany("INSERT INTO users VALUES (?, ?, ?)",
                   [(ws.DEX_ACCOUNT_ISSUER, subject, upstream) for subject, upstream in accounts])
    return [row[0] for row in db.execute(query.replace(":'namespace'", ":namespace"),
                                         {"namespace": namespace})]


class WaysOut(GuardCase):
    """A changed directory passes once its accounts are carried over on the Sign-in tab or removed
    on the Users tab; the refusal names both (SPEC.md section 24.13)."""

    OLD = "ldap:ad.example.edu:636/ou=people,dc=example,dc=edu"
    NEW_DN = "ldap:ad.example.edu:636/ou=staff,dc=example,dc=edu"
    ANN = dex_subject("uid=ann,ou=People,dc=example,dc=edu", "ldap")
    BOB = dex_subject("uid=bob,ou=People,dc=example,dc=edu", "ldap")

    def setUp(self):
        super().setUp()
        self.accounts = []

    def fake_subjects(self, namespace):
        self.queries.append(namespace)
        return unbound_subjects(self.accounts, namespace)

    def change_base_dn(self):
        return self.write({**LDAP, "ldap_user_base_dn": "ou=Staff,dc=example,dc=edu"})

    def test_a_base_dn_change_is_refused_naming_both_ways_out(self):
        before = self.installed(LDAP)
        self.accounts = [(self.ANN, self.OLD), (self.BOB, None)]
        code, _, err = self.change_base_dn()
        self.assertEqual(code, 1)
        self.assertEqual(self.queries, [self.NEW_DN])
        self.assertIn("2 LDAP accounts are not yet carried over to the new directory", err)
        self.assertIn('"Carry accounts over"', err)
        self.assertIn('"These are the same people"', err)
        self.assertIn('"Remove user..."', err)
        self.assertEqual(self.config(), before)

    def test_it_passes_after_the_accounts_are_carried_over(self):
        self.installed(LDAP)
        # What the Sign-in tab's carry-over writes for that directory.
        self.accounts = [(self.ANN, self.NEW_DN), (self.BOB, self.NEW_DN)]
        code, _, err = self.change_base_dn()
        self.assertEqual((code, err), (0, ""))
        self.assertIn("portikus_ldap_user_base_dn: ou=Staff,dc=example,dc=edu\n", self.config())

    def test_it_passes_after_the_accounts_are_removed(self):
        self.installed(LDAP)
        self.accounts = [(self.ANN, ws.REMOVED_NAMESPACE), (self.BOB, ws.REMOVED_NAMESPACE)]
        code, _, err = self.change_base_dn()
        self.assertEqual((code, err), (0, ""))

    def test_one_carried_over_and_one_removed_passes(self):
        self.installed(LDAP)
        self.accounts = [(self.ANN, self.NEW_DN), (self.BOB, ws.REMOVED_NAMESPACE)]
        self.assertEqual(self.change_base_dn()[0], 0)

    def test_an_account_left_behind_still_refuses(self):
        self.installed(LDAP)
        self.accounts = [(self.ANN, self.NEW_DN), (self.BOB, self.OLD)]
        code, _, err = self.change_base_dn()
        self.assertEqual(code, 1)
        self.assertIn("1 LDAP account is not yet carried over", err)

    def test_carried_over_to_another_directory_still_refuses(self):
        self.installed(LDAP)
        self.accounts = [(self.ANN, "ldap:ad2.example.edu:636/ou=people,dc=example,dc=edu")]
        self.assertEqual(self.change_base_dn()[0], 1)


class SetupPath(unittest.TestCase):
    """`portikus setup` applying portikus.yaml, checked against the site view setup last wrote."""

    LDAP_YAML = ("portikus_dex_upstream: ldap\nportikus_ldap_host: ad.example.edu\n"
                 "portikus_ldap_user_base_dn: ou=People,dc=example,dc=edu\n")
    VIEW = {"provider": "ldap", "ldapHost": "ad.example.edu", "ldapUserBaseDn": "ou=People,dc=example,dc=edu"}

    def setUp(self):
        self.etc = tempfile.mkdtemp(prefix="signinsetup-")
        self.state = tempfile.mkdtemp(prefix="signinstate-")
        self.addCleanup(shutil.rmtree, self.etc)
        self.addCleanup(shutil.rmtree, self.state)
        self.queries = []
        self.subjects = [dex_subject("uid=ann,ou=People,dc=example,dc=edu", "ldap")]

    def fake_subjects(self, namespace):
        self.queries.append(namespace)
        return self.subjects

    def lay_out(self, yaml_text, view=None):
        Path(self.etc, "portikus.yaml").write_text(yaml_text)
        if view is not None:
            Path(self.etc, "site-view.json").write_text(json.dumps(view))

    def check(self):
        err = io.StringIO()
        with mock.patch.object(ws, "account_subjects", self.fake_subjects), contextlib.redirect_stderr(err):
            code = ws.main(["write-settings", "--etc", self.etc, "--state", self.state, "check-signin"])
        return code, err.getvalue()

    def test_the_settings_in_force_pass(self):
        self.lay_out(self.LDAP_YAML.replace("ad.example.edu", "AD.example.edu:636"), self.VIEW)
        self.assertEqual(self.check(), (0, ""))
        self.assertEqual(self.queries, [])

    def test_a_hand_edited_directory_is_refused_while_accounts_are_not_carried_over(self):
        self.lay_out(self.LDAP_YAML.replace("ad.example.edu", "ad2.example.edu"), self.VIEW)
        code, err = self.check()
        self.assertEqual(code, 1)
        self.assertEqual(self.queries, [NEW_DIRECTORY])
        self.assertIn("Setup did not run", err)
        self.assertIn("1 LDAP account is not yet carried over to the new directory", err)
        self.assertIn("Sign-in tab", err)
        self.assertIn("sudo portikus setup", err)
        self.subjects = []
        self.assertEqual(self.check(), (0, ""))

    def test_a_switch_from_local_accounts_counts_the_new_connector(self):
        self.lay_out(self.LDAP_YAML, {"provider": "dex"})
        self.assertEqual(self.check()[0], 1)
        self.lay_out("portikus_dex_upstream: none\n", self.VIEW)
        self.assertEqual(self.check()[0], 0)

    def test_a_view_from_before_the_base_dn_was_recorded_passes_the_same_host(self):
        self.lay_out(self.LDAP_YAML, {"provider": "ldap", "ldapHost": "ad.example.edu"})
        self.assertEqual(self.check(), (0, ""))
        self.assertEqual(self.queries, [])

    def test_no_site_view_yet_checks_every_account_against_the_settings(self):
        self.lay_out(self.LDAP_YAML)
        self.assertEqual(self.check()[0], 1)
        self.assertEqual(self.queries, ["ldap:ad.example.edu:636/ou=people,dc=example,dc=edu"])
        self.subjects = []
        self.assertEqual(self.check()[0], 0)

    def test_the_admin_page_trial_and_its_rollback_are_not_checked(self):
        trial_yaml = self.LDAP_YAML.replace("ad.example.edu", "ad2.example.edu")
        self.lay_out(trial_yaml, self.VIEW)
        trial = {"id": "0b8d7c1e-3f4a-4b5c-8d9e-0f1a2b3c4d5e", "config": ws.sha256_of(self.etc + "/portikus.yaml")}
        Path(self.state, "trial.json").write_text(json.dumps(trial))
        Path(self.state, "before-portikus.yaml").write_text(self.LDAP_YAML)
        self.assertEqual(self.check(), (0, ""))
        # The rollback puts the snapshot back while the site view names the trial's directory.
        self.lay_out(self.LDAP_YAML, {**self.VIEW, "ldapHost": "ad2.example.edu"})
        self.assertEqual(self.check(), (0, ""))
        self.assertEqual(self.queries, [])
        # Any other settings while a trial is open are checked.
        self.lay_out(self.LDAP_YAML.replace("ad.example.edu", "ad3.example.edu"), self.VIEW)
        self.assertEqual(self.check()[0], 1)


class SharedTable(unittest.TestCase):
    """The table apps/api/src/site/signin.test.ts checks the API against: the strings the API records
    in users.upstream_issuer, and the connector it reads from a Dex subject (SPEC.md section 24.13)."""

    TABLE = json.loads((HERE / "fixtures/upstream-namespaces.json").read_text())

    def test_each_namespace_is_the_apis_or_refused(self):
        for row in self.TABLE["namespaces"]:
            with self.subTest(view=row["view"]):
                settings = ws.view_settings(row["view"])
                if row.get("setupRefuses"):
                    with self.assertRaises(ws.NonAsciiHost):
                        ws.namespace_of(settings)
                else:
                    self.assertEqual(ws.namespace_of(settings), row["namespace"])

    def test_a_removed_account_holds_the_apis_value_and_no_namespace_takes_it(self):
        self.assertEqual(ws.REMOVED_NAMESPACE, self.TABLE["removed"])
        self.assertNotIn(ws.REMOVED_NAMESPACE, [row["namespace"] for row in self.TABLE["namespaces"]])

    def test_each_connector_is_the_apis(self):
        for row in self.TABLE["subjects"]:
            with self.subTest(subject=row["subject"]):
                self.assertEqual(ws.dex_connector_id(row["subject"]), row["connector"])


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
        self.assertIn("upstream_issuer <> 'removed'", kwargs["input"])
        self.assertIn("urn:portikus:dex", kwargs["input"])

    def test_a_failed_query_cannot_count(self):
        subjects, _ = self.run_psql(subprocess.CompletedProcess([], 2, "", "could not connect"))
        self.assertIsNone(subjects)


if __name__ == "__main__":
    unittest.main()
