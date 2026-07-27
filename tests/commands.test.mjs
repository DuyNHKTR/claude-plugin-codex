import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";

const companion = new URL("../plugins/claude-code-advisor/scripts/claude-companion.mjs", import.meta.url);

function makeFakeClaude(scriptBody) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-claude-"));
  const bin = path.join(dir, "claude");
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${scriptBody}\n`, "utf8");
  fs.chmodSync(bin, 0o755);
  return { dir, bin };
}

/**
 * Background jobs are detached processes writing a stream-json transcript, so
 * a fake cannot report anything through its exit code -- nobody is waiting on
 * it. Fakes record what they saw to a file instead, and tests poll for it.
 */
function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, "utf8");
      if (text.trim()) {
        return text;
      }
    }
    spawnSync(process.execPath, ["-e", "setTimeout(()=>{},25)"]);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

/** Poll `result` until the detached job reports a terminal status. */
function pollJob(companionUrl, jobId, env, cwd, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = JSON.parse(
      execFileSync(process.execPath, [companionUrl.pathname, "result", jobId, "--json"], { env, cwd, encoding: "utf8" })
    );
    if (last.job.status !== "running") {
      return last;
    }
    spawnSync(process.execPath, ["-e", "setTimeout(()=>{},25)"]);
  }
  throw new Error(`Job ${jobId} never reached a terminal status. Last: ${JSON.stringify(last)}`);
}

function streamJsonEvents({ sessionId = "sess-1", progress = [], result = null, isError = false }) {
  const lines = progress.map((text) =>
    JSON.stringify({ type: "assistant", session_id: sessionId, message: { content: [{ type: "text", text }] } })
  );
  if (result !== null) {
    lines.push(
      JSON.stringify({
        type: "result",
        subtype: isError ? "error_during_execution" : "success",
        is_error: isError,
        session_id: sessionId,
        result
      })
    );
  }
  return lines;
}

/**
 * `--max-turns` is not in `claude --help` on 2.1.220. It still works, but an
 * undocumented flag can be withdrawn without notice, and an unknown flag fails
 * the whole invocation -- so the companion must never send it.
 */
function makeFakeClaudeRejectingMaxTurns() {
  return makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("-p")) {
  if (args.includes("--max-turns")) {
    console.error("companion passed the undocumented --max-turns flag");
    process.exit(2);
  }
  console.log("ok");
  process.exit(0);
}
console.error("unsupported"); process.exit(2);
`);
}

test("setup writes a capabilities manifest and degrades background when lifecycle is unavailable", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.132 (Claude Code)"); process.exit(0); }
if (args[0] === "auth" && args[1] === "status") { console.log("logged in"); process.exit(0); }
if (args[0] === "logs") process.exit(2);
if (args[0] === "stop") process.exit(2);
if (args[0] === "attach") process.exit(2);
if (args[0] === "agents") process.exit(2);
if (args.includes("-p")) { console.log("{}"); process.exit(0); }
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const stdout = execFileSync(process.execPath, [companion.pathname, "setup", "--json"], {
    env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot },
    cwd: stateRoot,
    encoding: "utf8"
  });
  const payload = JSON.parse(stdout);

  assert.equal(payload.ready, true);
  assert.equal(payload.capabilities.print, true);
  assert.equal(payload.capabilities.background, false);
});

test("review returns validated JSON and stores result", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.132 (Claude Code)"); process.exit(0); }
if (args.includes("-p")) {
  console.log(JSON.stringify({findings:[{severity:"MAJOR",title:"Gap",fact:"No test",recommendation:"Add test"}]}));
  process.exit(0);
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const env = {
    ...process.env,
    PATH: `${fake.dir}:${process.env.PATH}`,
    CLAUDE_COMPANION_STATE_ROOT: stateRoot,
    CODEX_THREAD_ID: "thread-a"
  };
  const stdout = execFileSync(process.execPath, [companion.pathname, "review", "--json"], {
    env,
    cwd: stateRoot,
    encoding: "utf8"
  });
  const payload = JSON.parse(stdout);

  assert.equal(payload.status, "completed");
  assert.equal(payload.result.findings[0].severity, "MAJOR");

  const result = execFileSync(process.execPath, [companion.pathname, "result", payload.jobId, "--json"], {
    env,
    cwd: stateRoot,
    encoding: "utf8"
  });
  assert.equal(JSON.parse(result).job.id, payload.jobId);
});

test("background advise owns the session id and reports the final result", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.132 (Claude Code)"); process.exit(0); }
if (args.includes("-p")) {
  const sessionId = args[args.indexOf("--session-id") + 1];
  ${JSON.stringify(streamJsonEvents({ sessionId: "__SID__", progress: ["working on it"], result: "the answer" }))}
    .forEach((line) => console.log(line.split("__SID__").join(sessionId)));
  process.exit(0);
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const env = { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot };
  const stdout = execFileSync(process.execPath, [companion.pathname, "advise", "--background", "check architecture", "--json"], {
    env,
    cwd: stateRoot,
    encoding: "utf8"
  });
  const payload = JSON.parse(stdout);

  assert.equal(payload.status, "running");
  // The id is chosen before launch, so it is a real UUID rather than whatever
  // a launch banner happened to print.
  assert.match(payload.claudeSessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-/);

  const stored = pollJob(companion, payload.jobId, env, stateRoot);
  assert.equal(stored.job.status, "completed");
  // The reported answer is the terminal result event, not the last progress
  // line and not scraped terminal output.
  assert.equal(stored.result, "the answer");
  assert.equal(stored.job.lastMeaningfulOutput, "working on it");
});

test("cancelling a background job stops the process we started", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.132 (Claude Code)"); process.exit(0); }
if (args.includes("-p")) {
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "still working" }] } }));
  setInterval(() => {}, 1000);
  return;
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const env = { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot };
  const payload = JSON.parse(
    execFileSync(process.execPath, [companion.pathname, "advise", "--background", "keep going", "--json"], {
      env,
      cwd: stateRoot,
      encoding: "utf8"
    })
  );
  assert.equal(payload.status, "running");

  const cancel = JSON.parse(
    execFileSync(process.execPath, [companion.pathname, "cancel", payload.jobId, "--json"], {
      env,
      cwd: stateRoot,
      encoding: "utf8"
    })
  );
  assert.equal(cancel.status, "cancelled");

  const status = JSON.parse(
    execFileSync(process.execPath, [companion.pathname, "status", payload.jobId, "--json"], {
      env,
      cwd: stateRoot,
      encoding: "utf8"
    })
  );
  assert.equal(status.job.status, "cancelled");
  assert.equal(status.live.active, false);
});

test("review does not send --max-turns", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("-p")) {
  if (args.includes("--max-turns")) {
    console.error("companion passed the undocumented --max-turns flag");
    process.exit(2);
  }
  console.log(JSON.stringify({findings:[]}));
  process.exit(0);
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const stdout = execFileSync(process.execPath, [companion.pathname, "review", "--json"], {
    env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot },
    cwd: stateRoot,
    encoding: "utf8"
  });
  const payload = JSON.parse(stdout);

  assert.equal(payload.status, "completed");
});

test("monitor reports progress from a running job's transcript", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.132 (Claude Code)"); process.exit(0); }
if (args.includes("-p")) {
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "progress: still working" }] } }));
  // Stay alive without a terminal result event: the job is mid-flight.
  setInterval(() => {}, 1000);
  return;
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const env = { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot };
  const launched = execFileSync(process.execPath, [companion.pathname, "advise", "--background", "check architecture", "--json"], {
    env,
    cwd: stateRoot,
    encoding: "utf8"
  });
  const job = JSON.parse(launched);
  waitForFile(job.transcriptPath);
  const watched = execFileSync(
    process.execPath,
    [companion.pathname, "monitor", job.jobId, "--interval-ms", "1", "--max-checks", "2", "--json"],
    { env, cwd: stateRoot, encoding: "utf8" }
  );
  const snapshots = watched.trim().split(/\r?\n/).map((line) => JSON.parse(line));

  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[0].active, true);
  assert.equal(snapshots[0].logs.output, "progress: still working");

  execFileSync(process.execPath, [companion.pathname, "cancel", job.jobId, "--json"], {
    env,
    cwd: stateRoot,
    encoding: "utf8"
  });
});

test("monitor summarizes meaningful progress and stale repeated logs", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.132 (Claude Code)"); process.exit(0); }
if (args.includes("-p")) {
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "progress: compiling tests" }] } }));
  setInterval(() => {}, 1000);
  return;
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const env = { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot };
  const launched = execFileSync(process.execPath, [companion.pathname, "advise", "--background", "check architecture", "--json"], {
    env,
    cwd: stateRoot,
    encoding: "utf8"
  });
  const job = JSON.parse(launched);
  waitForFile(job.transcriptPath);
  const watched = execFileSync(
    process.execPath,
    [
      companion.pathname,
      "monitor",
      job.jobId,
      "--interval-ms",
      "1",
      "--max-checks",
      "2",
      "--stale-after-ms",
      "0",
      "--json"
    ],
    { env, cwd: stateRoot, encoding: "utf8" }
  );
  const snapshots = watched.trim().split(/\r?\n/).map((line) => JSON.parse(line));

  assert.equal(snapshots[0].summary.state, "active");
  assert.equal(snapshots[0].summary.lastMeaningfulLine, "progress: compiling tests");
  assert.equal(snapshots[0].summary.stale, false);
  assert.equal(snapshots[0].summary.suggestedAction, "Wait or keep monitoring.");
  assert.equal(snapshots[1].summary.stale, true);
  assert.match(snapshots[1].summary.suggestedAction, /stalled/i);

  const human = execFileSync(
    process.execPath,
    [companion.pathname, "monitor", job.jobId, "--interval-ms", "1", "--max-checks", "1"],
    { env, cwd: stateRoot, encoding: "utf8" }
  );
  assert.match(human, /Last meaningful output: progress: compiling tests/);

  execFileSync(process.execPath, [companion.pathname, "cancel", job.jobId, "--json"], {
    env,
    cwd: stateRoot,
    encoding: "utf8"
  });
});

test("a finished background job reports completed and yields the result event", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("-p")) {
  ${JSON.stringify(streamJsonEvents({ progress: ["thinking out loud"], result: "PASS" }))}
    .forEach((line) => console.log(line));
  process.exit(0);
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const env = { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot };
  const job = JSON.parse(
    execFileSync(process.execPath, [companion.pathname, "advise", "--background", "check architecture", "--json"], {
      env,
      cwd: stateRoot,
      encoding: "utf8"
    })
  );
  const stored = pollJob(companion, job.jobId, env, stateRoot);

  assert.equal(stored.job.status, "completed");
  assert.equal(stored.result, "PASS");

  const snapshot = JSON.parse(
    execFileSync(process.execPath, [companion.pathname, "monitor", job.jobId, "--json"], {
      env,
      cwd: stateRoot,
      encoding: "utf8"
    }).trim()
  );
  assert.equal(snapshot.active, false);
  assert.equal(snapshot.completed, true);
  assert.equal(snapshot.summary.state, "inactive");
});

test("a background job whose process dies without a result is reported failed", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("-p")) {
  console.error("claude exploded");
  process.exit(3);
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const env = { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot };
  const job = JSON.parse(
    execFileSync(process.execPath, [companion.pathname, "advise", "--background", "check architecture", "--json"], {
      env,
      cwd: stateRoot,
      encoding: "utf8"
    })
  );
  const stored = pollJob(companion, job.jobId, env, stateRoot);

  // Silence must not read as success: no result event plus a dead process is a
  // failure, and stderr is what explains it.
  assert.equal(stored.job.status, "failed");
  assert.match(stored.job.stderr, /claude exploded/);
});

test("foreground advise does not send --max-turns", () => {
  const fake = makeFakeClaudeRejectingMaxTurns();
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const stdout = execFileSync(process.execPath, [companion.pathname, "advise", "check architecture", "--json"], {
    env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot },
    cwd: stateRoot,
    encoding: "utf8"
  });
  const payload = JSON.parse(stdout);

  assert.equal(payload.status, "completed");
  assert.equal(payload.output, "ok");
});

test("foreground do does not send --max-turns", () => {
  const fake = makeFakeClaudeRejectingMaxTurns();
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const stdout = execFileSync(process.execPath, [companion.pathname, "do", "inspect local code", "--json"], {
    env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot },
    cwd: stateRoot,
    encoding: "utf8"
  });
  const payload = JSON.parse(stdout);

  assert.equal(payload.status, "completed");
  assert.equal(payload.output, "ok");
});

test("foreground rescue does not send --max-turns", () => {
  const fake = makeFakeClaudeRejectingMaxTurns();
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const stdout = execFileSync(process.execPath, [companion.pathname, "rescue", "diagnose the failure", "--json"], {
    env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot },
    cwd: stateRoot,
    encoding: "utf8"
  });
  const payload = JSON.parse(stdout);

  assert.equal(payload.status, "completed");
  assert.equal(payload.output, "ok");
});

test("a failed foreground task surfaces Claude's own error output", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("-p")) {
  console.error("Claude could not complete the task.");
  process.exit(1);
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const stdout = execFileSync(process.execPath, [companion.pathname, "do", "inspect local code", "--json"], {
    env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot },
    cwd: stateRoot,
    encoding: "utf8"
  });
  const payload = JSON.parse(stdout);

  assert.equal(payload.status, "failed");
  assert.match(payload.output, /Claude could not complete the task/);
});

test("foreground advise leaves effort to Claude Code's own setting", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("-p")) {
  if (args.includes("--effort")) {
    console.error("companion overrode the configured effort level");
    process.exit(2);
  }
  console.log("ok");
  process.exit(0);
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const stdout = execFileSync(process.execPath, [companion.pathname, "advise", "check architecture", "--json"], {
    env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot },
    cwd: stateRoot,
    encoding: "utf8"
  });
  const payload = JSON.parse(stdout);

  assert.equal(payload.status, "completed");
  assert.equal(payload.output, "ok");
});

test("background advise leaves effort to Claude Code's own setting", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("-p")) {
  const effort = args.includes("--effort") ? args[args.indexOf("--effort") + 1] : "unset";
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "effort=" + effort }));
  process.exit(0);
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const env = { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot };
  const payload = JSON.parse(
    execFileSync(process.execPath, [companion.pathname, "advise", "--background", "check architecture", "--json"], {
      env,
      cwd: stateRoot,
      encoding: "utf8"
    })
  );

  assert.equal(payload.status, "running");
  assert.equal(pollJob(companion, payload.jobId, env, stateRoot).result, "effort=unset");
});

test("rescue refuses to guess resume-vs-fresh once a session exists", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("-p")) { console.log("ok"); process.exit(0); }
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const env = {
    ...process.env,
    PATH: `${fake.dir}:${process.env.PATH}`,
    CLAUDE_COMPANION_STATE_ROOT: stateRoot,
    CODEX_THREAD_ID: "thread-resume-gate"
  };
  const run = (args) =>
    spawnSync(process.execPath, [companion.pathname, ...args], { env, cwd: stateRoot, encoding: "utf8" });

  // Nothing to decide yet: the first rescue in a thread just runs.
  const first = run(["rescue", "diagnose the failure", "--json"]);
  assert.equal(first.status, 0);
  assert.equal(JSON.parse(first.stdout).status, "completed");

  // Now a resumable session exists, so an unqualified follow-up must stop.
  const blocked = run(["rescue", "keep going", "--json"]);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /resumable Claude session/);
  assert.match(blocked.stderr, /--resume or --fresh/);

  // And the helper says so before you call rescue at all.
  const candidate = JSON.parse(run(["resume-candidate", "--json"]).stdout);
  assert.equal(candidate.available, true);
  assert.equal(candidate.requiresConfirmation, true);

  // Either explicit answer unblocks it.
  assert.equal(run(["rescue", "--fresh", "keep going", "--json"]).status, 0);
  assert.equal(run(["rescue", "--resume", "keep going", "--json"]).status, 0);

  // advise and do are not gated.
  assert.equal(run(["advise", "quick question", "--json"]).status, 0);
  assert.equal(run(["do", "a prepared task", "--json"]).status, 0);
});

test("CLAUDE_COMPANION_EFFORT overrides the default effort", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("-p")) {
  console.log("effort=" + args[args.indexOf("--effort") + 1]);
  process.exit(0);
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const stdout = execFileSync(process.execPath, [companion.pathname, "advise", "check architecture", "--json"], {
    env: {
      ...process.env,
      PATH: `${fake.dir}:${process.env.PATH}`,
      CLAUDE_COMPANION_STATE_ROOT: stateRoot,
      CLAUDE_COMPANION_EFFORT: "high"
    },
    cwd: stateRoot,
    encoding: "utf8"
  });

  assert.equal(JSON.parse(stdout).output, "effort=high");
});

test("background advise refuses project MCP config unless explicitly allowed", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args[0] === "--bg") {
  console.error("background should not launch");
  process.exit(2);
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  fs.writeFileSync(path.join(stateRoot, ".mcp.json"), '{"mcpServers":{"playwright":{}}}\n', "utf8");
  const result = spawnSync(process.execPath, [companion.pathname, "advise", "--background", "check architecture", "--json"], {
    env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot },
    cwd: stateRoot,
    encoding: "utf8"
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /\.mcp\.json/);
  assert.match(result.stderr, /--allow-mcp/);
});

test("background advise refuses MCP config above a nested worktree", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args[0] === "--bg") {
  console.error("background should not launch");
  process.exit(2);
}
console.error("unsupported"); process.exit(2);
`);
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "claude-parent-mcp-"));
  const child = path.join(parent, ".worktrees", "task");
  fs.mkdirSync(child, { recursive: true });
  fs.writeFileSync(path.join(parent, ".mcp.json"), '{"mcpServers":{"playwright":{}}}\n', "utf8");
  fs.writeFileSync(path.join(child, ".git"), "gitdir: ../.git/worktrees/task\n", "utf8");
  const result = spawnSync(process.execPath, [companion.pathname, "advise", "--background", "check architecture", "--json"], {
    env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: parent },
    cwd: child,
    encoding: "utf8"
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`${parent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.mcp\\.json`));
  assert.match(result.stderr, /--allow-mcp/);
});

test("background advise allows project MCP only with explicit opt-in", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("-p")) {
  const strict = args.includes("--mcp-config") || args.includes("--strict-mcp-config");
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "strict=" + strict }));
  process.exit(0);
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  fs.writeFileSync(path.join(stateRoot, ".mcp.json"), '{"mcpServers":{"playwright":{}}}\n', "utf8");
  const env = { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot };
  const payload = JSON.parse(
    execFileSync(
      process.execPath,
      [companion.pathname, "advise", "--background", "--allow-mcp", "check architecture", "--json"],
      { env, cwd: stateRoot, encoding: "utf8" }
    )
  );

  assert.equal(payload.status, "running");
  // Explicit opt-in must not be overwritten by the empty strict config.
  assert.equal(pollJob(companion, payload.jobId, env, stateRoot).result, "strict=false");
});

test("read-only do defaults to local read-only tools without WebFetch", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("-p")) {
  const tools = args[args.indexOf("--tools") + 1];
  if (tools !== "Read,Glob,Grep") {
    console.error("expected local read-only tools, got " + tools);
    process.exit(2);
  }
  console.log("done");
  process.exit(0);
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const stdout = execFileSync(process.execPath, [companion.pathname, "do", "inspect local code", "--json"], {
    env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot },
    cwd: stateRoot,
    encoding: "utf8"
  });
  const payload = JSON.parse(stdout);

  assert.equal(payload.status, "completed");
  assert.equal(payload.output, "done");
});

test("foreground advise falls back to background on timeout", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("--output-format") && args[args.indexOf("--output-format") + 1] === "stream-json") {
  // The background retry after the foreground timeout.
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "recovered" }));
  process.exit(0);
}
if (args.includes("-p")) {
  // Hang so the companion's timeout fires. Falling through to the exit below
  // would end the process immediately and never exercise the timeout path.
  setTimeout(() => {}, 5000);
} else {
  console.error("unsupported"); process.exit(2);
}
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const env = { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot };
  const stdout = execFileSync(
    process.execPath,
    [companion.pathname, "advise", "--timeout-ms", "50", "check architecture", "--json"],
    { env, cwd: stateRoot, encoding: "utf8" }
  );
  const payload = JSON.parse(stdout);

  assert.equal(payload.status, "running");
  assert.match(payload.claudeSessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-/);
  assert.match(payload.output, /Foreground Claude timed out/);

  const status = execFileSync(process.execPath, [companion.pathname, "status", payload.jobId, "--json"], {
    env,
    cwd: stateRoot,
    encoding: "utf8"
  });
  assert.equal(JSON.parse(status).job.fallbackReason, "foreground-timeout");
});

test("foreground advise can disable timeout background fallback", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("-p")) {
  // Hang so the companion's timeout fires; see the fallback test above.
  setTimeout(() => {}, 5000);
} else {
  console.error("unsupported"); process.exit(2);
}
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const result = spawnSync(
    process.execPath,
    [companion.pathname, "advise", "--timeout-ms", "50", "--no-background-fallback", "slow"],
    {
      env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot },
      cwd: stateRoot,
      encoding: "utf8"
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /timed out/);
});

test("foreground advise prints human output by default", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("-p")) { console.log("human answer"); process.exit(0); }
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const stdout = execFileSync(process.execPath, [companion.pathname, "advise", "check architecture"], {
    env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot },
    cwd: stateRoot,
    encoding: "utf8"
  });

  assert.equal(stdout, "human answer\n");
});

test("rescue runs as a managed task and preserves explicit write mode", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.132 (Claude Code)"); process.exit(0); }
if (args.includes("-p")) {
  if (!args.includes("--permission-mode") || !args.includes("default")) {
    console.error("expected write-capable default permission mode");
    process.exit(2);
  }
  console.log("rescued");
  process.exit(0);
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const env = { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot };
  const stdout = execFileSync(process.execPath, [companion.pathname, "rescue", "--write", "fix the failing test", "--json"], {
    env,
    cwd: stateRoot,
    encoding: "utf8"
  });
  const payload = JSON.parse(stdout);

  assert.match(payload.jobId, /^rescue-/);
  assert.equal(payload.status, "completed");
  assert.equal(payload.output, "rescued");

  const result = execFileSync(process.execPath, [companion.pathname, "result", payload.jobId, "--json"], {
    env,
    cwd: stateRoot,
    encoding: "utf8"
  });
  assert.equal(JSON.parse(result).job.write, true);
});

test("rescue is read-only unless --write is explicit", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.132 (Claude Code)"); process.exit(0); }
if (args.includes("-p")) {
  if (!args.includes("--permission-mode") || !args.includes("plan")) {
    console.error("expected plan permission mode");
    process.exit(2);
  }
  console.log("diagnosis only");
  process.exit(0);
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const env = { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot };
  const stdout = execFileSync(process.execPath, [companion.pathname, "rescue", "diagnose the failure", "--json"], {
    env,
    cwd: stateRoot,
    encoding: "utf8"
  });
  const payload = JSON.parse(stdout);

  assert.match(payload.jobId, /^rescue-/);
  assert.equal(payload.status, "completed");
  assert.equal(payload.output, "diagnosis only");
});

test("do runs a prepared Claude task and preserves explicit write mode", () => {
  const fake = makeFakeClaude(`
const args = process.argv.slice(2);
if (args.includes("-p")) {
  if (!args.includes("--permission-mode") || !args.includes("default")) {
    console.error("expected write-capable default permission mode");
    process.exit(2);
  }
  if (!args.includes("--model") || args[args.indexOf("--model") + 1] !== "sonnet") {
    console.error("expected explicit sonnet model");
    process.exit(2);
  }
  console.log("done");
  process.exit(0);
}
console.error("unsupported"); process.exit(2);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const env = { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot };
  const stdout = execFileSync(
    process.execPath,
    [companion.pathname, "do", "--write", "--model", "sonnet", "implement the prepared task", "--json"],
    { env, cwd: stateRoot, encoding: "utf8" }
  );
  const payload = JSON.parse(stdout);

  assert.match(payload.jobId, /^do-/);
  assert.equal(payload.status, "completed");
  assert.equal(payload.output, "done");
});

test("foreground timeout fails the job without hanging", () => {
  const fake = makeFakeClaude(`
setTimeout(() => {}, 5000);
`);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-state-"));
  const result = spawnSync(process.execPath, [companion.pathname, "advise", "--timeout-ms", "50", "--no-background-fallback", "slow"], {
    env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, CLAUDE_COMPANION_STATE_ROOT: stateRoot },
    cwd: stateRoot,
    encoding: "utf8"
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /timed out/);
});
