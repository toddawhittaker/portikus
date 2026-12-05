#!/usr/bin/env python3
"""A mock OpenID Connect provider for the sign-in trial on the rehearsal VM.

It signs in one fixed person, without asking anything, to the one client and
redirect URI it was started with, so the trial's test sign-in, keep and
rollback (SPEC.md section 20.1, ADR 0059) can run end to end with no real
provider.  It serves only plain HTTP on loopback; Caddy puts it under the
site's own name, which the egress proxy already lets Dex reach (ADR 0027).

Endpoints, under the issuer's path: /.well-known/openid-configuration,
/authorize, /token (authorization code with PKCE S256, client secret by HTTP
Basic or form), /keys and /userinfo.  ID tokens are RS256, signed with a key
made at start that never touches the disk.  It logs only the method, path
and status, never a query, code, token or secret.

Python standard library and the openssl command only, so it runs on the VM
as it is.  infra/tests/oidc_mock_test.py runs it.

Usage:
  oidc-mock.py --issuer https://HOST/oidc-mock --listen 127.0.0.1:PORT
               --client-id ID --client-secret-file FILE
               --redirect-uri https://HOST/dex/callback
               --email EMAIL [--name NAME] [--groups a,b] [--groups-claim groups]
"""

import argparse
import base64
import hashlib
import hmac
import http.server
import ipaddress
import json
import re
import secrets
import subprocess
import sys
import threading
import time
import urllib.parse

CODE_LIFETIME = 60
TOKEN_LIFETIME = 300
# The DER prefix of a SHA-256 DigestInfo (RFC 8017, section 9.2).
SHA256_DIGEST_INFO = bytes.fromhex("3031300d060960864801650304020105000420")
MAX_BODY = 16 * 1024


def b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def int_bytes(value, length=None):
    length = length or (value.bit_length() + 7) // 8
    return value.to_bytes(length, "big")


class RsaKey:
    """An RSA key made by openssl and held in memory only."""

    def __init__(self, n, e, d):
        self.n, self.e, self.d = n, e, d
        self.size = (n.bit_length() + 7) // 8
        self.kid = b64url(hashlib.sha256(int_bytes(n)).digest()[:12])

    @classmethod
    def generate(cls, bits=2048):
        key = subprocess.run(
            ["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", f"rsa_keygen_bits:{bits}"],
            check=True, capture_output=True).stdout
        text = subprocess.run(["openssl", "pkey", "-noout", "-text"], input=key,
                              check=True, capture_output=True).stdout.decode("ascii")
        return cls.from_openssl_text(text)

    @classmethod
    def from_openssl_text(cls, text):
        """Reads n, e and d from `openssl pkey -text`, whose hex blocks follow a label line."""
        fields, label = {}, None
        for line in text.splitlines():
            if line.startswith((" ", "\t")):
                if label:
                    fields[label] += line.strip().replace(":", "")
                continue
            label = None
            match = re.match(r"^(\w+):\s*(.*)$", line)
            if not match:
                continue
            name, rest = match.groups()
            if name == "publicExponent":
                fields["e"] = re.match(r"(\d+)", rest).group(1)
            elif name in ("modulus", "privateExponent"):
                label = name
                fields[label] = ""
        return cls(int(fields["modulus"], 16), int(fields["e"]), int(fields["privateExponent"], 16))

    def sign(self, message):
        """RSASSA-PKCS1-v1_5 with SHA-256 (RFC 8017, section 8.2)."""
        digest = SHA256_DIGEST_INFO + hashlib.sha256(message).digest()
        padded = b"\x00\x01" + b"\xff" * (self.size - len(digest) - 3) + b"\x00" + digest
        return int_bytes(pow(int.from_bytes(padded, "big"), self.d, self.n), self.size)

    def jwk(self):
        return {"kty": "RSA", "use": "sig", "alg": "RS256", "kid": self.kid,
                "n": b64url(int_bytes(self.n)), "e": b64url(int_bytes(self.e))}

    def jwt(self, claims):
        header = {"alg": "RS256", "typ": "JWT", "kid": self.kid}
        signing_input = (b64url(json.dumps(header, separators=(",", ":")).encode()) + "."
                         + b64url(json.dumps(claims, separators=(",", ":")).encode()))
        return signing_input + "." + b64url(self.sign(signing_input.encode("ascii")))


class Provider:
    """The provider's state: its settings, key, and the codes and tokens it gave out."""

    def __init__(self, issuer, client_id, client_secret, redirect_uri, identity, key):
        self.issuer = issuer.rstrip("/")
        self.prefix = urllib.parse.urlsplit(self.issuer).path
        self.client_id = client_id
        self.client_secret = client_secret
        self.redirect_uri = redirect_uri
        self.identity = identity
        self.key = key
        self.codes = {}
        self.tokens = {}
        self.lock = threading.Lock()

    def discovery(self):
        return {
            "issuer": self.issuer,
            "authorization_endpoint": self.issuer + "/authorize",
            "token_endpoint": self.issuer + "/token",
            "jwks_uri": self.issuer + "/keys",
            "userinfo_endpoint": self.issuer + "/userinfo",
            "response_types_supported": ["code"],
            "subject_types_supported": ["public"],
            "id_token_signing_alg_values_supported": ["RS256"],
            "scopes_supported": ["openid", "profile", "email", "groups"],
            "token_endpoint_auth_methods_supported": ["client_secret_basic", "client_secret_post"],
            "code_challenge_methods_supported": ["S256"],
            "grant_types_supported": ["authorization_code"],
            "claims_supported": ["sub", "email", "email_verified", "name", "preferred_username",
                                 self.identity["groups_claim"]],
        }

    def claims(self):
        who = self.identity
        return {"sub": who["sub"], "email": who["email"], "email_verified": True, "name": who["name"],
                "preferred_username": who["email"].split("@")[0], who["groups_claim"]: who["groups"]}

    def authorize(self, query):
        """A redirect location, or (status, error) when the request cannot be sent back."""
        if query.get("client_id") != self.client_id:
            return None, (400, "unknown client_id")
        if query.get("redirect_uri") != self.redirect_uri:
            return None, (400, "redirect_uri is not the registered one")
        params = {}
        if "state" in query:
            params["state"] = query["state"]
        challenge = query.get("code_challenge")
        if query.get("response_type") != "code":
            params["error"] = "unsupported_response_type"
        elif "openid" not in query.get("scope", "").split():
            params["error"] = "invalid_scope"
        elif challenge is not None and query.get("code_challenge_method") != "S256":
            params["error"] = "invalid_request"
        else:
            code = secrets.token_urlsafe(32)
            with self.lock:
                self.codes[code] = {"nonce": query.get("nonce"), "challenge": challenge,
                                    "expires": time.time() + CODE_LIFETIME}
            params["code"] = code
        return self.redirect_uri + "?" + urllib.parse.urlencode(params), None

    def client_ok(self, header, form):
        client_id, secret = form.get("client_id"), form.get("client_secret")
        if header and header.startswith("Basic "):
            try:
                pair = base64.b64decode(header[6:], validate=True).decode("utf-8")
            except ValueError:
                return False
            client_id, _, secret = pair.partition(":")
            client_id, secret = urllib.parse.unquote(client_id), urllib.parse.unquote(secret)
        return (client_id == self.client_id and secret is not None
                and hmac.compare_digest(secret.encode(), self.client_secret.encode()))

    def token(self, header, form):
        """(status, body) for the token endpoint (RFC 6749 section 5, RFC 7636 section 4.6)."""
        if not self.client_ok(header, form):
            return 401, {"error": "invalid_client"}
        if form.get("grant_type") != "authorization_code":
            return 400, {"error": "unsupported_grant_type"}
        with self.lock:
            grant = self.codes.pop(form.get("code", ""), None)
        if not grant or grant["expires"] < time.time() or form.get("redirect_uri") != self.redirect_uri:
            return 400, {"error": "invalid_grant"}
        if grant["challenge"] is not None:
            verifier = form.get("code_verifier", "")
            if b64url(hashlib.sha256(verifier.encode("ascii", "replace")).digest()) != grant["challenge"]:
                return 400, {"error": "invalid_grant"}
        now = int(time.time())
        claims = {"iss": self.issuer, "aud": self.client_id, "iat": now, "exp": now + TOKEN_LIFETIME,
                  **self.claims()}
        if grant["nonce"]:
            claims["nonce"] = grant["nonce"]
        access = secrets.token_urlsafe(32)
        with self.lock:
            self.tokens[access] = now + TOKEN_LIFETIME
        return 200, {"access_token": access, "token_type": "Bearer", "expires_in": TOKEN_LIFETIME,
                     "id_token": self.key.jwt(claims)}

    def userinfo(self, header):
        token = header[7:] if header and header.startswith("Bearer ") else ""
        with self.lock:
            expires = self.tokens.get(token)
        if not expires or expires < time.time():
            return 401, {"error": "invalid_token"}
        return 200, self.claims()


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "oidc-mock"
    sys_version = ""
    provider = None

    def log_message(self, fmt, *args):
        pass

    def log_request(self, code="-", size="-"):
        path = urllib.parse.urlsplit(self.path).path
        sys.stderr.write(f"{self.command} {path} {code}\n")

    def send_json(self, status, body, extra=None):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        for name, value in (extra or {}).items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def route(self):
        """The path below the issuer's, or None for one outside it."""
        path = urllib.parse.urlsplit(self.path).path
        prefix = self.provider.prefix
        return path[len(prefix):] if path.startswith(prefix + "/") else None

    def do_GET(self):
        p, route = self.provider, self.route()
        query = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(self.path).query))
        if route == "/.well-known/openid-configuration":
            self.send_json(200, p.discovery())
        elif route == "/keys":
            self.send_json(200, {"keys": [p.key.jwk()]})
        elif route == "/authorize":
            location, error = p.authorize(query)
            if error:
                self.send_json(error[0], {"error": "invalid_request", "error_description": error[1]})
            else:
                self.send_response(302)
                self.send_header("Location", location)
                self.send_header("Content-Length", "0")
                self.end_headers()
        elif route == "/userinfo":
            status, body = p.userinfo(self.headers.get("Authorization"))
            self.send_json(status, body, {"WWW-Authenticate": "Bearer"} if status == 401 else None)
        else:
            self.send_json(404, {"error": "not_found"})

    def do_POST(self):
        route = self.route()
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY:
            self.send_json(413, {"error": "invalid_request"})
            return
        body = self.rfile.read(length).decode("utf-8", "replace")
        if route == "/token":
            form = dict(urllib.parse.parse_qsl(body))
            status, answer = self.provider.token(self.headers.get("Authorization"), form)
            self.send_json(status, answer)
        elif route == "/userinfo":
            status, answer = self.provider.userinfo(self.headers.get("Authorization"))
            self.send_json(status, answer)
        else:
            self.send_json(404, {"error": "not_found"})


def loopback_listen(value):
    host, sep, port = value.rpartition(":")
    if not sep or not port.isdigit() or not ipaddress.IPv4Address(host).is_loopback:
        raise argparse.ArgumentTypeError("must be an IPv4 loopback address and port, such as 127.0.0.1:5590")
    return host, int(port)


def https_url(value):
    parts = urllib.parse.urlsplit(value)
    if parts.scheme != "https" or not parts.hostname or parts.query or parts.fragment:
        raise argparse.ArgumentTypeError("must be an https URL")
    return value


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--issuer", required=True, type=https_url)
    parser.add_argument("--listen", required=True, type=loopback_listen)
    parser.add_argument("--client-id", required=True)
    parser.add_argument("--client-secret-file", required=True)
    parser.add_argument("--redirect-uri", required=True, type=https_url)
    parser.add_argument("--email", required=True)
    parser.add_argument("--name", default="Sign-in Trial Administrator")
    parser.add_argument("--groups", default="", help="comma-separated group names")
    parser.add_argument("--groups-claim", default="groups")
    args = parser.parse_args(argv)
    if not urllib.parse.urlsplit(args.issuer).path.strip("/"):
        parser.error("--issuer needs a path, such as https://HOST/oidc-mock")
    with open(args.client_secret_file, encoding="utf-8") as f:
        secret = f.read().strip()
    if len(secret) < 16:
        parser.error("the client secret must be at least 16 characters")
    identity = {"sub": "oidc-mock-" + hashlib.sha256(args.email.encode()).hexdigest()[:16],
                "email": args.email, "name": args.name, "groups_claim": args.groups_claim,
                "groups": [g.strip() for g in args.groups.split(",") if g.strip()]}
    Handler.provider = Provider(args.issuer, args.client_id, secret, args.redirect_uri, identity,
                                RsaKey.generate())
    server = http.server.ThreadingHTTPServer(args.listen, Handler)
    # The test reads this line to learn the port when it asked for port 0.
    print(f"listening on {server.server_address[0]}:{server.server_address[1]}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
