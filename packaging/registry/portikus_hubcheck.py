"""Whether a Docker Hub credential can read a private repository (SPEC.md section 16.6).

The shared cache serves public images only, so a credential is used as the
cache would use it: it lists the repositories it can see in the account's own
namespace and in every organization the account belongs to, and any private
one refuses it.  Docker Hub refusing the token (401 or 403) refuses it too.
Every other answer must have the documented shape; when one does not, or
Docker Hub cannot be reached in time, the check could not be made.  A
credential being entered is refused then (it fails closed); a stored one is
kept and checked again on the next run (SPEC.md section 24.5).

Endpoints, on https://hub.docker.com:
  POST /v2/auth/token                         Docker Hub API reference, AuthCreateAccessToken
  GET  /v2/namespaces/{namespace}/repositories Docker Hub API reference, listNamespaceRepositories
  GET  /v2/user/orgs/                         the reference documents no list of a user's
                                              organizations; Docker's own hub-tool uses this one

The token and the bearer it buys are never logged nor put in a reason.
Standard library only.
"""

import json
import re
import time
import urllib.error
import urllib.request

HUB_API = "https://hub.docker.com"
REQUEST_TIMEOUT = 10
CHECK_SECONDS = 60
PAGE_SIZE = 100
PAGES_MAX = 20
ORGANIZATIONS_MAX = 50
BODY_MAX = 4 << 20
REASON_MAX = 300
NAMESPACE_RE = re.compile(r"[a-z0-9]+(?:[_-][a-z0-9]+)*")
NAMESPACE_MAX = 255


ACCEPTED, REFUSED, UNCHECKED = "accepted", "refused", "unchecked"


class Refused(Exception):
    """Docker Hub refused the token, or it can read a private repository."""


class Unchecked(Exception):
    """No answer settled the check: Docker Hub was unreachable, slow or answered unexpectedly."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the bearer to wherever it points, so none is followed."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


class _Hub:
    def __init__(self, base, deadline):
        self.base = base
        self.deadline = deadline
        self.bearer = None

    def call(self, method, path, body, step):
        """The status and the JSON document of one request; Unchecked when there is no usable answer."""
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise Unchecked(f"Docker Hub took too long while {step}, so the account could not be checked.")
        headers = {"Accept": "application/json"}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        if self.bearer:
            headers["Authorization"] = f"Bearer {self.bearer}"
        request = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with _OPENER.open(request, timeout=min(REQUEST_TIMEOUT, remaining)) as response:
                status, raw = response.status, response.read(BODY_MAX + 1)
        except urllib.error.HTTPError as err:
            err.close()
            return err.code, None
        except (urllib.error.URLError, OSError, ValueError):
            raise Unchecked(f"Docker Hub could not be reached while {step}, so the account could not be checked.")
        if len(raw) > BODY_MAX:
            raise Unchecked(self.unexpected(step))
        try:
            return status, json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise Unchecked(self.unexpected(step))

    @staticmethod
    def unexpected(step):
        return f"Docker Hub answered unexpectedly while {step}, so the account could not be checked."

    def pages(self, path, step):
        """Every entry of a paged list, its pages counted here rather than followed from `next`."""
        for page in range(1, PAGES_MAX + 1):
            status, doc = self.call("GET", f"{path}?page_size={PAGE_SIZE}&page={page}", None, step)
            if status in (401, 403):
                raise Refused(f"Docker Hub refused the account while {step}.")
            if status != 200 or not isinstance(doc, dict) or not isinstance(doc.get("results"), list):
                raise Unchecked(self.unexpected(step))
            yield from doc["results"]
            if doc.get("next") is None:
                return
        raise Unchecked(f"The account has too much to check while {step}.")


def _namespace(name):
    return isinstance(name, str) and len(name) <= NAMESPACE_MAX and NAMESPACE_RE.fullmatch(name) is not None


def check(username, token, base=HUB_API):
    """(ACCEPTED, None), (REFUSED, why) or (UNCHECKED, why the check could not be made)."""
    try:
        _check(username, token, base)
    except Refused as err:
        return REFUSED, str(err)[:REASON_MAX]
    except Unchecked as err:
        return UNCHECKED, str(err)[:REASON_MAX]
    return ACCEPTED, None


def private_reason(username, token, base=HUB_API):
    """None when the credential can read no private repository; otherwise why it is refused.

    A check that could not be made refuses too: this is the check at credential entry.
    """
    return check(username, token, base)[1]


def _check(username, token, base):
    hub = _Hub(base, time.monotonic() + CHECK_SECONDS)
    step = "signing in"
    status, doc = hub.call("POST", "/v2/auth/token", {"identifier": username, "secret": token}, step)
    if status in (401, 403):
        raise Refused("Docker Hub did not accept that username and access token.")
    if status != 200 or not isinstance(doc, dict) or not isinstance(doc.get("access_token"), str) \
            or not doc["access_token"]:
        raise Unchecked(hub.unexpected(step))
    hub.bearer = doc["access_token"]

    namespaces = [username]
    step = "listing the account's organizations"
    for org in hub.pages("/v2/user/orgs/", step):
        name = org.get("orgname") if isinstance(org, dict) else None
        if not _namespace(name):
            raise Unchecked(hub.unexpected(step))
        if name not in namespaces:
            namespaces.append(name)
        if len(namespaces) > ORGANIZATIONS_MAX + 1:
            raise Unchecked(f"The account belongs to more than {ORGANIZATIONS_MAX} organizations to check.")

    for namespace in namespaces:
        step = f"listing the repositories of {namespace}"
        for repo in hub.pages(f"/v2/namespaces/{namespace}/repositories", step):
            private = repo.get("is_private") if isinstance(repo, dict) else None
            if not isinstance(private, bool):
                raise Unchecked(hub.unexpected(step))
            if private:
                raise Refused(f"The account can read a private repository in {namespace}. "
                              "Use an account that can read no private repositories.")
