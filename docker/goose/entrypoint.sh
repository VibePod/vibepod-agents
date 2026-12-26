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
            { printf '%s\n' "$_marker"; cat "$SSL_CERT_FILE"; } >> /etc/ssl/certs/ca-certificates.crt 2>/dev/null || true
        fi
    fi
}

# The persisted mount is writable by the runtime user, so a planted symlink
# could redirect root-owned chown/chmod onto files outside it (for example this
# entrypoint). Refuse any path that is, or passes through, a symlink below $HOME.
passes_through_symlink() {
    _path=$1
    while :; do
        if [ -L "$_path" ]; then
            return 0
        fi
        case "$_path" in
            "$HOME" | / | .) return 1 ;;
        esac
        _path=$(dirname "$_path")
    done
}

own_paths() {
    for p in "$@"; do
        if passes_through_symlink "$p"; then
            echo "vibepod: warning: not changing ownership of symlinked path $p" >&2
            continue
        fi
        chown -h "$USER_UID:$USER_GID" "$p" 2>/dev/null || true
    done
}

# A mount an earlier run used as another uid keeps that uid's files, such as a
# 0600 secrets file the new user cannot read, so hand over the contents too.
# -P never follows a symlink below the directory and -h changes the link itself.
own_trees() {
    for p in "$@"; do
        if passes_through_symlink "$p"; then
            echo "vibepod: warning: not changing ownership of symlinked path $p" >&2
            continue
        fi
        chown -R -P -h "$USER_UID:$USER_GID" "$p" 2>/dev/null || true
    done
}

set_mode() {
    mode=$1
    shift
    for p in "$@"; do
        if passes_through_symlink "$p"; then
            echo "vibepod: warning: not changing permissions of symlinked path $p" >&2
            continue
        fi
        chmod "$mode" "$p" 2>/dev/null || true
    done
}

# As root, mkdir -p creates directories wherever a symlink planted in the
# persisted mount points, so the state directories are only made below real ones.
make_dirs() {
    for p in "$@"; do
        if passes_through_symlink "$p"; then
            echo "vibepod: warning: not creating symlinked path $p" >&2
            continue
        fi
        mkdir -p "$p"
    done
}

mkdir -p "$HOME" /workspace
# shellcheck disable=SC2086 # STATE_DIRS is a space-separated list by design.
make_dirs $STATE_DIRS "$HOME/.agents/skills"

if [ "$USER_UID" -eq 0 ]; then
    # shellcheck disable=SC2086
    set_mode 700 $STATE_DIRS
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
    useradd -u "$USER_UID" -g "$GROUP_NAME" -d "$HOME" -s /bin/sh goose 2>/dev/null || true
    USER_NAME="goose"
else
    USER_NAME=$(getent passwd "$USER_UID" | cut -d: -f1)
fi

own_paths "$HOME" "$HOME/.config" "$HOME/.local" "$HOME/.local/share" "$HOME/.local/state"
# shellcheck disable=SC2086
own_trees $STATE_DIRS
own_paths "$HOME/.agents" "$HOME/.agents/skills"
set_mode 755 "$HOME" "$HOME/.agents" "$HOME/.agents/skills"
# Provider API keys, sign-ins and sessions live here; keep them private.
# shellcheck disable=SC2086
set_mode 700 $STATE_DIRS

if [ -d /workspace ]; then
    chown "$USER_UID:$USER_GID" /workspace 2>/dev/null || true
    chmod 755 /workspace 2>/dev/null || true
fi

setup_proxy_ca

export USER="$USER_NAME"
export LOGNAME="$USER_NAME"

# gosu unsets HOME and re-derives it from the passwd entry, which is wrong when
# the uid already existed in the base image. Re-assert it explicitly; `env` does
# not re-parse the forwarded argv, so quoted prompts and --flags stay intact.
exec gosu "$USER_UID:$USER_GID" env HOME="$HOME" "$@"
