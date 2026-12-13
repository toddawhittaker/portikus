#!/usr/bin/env bash
# Checks the install settings keys in packaging/debian/settings-keys against
# the debconf templates and config, postinst, and the Ansible play, so a key
# added or renamed in one place cannot be silently ignored in another
# (docs/SPEC.md section 21.12). Usage: packaging/tests/settings-keys-test.sh
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
keys="$repo_root/packaging/debian/settings-keys"
templates="$repo_root/packaging/debian/templates"
config="$repo_root/packaging/debian/config"
postinst="$repo_root/packaging/scripts/postinst"
writer="$repo_root/packaging/site/write-settings"
site="$repo_root/infra/ansible/site.yml"
failures=0

fail() {
	echo "settings-keys: $1" >&2
	failures=$((failures + 1))
}

list=$(grep -v '^#' "$keys" | awk 'NF { print $1, $2, $3 }')
steps=$(sed -n '/^STEPS="/,/"$/p' "$config" | sed 's/^STEPS=//' | tr -d '"' | tr -s ' \n' '\n')

while read -r question key kind; do
	case "$kind" in
	setting | secret) ;;
	*) fail "$question has kind '$kind', not setting or secret" ;;
	esac
	grep -qx "Template: portikus/$question" "$templates" || fail "$question has no debconf template"
	grep -qx "$question" <<<"$steps" || fail "$question is not a step in packaging/debian/config"
	grep -Eq "^    $key:" "$site" || fail "$key is not a play variable in infra/ansible/site.yml"
done <<<"$list"

# Every question with a template, except the three screens, is in the list.
while read -r question; do
	case "$question" in welcome | error | summary) continue ;; esac
	grep -q "^$question " <<<"$list" || fail "template portikus/$question is not in settings-keys"
done < <(sed -n 's|^Template: portikus/||p' "$templates")

# The config script reads portikus.yaml back into the same questions.
while read -r key question; do
	grep -qx "$question $key setting" <<<"$list" || fail "config maps $key to $question, which settings-keys does not"
done < <(grep -oE '"portikus_[a-z_]+": "[a-z_]+"' "$config" | tr -d '":')
while read -r key; do
	grep -q "\"$key\":" "$config" || fail "$key is not read back by packaging/debian/config"
done < <(awk '$3 == "setting" { print $2 }' <<<"$list")

# The config script writes the secret questions out twice more: in the
# screen that offers to keep a stored secret, and in secret_key(). Both must
# be the list's secrets, and only they are password questions in the templates.
secrets_in_list=$(awk '$3 == "secret" { print $1 }' <<<"$list" | sort)
secret_keys_in_list=$(awk '$3 == "secret" { print $1, $2 }' <<<"$list" | sort)
# shellcheck disable=SC2016  # the line as config holds it, not to expand
secrets_in_screen=$(grep -B1 'if \[ "\$1" = cloudflare_api_token \]' "$config" | head -1 |
	tr -d '\t)' | tr -s ' |' '\n' | grep . | sort)
secret_keys_in_config=$(sed -n '/^secret_key() {/,/^}/p' "$config" |
	sed -n 's/^\t\([a-z_]*\)) echo \(portikus_[a-z_]*\) ;;$/\1 \2/p' | sort)
secrets_in_templates=$(awk '/^Template: portikus\// { sub("Template: portikus/", ""); name = $0 }
	$1 == "Type:" && $2 == "password" { print name }' "$templates" | sort)
[ -n "$secrets_in_list" ] || fail "settings-keys lists no secrets, so the checks below prove nothing"
[ "$secrets_in_screen" = "$secrets_in_list" ] ||
	fail "the config screen that keeps a stored secret names: $(tr "\n" " " <<<"$secrets_in_screen"), not the list's secrets: $(tr "\n" " " <<<"$secrets_in_list")"
[ "$secret_keys_in_config" = "$secret_keys_in_list" ] ||
	fail "config's secret_key() maps $(tr "\n" ";" <<<"$secret_keys_in_config"), not the list's: $(tr "\n" ";" <<<"$secret_keys_in_list")"
[ "$secrets_in_templates" = "$secrets_in_list" ] ||
	fail "the password templates are $(tr "\n" " " <<<"$secrets_in_templates"), not the list's secrets: $(tr "\n" " " <<<"$secrets_in_list")"

# The registry cache's spare room is one number in two places: the config
# script's largest answer and the play's rule that sets the cache's size.
config_spare=$(sed -n '/^registry_max_gib() {/,/^}/p' "$config" | sed -n 's/.*- \([0-9][0-9]*\) \* 1073741824.*/\1/p')
play_spare=$(sed -n 's/^registry_cache_spare_bytes: "{{ \([0-9][0-9]*\) \* 1073741824 }}"$/\1/p' \
	"$repo_root/infra/ansible/roles/registry_cache/defaults/main.yml")
if [ -z "$config_spare" ] || [ -z "$play_spare" ]; then
	fail "cannot read the registry cache's spare GiB (config: '$config_spare', play: '$play_spare')"
elif [ "$config_spare" != "$play_spare" ]; then
	fail "packaging/debian/config leaves $config_spare GiB beside the registry cache, but registry_cache_spare_bytes leaves $play_spare"
fi

# The config script runs before the package's files are unpacked, so it
# carries its own copy of the site job's reader of portikus.yaml. Both read
# one file holding every kind of value to the same answers.
read_back=$(mktemp -d)
{
	n=0
	while read -r _ key kind; do
		[ "$kind" = setting ] || continue
		n=$((n + 1))
		case $((n % 6)) in
		0) echo "$key: value-$n" ;;
		1) printf '%s:\n  - one-%s\n  - two\n' "$key" "$n" ;;
		2) echo "$key: true" ;;
		3) echo "$key: $n" ;;
		4) printf '%s: "two\\nlines"\n' "$key" ;;
		5) echo "$key: null" ;;
		esac
	done <<<"$list"
	echo "portikus_dex_upstream: none"
} >"$read_back/portikus.yaml"
config_answers=$(sed -n "/^\tanswers=\$(python3 -I - \"\$CONFIG_FILE\" <<'PY'\$/,/^PY\$/p" "$config" | sed '1d;$d' |
	python3 -I - "$read_back/portikus.yaml" | grep -v '^-' | sort)
job_answers=$(python3 -I "$writer" --etc "$read_back" --keys "$keys" read |
	python3 -I -c 'import json, sys; [print(k + "\t" + v) for k, v in json.load(sys.stdin)["answers"].items()]' | sort)
rm -rf "$read_back"
if [ -z "$config_answers" ]; then
	fail "cannot run packaging/debian/config's reader of portikus.yaml"
elif [ "$config_answers" != "$job_answers" ]; then
	fail "packaging/debian/config and write-settings read portikus.yaml differently: $(diff <(echo "$config_answers") <(echo "$job_answers") | tr '\n' ' ')"
fi

# Every key postinst and its settings writer name is in the list.
# portikus_public_port is set only by the site job's --public-port,
# portikus_allow_internal_ca_on_public_address
# only named in a message, and a name ending in _ is a prefix the writer
# completes in a loop.
while read -r key; do
	case "$key" in
	portikus_public_port | portikus_allow_internal_ca_on_public_address | *_) continue ;;
	esac
	grep -q " $key " <<<"$list" || fail "postinst or write-settings names $key, which is not in settings-keys"
done < <(grep -ohE 'portikus_[a-z_]+' "$postinst" "$writer" | sort -u)

# postinst's reads of the list skip comment lines, as the reads above do.
probe=$(mktemp)
trap 'rm -f "$probe"' EXIT
{
	cat "$keys"
	echo '#retired portikus_retired setting'
	echo '#retired portikus_retired secret'
} >"$probe"
while read -r program; do
	if awk "$program" "$probe" | grep -q retired; then
		fail "postinst's awk '$program' reads comment lines"
	fi
done < <(grep -oE "awk '[^']+'" "$postinst" | sed -e "s/^awk '//" -e "s/'\$//")

# postinst runs the packaged settings writer (ADR 0059).
# shellcheck disable=SC2016  # the line as postinst holds it, not to expand
grep -qxF 'missing=$(python3 /usr/lib/portikus/write-settings --check-accounts)' "$postinst" ||
	fail "postinst does not run /usr/lib/portikus/write-settings"

# The writer, run on a scratch /etc/portikus, keeps a key set by hand
# that no question owns (docs/SPEC.md section 24.10).
etc=$(mktemp -d)
trap 'rm -f "$probe"; rm -rf "$etc"' EXIT
printf 'portikus_allow_internal_ca_on_public_address: true\nportikus_public_host: old.example.edu\n' \
	>"$etc/portikus.yaml"
if ! PK_OWNED="$(awk '!/^#/ && $3 == "setting" { print $2 }' "$keys")" \
	PK_SECRET_KEYS="$(awk '!/^#/ && $3 == "secret" { print $2 }' "$keys")" \
	PK_public_host=new.example.edu PK_admin_email=admin@example.edu PK_tls=internal PK_storage=file \
	python3 "$writer" --etc "$etc" >/dev/null; then
	fail "postinst's settings writer failed"
fi
grep -qx 'portikus_allow_internal_ca_on_public_address: true' "$etc/portikus.yaml" ||
	fail "postinst dropped portikus_allow_internal_ca_on_public_address from portikus.yaml"
grep -qx 'portikus_public_host: new.example.edu' "$etc/portikus.yaml" ||
	fail "postinst's settings writer did not write the answers"

if [ "$failures" -gt 0 ]; then
	echo "settings-keys: $failures problem(s)" >&2
	exit 1
fi
echo "settings-keys: $(wc -l <<<"$list") keys agree across debconf, postinst and site.yml"
