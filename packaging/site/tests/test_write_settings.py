"""Unit tests for packaging/site/write-settings (SPEC.md section 21.12, ADR 0059).

postinst and the root site job both turn install answers into portikus.yaml
and secrets.yaml with it. The golden file holds what postinst's own writer made
before it moved here, except that a blank group name is no longer written.
Run: python3 -B -m unittest discover -s packaging/site/tests
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
WRITER = REPO / "packaging/site/write-settings"
KEYS = REPO / "packaging/debian/settings-keys"
GOLDEN = json.loads((HERE / "fixtures/write-settings-golden.json").read_text())["scenarios"]


def keys(kind):
    return [parts[1] for parts in (line.split() for line in KEYS.read_text().splitlines())
            if len(parts) == 3 and not parts[0].startswith("#") and parts[2] == kind]


def questions():
    return [parts[0] for parts in (line.split() for line in KEYS.read_text().splitlines())
            if len(parts) == 3 and not parts[0].startswith("#")]


class WriteSettings(unittest.TestCase):
    def setUp(self):
        self.etc = tempfile.mkdtemp(prefix="writesettings-")
        self.addCleanup(shutil.rmtree, self.etc)

    def lay_out(self, files):
        for name, text in files.items():
            path = Path(self.etc, name)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)

    def write(self, answers, *flags):
        """postinst's call: every answer in the environment, as debconf gave it."""
        return self.run_writer(answers, *flags).stdout

    def run_writer(self, answers, *flags):
        env = {"PATH": os.environ["PATH"], "PK_OWNED": "\n".join(keys("setting")),
               "PK_SECRET_KEYS": "\n".join(keys("secret"))}
        for question in questions():
            env["PK_" + question] = answers.get(question, "")
        return subprocess.run([sys.executable, str(WRITER), "--etc", self.etc, *flags], env=env,
                              capture_output=True, text=True, check=True)

    def read(self):
        done = subprocess.run([sys.executable, str(WRITER), "--etc", self.etc, "--keys", str(KEYS), "read"],
                              capture_output=True, text=True, check=True)
        return json.loads(done.stdout)

    def files(self):
        out = {}
        for name in ("portikus.yaml", "secrets.yaml"):
            path = Path(self.etc, name)
            out[name] = {"text": path.read_text(), "mode": "%o" % (path.stat().st_mode & 0o777)}
        return out

    def test_the_same_bytes_as_postinst_wrote(self):
        for scenario in GOLDEN:
            with self.subTest(scenario["name"]):
                shutil.rmtree(self.etc)
                os.makedirs(self.etc)
                self.lay_out(scenario["before"])
                self.assertEqual(self.write(scenario["answers"]), scenario["stdout"])
                self.assertEqual(self.files(), scenario["after"])

    def test_read_back_and_written_again_changes_nothing(self):
        """The site job reads the answers back from portikus.yaml; written again unchanged, no byte moves."""
        for scenario in GOLDEN:
            if scenario["stdout"]:
                continue
            with self.subTest(scenario["name"]):
                shutil.rmtree(self.etc)
                os.makedirs(self.etc)
                self.lay_out(scenario["before"])
                self.write(scenario["answers"])
                before = self.files()
                self.assertEqual(self.write(self.read()["answers"]), "")
                self.assertEqual(self.files(), before)

    def test_read_names_set_secrets_but_never_their_values(self):
        self.lay_out({"portikus.yaml": "portikus_dex_upstream: oidc\nportikus_public_port: 8443\n"
                                       "portikus_preview_suffix: apps.example.edu\n",
                      "secrets.yaml": "portikus_dex_upstream_client_secret: fake-secret-value\n"
                                      "portikus_ldap_bind_password: ''\n"})
        out = self.read()
        self.assertEqual(out["answers"], {"provider": "oidc", "preview_suffix": "apps.example.edu"})
        self.assertEqual(out["publicPort"], 8443)
        self.assertEqual(out["previewSuffix"], "apps.example.edu")
        self.assertEqual(out["secretsSet"], ["portikus_dex_upstream_client_secret"])
        self.assertNotIn("fake-secret-value", json.dumps(out))

    BASE = {"public_host": "portikus.example.edu", "admin_email": "admin@example.edu", "storage": "file",
            "storage_size": "50"}

    def config(self):
        return Path(self.etc, "portikus.yaml").read_text()

    def test_the_default_preview_suffix_is_not_written_so_it_follows_the_host(self):
        self.write({**self.BASE, "preview_suffix": "preview.portikus.example.edu"})
        self.assertNotIn("portikus_preview_suffix", self.config())
        self.assertNotIn("preview_suffix", self.read()["answers"])

    def test_a_preview_domain_of_its_own_is_written_and_kept(self):
        """The lab layout: previews under a registrable domain of their own (BROWSER-HANDLING 7.2)."""
        answers = {**self.BASE, "public_host": "portikus.kitestringlabs.org", "preview_suffix": "KitestringLabs.dev"}
        self.write(answers)
        self.assertIn("portikus_preview_suffix: kitestringlabs.dev\n", self.config())
        self.assertEqual(self.read()["answers"]["preview_suffix"], "kitestringlabs.dev")
        # Written again from what it reads back, as the site job does, it stays.
        self.write({**self.read()["answers"], "public_host": "lab.kitestringlabs.org"})
        self.assertIn("portikus_preview_suffix: kitestringlabs.dev\n", self.config())

    def test_a_hand_written_default_suffix_stays(self):
        self.lay_out({"portikus.yaml": "portikus_preview_suffix: preview.portikus.example.edu\n"})
        self.write({**self.BASE, "preview_suffix": "preview.portikus.example.edu"})
        self.assertIn("portikus_preview_suffix: preview.portikus.example.edu\n", self.config())

    def test_trusted_proxies_are_a_list_and_blank_is_off(self):
        self.write({**self.BASE, "trusted_proxies": "10.20.20.10/32, 2001:db8::/64"})
        self.assertIn("portikus_trusted_proxies:\n- 10.20.20.10/32\n- 2001:db8::/64\n", self.config())
        self.assertEqual(self.read()["answers"]["trusted_proxies"], "10.20.20.10/32 2001:db8::/64")
        self.write({**self.BASE, "trusted_proxies": ""})
        self.assertNotIn("trusted_proxies", self.config())

    def test_shaping_rates_are_whole_mbit_and_blank_is_off(self):
        tunnel = {**self.BASE, "trusted_proxies": "10.20.20.10/32", "tunnel": "true"}
        done = self.run_writer({**tunnel, "workspace_upload_budget": "40", "tunnel_upload_rate": "10000"})
        self.assertEqual(done.stdout, "")
        self.assertEqual(done.stderr, "")
        self.assertIn("portikus_shaping_workspace_upload_mbit: 40\n", self.config())
        self.assertIn("portikus_shaping_tunnel_mbit: 10000\n", self.config())
        self.assertEqual(self.read()["answers"]["workspace_upload_budget"], "40")
        self.assertEqual(self.read()["answers"]["tunnel_upload_rate"], "10000")
        self.write(tunnel)
        self.assertNotIn("shaping", self.config())

    def test_a_shaping_rate_out_of_range_is_off_and_said(self):
        for bad in ("0", "10001", "50.5", "fifty", "-5", "050", "100000"):
            with self.subTest(value=bad):
                done = self.run_writer({**self.BASE, "workspace_upload_budget": bad})
                self.assertNotIn("shaping", self.config())
                self.assertIn("workspace_upload_budget is not a whole number", done.stderr)

    def test_a_shaping_rate_below_five_is_kept_with_a_warning(self):
        done = self.run_writer({**self.BASE, "workspace_upload_budget": "4"})
        self.assertIn("portikus_shaping_workspace_upload_mbit: 4\n", self.config())
        self.assertIn("Warning: workspace_upload_budget is 4 Mbit/s", done.stderr)
        done = self.run_writer({**self.BASE, "workspace_upload_budget": "5"})
        self.assertEqual(done.stderr, "")

    def test_the_tunnel_rate_is_written_only_behind_a_tunnel(self):
        self.write({**self.BASE, "tunnel_upload_rate": "20"})
        self.assertNotIn("shaping", self.config())
        self.write({**self.BASE, "trusted_proxies": "10.20.20.10/32", "tunnel": "true", "tunnel_upload_rate": "20"})
        self.assertIn("portikus_shaping_tunnel_mbit: 20\n", self.config())

    def test_the_backup_sets_kept_are_written_and_read_back(self):
        done = self.run_writer({**self.BASE, "backup_keep": "30"})
        self.assertEqual(done.stderr, "")
        self.assertIn("portikus_backup_keep: 30\n", self.config())
        self.assertEqual(self.read()["answers"]["backup_keep"], "30")
        # Blank leaves the play's default of 14.
        self.write(self.BASE)
        self.assertNotIn("backup_keep", self.config())

    def test_backup_sets_kept_out_of_range_are_left_out_and_said(self):
        for bad in ("0", "1000", "014", "fourteen", "-3", "1.5"):
            with self.subTest(value=bad):
                done = self.run_writer({**self.BASE, "backup_keep": bad})
                self.assertNotIn("backup_keep", self.config())
                self.assertIn("backup_keep is not a whole number from 1 to 999", done.stderr)

    def test_the_preview_token_is_optional_and_kept_like_the_first(self):
        answers = {**self.BASE, "tls": "letsencrypt", "acme_email": "admin@example.edu",
                   "cloudflare_api_token": "fake-cloudflare-token-one"}
        self.assertEqual(self.write(answers), "")
        self.assertNotIn("preview_api_token", Path(self.etc, "secrets.yaml").read_text())
        self.write({**answers, "cloudflare_preview_api_token": "fake-cloudflare-token-two"})
        secrets = Path(self.etc, "secrets.yaml").read_text()
        self.assertIn("portikus_cloudflare_preview_api_token: fake-cloudflare-token-two\n", secrets)
        # Blank keeps the stored token, as for every secret.
        self.write({**answers, "cloudflare_api_token": ""})
        self.assertIn("fake-cloudflare-token-two", Path(self.etc, "secrets.yaml").read_text())
        self.assertNotIn("fake-cloudflare-token", self.config())
        # Another kind of certificate drops it.
        self.write({**answers, "tls": "internal"})
        self.assertNotIn("preview_api_token", Path(self.etc, "secrets.yaml").read_text())

    def test_google_groups_are_written_in_lowercase_only_with_an_administrator(self):
        """Dex matches the lowercase group emails Google returns (SPEC.md 5.1)."""
        answers = {"public_host": "portikus.example.edu", "admin_email": "admin@example.edu", "storage": "file",
                   "storage_size": "50", "provider": "google", "google_domains": "example.edu",
                   "client_id": "123.apps.googleusercontent.com", "client_secret": "fake-google-secret-0123",
                   "student_group": "Students@Example.edu", "instructor_group": "staff@example.edu",
                   "admin_group": "it@example.edu"}
        self.write(answers)
        config = Path(self.etc, "portikus.yaml").read_text()
        self.assertNotIn("_group", config)
        self.assertNotIn("google_admin_email", config)
        self.write({**answers, "google_admin_email": "groups-reader@example.edu"})
        config = Path(self.etc, "portikus.yaml").read_text()
        self.assertIn("portikus_google_admin_email: groups-reader@example.edu\n", config)
        self.assertIn("portikus_oidc_student_group: students@example.edu\n", config)

    def test_entra_groups_are_written_only_when_roles_come_from_groups(self):
        answers = {"public_host": "portikus.example.edu", "admin_email": "admin@example.edu", "storage": "file",
                   "storage_size": "50", "provider": "entra", "entra_tenant_id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
                   "client_id": "portikus", "client_secret": "fake-entra-secret-0123",
                   "student_group": "0a1b2c3d-1111-4a5b-8c9d-000000000001", "instructor_group": "x", "admin_group": "y",
                   "entra_role_source": "appRoles"}
        self.write(answers)
        config = Path(self.etc, "portikus.yaml").read_text()
        self.assertNotIn("_group", config)
        self.assertNotIn("entra_role_source", config)
        self.write({**answers, "entra_role_source": "groups"})
        config = Path(self.etc, "portikus.yaml").read_text()
        self.assertIn("portikus_entra_role_source: groups\n", config)
        self.assertIn("portikus_oidc_student_group: 0a1b2c3d-1111-4a5b-8c9d-000000000001\n", config)
        self.assertEqual(self.read()["answers"]["entra_role_source"], "groups")

    def test_the_public_port(self):
        answers = GOLDEN[0]["answers"]
        self.write(answers, "--public-port", "8443")
        self.assertIn("portikus_public_port: 8443\n", Path(self.etc, "portikus.yaml").read_text())
        self.write(answers)
        self.assertIn("portikus_public_port: 8443\n", Path(self.etc, "portikus.yaml").read_text())
        self.write(answers, "--public-port", "443")
        self.assertNotIn("portikus_public_port", Path(self.etc, "portikus.yaml").read_text())

    def test_a_file_that_is_yaml_but_not_a_mapping_is_refused_and_kept(self):
        """Hand-edited settings that parse as a list or a word are not overwritten (SPEC.md section 21.12)."""
        for name in ("portikus.yaml", "secrets.yaml"):
            for text in ("- a\n- b\n", "just words\n"):
                with self.subTest(name=name, text=text):
                    shutil.rmtree(self.etc)
                    os.makedirs(self.etc)
                    self.lay_out({name: text})
                    with self.assertRaises(subprocess.CalledProcessError) as caught:
                        self.write(self.BASE)
                    self.assertIn(name, caught.exception.stderr)
                    self.assertNotIn("Traceback", caught.exception.stderr)
                    self.assertEqual(Path(self.etc, name).read_text(), text)

    def check_secrets(self):
        return subprocess.run([sys.executable, str(WRITER), "--etc", self.etc, "--keys", str(KEYS), "check-secrets"],
                              capture_output=True, text=True)

    def test_an_install_answer_in_secrets_yaml_is_refused(self):
        """Setup reads secrets.yaml after portikus.yaml, so an answer there would replace the one debconf shows."""
        self.write(self.BASE)
        self.assertEqual(self.check_secrets().returncode, 0)
        self.lay_out({"secrets.yaml": "portikus_alert_webhook_url: https://hooks.example.edu/x\n"})
        self.assertEqual(self.check_secrets().returncode, 0)
        self.lay_out({"secrets.yaml": "portikus_alert_webhook_url: https://hooks.example.edu/x\n"
                                      "portikus_public_host: other.example.edu\n"})
        done = self.check_secrets()
        self.assertEqual(done.returncode, 1)
        self.assertIn("portikus_public_host", done.stderr)
        self.assertNotIn("other.example.edu", done.stderr)

    def test_an_empty_file_counts_as_no_settings(self):
        self.lay_out({"portikus.yaml": "", "secrets.yaml": "# nothing yet\n"})
        self.write(self.BASE)
        self.assertIn("portikus_public_host: portikus.example.edu\n", self.config())


if __name__ == "__main__":
    unittest.main()
