import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  chown,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

// The Goose entrypoint runs as root on a mount the agent can write, so the
// helpers it uses there must not follow a symlink planted in it.
const execFileAsync = promisify(execFile);
const ENTRYPOINT = new URL("../docker/goose/entrypoint.sh", import.meta.url);
const SYSTEM_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
const STATE_DIRS = [
  ".config/goose",
  ".local/share/goose",
  ".local/state/goose",
  ".agents/skills",
];
const CERT =
  "-----BEGIN CERTIFICATE-----\nMIIFirstProxyCaLine\n-----END CERTIFICATE-----\n";
const OTHER_CERT =
  "-----BEGIN CERTIFICATE-----\nMIISecondProxyCaLine\n-----END CERTIFICATE-----\n";

async function functions(names) {
  const source = await readFile(ENTRYPOINT, "utf8");
  return names.map((name) => {
    const match = source.match(
      new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, "m"),
    );
    assert.ok(match, `the entrypoint defines ${name}()`);
    return match[0];
  });
}

async function run(lines, { files, env = {}, bundle }) {
  let body = (await functions(files)).join("\n");
  if (bundle) body = body.replaceAll(SYSTEM_BUNDLE, bundle);
  return execFileAsync("sh", ["-euc", `${body}\n${lines.join("\n")}\n`], {
    env: { ...process.env, ...env },
  });
}

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "goose-entrypoint-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("make_dirs creates the state directories, but nothing through a symlink", async () => {
  await withDir(async (dir) => {
    const home = join(dir, "home");
    const outside = join(dir, "outside");
    await mkdir(home);
    await mkdir(outside);
    // As in a mount where .config points at /workspace.
    await symlink(outside, join(home, ".config"));
    const { stderr } = await run(
      [`make_dirs ${STATE_DIRS.map((d) => `"$HOME/${d}"`).join(" ")}`],
      {
        files: ["in_dir", "make_dirs"],
        env: { HOME: home },
      },
    );
    assert.deepEqual(
      await readdir(outside),
      [],
      "nothing made where the link points",
    );
    assert.match(stderr, /not following the symlinked path/);
    for (const made of STATE_DIRS.filter(
      (d) => d !== ".config" && !d.startsWith(".config/"),
    )) {
      assert.ok((await stat(join(home, made))).isDirectory(), made);
    }
  });
});

test("make_dirs creates a missing state directory", async () => {
  await withDir(async (dir) => {
    const home = join(dir, "home");
    await mkdir(home);
    await run([`make_dirs "$HOME/.config/goose"`], {
      files: ["in_dir", "make_dirs"],
      env: { HOME: home },
    });
    assert.ok((await lstat(join(home, ".config/goose"))).isDirectory());
  });
});

for (const [point, override] of [
  // after the symlink check, before the identity is read
  ["stat", 'stat() { [ "${4-}" = ./sub ] && swap; command stat "$@"; }'],
  // after the identity is read, before the walk enters the directory
  ["cd", 'cd() { [ "$1" = ./sub ] && swap; command cd "$@"; }'],
]) {
  test(`in_dir refuses a symlink swapped in just before it runs ${point}`, async () => {
    await withDir(async (dir) => {
      const home = join(dir, "home");
      const outside = join(dir, "outside");
      await mkdir(join(home, "sub"), { recursive: true });
      await mkdir(outside, { recursive: true });
      await chmod(outside, 0o755);
      const swap = `swap() { [ -e "$HOME/sub.real" ] || { mv "$HOME/sub" "$HOME/sub.real" && ln -s "${outside}" "$HOME/sub"; }; }`;
      const { stderr } = await run(
        [swap, override, `set_mode 700 "$HOME/sub"`],
        { files: ["in_dir", "set_mode"], env: { HOME: home } },
      );
      assert.ok(
        (await lstat(join(home, "sub"))).isSymbolicLink(),
        "the swap happened",
      );
      assert.equal(
        (await stat(outside)).mode & 0o777,
        0o755,
        "the link target keeps its mode",
      );
      assert.match(stderr, /not following the symlinked path/);
    });
  });
}

test("set_mode changes the directory it checked, not a symlink swapped in before the change", async () => {
  await withDir(async (dir) => {
    const home = join(dir, "home");
    const outside = join(dir, "outside");
    await mkdir(join(home, ".config/goose"), { recursive: true });
    await mkdir(join(outside, "goose"), { recursive: true });
    await chmod(join(outside, "goose"), 0o755);
    // The runtime user, between the check and the change.
    const swap = `mv "$HOME/.config" "$HOME/.config.real" && ln -s "${outside}" "$HOME/.config"`;
    await run(
      [
        `chmod() { ${swap}; command chmod "$@"; }`,
        `set_mode 700 "$HOME/.config/goose"`,
      ],
      { files: ["in_dir", "set_mode"], env: { HOME: home } },
    );
    assert.equal(
      (await stat(join(outside, "goose"))).mode & 0o777,
      0o755,
      "the link target keeps its mode",
    );
    assert.equal(
      (await stat(join(home, ".config.real", "goose"))).mode & 0o777,
      0o700,
    );
  });
});

test("as root the entrypoint takes over what an earlier run left", async (t) => {
  if (process.getuid() !== 0) {
    t.skip("changing ownership needs root");
    return;
  }
  await withDir(async (dir) => {
    const home = join(dir, "home");
    const secret = join(home, ".config/goose", "secret");
    await mkdir(join(home, ".config/goose"), { recursive: true });
    await writeFile(secret, "key", { mode: 0o600 });
    for (const path of [home, join(home, ".config/goose"), secret])
      await chown(path, 4242, 4242);
    const source = (await readFile(ENTRYPOINT, "utf8")).replaceAll(
      "/workspace",
      join(dir, "workspace"),
    );
    await execFileAsync("sh", ["-c", source, "entrypoint", "true"], {
      env: {
        ...process.env,
        HOME: home,
        USER_UID: "0",
        USER_GID: "0",
        SSL_CERT_FILE: "",
      },
    });
    for (const path of [home, join(home, ".config/goose"), secret]) {
      assert.equal((await stat(path)).uid, 0, path);
    }
    assert.equal((await stat(join(home, ".config/goose"))).mode & 0o777, 0o700);
  });
});

test("own_trees hands over the contents but not what a symlink in them points to", async (t) => {
  if (process.getuid() !== 0) {
    t.skip("changing ownership needs root");
    return;
  }
  await withDir(async (dir) => {
    const home = join(dir, "home");
    const state = join(home, ".config/goose");
    const outside = join(dir, "outside-file");
    await mkdir(join(state, "sessions"), { recursive: true });
    await writeFile(join(state, "sessions", "secret"), "key", { mode: 0o600 });
    await writeFile(outside, "not the agent's");
    await symlink(outside, join(state, "link"));
    await run([`own_trees "${state}"`], {
      files: ["in_dir", "own_trees"],
      env: { HOME: home, USER_UID: "4242", USER_GID: "4242" },
    });
    assert.equal((await stat(join(state, "sessions", "secret"))).uid, 4242);
    assert.equal((await lstat(join(state, "link"))).uid, 4242);
    assert.equal((await stat(outside)).uid, 0);
  });
});

test("in_dir refuses a home that is a symlink, or lies below one", async () => {
  for (const layout of ["home", "parent"]) {
    await withDir(async (dir) => {
      const target = join(dir, "target");
      await mkdir(join(target, "home"), { recursive: true });
      await chmod(target, 0o755);
      await chmod(join(target, "home"), 0o755);
      let home;
      if (layout === "home") {
        home = join(dir, "home");
        await symlink(target, home);
      } else {
        await symlink(target, join(dir, "link"));
        home = join(dir, "link", "home");
      }
      const { stderr } = await run(['set_mode 700 "$HOME"'], {
        files: ["in_dir", "set_mode"],
        env: { HOME: home },
      });
      const changed = layout === "home" ? target : join(target, "home");
      assert.equal((await stat(changed)).mode & 0o777, 0o755, layout);
      assert.match(stderr, /not following the symlinked path/, layout);
    });
  }
});

test("make_dirs warns when it cannot create a directory", async () => {
  await withDir(async (dir) => {
    const home = join(dir, "home");
    await mkdir(home);
    await writeFile(join(home, ".blocker"), "a file in the way");
    const { stderr } = await run(['make_dirs "$HOME/.blocker/state"'], {
      files: ["in_dir", "make_dirs"],
      env: { HOME: home },
    });
    assert.match(stderr, /could not create .*\.blocker\/state/);
  });
});

test("hand_over keeps a private home private and takes write access from others", async () => {
  for (const [before, after] of [
    [0o700, 0o700],
    [0o777, 0o755],
  ]) {
    await withDir(async (dir) => {
      const home = join(dir, "home");
      await mkdir(home);
      await chmod(home, before);
      await run([`STATE_DIRS="$HOME/.config/goose"`, "hand_over"], {
        files: ["in_dir", "own_paths", "own_trees", "set_mode", "hand_over"],
        env: {
          HOME: home,
          USER_UID: String(process.getuid()),
          USER_GID: String(process.getgid()),
        },
      });
      assert.equal((await stat(home)).mode & 0o777, after, before.toString(8));
    });
  }
});

test("setup_proxy_ca appends a replaced CA file again, and an unchanged one once", async () => {
  await withDir(async (dir) => {
    const certFile = join(dir, "mitmproxy-ca-cert.pem");
    const bundle = join(dir, "ca-certificates.crt");
    await writeFile(bundle, "existing bundle contents\n");
    await writeFile(certFile, CERT);
    await run(["setup_proxy_ca"], {
      files: ["setup_proxy_ca"],
      env: { SSL_CERT_FILE: certFile },
      bundle,
    });
    // The first certificate stays, so a marker taken from it would match.
    await writeFile(certFile, CERT + OTHER_CERT);
    await run(["setup_proxy_ca"], {
      files: ["setup_proxy_ca"],
      env: { SSL_CERT_FILE: certFile },
      bundle,
    });
    const appended = await readFile(bundle, "utf8");
    assert.ok(appended.includes(OTHER_CERT), "the replaced file is appended");
    await run(["setup_proxy_ca"], {
      files: ["setup_proxy_ca"],
      env: { SSL_CERT_FILE: certFile },
      bundle,
    });
    assert.equal(
      await readFile(bundle, "utf8"),
      appended,
      "an unchanged file is not appended again",
    );
  });
});

test("setup_proxy_ca leaves the bundle as it was when the CA cannot be written, and tries again", async () => {
  await withDir(async (dir) => {
    const certFile = join(dir, "mitmproxy-ca-cert.pem");
    const bundle = join(dir, "ca-certificates.crt");
    await writeFile(bundle, "existing bundle contents\n");
    await writeFile(certFile, CERT);
    // The disk fills up after the first line of the certificate.
    await run(
      [
        'cat() { if [ "$1" = "$SSL_CERT_FILE" ]; then echo "-----BEGIN CERTIFICATE-----"; return 1; fi; command cat "$@"; }',
        "setup_proxy_ca",
      ],
      { files: ["setup_proxy_ca"], env: { SSL_CERT_FILE: certFile }, bundle },
    );
    assert.equal(await readFile(bundle, "utf8"), "existing bundle contents\n");
    assert.deepEqual(await readdir(dir), [
      "ca-certificates.crt",
      "mitmproxy-ca-cert.pem",
    ]);
    await run(["setup_proxy_ca"], {
      files: ["setup_proxy_ca"],
      env: { SSL_CERT_FILE: certFile },
      bundle,
    });
    const written = await readFile(bundle, "utf8");
    assert.ok(written.startsWith("existing bundle contents\n"));
    assert.ok(
      written.endsWith(CERT),
      "the next start appends the whole certificate",
    );
    assert.equal((await stat(bundle)).mode & 0o777, 0o644);
  });
});

test("the entrypoint stops when its home would be created through a symlink", async () => {
  await withDir(async (dir) => {
    const target = join(dir, "target");
    await mkdir(target);
    await symlink(target, join(dir, "link"));
    const bin = join(dir, "bin");
    await mkdir(bin);
    const stubs = {
      id: '[ "$1" = -u ] && { echo 1000; exit 0; }; exec /usr/bin/id "$@"',
      gosu: "exit 1",
      groupadd: "exit 1",
      useradd: "exit 1",
    };
    for (const [name, body] of Object.entries(stubs)) {
      await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    const source = (await readFile(ENTRYPOINT, "utf8")).replaceAll(
      "/workspace",
      join(dir, "workspace"),
    );
    const failed = await execFileAsync(
      "sh",
      ["-c", source, "entrypoint", "true"],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          HOME: join(dir, "link", "newdir"),
          USER_UID: "",
          USER_GID: "",
          SSL_CERT_FILE: "",
        },
      },
    ).then(
      () => null,
      (error) => error,
    );
    assert.ok(failed, "the entrypoint fails");
    assert.match(failed.stderr, /cannot create the home directory/);
    assert.deepEqual(
      await readdir(target),
      [],
      "nothing is created behind the link",
    );
  });
});

// Starts the whole entrypoint as root for uid and gid 4242, which getent does
// not find whatever the host has, with useradd and groupadd failing and gosu
// running the command unchanged.
async function startAsRoot(dir, command) {
  const bin = join(dir, "bin");
  await mkdir(bin);
  const stubs = {
    id: '[ "$1" = -u ] && { echo 0; exit 0; }; exec /usr/bin/id "$@"',
    getent: '[ "$2" = 4242 ] && exit 2; exec /usr/bin/getent "$@"',
    gosu: 'shift; exec "$@"',
    groupadd: "exit 1",
    useradd: "exit 1",
  };
  for (const [name, body] of Object.entries(stubs)) {
    await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const source = (await readFile(ENTRYPOINT, "utf8")).replaceAll(
    "/workspace",
    join(dir, "workspace"),
  );
  return execFileAsync("sh", ["-c", source, "entrypoint", ...command], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HOME: join(dir, "home"),
      USER_UID: "4242",
      USER_GID: "4242",
      SSL_CERT_FILE: "",
    },
  });
}

test("without a passwd entry for the uid, USER and LOGNAME name the uid", async () => {
  await withDir(async (dir) => {
    const { stdout, stderr } = await startAsRoot(dir, [
      "sh",
      "-c",
      'echo "$USER $LOGNAME"',
    ]);
    assert.equal(stdout, "4242 4242\n");
    assert.match(stderr, /could not create a passwd entry for uid 4242/);
  });
});

for (const [before, after] of [
  [0o700, 0o700],
  [0o777, 0o755],
]) {
  test(`a workspace with mode ${before.toString(8)} is left with mode ${after.toString(8)}`, async () => {
    await withDir(async (dir) => {
      const workspace = join(dir, "workspace");
      await mkdir(workspace);
      await chmod(workspace, before);
      await startAsRoot(dir, ["true"]);
      assert.equal((await stat(workspace)).mode & 0o777, after);
    });
  });
}

test("started as a user other than root, the entrypoint runs the command itself", async () => {
  await withDir(async (dir) => {
    const home = join(dir, "home");
    const bin = join(dir, "bin");
    await mkdir(bin);
    // `docker run --user 1000:1000`: gosu cannot switch users from there.
    const stubs = {
      id: '[ "$1" = -u ] && { echo 1000; exit 0; }; exec /usr/bin/id "$@"',
      gosu: "echo \"error: failed switching to '$1': operation not permitted\" >&2; exit 1",
      groupadd: "exit 1",
      useradd: "exit 1",
    };
    for (const [name, body] of Object.entries(stubs)) {
      await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    const source = (await readFile(ENTRYPOINT, "utf8")).replaceAll(
      "/workspace",
      join(dir, "workspace"),
    );
    const { stdout } = await execFileAsync(
      "sh",
      ["-c", source, "entrypoint", "sh", "-c", 'echo "$HOME"'],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          HOME: home,
          USER_UID: "",
          USER_GID: "",
          SSL_CERT_FILE: "",
        },
      },
    );
    assert.equal(stdout, `${home}\n`);
  });
});

test("setup_proxy_ca appends a CA file whose second line is empty", async () => {
  await withDir(async (dir) => {
    const certFile = join(dir, "mitmproxy-ca-cert.pem");
    const bundle = join(dir, "ca-certificates.crt");
    await writeFile(bundle, "existing bundle contents\n");
    await writeFile(certFile, "# proxy CA\n\n" + CERT);
    await run(["setup_proxy_ca"], {
      files: ["setup_proxy_ca"],
      env: { SSL_CERT_FILE: certFile },
      bundle,
    });
    assert.ok((await readFile(bundle, "utf8")).includes(CERT));
  });
});
