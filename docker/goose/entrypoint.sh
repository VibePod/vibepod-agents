#!/bin/sh
# Entrypoint script for Goose container
# Handles dynamic UID/GID mapping to match host user

set -e

USER_UID=${USER_UID:-1000}
USER_GID=${USER_GID:-1000}
HOME=${HOME:-/config}

export HOME
export SHELL=/bin/bash

# ~/.config/goose holds config.yaml, secrets.yaml (provider API keys),
# permissions, prompts, recipes and provider sign-ins; ~/.local/share/goose
# holds the sessions database; ~/.local/state/goose holds logs and history.
STATE_DIRS="$HOME/.config/goose $HOME/.local/share/goose $HOME/.local/state/goose"

# If a proxy CA cert is mounted, append it to the system CA bundle so git, curl
# and the commands Goose runs trust traffic through the proxy even where they
# read the OS trust store. The bundle is not writable under rootless podman
# keep-id (USER_UID=0 but the process is unprivileged); skip silently there,
# clients still trust the proxy via SSL_CERT_FILE, which Goose itself reads.
setup_proxy_ca() {
    if [ -n "${SSL_CERT_FILE:-}" ] && [ -f "$SSL_CERT_FILE" ] && [ -w /etc/ssl/certs/ca-certificates.crt ]; then
        # The marker carries the file's checksum, so a replaced CA file is
        # appended again and an unchanged one only once.
        _sum=$(sha256sum "$SSL_CERT_FILE" 2>/dev/null) || return 0
        _marker="# vibepod proxy CA ${_sum%% *}"
        if ! grep -qxF "$_marker" /etc/ssl/certs/ca-certificates.crt 2>/dev/null; then
            # Written beside the bundle and moved over it only once complete: a
            # write that fails, on a full disk for example, leaves the bundle as
            # it was and without the marker, so the next start tries again.
            _new=$(mktemp /etc/ssl/certs/ca-certificates.crt.XXXXXX 2>/dev/null) || return 0
            if { cat /etc/ssl/certs/ca-certificates.crt && printf '%s\n' "$_marker" && cat "$SSL_CERT_FILE"; } > "$_new" 2>/dev/null &&
                chmod 644 "$_new" && mv -f "$_new" /etc/ssl/certs/ca-certificates.crt; then
                return 0
            fi
            rm -f "$_new"
        fi
    fi
}

# The persisted mount is writable by the runtime user, who could swap a
# directory in it for a symlink, also while this runs, and so redirect a
# root-owned chown, chmod or mkdir onto files outside it (for example this
# entrypoint). in_dir therefore walks from / to the directory, through $HOME
# too, which can lie in the mount, one real directory at a time, checks that
# each one it entered is the one it looked at, and runs the command there on
# ".", which no later swap can change. With -c it creates missing directories
# on the way. A symlink on the way skips the command with a warning.
in_dir() {
    _create=
    if [ "$1" = -c ]; then
        _create=1
        shift
    fi
    _dir=$1
    shift
    case $HOME in
        /*) ;;
        *) return 1 ;;
    esac
    case $_dir in
        "$HOME" | "$HOME"/*) ;;
        *) return 1 ;;
    esac
    _rc=0
    (
        cd / || exit 1
        set -f
        IFS=/
        for _part in ${_dir#/}; do
            [ -n "$_part" ] || continue
            [ "$_part" != .. ] || exit 1
            if [ -n "$_create" ] && [ ! -e "$_part" ] && [ ! -L "$_part" ]; then
                mkdir "./$_part" 2>/dev/null || exit 1
            fi
            if [ -L "$_part" ]; then
                exit 2
            fi
            [ -d "$_part" ] || exit 1
            _seen=$(stat -c %d:%i -- "./$_part") || exit 1
            cd "./$_part" || exit 1
            [ "$(stat -c %d:%i .)" = "$_seen" ] || exit 2
        done
        unset IFS
        "$@" 2>/dev/null
    ) || _rc=$?
    if [ "$_rc" -eq 2 ]; then
        echo "vibepod: warning: not following the symlinked path $_dir" >&2
    fi
    return "$_rc"
}

own_paths() {
    for p in "$@"; do
        in_dir "$p" chown -h "$USER_UID:$USER_GID" . || true
    done
}

# A mount an earlier run used as another uid keeps that uid's files, such as a
# 0600 secrets file the new user cannot read, so hand over the contents too.
# -P never follows a symlink below the directory and -h changes the link itself.
own_trees() {
    for p in "$@"; do
        in_dir "$p" chown -R -P -h "$USER_UID:$USER_GID" . || true
    done
}

set_mode() {
    mode=$1
    shift
    for p in "$@"; do
        in_dir "$p" chmod "$mode" . || true
    done
}

make_dirs() {
    for p in "$@"; do
        # 2 is a symlink on the way, which in_dir already reported.
        in_dir -c "$p" true || [ $? -eq 2 ] || echo "vibepod: warning: could not create $p" >&2
    done
}

# Run as root too: whatever an earlier run as another uid left would otherwise
# stay writable to that uid, and root would read it.
hand_over() {
    own_paths "$HOME" "$HOME/.config" "$HOME/.local" "$HOME/.local/share" "$HOME/.local/state"
    # shellcheck disable=SC2086
    own_trees $STATE_DIRS
    own_paths "$HOME/.agents" "$HOME/.agents/skills"
    set_mode u+rwx,go-w "$HOME" "$HOME/.agents" "$HOME/.agents/skills"
    # Provider API keys, sign-ins and sessions live here; keep them private.
    # shellcheck disable=SC2086
    set_mode 700 $STATE_DIRS
}

# $HOME can lie in the mount too, so it is created through the same checks.
if ! in_dir -c "$HOME" true; then
    echo "vibepod: error: cannot create the home directory $HOME" >&2
    exit 1
fi
mkdir -p /workspace
# shellcheck disable=SC2086 # STATE_DIRS is a space-separated list by design.
make_dirs $STATE_DIRS "$HOME/.agents/skills"

if [ "$USER_UID" -eq 0 ]; then
    hand_over
    setup_proxy_ca
    exec "$@"
fi

if ! getent group "$USER_GID" >/dev/null 2>&1; then
    groupadd -g "$USER_GID" goose 2>/dev/null || true
else
    EXISTING_GROUP=$(getent group "$USER_GID" | cut -d: -f1)
    if [ -n "$EXISTING_GROUP" ] && [ "$EXISTING_GROUP" != "goose" ]; then
        GROUP_NAME="$EXISTING_GROUP"
    else
        GROUP_NAME="goose"
    fi
fi

GROUP_NAME=${GROUP_NAME:-goose}

# The account's home must be the persisted mount: Goose derives its config,
# data and state directories from the home directory, and gosu clears HOME and
# re-sets it from this passwd entry.
if ! getent passwd "$USER_UID" >/dev/null 2>&1; then
    if useradd -u "$USER_UID" -g "$GROUP_NAME" -d "$HOME" -s /bin/sh goose 2>/dev/null; then
        USER_NAME="goose"
    else
        echo "vibepod: warning: could not create a passwd entry for uid $USER_UID" >&2
        USER_NAME="$USER_UID"
    fi
else
    USER_NAME=$(getent passwd "$USER_UID" | cut -d: -f1)
fi

hand_over

if [ -d /workspace ]; then
    chown "$USER_UID:$USER_GID" /workspace 2>/dev/null || true
    chmod u+rwx,go-w /workspace 2>/dev/null || true
fi

setup_proxy_ca

export USER="$USER_NAME"
export LOGNAME="$USER_NAME"

# gosu unsets HOME and re-derives it from the passwd entry, which is wrong when
# the uid already existed in the base image. Re-assert it explicitly; `env` does
# not re-parse the forwarded argv, so quoted prompts and --flags stay intact.
# Started as another user already (docker run --user), there is no one to
# switch from, and gosu would fail.
if [ "$(id -u)" -ne 0 ]; then
    exec env HOME="$HOME" "$@"
fi
exec gosu "$USER_UID:$USER_GID" env HOME="$HOME" "$@"
