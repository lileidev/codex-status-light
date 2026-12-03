# AgentsLight

A macOS menu-bar and floating status light for coding-agent task state. One
light serves **Claude Code**, **Codex** (OpenAI), **OpenCode**, and the
**DeepSeek Harness (DSH)** from shared state.

| State | Color | Meaning |
|---|---|---|
| `running` | Blue (solid) | An agent is running normally |
| `running` | Blue (blinking) | An agent is actively streaming output |
| `waiting` | Yellow | An agent needs input or approval |
| `done` | Green | The turn completed / idle |
| `error` | Red | A tool failed or the task was marked blocked |

## Build and run

```sh
swift build -c release
swift run AgentsLight
```

To package a launchable menu-bar app under `~/Applications`:

```sh
scripts/package_app.sh
open "$HOME/Applications/AgentsLight.app"
```

Open the menu-bar item and choose **Show floating light** to keep the panel above
other windows after closing it. The floating light opens automatically when the
app launches.

Closing the panel with its × button hides it but keeps AgentsLight running in the
menu bar (so the menu item always works). The panel re-opens by itself when a new
agent session or turn starts, or when an agent starts waiting for approval or
reports an error — routine status refreshes never re-open a panel you closed.

## Install agent integrations

The shared CLI, state directory, and hooks live under `~/.agents-status-light/`.
Each agent's installer adds its own integration (a command hook for Claude/Codex,
an OpenCode plugin, or a DSH session-log watcher), so one app serves every agent.

Only **interactive** sessions are shown: the Claude and Codex hooks skip any
invocation whose parent process is not `claude`/`codex`. Because Obsidian and
editors spawn a *real* `claude` binary, the Claude hook also walks Claude's own
ancestry and skips sessions embedded inside a host app (Obsidian, VS Code,
Copilot, an SDK harness) or CI, so only user-terminal sessions surface.
OpenCode uses a real process PID (auto-pruned on exit), and DSH sessions use an
activity window (see below), so neither needs a parent-process filter.

### Claude Code

```sh
python3 scripts/install_claude.py
```

Merges a `hooks` block into `~/.claude/settings.json` (after a timestamped
backup), registering `SessionStart`, `UserPromptSubmit`, `PermissionRequest`,
`Notification`, `PostToolUse`, and `Stop` to drive the light.

### Codex

```sh
python3 scripts/install.py
```

Copies the shared CLI and the Codex hook under `~/.agents-status-light`, merges
`~/.codex/hooks.json`, and removes any legacy login LaunchAgent. The app is now
launched automatically when Codex starts or processes a command.

If you prefer the old login auto-launch behavior, pass `--launch-agent`:

```sh
python3 scripts/install.py --launch-agent
```

After installation, restart the agent and use `/hooks` (Claude) or `/hooks`
(Codex) to review and trust the new command hooks. Hooks automatically track
turn start, permission requests, tool errors, and turn completion.

Codex has no hook for the answer to a permission prompt itself. When the prompt
appears the hook therefore starts a small background watcher: it switches the
light back to blue as soon as the approved command starts running (or, for
approvals without a shell command such as `write_stdin`, as soon as the tool
output appears), instead of waiting for the next Codex event.

Approvals that Codex resolves itself — auto-review (`approvals_reviewer =
"auto_review"`) or `approval_policy = "never"` — usually show no prompt, but
auto-review can still escalate a risky request to the user. For those requests
the hook waits up to five seconds for the command or tool output to start. If it
starts, the reviewer resolved the approval and the light stays blue; if nothing
starts, the hook treats it as a real prompt and turns yellow. The session's
recorded settings decide auto-review; `~/.codex/config.toml` is only a fallback
when the rollout has no settings.

### OpenCode

```sh
python3 scripts/install_opencode.py
```

Copies `hooks/opencode_plugin.js` to
`~/.config/opencode/plugins/status-light.js`. The plugin targets OpenCode 2.x's
`{ id, setup }` definition and also keeps the `server()` entrypoint for OpenCode
1.18.29+. It subscribes to the server event stream (`permission.asked`,
`form.created`, `session.execution.*`, `session.idle`, ...) and drives the shared
CLI; no LLM tool call is involved. OpenCode watches the plugin directory and
reloads it automatically. If your installed plugin is the old function-style
export, OpenCode reports `Plugin must export a default definition with an id and
an effect or setup function`; re-running the installer upgrades it in place.

### DeepSeek Harness (DSH)

DSH has no command hook like Codex/Claude, so instead this project watches DSH's
durable session logs directly. DSH persists every session as a zstd-compressed
JSONL file under `$DSH_HOME/sessions/<workspace>/<session>/` whose name is
generation-tagged: `session.jsonl.zstd` (format v0) or `session.vN.jsonl.zstd`
for later format generations (`session.v3.jsonl.zstd` today), and DSH appends
only to the newest generation, so the watcher reads that one;
`hooks/dsh_status_light.py` tails those logs and writes one status file per DSH
session into the shared state directory, so each root (parent) DSH session shows
up as its own row (tagged with DeepSeek's blue whale icon, rendered from
`Sources/AgentsLight/Resources/dsh-whale.png`); **subagent** sessions (those with
a `parentSession`) are skipped so a task with many subagents doesn't clutter the
light with extra rows. No modification of DSH itself is
required. The DSH watcher also launches the status-light app automatically (like
the Claude/Codex hooks) whenever a DSH session is active, so a session you start
from the DSH web GUI still lights up even if the app wasn't open.

Agent rows with an official brand mark display their real logo instead of an SF
Symbol: Claude rows use the Claude app icon (`Sources/AgentsLight/Resources/claude-logo.png`),
Codex rows use the OpenAI blossom (`Sources/AgentsLight/Resources/openai-logo.png`),
and DSH rows use DeepSeek's whale (`Sources/AgentsLight/Resources/dsh-whale.png`).

```sh
python3 scripts/install_dsh.py           # install + LaunchAgent watcher
python3 scripts/install_dsh.py --no-launch   # install only; run the watcher by hand
```

The login LaunchAgent keeps the watcher running; to run it manually:

```sh
~/.agents-status-light/hooks/dsh_status_light.py
```

State mapping: a DSH `user/message`, `turn/start`, `step/start`, or `tool/call`
turns the light blue; a **deep dive** (`reasoning-chunks` with no visible output
after it) labels the turn "DSH is deep diving" instead of looking idle; an
unanswered `ask_user_question`/`request_user_input` tool call or a pending sandbox
approval (`approval/asked` with no matching `approval/decided`) turns it yellow; a
`turn/end` reported with an error/blocked reason turns it red; a `turn/end` with
a completed reason, or a turn that goes quiet, turns green.

Note: DSH's v3/v4 durable log no longer persists the per-chunk stream events
(`assistant/chunk`, `reasoning-chunks`) that older logs carried, so streaming is
inferred from the step lifecycle instead: an open `step/start` (until that step's
`assistant/message` or first `tool/call`) keeps the row blinking, and a running
tool shows solid blue. Rows that never ran a turn read idle rather than running.
State colors remain accurate.

Only **recently active** DSH sessions are shown: a DSH session whose log has not
been written for `DSH_ACTIVE_WINDOW_SECONDS` seconds (default 180, i.e. 3
minutes) has its status row removed, so old DSH sessions are pruned automatically
and don't clutter the light — only the sessions you're actually working in stay
visible. A session with an **open turn** (a user prompt with no `turn/end` yet,
e.g. a long silent deep dive) is held much longer (`DSH_DEEP_HOLD_SECONDS`,
default 1800 i.e. 30 minutes) so a deep-diving window doesn't vanish from the
light while the model is still thinking; once the turn ends it ages out on the
normal 3-minute window.

## Manual CLI

```sh
# Update status manually
~/.agents-status-light/bin/agents-light waiting \
  --session manual --message "Need architecture approval"

# Indicate the assistant is actively streaming output
~/.agents-status-light/bin/agents-light running \
  --session manual --message "Streaming..." --streaming

# Clear a session
~/.agents-status-light/bin/agents-light --clear --session manual
```

Set `AGENTS_STATUS_LIGHT_DIR` to use a different state directory for tests.