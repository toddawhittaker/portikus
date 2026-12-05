"""infra/host/oidc-mock.py run as the rehearsal VM runs it, driven the way Dex's
OIDC connector drives a provider: discovery, an authorization code with PKCE,
the token exchange, the ID token's RS256 signature checked against the JWKS,
and userinfo (OpenID Connect Core 1.0, RFC 6749, RFC 7636)."""
import base64
import hashlib
import json
import os
import secrets
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request

MOCK = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "host", "oidc-mock.py")
ISSUER = "https://rehearsal.example/oidc-mock"
REDIRECT = "https://rehearsal.example/dex/callback"
CLIENT = "portikus-rehearsal"
# Made per run, so no credential-like literal sits in the source.
SECRET = secrets.token_hex(16)
SHA256_DIGEST_INFO = bytes.fromhex("3031300d060960864801650304020105000420")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def unb64(text):
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def verify_rs256(token, jwk):
    """Checks the signature with the JWK's public key alone, as a relying party does."""
    head, body, sig = token.split(".")
    n, e = int.from_bytes(unb64(jwk["n"]), "big"), int.from_bytes(unb64(jwk["e"]), "big")
    size = (n.bit_length() + 7) // 8
    em = pow(int.from_bytes(unb64(sig), "big"), e, n).to_bytes(size, "big")
    digest = SHA256_DIGEST_INFO + hashlib.sha256(f"{head}.{body}".encode()).digest()
    expected = b"\x00\x01" + b"\xff" * (size - len(digest) - 3) + b"\x00" + digest
    return em == expected


class MockServer(unittest.TestCase):
    """Starts one mock for the class; the tests are in the subclasses."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        secret_file = os.path.join(cls.tmp.name, "secret")
        with open(secret_file, "w") as f:
            f.write(SECRET + "\n")
        cls.proc = subprocess.Popen(
            [sys.executable, "-I", MOCK, "--issuer", ISSUER, "--listen", "127.0.0.1:0", "--client-id", CLIENT,
             "--client-secret-file", secret_file, "--redirect-uri", REDIRECT, "--email", "trial-admin@rehearsal.example",
             "--groups", "portikus-admins,other"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        line = cls.proc.stdout.readline()
        if not line.startswith("listening on "):
            cls.proc.kill()
            raise RuntimeError("the mock did not start: " + line + cls.proc.stderr.read())
        cls.base = "http://" + line.split()[-1] + "/oidc-mock"

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        cls.proc.communicate(timeout=10)
        cls.tmp.cleanup()

    def request(self, path, data=None, headers=None):
        req = urllib.request.Request(self.base + path, data=data, headers=headers or {})
        try:
            with OPENER.open(req, timeout=10) as r:
                return r.status, dict(r.headers), r.read()
        except urllib.error.HTTPError as err:
            return err.code, dict(err.headers), err.read()

    def authorize(self, **overrides):
        verifier = secrets.token_urlsafe(48)
        query = {"response_type": "code", "client_id": CLIENT, "redirect_uri": REDIRECT, "scope": "openid email groups",
                 "state": "st-1", "nonce": "n-1", "code_challenge": b64(hashlib.sha256(verifier.encode()).digest()),
                 "code_challenge_method": "S256", **overrides}
        query = {k: v for k, v in query.items() if v is not None}
        status, headers, body = self.request("/authorize?" + urllib.parse.urlencode(query))
        return status, headers, body, verifier

    def code_from(self, location):
        self.assertTrue(location.startswith(REDIRECT + "?"), location)
        return dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(location).query))

    def exchange(self, code, verifier, basic=True, client_key=SECRET):
        form = {"grant_type": "authorization_code", "code": code, "redirect_uri": REDIRECT, "code_verifier": verifier}
        headers = {"Content-Type": "application/x-www-form-urlencoded"}
        if basic:
            headers["Authorization"] = "Basic " + base64.b64encode(f"{CLIENT}:{client_key}".encode()).decode()
        else:
            form.update(client_id=CLIENT, client_secret=client_key)
        status, _, body = self.request("/token", urllib.parse.urlencode(form).encode(), headers)
        return status, json.loads(body)


class OidcMockTest(MockServer):
    def test_discovery_names_endpoints_under_the_issuer(self):
        status, _, body = self.request("/.well-known/openid-configuration")
        self.assertEqual(status, 200)
        doc = json.loads(body)
        self.assertEqual(doc["issuer"], ISSUER)
        for key in ("authorization_endpoint", "token_endpoint", "jwks_uri", "userinfo_endpoint"):
            self.assertTrue(doc[key].startswith(ISSUER + "/"), key)
        self.assertEqual(doc["id_token_signing_alg_values_supported"], ["RS256"])

    def test_code_flow_gives_a_signed_id_token_dex_accepts(self):
        status, headers, _, verifier = self.authorize()
        self.assertEqual(status, 302)
        params = self.code_from(headers["Location"])
        self.assertEqual(params["state"], "st-1")
        status, tokens = self.exchange(params["code"], verifier)
        self.assertEqual(status, 200, tokens)
        _, _, keys = self.request("/keys")
        jwk = json.loads(keys)["keys"][0]
        head = json.loads(unb64(tokens["id_token"].split(".")[0]))
        self.assertEqual((head["alg"], head["kid"]), ("RS256", jwk["kid"]))
        self.assertTrue(verify_rs256(tokens["id_token"], jwk))
        claims = json.loads(unb64(tokens["id_token"].split(".")[1]))
        self.assertEqual(claims["iss"], ISSUER)
        self.assertEqual(claims["aud"], CLIENT)
        self.assertEqual(claims["nonce"], "n-1")
        self.assertEqual(claims["email"], "trial-admin@rehearsal.example")
        self.assertIs(claims["email_verified"], True)
        self.assertEqual(claims["groups"], ["portikus-admins", "other"])
        self.assertGreater(claims["exp"], time.time())

        status, _, body = self.request("/userinfo", headers={"Authorization": "Bearer " + tokens["access_token"]})
        self.assertEqual(status, 200)
        info = json.loads(body)
        self.assertEqual((info["sub"], info["groups"]), (claims["sub"], claims["groups"]))

    def test_a_tampered_token_fails_the_signature_check(self):
        _, headers, _, verifier = self.authorize()
        _, tokens = self.exchange(self.code_from(headers["Location"])["code"], verifier, basic=False)
        _, _, keys = self.request("/keys")
        head, body, sig = tokens["id_token"].split(".")
        claims = json.loads(unb64(body))
        claims["groups"] = ["portikus-admins", "extra"]
        forged = ".".join([head, b64(json.dumps(claims).encode()), sig])
        self.assertFalse(verify_rs256(forged, json.loads(keys)["keys"][0]))

    def test_a_code_works_once_and_only_with_its_verifier_and_the_secret(self):
        _, headers, _, verifier = self.authorize()
        code = self.code_from(headers["Location"])["code"]
        self.assertEqual(self.exchange(code, verifier, client_key=secrets.token_hex(16))[0], 401)
        self.assertEqual(self.exchange(code, "not-the-verifier")[1], {"error": "invalid_grant"})
        # The wrong verifier spent the code.
        self.assertEqual(self.exchange(code, verifier)[1], {"error": "invalid_grant"})

        _, headers, _, verifier = self.authorize()
        code = self.code_from(headers["Location"])["code"]
        self.assertEqual(self.exchange(code, verifier)[0], 200)
        self.assertEqual(self.exchange(code, verifier)[1], {"error": "invalid_grant"})

    def test_an_unregistered_client_or_redirect_is_never_redirected(self):
        for overrides in ({"client_id": "someone-else"}, {"redirect_uri": "https://evil.example/cb"}):
            status, headers, _, _ = self.authorize(**overrides)
            self.assertEqual(status, 400, overrides)
            self.assertNotIn("Location", headers)

    def test_a_bad_request_goes_back_as_an_error_with_no_code(self):
        for overrides in ({"response_type": "token"}, {"scope": "email"}, {"code_challenge_method": "plain"}):
            status, headers, _, _ = self.authorize(**overrides)
            self.assertEqual(status, 302, overrides)
            params = self.code_from(headers["Location"])
            self.assertIn("error", params)
            self.assertNotIn("code", params)

    def test_userinfo_needs_a_token_it_gave_out(self):
        self.assertEqual(self.request("/userinfo")[0], 401)
        self.assertEqual(self.request("/userinfo", headers={"Authorization": "Bearer made-up"})[0], 401)

    def test_paths_outside_the_issuer_are_not_found(self):
        root = self.base[: -len("/oidc-mock")]
        for path in ("/keys", "/oidc-mockx/keys", "/.well-known/openid-configuration"):
            with self.assertRaises(urllib.error.HTTPError) as err:
                OPENER.open(root + path, timeout=10)
            self.assertEqual(err.exception.code, 404, path)


class OidcMockLogTest(MockServer):
    def test_the_log_holds_no_query_code_or_token(self):
        _, headers, _, verifier = self.authorize(state="secret-state-value")
        code = self.code_from(headers["Location"])["code"]
        _, tokens = self.exchange(code, verifier)
        self.proc.terminate()
        log = self.proc.communicate(timeout=10)[1]
        self.assertIn("GET /oidc-mock/authorize 302", log)
        self.assertIn("POST /oidc-mock/token 200", log)
        for value in ("secret-state-value", code, tokens["access_token"], SECRET):
            self.assertNotIn(value, log)


class OidcMockArgsTest(unittest.TestCase):
    def run_mock(self, *extra):
        with tempfile.NamedTemporaryFile("w") as f:
            f.write(SECRET)
            f.flush()
            return subprocess.run(
                [sys.executable, "-I", MOCK, "--issuer", ISSUER, "--client-id", CLIENT, "--client-secret-file", f.name,
                 "--redirect-uri", REDIRECT, "--email", "a@b.example", *extra],
                capture_output=True, text=True, timeout=10)

    def test_it_listens_on_loopback_only(self):
        for listen in ("0.0.0.0:5590", "10.0.0.5:5590", "localhost:5590"):
            result = self.run_mock("--listen", listen)
            self.assertEqual(result.returncode, 2, listen)
            self.assertIn("--listen", result.stderr)


class OpensslTextTest(unittest.TestCase):
    def test_the_key_read_from_openssl_signs_what_openssl_verifies(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("oidc_mock", MOCK)
        mock = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mock)
        with tempfile.TemporaryDirectory() as tmp:
            pem = os.path.join(tmp, "key.pem")
            subprocess.run(["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", pem],
                           check=True, capture_output=True)
            text = subprocess.run(["openssl", "pkey", "-in", pem, "-noout", "-text"], check=True,
                                  capture_output=True, text=True).stdout
            key = mock.RsaKey.from_openssl_text(text)
            self.assertEqual(key.e, 65537)
            msg = os.path.join(tmp, "msg")
            sig = os.path.join(tmp, "sig")
            with open(msg, "wb") as f:
                f.write(b"header.payload")
            with open(sig, "wb") as f:
                f.write(key.sign(b"header.payload"))
            pub = os.path.join(tmp, "pub.pem")
            subprocess.run(["openssl", "pkey", "-in", pem, "-pubout", "-out", pub], check=True, capture_output=True)
            result = subprocess.run(["openssl", "dgst", "-sha256", "-verify", pub, "-signature", sig, msg],
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
