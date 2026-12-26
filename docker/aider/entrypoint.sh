#!/bin/sh
# Entrypoint script for Aider container
# Handles dynamic UID/GID mapping to match host user

set -e

USER_UID=${USER_UID:-1000}
USER_GID=${USER_GID:-1000}
HOME=${HOME:-/config}

export HOME
export SHELL=/bin/bash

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
    own_paths "$HOME"
    own_trees "$HOME/.aider"
    # Aider also reads these from the home directory. -h changes a link itself,
    # and a private mode stays as it is.
    in_dir "$HOME" chown -h "$USER_UID:$USER_GID" ./.env ./.aider.conf.yml \
        ./.aider.model.settings.yml ./.aider.model.metadata.json || true
    # The git identity Aider commits with, which wins over the image's fallback,
    # and the directories on the way to the XDG one, which can be private too.
    in_dir "$HOME" chown -h "$USER_UID:$USER_GID" ./.gitconfig || true
    own_paths "$HOME/.config" "$HOME/.config/git"
    in_dir "$HOME/.config/git" chown -h "$USER_UID:$USER_GID" ./config || true
    set_mode u+rwx,go-w "$HOME"
    # The OpenRouter OAuth key (oauth-keys.env), the analytics id and the model
    # metadata caches live here; keep them private.
    set_mode 700 "$HOME/.aider"
}

# $HOME can lie in the mount too, so it is created through the same checks.
if ! in_dir -c "$HOME" true; then
    echo "vibepod: error: cannot create the home directory $HOME" >&2
    exit 1
fi
mkdir -p /workspace
make_dirs "$HOME/.aider"

if [ "$USER_UID" -eq 0 ]; then
    hand_over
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
    if useradd -u "$USER_UID" -g "$GROUP_NAME" -d "$HOME" -s /bin/sh aider 2>/dev/null; then
        USER_NAME="aider"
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
