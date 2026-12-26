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
