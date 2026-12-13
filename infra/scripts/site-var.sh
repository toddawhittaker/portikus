#!/usr/bin/env bash
# Prints one play variable from infra/ansible/site.yml, without quotes, for
# scripts and CI steps that read a pin without running Ansible. Fails when
# the variable is missing or empty.
#
# Usage: infra/scripts/site-var.sh NAME
set -euo pipefail

site="$(dirname "${BASH_SOURCE[0]}")/../ansible/site.yml"
value=$(awk -v key="    $1:" '
  index($0, key) == 1 {
    value = substr($0, length(key) + 1)
    sub(/^ +/, "", value); sub(/ +#.*$/, "", value); sub(/ +$/, "", value)
    if (value ~ /^".*"$/) value = substr(value, 2, length(value) - 2)
    print value; exit
  }' "$site")
[ -n "$value" ] || { echo "site-var: no $1 in infra/ansible/site.yml" >&2; exit 1; }
printf '%s\n' "$value"
