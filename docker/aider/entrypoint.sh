#!/bin/sh
# Entrypoint script for Aider container
# Handles dynamic UID/GID mapping to match host user

set -e

USER_UID=${USER_UID:-1000}
USER_GID=${USER_GID:-1000}
HOME=${HOME:-/config}

export HOME
export SHELL=/bin/bash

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
make_dirs "$HOME/.aider"

if [ "$USER_UID" -eq 0 ]; then
    set_mode 700 "$HOME/.aider"
    exec "$@"
fi

if ! getent group "$USER_GID" >/dev/null 2>&1; then
    groupadd -g "$USER_GID" aider 2>/dev/null || true
else
    EXISTING_GROUP=$(getent group "$USER_GID" | cut -d: -f1)
    if [ -n "$EXISTING_GROUP" ] && [ "$EXISTING_GROUP" != "aider" ]; then
        GROUP_NAME="$EXISTING_GROUP"
    else
        GROUP_NAME="aider"
    fi
fi

GROUP_NAME=${GROUP_NAME:-aider}

# The account's home must be the persisted mount: Aider derives ~/.aider,
# ~/.aider.conf.yml and ~/.env from the home directory, and gosu clears HOME
# and re-sets it from this passwd entry.
if ! getent passwd "$USER_UID" >/dev/null 2>&1; then
    useradd -u "$USER_UID" -g "$GROUP_NAME" -d "$HOME" -s /bin/sh aider 2>/dev/null || true
    USER_NAME="aider"
else
    USER_NAME=$(getent passwd "$USER_UID" | cut -d: -f1)
fi

own_paths "$HOME"
own_trees "$HOME/.aider"
set_mode 755 "$HOME"
# The OpenRouter OAuth key (oauth-keys.env), the analytics id and the model
# metadata caches live here; keep them private.
set_mode 700 "$HOME/.aider"

if [ -d /workspace ]; then
    chown "$USER_UID:$USER_GID" /workspace 2>/dev/null || true
    chmod 755 /workspace 2>/dev/null || true
fi

export USER="$USER_NAME"
export LOGNAME="$USER_NAME"

# gosu unsets HOME and re-derives it from the passwd entry, which is wrong when
# the uid already existed in the base image. Re-assert it explicitly; `env` does
# not re-parse the forwarded argv, so quoted prompts and --flags stay intact.
exec gosu "$USER_UID:$USER_GID" env HOME="$HOME" "$@"
