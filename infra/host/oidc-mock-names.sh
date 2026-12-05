#!/usr/bin/env bash
# The names the rehearsal's mock OIDC provider is placed under
# (oidc-mock-place.sh) and that the smoke test's sign-in trial uses
# (infra/tests/smoke/sign-in-trial.sh).  Sourced by both; sets variables only.
# shellcheck disable=SC2034  # read by the scripts that source this

OIDC_MOCK_PORT=5590
OIDC_MOCK_UNIT=portikus-oidc-mock.service
# The issuer is https://<site host>${OIDC_MOCK_PATH}; Caddy serves it there.
OIDC_MOCK_PATH=/oidc-mock
OIDC_MOCK_CLIENT_ID=portikus-rehearsal
OIDC_MOCK_SECRET_FILE=/etc/portikus-oidc-mock/client-secret
# The one group the mock's person is in, mapped to administrator by the trial.
OIDC_MOCK_ADMIN_GROUP=portikus-admins
