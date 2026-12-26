import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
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
        files: ["passes_through_symlink", "make_dirs"],
        env: { HOME: home },
      },
    );
    assert.deepEqual(
      await readdir(outside),
      [],
      "nothing made where the link points",
    );
    assert.match(stderr, /not creating symlinked path/);
    for (const made of STATE_DIRS.filter(
      (d) => d !== ".aider" && !d.startsWith(".aider/"),
    )) {
      assert.ok((await stat(join(home, made))).isDirectory(), made);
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
      files: ["passes_through_symlink", "own_trees"],
      env: { HOME: home, USER_UID: "4242", USER_GID: "4242" },
    });
    assert.equal((await stat(join(state, "sessions", "secret"))).uid, 4242);
    assert.equal((await lstat(join(state, "link"))).uid, 4242);
    assert.equal((await stat(outside)).uid, 0);
  });
});
