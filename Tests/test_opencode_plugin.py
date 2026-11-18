import os
import pathlib
import shutil
import subprocess
import tempfile
import textwrap
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "hooks" / "opencode_plugin.js"

HARNESS = """\
import plugin, { eventStatus } from "./plugin.mjs";

function fail(code, message) {
  console.error(message);
  process.exit(code);
}

if (!plugin || typeof plugin !== "object") {
  fail(1, "default export is not a definition object");
}
if (typeof plugin.id !== "string" || plugin.id.length === 0) {
  fail(2, "definition is missing an id");
}
if (typeof plugin.setup !== "function") {
  fail(3, "definition is missing a setup function");
}
if (typeof plugin.server !== "function") {
  fail(4, "definition is missing the V1 server hook");
}

const cases = [
  [
    { type: "session.execution.started", data: { sessionID: "s" } },
    { state: "running", message: "OpenCode is working" },
  ],
  [
    { type: "session.status", data: { sessionID: "s", status: { type: "busy" } } },
    { state: "running", message: "OpenCode is working" },
  ],
  [
    { type: "session.status", data: { sessionID: "s", status: { type: "idle" } } },
    { state: "done", message: "OpenCode turn completed" },
  ],
  [
    { type: "permission.asked", data: { sessionID: "s", action: "bash", resources: ["rm -rf /tmp/x"] } },
    { state: "waiting", message: "Approval needed: bash" },
  ],
  [
    { type: "permission.replied", data: { sessionID: "s", requestID: "p", reply: "once" } },
    { state: "running", message: "OpenCode is working" },
  ],
  [
    { type: "session.execution.succeeded", data: { sessionID: "s" } },
    { state: "done", message: "OpenCode turn completed" },
  ],
  [
    { type: "session.idle", data: { sessionID: "s" } },
    { state: "done", message: "OpenCode turn completed" },
  ],
  [
    { type: "form.created", data: { form: { title: "Pick one" } } },
    { state: "waiting", message: "Question: Pick one" },
  ],
  [
    { type: "session.execution.failed", data: { sessionID: "s", error: { type: "x", message: "boom" } } },
    { state: "error", message: "boom" },
  ],
  [
    { type: "message.part.updated", properties: {} },
    { state: "running", message: "OpenCode is working", streaming: true },
  ],
  [
    { type: "session.error", properties: { tool: "bash" } },
    { state: "error", message: "Tool failed: bash" },
  ],
  [
    { type: "question.asked", properties: { questions: [{ header: "Choose" }] } },
    { state: "waiting", message: "Question: Choose" },
  ],
  [
    { type: "session.tool.called", data: { sessionID: "s", id: "t" } },
    { toolStart: true },
  ],
];

for (const [event, expected] of cases) {
  const got = eventStatus(event);
  if (!got) fail(5, "no status for " + event.type);
  for (const key of Object.keys(expected)) {
    if (got[key] !== expected[key]) {
      fail(6, event.type + " " + key + ": " + String(got[key]) + " != " + String(expected[key]));
    }
  }
}

if (eventStatus({ type: "unknown.event", data: {} }) !== null) {
  fail(7, "unknown event should return null");
}

const ctx = {
  event: {
    async *subscribe() {},
  },
};
const cleanup = plugin.setup(ctx);
if (typeof cleanup !== "function") {
  fail(8, "setup did not return a cleanup function");
}
cleanup();

const hooks = await plugin.server();
if (typeof hooks.event !== "function" || typeof hooks["tool.execute.before"] !== "function") {
  fail(9, "V1 server hooks are incomplete");
}

console.log("ok");
"""


class OpenCodePluginTests(unittest.TestCase):
    def test_v2_definition_and_event_mapping(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node is required for the OpenCode plugin test")

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            shutil.copyfile(PLUGIN, root / "plugin.mjs")
            (root / "harness.mjs").write_text(HARNESS, encoding="utf-8")

            env = dict(os.environ)
            env["AGENTS_STATUS_LIGHT_NO_LAUNCH"] = "1"
            result = subprocess.run(
                [node, str(root / "harness.mjs")],
                cwd=root,
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(
                result.returncode,
                0,
                f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}",
            )
            self.assertIn("ok", result.stdout)


if __name__ == "__main__":
    unittest.main()
