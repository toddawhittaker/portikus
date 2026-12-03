#!/usr/bin/env bash
# Workspace helper for image builds, the smoke test, and operator cleanup.
# Runs on the platform VM as the deploy user (member of incus-admin).
# In normal operation the control plane creates, starts, and stops
# workspaces; the controller has no destroy call, so `destroy` here is the
# operator path for removing an instance and its volumes.
#
# Usage:
#   workspace.sh create <name>
#   workspace.sh destroy <name>
set -euo pipefail

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
HOME_SIZE="25GB"
DOCKER_SIZE="20GB"
RECOVERY_SIZE="3GiB"
RECOVERY_PATH="/var/lib/portikus/recovery"

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
die() { echo "error: $*" >&2; exit 1; }

# The pool, project, profile and image are the controller's own, so this
# script always works on the instances the platform made.  Only these lines
# are read: the file also holds the controller's token.
CONTROLLER_ENV="/etc/portikus/controller.env"
controller_names=$(sudo -n grep -E '^INCUS_(POOL|PROJECT|PROFILE|IMAGE_ALIAS)=' "$CONTROLLER_ENV") \
    || die "cannot read the Incus names from ${CONTROLLER_ENV}"
controller_name() {
    local value
    value=$(sed -n "s/^$1=//p" <<<"$controller_names" | tail -1)
    [[ "$value" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || die "${CONTROLLER_ENV} has no valid $1"
    printf '%s' "$value"
}
POOL=$(controller_name INCUS_POOL)
PROJECT=$(controller_name INCUS_PROJECT)
PROFILE=$(controller_name INCUS_PROFILE)
IMAGE=$(controller_name INCUS_IMAGE_ALIAS)

# The incus CLI reads a YAML config from standard input whenever standard
# input is not a terminal, so a command run over ssh from an interactive
# shell blocks forever waiting for end-of-file. Nothing here feeds incus on
# standard input, so every call gets /dev/null.
incus_cmd() { incus "$@" < /dev/null; }

validate_name() {
    local name="$1"
    if [[ ! "$name" =~ ^[a-z][a-z0-9-]{0,30}$ ]]; then
        die "name must match ^[a-z][a-z0-9-]{0,30}\$ (got: ${name})"
    fi
}

# The bare list of instance URLs, not `incus info`: while an instance is
# stopping, rendering it can fail, which would read as "no such instance".
container_exists() {
    local urls
    urls=$(incus_cmd query "/1.0/instances?project=${PROJECT}") || die "cannot list the instances in project ${PROJECT}"
    grep -qF "\"/1.0/instances/${1}?project=${PROJECT}\"" <<<"$urls"
}

# Likewise the bare list, so a failing Incus stops the script instead of
# reading as "no such volume" and leaving the volume behind.
volume_exists() {
    local urls
    urls=$(incus_cmd query "/1.0/storage-pools/${POOL}/volumes/custom?project=${PROJECT}") || die "cannot list the volumes in pool ${POOL}"
    grep -qF "\"/1.0/storage-pools/${POOL}/volumes/custom/${1}?project=${PROJECT}\"" <<<"$urls"
}

# Ensure a custom storage volume exists with the given size.
# If it already exists (e.g. data from a previous container), skip creation
# so a re-create reuses existing data (SPEC 4.4).
ensure_volume() {
    local vol_name="$1" size="$2"
    if volume_exists "$vol_name"; then
        echo "volume ${vol_name} already exists, reusing"
    else
        # security.shifted is NOT set.  The Incus docs describe it as
        # "Enable ID shifting overlay (allows attach by multiple isolated
        # instances)."  Each workspace volume is attached to exactly one
        # container, so the default UID/GID write-on-first-attach that
        # Incus performs with security.idmap.isolated=true is sufficient.
        # Shifted would add an unnecessary shiftfs/idmapped-mount overlay.
        incus_cmd storage volume create "$POOL" "$vol_name" \
            --project "$PROJECT" \
            size="$size"
        echo "created volume ${vol_name} (${size})"
    fi
}

# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------
cmd_create() {
    local name="$1"
    validate_name "$name"

    if container_exists "$name"; then
        die "container ${name} already exists in project ${PROJECT}"
    fi

    # Persistent volumes (SPEC 4.4, 16.2, 19.1).
    ensure_volume "${name}-home" "$HOME_SIZE"
    ensure_volume "${name}-docker" "$DOCKER_SIZE"
    ensure_volume "${name}-recovery" "$RECOVERY_SIZE"

    # Create the container from the workspace image and profile.
    incus_cmd init "$IMAGE" "$name" \
        --project "$PROJECT" \
        --profile "$PROFILE"

    # Attach persistent volumes as disk devices.
    incus_cmd config device add "$name" home disk \
        pool="$POOL" \
        source="${name}-home" \
        path="/home/student" \
        --project "$PROJECT"

    incus_cmd config device add "$name" docker disk \
        pool="$POOL" \
        source="${name}-docker" \
        path="/var/lib/docker" \
        --project "$PROJECT"

    # Recovery points live on their own volume (ADR 0020).
    incus_cmd config device add "$name" recovery disk \
        pool="$POOL" \
        source="${name}-recovery" \
        path="$RECOVERY_PATH" \
        --project "$PROJECT"

    incus_cmd start "$name" --project "$PROJECT"

    # Wait for an IPv4 address (up to 60 seconds).
    local waited=0 ip=""
    while [[ $waited -lt 60 ]]; do
        ip=$(incus_cmd list "$name" --project "$PROJECT" \
            --format csv --columns 4 2>/dev/null \
            | grep -oE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' || true)
        if [[ -n "$ip" ]]; then
            break
        fi
        sleep 2
        waited=$((waited + 2))
    done

    # A new volume's root belongs to root; the agent runs as the student.
    incus_cmd exec "$name" --project "$PROJECT" -- chown 1000:1000 "$RECOVERY_PATH"
    incus_cmd exec "$name" --project "$PROJECT" -- chmod 0700 "$RECOVERY_PATH"

    if [[ -z "$ip" ]]; then
        echo "workspace ${name} started but no IPv4 address after 60 s"
    else
        echo "workspace ${name} ready at ${ip}"
    fi
}

cmd_destroy() {
    local name="$1"
    validate_name "$name"

    if container_exists "$name"; then
        incus_cmd delete --force "$name" --project "$PROJECT"
        echo "deleted container ${name}"
    else
        echo "container ${name} does not exist, skipping"
    fi

    for suffix in home docker recovery; do
        local vol="${name}-${suffix}"
        if volume_exists "$vol"; then
            incus_cmd storage volume delete "$POOL" "$vol" --project "$PROJECT"
            echo "deleted volume ${vol}"
        else
            echo "volume ${vol} does not exist, skipping"
        fi
    done
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
if [[ $# -lt 2 ]]; then
    die "usage: workspace.sh {create|destroy} <name>"
fi

command="$1"
name="$2"

case "$command" in
    create)  cmd_create "$name" ;;
    destroy) cmd_destroy "$name" ;;
    *)       die "unknown command: ${command} (use create or destroy)" ;;
esac
