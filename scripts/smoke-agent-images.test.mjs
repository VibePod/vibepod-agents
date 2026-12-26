import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

async function readComposeServices() {
  const compose = await readFile(join(repoRoot, "compose.yml"), "utf8");
  return [...compose.matchAll(/^ {2}([a-z0-9_-]+):$/gm)]
    .map((match) => match[1])
    .sort();
}

async function readCatalogTargets() {
  const catalog = JSON.parse(
    await readFile(join(repoRoot, "agents.json"), "utf8"),
  );
  return (catalog.agents || []).map((agent) => agent.target).sort();
}

function runSmoke(args, env = {}) {
  return spawnSync(
    process.execPath,
    ["scripts/smoke-agent-images.mjs", ...args],
    {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      encoding: "utf8",
    },
  );
}

test("agent catalog lists every compose image target", async () => {
  assert.deepEqual(await readCatalogTargets(), await readComposeServices());
});

test("npm-tracked images install the version passed in as their build arg", async () => {
  const catalog = JSON.parse(
    await readFile(join(repoRoot, "agents.json"), "utf8"),
  );
  const npmAgents = (catalog.agents || []).filter(
    (agent) => agent.automation?.source?.type === "npm",
  );
  assert.ok(npmAgents.length > 0);

  for (const agent of npmAgents) {
    const arg = agent.version_build_arg;
    assert.ok(arg, `${agent.target} has no version_build_arg`);
    const dockerfile = await readFile(join(repoRoot, agent.dockerfile), "utf8");
    assert.match(
      dockerfile,
      new RegExp(`^ARG ${arg}=\\S+$`, "m"),
      `${agent.target} declares no default for ${arg}`,
    );
    assert.ok(
      dockerfile.includes(`\${${arg}`),
      `${agent.target} never uses ${arg}`,
    );

    // Where the CLI comes straight from npm, the install names the version.
    const pkg = agent.automation.source.package;
    const installs = dockerfile
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .filter((line) => line.includes("npm install -g") && line.includes(pkg));
    for (const line of installs) {
      assert.ok(
        line.includes(`"${pkg}@\${${arg}}"`),
        `${agent.target} installs ${pkg} without its version: ${line.trim()}`,
      );
    }
  }
});

test("Tau Dockerfile pins a fallback version for direct builds", async () => {
  const dockerfile = await readFile(
    join(repoRoot, "docker/tau/Dockerfile"),
    "utf8",
  );

  assert.match(dockerfile, /^ARG TAU_VERSION=\d+\.\d+\.\d+$/m);
  assert.match(dockerfile, /uv tool install "tau-ai==\$\{TAU_VERSION\}"/);
});

test("Qwen Dockerfile pins a fallback version for direct builds", async () => {
  const dockerfile = await readFile(
    join(repoRoot, "docker/qwen/Dockerfile"),
    "utf8",
  );

  assert.match(dockerfile, /^ARG QWEN_VERSION=\d+\.\d+\.\d+$/m);
  assert.match(
    dockerfile,
    /npm install -g "@qwen-code\/qwen-code@\$\{QWEN_VERSION\}"/,
  );
});

test("Cline Dockerfile pins a fallback version for direct builds", async () => {
  const dockerfile = await readFile(
    join(repoRoot, "docker/cline/Dockerfile"),
    "utf8",
  );

  assert.match(dockerfile, /^ARG CLINE_VERSION=\d+\.\d+\.\d+$/m);
  assert.match(dockerfile, /npm install -g "cline@\$\{CLINE_VERSION\}"/);
  assert.match(dockerfile, /^ENV CLINE_NO_AUTO_UPDATE=1$/m);
});

test("Cursor Dockerfile pins a fallback version for direct builds", async () => {
  const dockerfile = await readFile(
    join(repoRoot, "docker/cursor/Dockerfile"),
    "utf8",
  );

  assert.match(
    dockerfile,
    /^ARG CURSOR_VERSION=\d{4}\.\d{2}\.\d{2}-[0-9a-f]+$/m,
  );
  assert.match(
    dockerfile,
    /downloads\.cursor\.com\/lab\/\$\{CURSOR_VERSION\}\/linux\//,
  );
});

test("Junie Dockerfile pins a fallback version for direct builds", async () => {
  const dockerfile = await readFile(
    join(repoRoot, "docker/junie/Dockerfile"),
    "utf8",
  );

  assert.match(dockerfile, /^ARG JUNIE_VERSION=\d+\.\d+\.\d+$/m);
  assert.match(dockerfile, /JUNIE_TAG="\$\{JUNIE_VERSION%\.0\}"/);
  assert.match(
    dockerfile,
    /releases\/download\/\$\{JUNIE_TAG\}\/junie-release-\$\{JUNIE_TAG\}-linux-/,
  );
});

test("Warp Dockerfile pins a fallback version for direct builds", async () => {
  const dockerfile = await readFile(
    join(repoRoot, "docker/warp/Dockerfile"),
    "utf8",
  );

  assert.match(dockerfile, /^ARG WARP_VERSION=v[0-9.]+\.stable_\d+$/m);
  assert.match(
    dockerfile,
    /releases\.warp\.dev\/stable\/\$\{WARP_VERSION\}\/tui\/linux\//,
  );
  assert.match(dockerfile, /^ENV WARP_TUI_DISABLE_AUTOUPDATE=1$/m);
});

test("smoke runner skips cleanly when Docker is unavailable", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "vibepod-agents-smoke-"));
  try {
    const result = runSmoke(["--targets", "claude", "--skip-build"], {
      PATH: tempDir,
    });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /SKIP: Docker is not available/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("smoke runner identifies the failing agent image and step", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "vibepod-agents-smoke-"));
  const dockerLog = join(tempDir, "docker.log");
  const dockerPath = join(tempDir, "docker");

  await writeFile(
    dockerPath,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$DOCKER_LOG"
if [ "$1" = "--version" ]; then
  echo "Docker version 25.0.0"
  exit 0
fi
if [ "$1" = "info" ]; then
  exit 0
fi
if [ "$1" = "run" ]; then
  echo "simulated smoke failure" >&2
  exit 42
fi
exit 0
`,
    "utf8",
  );
  await chmod(dockerPath, 0o755);

  try {
    const result = runSmoke(["--targets", "codex", "--skip-build"], {
      DOCKER_LOG: dockerLog,
      PATH: `${tempDir}:${process.env.PATH}`,
    });
    const output = `${result.stdout}\n${result.stderr}`;

    assert.equal(result.status, 1);
    assert.match(output, /\[codex\] run failed/);
    assert.match(output, /vibepod\/codex:latest/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
