[Warp Agent CLI](https://www.warp.dev), the agent from the Warp terminal app as a standalone CLI, packaged as a container image.

## Image

- Debian Bookworm slim base with the official release binary from `releases.warp.dev`
- Self-update disabled; a new image is published for each upstream release
- Runs as your host user through `USER_UID`/`USER_GID` mapping
- Settings, conversations and the keyring holding the login live under `/config`
- Starts a private D-Bus session and GNOME keyring so the login survives restarts (`VP_WARP_KEYRING=0` turns it off)
- Includes `git` and `curl`
