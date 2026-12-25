#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  nextImageTag,
  nowUtcIso,
  parseArgs,
  readJson,
  writeGithubOutput,
  writeJson,
} from "./lib/catalog.mjs";

function sourceLabel(source) {
  if (!source) return "unknown";
  if (source.type === "npm") return `npm:${source.package}`;
  if (source.type === "pypi") return `pypi:${source.package}`;
  if (source.type === "github_release") return `github:${source.repo}`;
  if (source.type === "install_script") return `script:${source.url}`;
  if (source.type === "redirect") return `redirect:${source.url}`;
  if (source.type === "json") return `json:${source.url}`;
  if (source.type === "manual") return "manual";
  return source.type || "unknown";
}

export function mergeAgentDefinitions(definitions, stateAgents) {
  const definitionTargets = new Set(
    definitions.map((definition) => definition.target),
  );
  const unknownStateTarget = stateAgents.find(
    (agent) => !definitionTargets.has(agent.target),
  );
  if (unknownStateTarget) {
    throw new Error(
      `Wiki state contains target missing from agents.json: ${unknownStateTarget.target}`,
    );
  }

  const stateByTarget = new Map(
    stateAgents.map((agent) => [agent.target, agent]),
  );

  return definitions.map((definition) => {
    const state = stateByTarget.get(definition.target);
    if (!state) return { ...definition };

    return {
      ...definition,
      tracked: state.tracked,
      release_history: state.release_history,
    };
  });
}

export function loadAgentCatalog(catalogPath, definitionsPath) {
  const stateCatalog = readJson(catalogPath);
  const stateAgents = stateCatalog.agents || [];
  if (!definitionsPath) return stateAgents;

  const definitionsCatalog = readJson(definitionsPath);
  return mergeAgentDefinitions(definitionsCatalog.agents || [], stateAgents);
}

export async function fetchLatestVersion(source, fetchImpl = fetch) {
  if (!source || source.type === "manual") {
    return { supported: false, latestVersion: null };
  }

  if (source.type === "npm") {
    if (!source.package) {
      throw new Error("Missing npm package in source config");
    }

    const encoded = encodeURIComponent(source.package);
    const url = `https://registry.npmjs.org/${encoded}/latest`;
    const response = await fetchImpl(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "vibepod-agents-auto-release",
      },
    });

    if (!response.ok) {
      throw new Error(
        `Failed to fetch ${source.package} from npm (${response.status})`,
      );
    }

    const payload = await response.json();
    if (!payload.version) {
      throw new Error(`npm response missing version for ${source.package}`);
    }

    return {
      supported: true,
      latestVersion: payload.version,
    };
  }

  if (source.type === "pypi") {
    if (!source.package) {
      throw new Error("Missing pypi package in source config");
    }

    const encoded = encodeURIComponent(source.package);
    const url = `https://pypi.org/pypi/${encoded}/json`;
    const response = await fetchImpl(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "vibepod-agents-auto-release",
      },
    });

    if (!response.ok) {
      throw new Error(
        `Failed to fetch ${source.package} from PyPI (${response.status})`,
      );
    }

    const payload = await response.json();
    const version = payload?.info?.version;
    if (!version) {
      throw new Error(`PyPI response missing version for ${source.package}`);
    }

    return {
      supported: true,
      latestVersion: version,
    };
  }

  if (source.type === "github_release") {
    if (!source.repo) {
      throw new Error("Missing GitHub repository in source config");
    }

    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "vibepod-agents-auto-release",
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const url = `https://api.github.com/repos/${source.repo}/releases/latest`;
    let response = await fetchImpl(url, { headers });
    // Orgs with an IP allow list or token restrictions reject the Actions
    // token even for public repositories; fall back to anonymous access.
    if (token && (response.status === 401 || response.status === 403)) {
      const { Authorization, ...anonymousHeaders } = headers;
      response = await fetchImpl(url, { headers: anonymousHeaders });
    }
    if (!response.ok) {
      const payload = await response.json?.().catch(() => null);
      const detail = payload?.message ? `: ${payload.message}` : "";
      throw new Error(
        `Failed to fetch latest GitHub release for ${source.repo} (${response.status})${detail}`,
      );
    }

    const payload = await response.json();
    if (!payload.tag_name) {
      throw new Error(
        `GitHub release response missing tag_name for ${source.repo}`,
      );
    }

    return {
      supported: true,
      latestVersion: payload.tag_name,
    };
  }

  // Vendors that publish neither a package nor GitHub releases (Cursor CLI)
  // hardcode the current version into their installer script; `pattern` is a
  // regular expression whose first capture group is that version.
  if (source.type === "install_script") {
    if (!source.url || !source.pattern) {
      throw new Error("Missing install script url or pattern in source config");
    }

    const response = await fetchImpl(source.url, {
      headers: { "User-Agent": "vibepod-agents-auto-release" },
    });
    if (!response.ok) {
      throw new Error(
        `Failed to fetch install script ${source.url} (${response.status})`,
      );
    }

    const script = await response.text();
    const match = script.match(new RegExp(source.pattern));
    if (!match?.[1]) {
      throw new Error(
        `Install script ${source.url} does not match ${source.pattern}`,
      );
    }

    return {
      supported: true,
      latestVersion: match[1],
    };
  }

  // Vendors whose installer resolves the current version at run time (Warp
  // Agent CLI) expose it only in the redirect of a download endpoint;
  // `pattern` is a regular expression matched against the Location header
  // whose first capture group is that version.
  if (source.type === "redirect") {
    if (!source.url || !source.pattern) {
      throw new Error("Missing redirect url or pattern in source config");
    }

    const response = await fetchImpl(source.url, {
      redirect: "manual",
      headers: { "User-Agent": "vibepod-agents-auto-release" },
    });
    const location = response.headers?.get?.("location") || "";
    if (response.status < 300 || response.status >= 400 || !location) {
      throw new Error(
        `Expected a redirect from ${source.url} (${response.status})`,
      );
    }

    const match = location.match(new RegExp(source.pattern));
    if (!match?.[1]) {
      throw new Error(
        `Redirect target of ${source.url} does not match ${source.pattern}`,
      );
    }

    return {
      supported: true,
      latestVersion: match[1],
    };
  }

  // Vendors that publish a release manifest (Kiro CLI) name the current
  // version in a JSON document; `field` is the dotted path to that string.
  if (source.type === "json") {
    if (!source.url || !source.field) {
      throw new Error("Missing JSON url or field in source config");
    }

    const response = await fetchImpl(source.url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "vibepod-agents-auto-release",
      },
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch ${source.url} (${response.status})`);
    }

    const payload = await response.json();
    const version = source.field
      .split(".")
      .reduce(
        (value, key) =>
          value !== null && typeof value === "object" ? value[key] : undefined,
        payload,
      );
    if (typeof version !== "string" || !version) {
      throw new Error(`${source.url} has no version string at ${source.field}`);
    }

    return {
      supported: true,
      latestVersion: version,
    };
  }

  throw new Error(`Unsupported automation source type: ${source.type}`);
}

async function fetchLatestTagExists(imageName, namespace = "vibepod") {
  const url = `https://hub.docker.com/v2/repositories/${namespace}/${imageName}/tags/latest`;
  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": "vibepod-agents-auto-release",
    },
  });

  if (response.status === 404) {
    return false;
  }

  if (!response.ok) {
    throw new Error(
      `Failed to check latest tag for ${namespace}/${imageName} (${response.status})`,
    );
  }

  return true;
}

function formatBuildArgs(buildArgs) {
  if (!buildArgs || typeof buildArgs !== "object") {
    return "";
  }

  return Object.entries(buildArgs)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}

function appendSummary(summaryPath, report, statusRows) {
  if (!summaryPath) {
    return;
  }

  const lines = [
    "## Agent Update Check",
    "",
    `Checked at: ${report.checked_at}`,
    "",
    `Updates detected: ${report.updates.length}`,
    "",
    "| Target | Mode | Source | Tracked | Latest | Result |",
    "| --- | --- | --- | --- | --- | --- |",
    ...statusRows.map(
      (row) =>
        `| ${row.target} | ${row.mode} | ${row.source} | ${row.tracked} | ${row.latest} | ${row.result} |`,
    ),
    "",
  ];

  fs.appendFileSync(summaryPath, `${lines.join("\n")}\n`, "utf8");
}

export async function planAgentUpdates({
  agents,
  checkedAt,
  forceRecreateLatest = false,
  resolveLatestVersion = fetchLatestVersion,
  checkLatestTagExists = fetchLatestTagExists,
}) {
  const updates = [];
  const statusRows = [];

  for (const agent of agents) {
    const target = agent.target;
    const source = agent?.automation?.source;
    const autoEnabled = Boolean(agent?.automation?.enabled);
    const trackedVersion = agent?.tracked?.agent_version || "";

    if (!autoEnabled) {
      statusRows.push({
        target,
        mode: "manual",
        source: sourceLabel(source),
        tracked: trackedVersion,
        latest: "n/a",
        result: "skipped",
      });
      continue;
    }

    const resolved = await resolveLatestVersion(source);
    if (!resolved.supported) {
      statusRows.push({
        target,
        mode: "auto",
        source: sourceLabel(source),
        tracked: trackedVersion,
        latest: "n/a",
        result: "unsupported",
      });
      continue;
    }

    const latestVersion = resolved.latestVersion;
    const imageName = agent.image_name || agent.target;
    const hasLatest = await checkLatestTagExists(imageName);
    const trackedMatchesLatest = hasLatest && latestVersion === trackedVersion;
    const forceRecreate = trackedMatchesLatest && forceRecreateLatest;

    if (trackedMatchesLatest && !forceRecreate) {
      statusRows.push({
        target,
        mode: "auto",
        source: sourceLabel(source),
        tracked: trackedVersion,
        latest: latestVersion,
        result: "no-change",
      });
      continue;
    }

    const nextTag = nextImageTag(agent?.tracked?.image_tag || "", checkedAt);
    let reason = "";
    let result = "";

    if (forceRecreate) {
      reason = "Manual force recreate of latest image";
      result = `force-recreate -> ${nextTag}`;
    } else if (hasLatest) {
      reason = `Upstream ${sourceLabel(source)} updated`;
      result = `update -> ${nextTag}`;
    } else {
      reason = "No latest tag on Docker Hub";
      result = `no-latest -> ${nextTag}`;
    }

    const buildArgs = { ...agent.build_args };
    if (agent.version_build_arg) {
      buildArgs[agent.version_build_arg] = latestVersion;
    }

    const update = {
      target,
      image_name: agent.image_name,
      docker_context: agent.docker_context,
      dockerfile: agent.dockerfile,
      platforms: (agent.platforms || []).join(","),
      build_args: formatBuildArgs(buildArgs),
      previous_agent_version: trackedVersion,
      agent_version: latestVersion,
      previous_image_tag: agent?.tracked?.image_tag || "",
      image_tag: nextTag,
      released_at: checkedAt,
      reason,
    };

    updates.push(update);

    statusRows.push({
      target,
      mode: "auto",
      source: sourceLabel(source),
      tracked: trackedVersion,
      latest: latestVersion,
      result,
    });
  }

  return { updates, statusRows };
}

async function main() {
  const args = parseArgs(process.argv);
  const catalogPath = args.catalog || "agents.json";
  const reportPath = args.report || "automation/agent-update-report.json";
  const checkedAt = args["checked-at"] || nowUtcIso();
  const githubOutput = args["github-output"];
  const stepSummary = args["step-summary"];
  const dryRun = args["dry-run"] === "true" || "dry-run" in args;
  const forceRecreateLatest =
    args["force-recreate-latest"] === "true" || "force-recreate-latest" in args;

  const agents = loadAgentCatalog(catalogPath, args.definitions);

  const { updates, statusRows } = await planAgentUpdates({
    agents,
    checkedAt,
    forceRecreateLatest,
  });

  const report = {
    changed: updates.length > 0,
    checked_at: checkedAt,
    updates,
    matrix: {
      include: updates.map((update) => ({
        target: update.target,
        image_name: update.image_name,
        docker_context: update.docker_context,
        dockerfile: update.dockerfile,
        platforms: update.platforms,
        build_args: update.build_args,
        image_tag: update.image_tag,
      })),
    },
  };

  if (dryRun) {
    const col = (s, w) => `${s}`.padEnd(w);
    console.log(`\nDry run — checked at ${report.checked_at}`);
    console.log(
      `${"Target".padEnd(12)} ${"Tracked".padEnd(16)} ${"Latest".padEnd(16)} Result`,
    );
    console.log(
      `${"-".repeat(12)} ${"-".repeat(16)} ${"-".repeat(16)} ${"-".repeat(30)}`,
    );
    for (const row of statusRows) {
      console.log(
        `${col(row.target, 12)} ${col(row.tracked, 16)} ${col(row.latest, 16)} ${row.result}`,
      );
    }
    console.log();
    if (report.changed) {
      console.log(`${report.updates.length} image(s) would be built:`);
      for (const u of report.updates) {
        console.log(
          `  ${u.target}: ${u.previous_agent_version} -> ${u.agent_version}  (image tag: ${u.image_tag}, platforms: ${u.platforms})`,
        );
      }
    } else {
      console.log("No builds would be triggered.");
    }
    return;
  }

  writeJson(reportPath, report);
  appendSummary(stepSummary, report, statusRows);

  if (githubOutput) {
    writeGithubOutput(
      githubOutput,
      "changed",
      report.changed ? "true" : "false",
    );
    writeGithubOutput(githubOutput, "updates_count", String(updates.length));
    writeGithubOutput(githubOutput, "checked_at", report.checked_at);
    writeGithubOutput(githubOutput, "matrix", report.matrix);
    writeGithubOutput(githubOutput, "updates_json", report.updates);
  }

  if (report.changed) {
    console.log(`Detected ${report.updates.length} update(s).`);
    for (const update of report.updates) {
      console.log(
        `${update.target}: ${update.previous_agent_version} -> ${update.agent_version}, image tag ${update.image_tag}`,
      );
    }
  } else {
    console.log("No updates detected.");
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const currentScriptPath = fileURLToPath(import.meta.url);

if (invokedPath === currentScriptPath) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
