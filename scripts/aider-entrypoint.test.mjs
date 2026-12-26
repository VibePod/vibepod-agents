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
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

// The Aider entrypoint runs as root on a mount the agent can write, so the
// helpers it uses there must not follow a symlink planted in it.
const execFileAsync = promisify(execFile);
const ENTRYPOINT = new URL("../docker/aider/entrypoint.sh", import.meta.url);
const SYSTEM_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
const STATE_DIRS = [".aider"];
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
  const dir = await mkdtemp(join(tmpdir(), "aider-entrypoint-"));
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
    // As in a mount where .aider points at /workspace.
    await symlink(outside, join(home, ".aider"));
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
      (d) => d !== ".aider" && !d.startsWith(".aider/"),
    )) {
      assert.ok((await stat(join(home, made))).isDirectory(), made);
    }
  });
});

test("make_dirs creates a missing state directory", async () => {
  await withDir(async (dir) => {
    const home = join(dir, "home");
    await mkdir(home);
    await run([`make_dirs "$HOME/.aider"`], {
      files: ["in_dir", "make_dirs"],
      env: { HOME: home },
    });
    assert.ok((await lstat(join(home, ".aider"))).isDirectory());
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
    await mkdir(join(home, ".aider"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await chmod(outside, 0o755);
    // The runtime user, between the check and the change.
    const swap = `mv "$HOME/.aider" "$HOME/.aider.real" && ln -s "${outside}" "$HOME/.aider"`;
    await run(
      [
        `chmod() { ${swap}; command chmod "$@"; }`,
        `set_mode 700 "$HOME/.aider"`,
      ],
      { files: ["in_dir", "set_mode"], env: { HOME: home } },
    );
    assert.equal(
      (await stat(outside)).mode & 0o777,
      0o755,
      "the link target keeps its mode",
    );
    assert.equal((await stat(join(home, ".aider.real"))).mode & 0o777, 0o700);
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
      await run([`STATE_DIRS="$HOME/.aider"`, "hand_over"], {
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

test("as root the entrypoint takes over what an earlier run left", async (t) => {
  if (process.getuid() !== 0) {
    t.skip("changing ownership needs root");
    return;
  }
  await withDir(async (dir) => {
    const home = join(dir, "home");
    const secret = join(home, ".aider", "secret");
    await mkdir(join(home, ".aider"), { recursive: true });
    await writeFile(secret, "key", { mode: 0o600 });
    for (const path of [home, join(home, ".aider"), secret])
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
    for (const path of [home, join(home, ".aider"), secret]) {
      assert.equal((await stat(path)).uid, 0, path);
    }
    assert.equal((await stat(join(home, ".aider"))).mode & 0o777, 0o700);
  });
});

test("hand_over also hands over the config files Aider reads from the home directory", async (t) => {
  if (process.getuid() !== 0) {
    t.skip("changing ownership needs root");
    return;
  }
  await withDir(async (dir) => {
    const home = join(dir, "home");
    await mkdir(join(home, ".aider"), { recursive: true });
    await writeFile(join(home, ".env"), "OPENAI_API_KEY=key\n", {
      mode: 0o600,
    });
    await run(["hand_over"], {
      files: ["in_dir", "own_paths", "own_trees", "set_mode", "hand_over"],
      env: { HOME: home, USER_UID: "4343", USER_GID: "4343" },
    });
    const env = await stat(join(home, ".env"));
    assert.equal(env.uid, 4343);
    assert.equal(env.mode & 0o777, 0o600, "a private file stays private");
  });
});

// The ownership tests below need root; this one records what hand_over asks
// chown to do, so the git configuration is covered without root too.
test("hand_over asks chown for the git configuration and the directories that hold it", async () => {
  await withDir(async (dir) => {
    const home = join(dir, "home");
    const bin = join(dir, "bin");
    const log = join(dir, "chown.log");
    await mkdir(join(home, ".aider"), { recursive: true });
    await mkdir(join(home, ".config", "git"), { recursive: true });
    await mkdir(bin);
    await writeFile(
      join(bin, "chown"),
      `#!/bin/sh\necho "$(pwd -P) $*" >> "${log}"\n`,
      {
        mode: 0o755,
      },
    );
    await run(["hand_over"], {
      files: ["in_dir", "own_paths", "own_trees", "set_mode", "hand_over"],
      env: {
        HOME: home,
        USER_UID: "4343",
        USER_GID: "4343",
        PATH: `${bin}:${process.env.PATH}`,
      },
    });
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    const real = await realpath(home);
    for (const call of [
      `${real} -h 4343:4343 ./.gitconfig`,
      `${real}/.config -h 4343:4343 .`,
      `${real}/.config/git -h 4343:4343 .`,
      `${real}/.config/git -h 4343:4343 ./config`,
    ]) {
      assert.ok(calls.includes(call), `${call} in:\n${calls.join("\n")}`);
    }
  });
});

test("hand_over asks chown for nothing behind a symlinked .config", async () => {
  await withDir(async (dir) => {
    const home = join(dir, "home");
    const outside = join(dir, "outside");
    const bin = join(dir, "bin");
    const log = join(dir, "chown.log");
    await mkdir(join(home, ".aider"), { recursive: true });
    await mkdir(join(outside, "git"), { recursive: true });
    await writeFile(join(outside, "git", "config"), "[user]\n");
    await symlink(outside, join(home, ".config"));
    await mkdir(bin);
    await writeFile(
      join(bin, "chown"),
      `#!/bin/sh\necho "$(pwd -P) $*" >> "${log}"\n`,
      {
        mode: 0o755,
      },
    );
    const { stderr } = await run(["hand_over"], {
      files: ["in_dir", "own_paths", "own_trees", "set_mode", "hand_over"],
      env: {
        HOME: home,
        USER_UID: "4343",
        USER_GID: "4343",
        PATH: `${bin}:${process.env.PATH}`,
      },
    });
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    const realOutside = await realpath(outside);
    const behind = calls.filter(
      (call) => call.startsWith(realOutside) || call.includes(".config"),
    );
    assert.deepEqual(
      behind,
      [],
      `no chown through the link in:\n${calls.join("\n")}`,
    );
    assert.match(stderr, /not following the symlinked path .*\.config/);
  });
});

test("hand_over also hands over the git configuration in the home directory", async (t) => {
  if (process.getuid() !== 0) {
    t.skip("changing ownership needs root");
    return;
  }
  await withDir(async (dir) => {
    const home = join(dir, "home");
    await mkdir(join(home, ".aider"), { recursive: true });
    await mkdir(join(home, ".config", "git"), { recursive: true });
    const files = [
      join(home, ".gitconfig"),
      join(home, ".config", "git", "config"),
    ];
    for (const file of files) {
      await writeFile(file, "[user]\n\tname = Someone\n", { mode: 0o600 });
    }
    await run(["hand_over"], {
      files: ["in_dir", "own_paths", "own_trees", "set_mode", "hand_over"],
      env: { HOME: home, USER_UID: "4343", USER_GID: "4343" },
    });
    for (const file of files) {
      const info = await stat(file);
      assert.equal(info.uid, 4343, file);
      assert.equal(info.mode & 0o777, 0o600, `${file} stays private`);
    }
  });
});

test("hand_over hands over the private directories that hold the git configuration", async (t) => {
  if (process.getuid() !== 0) {
    t.skip("changing ownership needs root");
    return;
  }
  await withDir(async (dir) => {
    const home = join(dir, "home");
    await mkdir(join(home, ".aider"), { recursive: true });
    const dirs = [join(home, ".config"), join(home, ".config", "git")];
    await mkdir(dirs[1], { recursive: true });
    await writeFile(join(dirs[1], "config"), "[user]\n", { mode: 0o600 });
    for (const path of dirs) await chmod(path, 0o700);
    await run(["hand_over"], {
      files: ["in_dir", "own_paths", "own_trees", "set_mode", "hand_over"],
      env: { HOME: home, USER_UID: "4343", USER_GID: "4343" },
    });
    for (const path of dirs) {
      const info = await stat(path);
      assert.equal(info.uid, 4343, path);
      assert.equal(info.mode & 0o777, 0o700, `${path} stays private`);
    }
  });
});

test("hand_over does not follow a symlinked .config to someone else's git configuration", async (t) => {
  if (process.getuid() !== 0) {
    t.skip("changing ownership needs root");
    return;
  }
  await withDir(async (dir) => {
    const home = join(dir, "home");
    const outside = join(dir, "outside");
    await mkdir(join(home, ".aider"), { recursive: true });
    await mkdir(join(outside, "git"), { recursive: true });
    await writeFile(join(outside, "git", "config"), "[user]\n", {
      mode: 0o600,
    });
    await symlink(outside, join(home, ".config"));
    await run(["hand_over"], {
      files: ["in_dir", "own_paths", "own_trees", "set_mode", "hand_over"],
      env: { HOME: home, USER_UID: "4343", USER_GID: "4343" },
    });
    for (const path of [
      outside,
      join(outside, "git"),
      join(outside, "git", "config"),
    ]) {
      assert.equal((await stat(path)).uid, 0, path);
    }
  });
});

test("own_trees hands over the contents but not what a symlink in them points to", async (t) => {
  if (process.getuid() !== 0) {
    t.skip("changing ownership needs root");
    return;
  }
  await withDir(async (dir) => {
    const home = join(dir, "home");
    const state = join(home, ".aider");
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
