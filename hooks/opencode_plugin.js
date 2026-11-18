/**
 * AgentsLight OpenCode plugin
 *
 * Drives the shared AgentsLight menu-bar light from OpenCode lifecycle events.
 * This is a drop-in for the standalone `opencode-status-light` plugin: instead of
 * calling a bundled opencode CLI, it calls the shared `agents-light` CLI so every
 * OpenCode session lands in ~/.agents-status-light/sessions and shows up in the
 * single AgentsLight window alongside Claude and Codex.
 *
 * OpenCode 2.x loads a plugin definition ({ id, setup }) and exposes events as
 * { type, data }. Older 1.18.29+ releases use the `server()` hook object below.
 * Installed to ~/.config/opencode/plugins/status-light.js.
 */

import { spawn } from "node:child_process";
import { access, constants, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const CLI =
  process.env.AGENTS_STATUS_LIGHT_CLI ||
  join(homedir(), ".agents-status-light", "bin", "agents-light");
const APP_PATH = join(homedir(), "Applications", "AgentsLight.app");
const LAUNCH_LOCK = join(homedir(), ".agents-status-light", ".opencode-launch-lock");
const LAUNCH_COOLDOWN_MS = 10_000;
const APP_RUNNING_CACHE_TTL_MS = 5_000;
const NO_LAUNCH = process.env.AGENTS_STATUS_LIGHT_NO_LAUNCH === "1";

// Each OpenCode process gets its own stable session id so multiple concurrent
// instances do not overwrite each other's status light. Using process.pid keeps
// the id stable even if the plugin module is loaded more than once.
const SESSION_ID = process.env.OPENCODE_SESSION_ID || process.pid.toString();

const RUNNING = "OpenCode is working";
const DONE = "OpenCode turn completed";
const DEBOUNCE_MS = 150;

let currentState = null;
let currentStreaming = false;
let lastToolTime = 0;
let awaitingUserInput = false;

// Debounce CLI writes so a burst of events (e.g. streaming tokens + tool calls)
// coalesces into a single subprocess spawn instead of one per event.
let pendingCall = null;
let debounceTimer = null;
let appRunningCache = null;

async function isAppRunning() {
  const now = Date.now();
  if (appRunningCache && now - appRunningCache.at < APP_RUNNING_CACHE_TTL_MS) {
    return appRunningCache.value;
  }
  try {
    const child = spawn("/usr/bin/pgrep", ["-x", "AgentsLight"], { stdio: "pipe" });
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d; });
    await new Promise((resolve) => child.on("close", resolve));
    const value = child.exitCode === 0;
    appRunningCache = { value, at: now };
    return value;
  } catch {
    return false;
  }
}

async function ensureAppRunning() {
  if (NO_LAUNCH) return;
  if (await isAppRunning()) return;

  try {
    const s = await stat(LAUNCH_LOCK);
    if (Date.now() - s.mtimeMs < LAUNCH_COOLDOWN_MS) return;
  } catch {
    // lock does not exist
  }

  try {
    let cmd;
    try {
      await access(APP_PATH, constants.F_OK);
      cmd = ["/usr/bin/open", "-g", APP_PATH];
    } catch {
      cmd = ["/usr/bin/open", "-g", "-a", "AgentsLight"];
    }
    const child = spawn(cmd[0], cmd.slice(1), { stdio: "ignore", detached: true });
    child.unref();
  } catch {
    // Best-effort: ignore launch failures.
  }

  try {
    await writeFile(LAUNCH_LOCK, "");
  } catch {
    // ignore
  }
  appRunningCache = { value: true, at: Date.now() };
}

function callCli(state, message, isStreaming = false) {
  pendingCall = { state, message, isStreaming };
  if (debounceTimer) return;

  debounceTimer = setTimeout(() => {
    const call = pendingCall;
    pendingCall = null;
    debounceTimer = null;
    if (!call) return;

    const args = [
      call.state,
      "--session", SESSION_ID,
      "--source", "opencode",
      "--message", call.message,
      "--quiet",
    ];
    if (call.isStreaming) args.push("--streaming");

    try {
      const child = spawn(CLI, args, { stdio: "ignore" });
      child.on("error", () => {
        // Best-effort: do not let status-light failures break OpenCode.
      });
      // Avoid leaving defunct/zombie processes if the parent never waits.
      child.unref();
    } catch {
      // Best-effort: do not let status-light failures break OpenCode.
    }
  }, DEBOUNCE_MS);
}

async function setState(state, message, isStreaming = false) {
  if (awaitingUserInput && state !== "waiting" && state !== "error") {
    return;
  }
  if (currentState === state && currentStreaming === isStreaming && state !== "running") {
    return;
  }
  currentState = state;
  currentStreaming = isStreaming;
  callCli(state, message, isStreaming);
}

async function handleToolStart() {
  const now = Date.now();
  if (currentState === "waiting") {
    // User just replied; resume running.
    await setState("running", RUNNING);
  } else if (currentStreaming || now - lastToolTime > 2000) {
    await setState("running", RUNNING);
  }
  lastToolTime = now;
}

// OpenCode 2 puts event payloads in `data`; 1.x used `properties`.
function eventData(event) {
  if (event && typeof event.data === "object" && event.data !== null) {
    return event.data;
  }
  return event?.properties || {};
}

function shorten(value, max = 44) {
  const line = String(value ?? "").trim().split(/\r?\n/)[0];
  if (!line) return "";
  return line.length > max ? line.slice(0, max - 3) + "..." : line;
}

function approvalMessage(data) {
  const action = shorten(data?.action || data?.tool || data?.name, 24);
  return action ? `Approval needed: ${action}` : "Approval needed";
}

function errorMessage(data, fallback) {
  return shorten(data?.error?.message || data?.message, 44) || fallback;
}

/**
 * Map one OpenCode event to a status-light transition.
 *
 * Kept pure so the V2 event shapes can be tested without spawning the CLI.
 */
export function eventStatus(event) {
  const type = event?.type;
  const data = eventData(event);

  switch (type) {
    case "session.created":
      return { state: "running", message: RUNNING, ensureApp: true };

    case "session.status": {
      const status = data?.status?.type;
      if (status === "idle") {
        return { state: "done", message: DONE, finish: true };
      }
      if (status === "retry") {
        return { state: "running", message: "Retrying..." };
      }
      return { state: "running", message: RUNNING };
    }

    case "session.execution.started":
      return { state: "running", message: RUNNING };

    case "session.execution.succeeded":
      return { state: "done", message: DONE, finish: true };

    case "session.execution.failed":
      return { state: "error", message: errorMessage(data, "OpenCode error"), finish: true };

    case "session.execution.interrupted":
      return { state: "done", message: "OpenCode interrupted", finish: true };

    case "session.step.streamed":
    case "session.text.delta":
    case "session.reasoning.delta":
      // Model is actively streaming output → blink blue.
      return { state: "running", message: RUNNING, streaming: true };

    // OpenCode 1.x streaming event, kept for the V1 server entrypoint.
    case "message.part.updated":
      return { state: "running", message: RUNNING, streaming: true };

    case "session.tool.called":
      return { toolStart: true };

    case "session.tool.success":
      return { state: "running", message: RUNNING };

    case "session.tool.failed":
      return { state: "error", message: errorMessage(data, "Tool failed"), finish: true };

    case "session.retry.scheduled":
      return { state: "running", message: "Retrying..." };

    case "session.compaction.started":
      return { state: "running", message: "Compacting context" };

    case "session.compaction.ended":
      return { state: "running", message: RUNNING };

    case "session.compaction.failed":
      return { state: "error", message: errorMessage(data, "Compaction failed"), finish: true };

    case "session.shell.started":
      return { state: "running", message: "OpenCode shell" };

    case "session.shell.ended":
      return { state: "running", message: RUNNING };

    case "permission.asked":
      return { state: "waiting", message: approvalMessage(data), awaiting: true };

    case "permission.replied":
      return { state: "running", message: RUNNING, awaiting: false };

    case "form.created": {
      const title = shorten(data?.form?.title, 32);
      return {
        state: "waiting",
        message: title ? `Question: ${title}` : "Question",
        awaiting: true,
      };
    }

    case "form.replied":
    case "form.cancelled":
      return { state: "running", message: RUNNING, awaiting: false };

    // OpenCode 1.x error and question events, kept for the V1 entrypoint.
    case "session.error": {
      const tool = shorten(data?.tool || data?.name, 24);
      return {
        state: "error",
        message: tool ? `Tool failed: ${tool}` : "Tool failed",
        finish: true,
      };
    }

    case "question.asked":
    case "question.v2.asked": {
      const header = shorten(data?.questions?.[0]?.header || data?.header, 32);
      return {
        state: "waiting",
        message: header ? `Question: ${header}` : "Question",
        awaiting: true,
      };
    }

    case "question.replied":
    case "question.rejected":
    case "question.v2.replied":
    case "question.v2.rejected":
      return { state: "running", message: RUNNING, awaiting: false };

    case "session.idle":
      // Idle means OpenCode is ready and waiting for the next user prompt.
      return { state: "done", message: DONE, finish: true };

    default:
      return null;
  }
}

async function handleEvent(event) {
  const status = eventStatus(event);
  if (!status) return;

  if (status.ensureApp) await ensureAppRunning();
  if (status.toolStart) {
    await handleToolStart();
    return;
  }
  if (status.awaiting !== undefined) awaitingUserInput = status.awaiting;
  if (status.finish) awaitingUserInput = false;
  await setState(status.state, status.message, status.streaming === true);
}

export const StatusLightPlugin = {
  id: "agentslight.status-light",

  // OpenCode 2.x: register an event subscription and return a cleanup function.
  setup(ctx) {
    void ensureAppRunning();

    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          await handleEvent(event);
        }
      } catch {
        // The subscription ends when the plugin unloads.
      }
    })();

    return () => controller.abort();
  },

  // OpenCode 1.18.29+: the V1 server entrypoint. V2 ignores it.
  async server() {
    return {
      event: async ({ event }) => {
        await handleEvent(event);
      },
      "tool.execute.before": async () => {
        await handleToolStart();
      },
    };
  },
};

export default StatusLightPlugin;
