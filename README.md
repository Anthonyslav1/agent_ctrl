# Agent Control

**Your agents. Your control.**

Give a lead agent a job, review its plan, and see which changes need your approval. Try the demo before connecting any coding agents.

## Download the Windows alpha

[**Open the GitHub release and choose your download**](https://github.com/Anthonyslav1/agent_ctrl/releases/tag/v0.1.0)

| Choose | Download | First step |
| --- | --- | --- |
| Desktop for Windows x64 | [Windows installer](https://github.com/Anthonyslav1/agent_ctrl/releases/download/v0.1.0/agent_ctrl-0.1.0-setup.exe) | Run the installer and select **Try a safe demo**. |
| CLI | [CLI package](https://github.com/Anthonyslav1/agent_ctrl/releases/download/v0.1.0/agent-ctrl-0.1.0.tgz) | Install Node.js 22.13 or newer, then follow the commands below. |
| VS Code viewer | [VSIX extension](https://github.com/Anthonyslav1/agent_ctrl/releases/download/v0.1.0/Agent-Control-0.1.0.vsix) | In VS Code, run **Extensions: Install from VSIX** and choose the downloaded file. |

The Windows installer and VSIX are unsigned alpha builds. Windows may show a publisher warning. Check the [published file hashes](https://github.com/Anthonyslav1/agent_ctrl/releases/download/v0.1.0/SHA256SUMS.txt) before installing. The CLI and VSIX are distributed directly through GitHub.

### Run the CLI

In a folder you want to use for a trial, run the following commands. The second command initializes a local CLI workspace for that folder.

```sh
npm install --global https://github.com/Anthonyslav1/agent_ctrl/releases/download/v0.1.0/agent-ctrl-0.1.0.tgz
agent-ctrl status --serve
agent-ctrl tasks list --serve
```

Read the [CLI guide](packages/cli/README.md) to start a supervised task. Keep the service in Safe mode for your first trial.

### See the project in VS Code

Install Node.js 22.13 or newer and VS Code 1.90 or newer. Run **Agent Control: Open Overview** in a trusted local window after initializing the CLI data folder. The extension shows tasks, leads, steps and pending decisions. Start tasks and approve changes through the CLI or desktop. The desktop and standalone CLI keep separate local data. See [connection options](extensions/vscode/README.md).

### Before you enable live work

The film shows a simulation. Live work requires separately installed and authenticated providers. Review changes in a test project first. Report an issue through [GitHub Issues](https://github.com/Anthonyslav1/agent_ctrl/issues) and leave out credentials, private source and local paths.

## Status

This is a Windows-first alpha release candidate. The app is local-only: there are no cloud accounts, team servers, analytics, relays, or mobile clients. The one address it contacts on its own is the project's release feed, once a day, to learn whether a newer version exists. See "New versions".

The core real-provider path has been smoke-tested with Claude Code as Lead, Codex as Worker, and Claude Code as Judge. Antigravity and Ollama have separate opt-in paths and are still provider-dependent.

## Choose how to run a task

Every new task starts in **Supervised** mode. Keep it for one goal that needs a Lead to coordinate Workers and judge the result. Choose **Parallel worktrees** for independent assignments that can start from the same Git commit. The choice applies to this task alone.

To try parallel work in Safe mode, open **New task**, select **Parallel worktrees**, and enter a shared goal such as “Keep checkout totals accurate when a voucher is applied.” Give Codex “Fix the checkout total” with edit access and a second agent “Review discount rounding” with read access. Review the proposed branches and choose **Start**. The review can run while the edit waits for permission. Safe mode simulates both assignments without creating branches or calling providers.

For live work, open the repository root. Assign one to five tasks, choosing each agent and access level. Start creates a branch and Git worktree per assignment under `~/.codex/worktrees` from the reviewed HEAD. Uncommitted files stay in the original folder. If HEAD changes, review a fresh plan. Each worktree has its own history, approvals and single-writer lock. The reviewer sees the original commit, so use Supervised mode for a review that depends on another agent’s edits. You decide which branches to merge and when to remove the worktrees.

## How supervision works

1. Register a project folder.
2. Choose a Lead agent for that project.
3. Describe a task in plain language.
4. Review the plan before any agent session starts.
5. The Lead delegates focused work to available Workers.
6. Workers return results, files, decisions, and blockers.
7. The Lead judges the results and either accepts, retries, synthesizes, or asks for help.
8. The workspace keeps the conversation, changes, approvals, handovers, and decision history together.

The Lead is a coordinator and judge, not always the agent that edits files. Routing considers capability, health, authoritative quota, project policy, and the task intent. An agent that reports no usage figure is never treated as having a limit, and no count of local activity is shown or used in its place.

## Safety model

- The service binds to `127.0.0.1` only, and accepts API requests and event-socket connections only from its own page. See "Deployment in an organization".
- Live provider execution is disabled by default in development.
- A plan starts only after a person has read it and chosen Start. The one way round this, a route for scripts, is switched off unless a person switches it on. See "Plan preview and handovers".
- Reading and analysis can run without a writer lock.
- File edits, state-changing shell commands, package installs, network access, and destructive actions require explicit approval.
- Only one approved mutating action can hold a writer lock per project.
- Demo mode is isolated in memory. It never invokes a provider or writes project files.
- Handover records and decisions are durable, so another agent can continue after a limit, failure, interruption, denial, or manual pause.

## Run from source

Use Node.js 24 LTS and npm.

```bash
npm ci
npm run dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173).

The development server uses:

- Web cockpit: `127.0.0.1:5173`
- Local API: `127.0.0.1:4317`
- SQLite state: `data/control-plane.sqlite`

Live provider execution can be enabled explicitly for a local test:

```bash
AGENT_CONTROL_LIVE_AGENTS=1 npm run dev
```

The setup wizard also requires the user to opt into Live mode. Approvals are still required for mutations and risky actions.

## Windows desktop app

Build the per-user NSIS installer:

```bash
npm run dist:win
```

The installer is created at:

`packages/desktop/release-win/agent_ctrl-0.1.0-setup.exe`

The installer creates Start menu and desktop shortcuts. It keeps application data during upgrades and uninstall by default. Packaged data lives under `%APPDATA%\\agent_ctrl`; development data remains under `data/` unless `AGENT_CONTROL_DATA_DIR` is set.

The desktop shell starts the API on a random loopback port, uses Electron context isolation, disables renderer Node access, and blocks navigation away from the local app. On first launch it can copy an existing development database into the packaged data directory without moving or deleting the original.

Initial alpha installers are unsigned, so Windows SmartScreen may show a warning.

### New versions

Once a day the app asks one address for the latest released version:

`https://api.github.com/repos/Anthonyslav1/agent_ctrl/releases/latest`

It compares the answer with its own version. When a newer one exists, the cockpit shows a quiet notice with the version and a link, and Settings shows the same under About. The link opens the download page in your browser. The app downloads nothing and installs nothing itself.

- The request is a plain read of that address. It carries no account, no cookie, no token, no identifier of you or of your computer, and not the version you are running. As with any request, the service that answers sees the network address it came from.
- The check is made at most once in 24 hours, and the time of the last one is kept in `update-check.json` in the data folder, so restarting the app does not repeat it. A check that fails or is slow shows nothing and is not repeated until the next day.
- The check is not made while the Demo is showing, by a service started with `npm run dev`, or by the service the command-line tool runs with `--serve`.
- To turn it off, switch off `Check for new versions` under About in Settings. An organization turns it off for every user with `"updateCheck": "blocked"` in the policy file, after which the switch reads "Managed by your organization".
- `AGENT_CONTROL_UPDATE_URL` names another address to ask, for an organization that publishes its own builds. It must be an HTTPS address. The answer is JSON with the version in `tag_name` or `version` and, optionally, the download page in `html_url`. A page on another site than the one asked is ignored, and the project's release page is offered instead.

The update check follows stable GitHub releases. Visit the release page directly for prereleases.

## First launch

The resumable setup wizard guides a new user through:

1. Trying the safe Demo or starting real setup.
2. Choosing a project with the native folder picker.
3. Checking Codex, Claude Code, Antigravity, and Ollama.
4. Choosing a Lead and optional Workers.
5. Running a read-only connection test and consenting to Live mode.

Provider cards use plain states:

- `Ready`
- `Sign in required`
- `Not installed`
- `App is closed`
- `Unavailable`

Technical command output stays behind `Details`. Missing folders can be relocated or removed from agent_ctrl without deleting their files.

### Keyboard

`Ctrl+O` opens a folder, `Ctrl+N` starts a new task, `Ctrl+,` opens Settings and `Ctrl+B` shows or hides the task list.

Escape closes the topmost open panel, Settings before Task info, and gives focus back to the button that opened it. It does not close a panel while you are typing in a field that holds text or choosing from a list, so nothing typed is lost. While a panel is open, Tab stays inside it.

## Provider behavior

| Provider | Managed path | Mutation behavior | Usage signal |
| --- | --- | --- | --- |
| Codex | Local Codex app-server when available | Approval-gated managed mutation | App-server `account/rateLimits/read` |
| Claude Code | `claude -p` with managed, isolated turns | Approval-gated managed mutation | Provider quota only when a supported signal is configured |
| Antigravity | Official `agy --print --sandbox` read-only turns and local quota RPC | Read-only. A step that edits is continued by Codex or Claude Code | First-party grouped quota by model family |
| Ollama | Local `/api/chat` tool-calling loop | Read tools may run; writes, commands, and network pause for approval | Local runtime state, not account quota |

Claude managed turns are kept apart from the user's own Claude Code setup, so user-level memories, hooks, and stale project context do not add work outside the approved agent_ctrl task. When `ANTHROPIC_API_KEY` is set they run with `--bare`. Without a key they run with `--setting-sources=`, `--strict-mcp-config`, and `--disable-slash-commands`, because `--bare` accepts only an API key and does not read a Claude plan sign-in. Installed Claude Code plugins still load in that second mode. Attached skills are injected as structured workflow guidance.

All work happens inside agent_ctrl. Antigravity reviews and answers here like the other agents, and agent_ctrl never opens it in a window of its own. When a step that edits files falls to Antigravity, the step stops and a continuation is offered to an agent that can edit.

Antigravity quota is shown by group. For example, Gemini can remain available while the Claude/GPT group is exhausted. Those groups are never flattened into one misleading top-level meter.

The Changes tab does not depend on what an agent reports. Before every step that may edit files agent_ctrl reads the state of the project folder, and when the step ends, whether it finished, failed or was stopped, it lists the files that were added, changed or deleted, each with a diff and the tag `Workspace detected`. In a Git project this uses `git status` and only reads: nothing is staged, committed or written to the repository, work that was uncommitted before the step is not counted, and files that Git ignores are left out. In a folder without Git the files are compared one by one, leaving out `node_modules`. A file over 256 KB, or one that is not text, is listed without its contents. A change that an agent reports with its own diff is tagged `Agent reported` and is not listed twice. A link is listed as a link and what it points at is never read. Git is run with the repository's hooks, file-system monitor and outside comparison tools switched off, and when the repository's own settings name a program to run on file contents, Git is not used at all and the files are compared one by one. A step that changes more than 100 files lists the first 100 and says how many more may have changed.

## Quota and routing

Only `provider` and `configured` quota sources affect warnings or routing. A usage card holds usage figures and nothing else: the app keeps no count of the turns it has seen an agent take, because such a count looks like a usage figure and is not one.

Every usage figure carries the time it was read, and one set of rules decides how old a figure may be:

| Rule | Limit |
| --- | --- |
| Figures are read again while a turn is running, a cockpit is connected or the command line is following a task | every 2 minutes |
| Figures are read again when Task info opens, a cockpit connects, or a continuation is saved, if they are older than | 30 seconds |
| A plan is built with figures no older than | 5 seconds |
| A figure is kept and shown after a read that was not answered | 10 minutes, or until its reset time when it showed nothing left |

The figures are also read when the service starts, and `Check agents again` reads at once and repeats the readiness checks. One read runs at a time. Polling stops when the last turn ends and nobody is connected. A continuation is routed again if a new read changes the choice.

The card says the age in one way: "Read 2 min ago." A read that is not answered does not turn a known figure into an unknown one, and the kept figure is never shown as current: its card carries the tag `EARLIER` and reads "Read 6 min ago. The latest read was not answered." When the limit above has passed the card shows no figure. A figure that showed nothing left is kept until its reset time, so an exhausted agent is not planned for as if it might have usage.

A supervised plan runs in order. The request for a helper's edit is shown as soon as the plan starts, and it can be allowed at once: the helper then starts when the Lead has finished its brief, not before. Until then the writer lock stays free.

Codex reads authoritative windows from the local app-server protocol. Antigravity reads the first-party local language-server RPC when the app is running. If a provider-native signal is unavailable, the usage card shows no figure rather than guessing.

A Codex account has a 5-hour limit and a weekly limit, and it can be used only while both have usage left. The usage card and the routing use the limit with less left, under the name `5-hour limit` or `Weekly limit`, with that limit's own reset time. An account whose weekly limit is spent is out of usage even when its 5-hour limit is untouched.

**Automatic handover starts at 10% remaining or below in either reported window.** The warning threshold is separate. On a fresh provider or configured reading, agent_ctrl looks for another ready agent on the project team with the required access and confirmed capacity, or a suitable local model. Ordinary profile aliases share a login. Use the Codex account settings below to connect independent logins.

- An active read can switch once the outgoing agent stops. Without a qualified replacement the current read can finish.
- A writer already editing gets to finish its turn. If the provider refuses the turn, agent_ctrl collects available changes and releases the writer lock before another agent can edit.
- A pending edit moves to a fresh approval. Review the replacement agent and choose **Allow once** to let it write. Permissions never carry over.
- If a step cannot start or continue, its handover records the blocker. Use **Check agents again** after capacity returns and review the continuation.

### Rotate between Codex accounts

Open **Settings → Codex accounts**. Codex 1 uses your current CLI login. For each additional account choose **Sign in**, finish the Codex browser sign-in with a different account and choose **Refresh accounts**. You can connect up to five accounts including the first. **Disable** removes a slot from rotation and keeps its login on this computer. **Use saved** reconnects a previously disabled slot. Finish or recover active work before changing a slot.

Enabling an extra slot opts Codex tasks on this computer into account rotation across projects. Use only accounts authorized for the project's code, conversation and handover context. Each extra slot has a separate Codex app-server and `CODEX_HOME` under `~/.agent_ctrl/codex-accounts/<slot>`. The native CLI handles sign-in. Account credentials stay out of Agent Control's database and exports.

Every usage refresh checks each enabled slot separately. An active Codex turn reporting a low balance triggers an immediate refresh. Regular polling also runs every two minutes while a turn is active. A fresh reading of **10% remaining or less** in either the five-hour or weekly window triggers handover. For example, when Codex 2 reaches 10% weekly, the app checks 3, 4, 5 and then 1. The next account must have a distinct, verified ChatGPT sign-in and more than 10% in **both** windows. Missing, duplicate and unanswered readings cannot supply capacity. A shared manual Codex percentage cannot stand in for these checks.

The receiving account gets a fresh session on the same step and worktree, with the handover summary and decisions. Active writes finish their current turn. A replacement writer always waits for a new approval. If every Codex account is unavailable, pending work pauses with a checkpoint. After a reset choose **Check agents again** and review the continuation. With no extra slots enabled, the usual team handover rules apply.

### Use existing Codex Extra sign-ins

For the local source build, put `codex-extra.json` in the ignored `data` folder at the repository root. A packaged desktop build reads it from the desktop user-data folder. Set `AGENT_CONTROL_CODEX_EXTRA_CONFIG` to select a different file explicitly. Only profile names belong in this file.

```json
{ "version": 1, "profiles": ["team-a", "team-b", "team-c", "team-d", "team-e"] }
```

Choose two to five distinct profiles. The order sets the rotation, including slot 1. The app uses the native CLI from your trusted Codex Extra installation and its existing sign-ins. On Windows the default locations are `%USERPROFILE%\Documents\CodexExtra` and `%LOCALAPPDATA%\CodexExtra`. Override them with `CODEX_EXTRA_INSTALL` and `CODEX_EXTRA_DATA` if needed. Only point the installation variable at a trusted copy because Agent Control loads its local provider module.



### Reading the usage cards

Each usage card in Task info carries one tag and says what it means. `LIVE` is a figure reported by the agent's own service, with a line saying when it was read, such as "Read 2 min ago." `EARLIER` is a figure the service reported before its latest read went unanswered. `MANUAL` is a figure set through the configuration below. `UNKNOWN` means the agent does not report how much usage is left, which is the case for Claude Code and Ollama unless a figure is configured. Bars show the percentage remaining and, when the provider sends it, the time the window resets. In Demo mode the cards are tagged `DEMO` and the figures are made up.

The figure an agent's own service reports is always the one used. A configured figure stands in only for an agent whose service reports none. When both exist, the card shows the service's figure and says that the configured one is not used.

To provide a configured signal for a provider that does not expose a local quota API:

```bash
AGENT_CONTROL_LIMIT_CLAUDE_REMAINING=50 npm run dev
```

Or configure several adapters together:

```bash
AGENT_CONTROL_LIMITS_JSON='{"claude":{"remainingPercent":50,"window":"5h"},"codex":{"remainingPercent":80},"antigravity":{"usedPercent":20}}' npm run dev
```

Supported configured fields include:

- `AGENT_CONTROL_LIMIT_<ADAPTER>_REMAINING`
- `AGENT_CONTROL_LIMIT_<ADAPTER>_USED`
- `AGENT_CONTROL_LIMIT_<ADAPTER>_THRESHOLD`
- `AGENT_CONTROL_LIMIT_<ADAPTER>_RESET_AT`
- `AGENT_CONTROL_LIMIT_<ADAPTER>_WINDOW`

Adapters are `CLAUDE`, `CODEX`, and `ANTIGRAVITY`. The default warning threshold is `50`; override it with `AGENT_CONTROL_LIMIT_THRESHOLD`.

A `THRESHOLD` moves the warning line whichever figure is used, the provider's or the configured one. If `AGENT_CONTROL_LIMITS_JSON` cannot be read, it is ignored, the provider's figures stay, and the usage card says that the setting was ignored.

Provider probes are enabled by default and bounded by timeouts. Disable them for deterministic local tests with:

```bash
AGENT_CONTROL_PROVIDER_PROBES=0 npm run dev
```

Useful provider probe settings:

```bash
AGENT_CONTROL_CODEX_BINARY=C:\\path\\to\\codex.exe
AGENT_CONTROL_CODEX_RPC_TIMEOUT_MS=8000
AGENT_CONTROL_ANTIGRAVITY_SIDECAR_PORT=12345
AGENT_CONTROL_ANTIGRAVITY_LS_PORT=12346
AGENT_CONTROL_ANTIGRAVITY_RPC_TIMEOUT_MS=8000
```

## Projects, profiles, and skills

Projects are registered local roots. Each project has its own tasks, sessions, approvals, handovers, decisions, and writer lock. Registering or removing a project never deletes its files.

Agent profiles sit above adapters. A project's Lead is a preference and source of judgment, not an unconditional override: capability, health, quota, and safety still win. The worker pool can be changed per project from Task info, and the Lead for new tasks from Settings. The worker count has no control in the app; it is set through the project API.

The Skill Library scans configured local roots, including repo-vendored `.claude/skills/gstack`. Skills attach workflow guidance to a task or step; they do not bypass approvals or execute scripts blindly. An attached skill gives the agent its name and short description, not its full text.

Ollama profiles are opt-in. Local models are discovered through Ollama's `/api/tags`; tool calls are mediated inside the selected project root.

## Plan preview and handovers

The preferred task flow is:

```text
Create task -> Review plan -> Approve plan -> Lead turn -> Staged Workers -> Lead verdict
```

Preview a task before sessions are created:

```http
POST /api/tasks/preview
POST /api/task-previews/:id/approve
POST /api/task-previews/:id/cancel
```

The preview shows the Lead, each Worker step and the agent chosen for it, the agents that were left out and why, a warning when a chosen agent has no usage left, and whether the plan includes a step that can edit files.

One route, `POST /api/tasks`, builds a plan and starts it in a single request, so nobody reads the plan first. It exists for scripts and is switched off by default.

- While it is off the route answers 403 with the code `SCRIPTED_PLAN_START_OFF` and says where to switch it on. The cockpit and the command-line tool never use it.
- A person switches it on in Settings, with "Let scripts start a plan without showing it to you". A restored backup and the setup wizard cannot switch it on, and switching it on or off is written to the audit log.
- What it can do: start the plan, so the Lead's reading turn and other steps that only read may run. Each such start is recorded as "Plan approved automatically for an API caller" in the task's decisions and in the audit log.
- What it cannot do: allow anything. A step that edits files or runs commands still raises its own request and waits for a person, as in any other task. It is refused while the Demo is showing.
- An organization blocks it with `"scriptedPlanStart": "blocked"` in the policy file.

When work stops because of a limit, failure, interruption, denial, or manual pause, agent_ctrl records:

- What was completed.
- What remains.
- Decisions and rationale.
- Blockers and affected files.
- The suggested next provider.
- The next instruction and, for usage handovers, the reason for switching. An automatic read can continue on its own. Edits always need permission.

Agents are asked to emit concise `DECISION:` and `HANDOVER:` lines for material choices and unfinished work.

## Backup, export, and recovery

From Settings:

- Download a versioned full backup.
- Restore a backup after a check of its version and basic shape. The state it replaces is saved first, in the `backups` folder of the app's data folder.
- Export one project's tasks, conversations, approvals, handovers, and decisions.
- Export a privacy-safe feedback bundle.
- Restore or permanently delete archived task records.

From an open task:

- `Archive` moves the task out of the list. It is refused while the task is working or waiting for you.
- `Stop` ends the working agent's turn. For Claude Code that means the agent's process and every process it started. For Codex it means the turn and the turns of any sub-agent Codex started on its own. The task is marked as interrupted, the steps planned after the stopped one do not start, and one continuation is saved.
- `Recover` stops every agent on the task and cancels requests that are waiting for you.

A continuation after `Stop` or `Recover` is offered to the same agent, with the same rights the stopped step had: a step that could only read is continued without edit rights. The continued step takes the place of the stopped one, so the steps planned after it still run. Closing agent_ctrl also stops an agent that is working.

Feedback bundles do not contain prompts, project files, file contents, tokens, credentials, or raw provider authentication data.

To recover a stuck task, choose `Recover`. agent_ctrl cancels stale execution, releases orphaned writer locks, records a checkpoint, and prepares a safe continuation.

## Deployment in an organization

agent_ctrl is a single-user desktop app with no server component. There is no sign-on to configure: the person using it is the signed-in Windows user, and that name is written into every audit entry.

### Protection of the local service

The local service listens on `127.0.0.1`, which every program and every browser tab on the machine can reach. It therefore refuses:

- any request whose `Host` header is not a loopback name, which stops a page that has pointed its own domain at `127.0.0.1`;
- any API request whose `Origin` is not the app's own page;
- any API request the browser marks as cross-site, or as coming from another page on this machine that sends no `Origin`;
- any connection to the event socket that fails the same checks.

These checks cover every request except a plain read of the cockpit's own files, however the path is written. A request for `/API/state` is not answered.

The desktop app also creates a random secret at each launch, hands it to its own window as an HTTP-only cookie, and requires it on every API request and on the event socket. Another program, or another person signed in to the same machine, cannot call the service without it.

When the app is run from source there is no secret. `npm run dev` accepts the development server's own page on `127.0.0.1:5173`; `npm start` accepts no page but its own. Set `AGENT_CONTROL_ALLOWED_ORIGINS` to name other pages, and `AGENT_CONTROL_SESSION_TOKEN` to require a secret, after which no other page is accepted at all. The secret is removed from the environment the agents are started with.

Without a secret, any program running on the machine as the same user can call the service, and that includes an agent the app has started. Use the desktop app, or set a secret, wherever that matters.

The agents' programs are looked up from a system folder, never from the folder the service was started in or from a project folder. A program that a project carries under an agent's name is not found and not run.

### Organization policy

An administrator can place a policy file where only administrators can write:

- Windows: `%ProgramData%\agent_ctrl\policy.json`
- Other systems: `/etc/agent_ctrl/policy.json`

`AGENT_CONTROL_POLICY_FILE` names a second file. Its rules are added to the machine-wide file and can only tighten it: something is allowed only when both files allow it.

```json
{
  "liveExecution": "blocked",
  "allowedAgents": ["codex", "claude"],
  "allowedProjectRoots": ["C:/work"],
  "exports": "blocked",
  "updateCheck": "blocked",
  "scriptedPlanStart": "blocked"
}
```

Every field is optional.

- `liveExecution: "blocked"` keeps connected agents switched off. Tasks run as simulations, and neither Settings, the setup wizard, a restored backup nor `AGENT_CONTROL_LIVE_AGENTS` can switch them on.
- `allowedAgents` lists the agents that may be used. Any other agent is shown as unavailable, is never offered to the planner, cannot be chosen by hand in a plan, and cannot be started.
- `allowedProjectRoots` lists the folders that projects must sit inside. A folder elsewhere cannot be added, and a project registered earlier in such a folder can no longer be planned for or run in.
- `exports: "blocked"` stops project exports and full backups. The feedback bundle and the audit log can still be downloaded.
- `updateCheck: "blocked"` stops the daily check for a newer version, so the app contacts no address of its own accord. The switch in Settings is shown as managed and cannot be turned on.
- `scriptedPlanStart: "blocked"` keeps the route `POST /api/tasks` refused, so no plan starts on this computer without a person reading it. The route answers 403 with `POLICY_SCRIPTED_PLAN_START_BLOCKED`, and the switch in Settings is shown as managed and cannot be turned on.

A policy file that exists and cannot be read is treated as the strictest policy: agents stay off, exports are blocked, the check for a newer version is not made and no plan starts without a person reading it. The same holds for a setting the app does not know. A value it cannot use is read as the stricter one: `"liveExecution": "block"` blocks, and an `allowedAgents` that is not a list allows no agent. Settings shows a "Managed by your organization" section listing what is enforced and naming any such problem.

The folder rule follows links: a link or junction inside an allowed folder that leads outside it is refused.

The policy binds the app as installed. A person who can replace or modify the app on their own machine is outside what a file can enforce, and needs the operating system's own controls.

### Audit log

Every approval, refusal, plan, change of agent, stop, recovery, handover and Lead verdict is appended to `audit\audit.jsonl` in the app's data folder, together with project additions and removals, deleted task records, exports, restored backups and changes to the connected-agents switch. Each entry carries the time, the signed-in user and the hash of the entry before it.

- Settings has `Check the audit log`, which recomputes the chain and reports the first entry that was edited, removed or put out of order. `GET /api/audit/verify` returns the same result.
- A line cut off by a crash while it was being written is skipped and counted. The entries around it must still follow one another, so the check stays meaningful.
- Entries stay when a task record is deleted from the app.
- The Demo's practice actions are not written to the audit log. While the Demo is showing, the service refuses every request that would plan or start work on a real project, with `DEMO_ACTIVE`, whoever sends it.
- The log can contain task titles and command text. It is not covered by the privacy rules that apply to the feedback bundle.

The check finds damage and an entry that was edited, removed or reordered while the rest of the file was left as it was. The hashes carry no secret, so it is not proof against a person who can write the file and rewrites every hash after the change, replaces the whole file, or cuts entries from the end. An organization that needs that guarantee should forward the file to a store the user cannot write to.

### Data kept on the computer

Everything the app stores is in one data folder:

- the installed desktop app: `%APPDATA%\agent_ctrl`;
- a service run from source: `data` in the folder it was started in;
- anywhere else when `AGENT_CONTROL_DATA_DIR` names a folder.

The folder holds:

- `control-plane.sqlite`: projects and their folder paths, tasks, the prompts you wrote, the agents' replies, approvals, handovers, decisions, and the file differences shown in the Changes tab;
- `audit\audit.jsonl`: the audit log;
- `backups`: the state that a restored backup replaced;
- `update-check.json`: the time of the last check for a newer version and the version it found.

The desktop app's window keeps its own cache in the same folder.

None of this is encrypted. It is protected by your operating-system account, in the same way that Codex and Claude Code keep their own session histories and sign-in as plain files in your user profile. Another person signed in to the same computer under a different account cannot read it without administrator rights, and a person or program running as you can. An organization that needs the data protected when a computer is lost or its disk is removed should rely on full-disk encryption, such as BitLocker.

agent_ctrl holds no provider sign-in of its own. Each agent keeps its sign-in where its own tool keeps it. The session secret that protects the local service is created in memory at each launch of the desktop app and is never written to disk: it is not in the database, the audit log, a backup, or the window's stored cookies. A secret you set yourself through `AGENT_CONTROL_SESSION_TOKEN`, or keep in a file for the command-line tool, is yours to protect.

### What is not provided

- The Windows installer is not code-signed.
- There is no automatic update. The app tells you when a newer version exists and you install it by running the newer installer.
- There is no central console. Policy is one file per machine, distributed with the organization's own tooling.
- The app does not encrypt the data it keeps. See "Data kept on the computer".
- The desktop app's per-launch secret is covered by server tests. The hand-off of that secret to the app window has not yet been exercised in a packaged build.

## API reference

Core endpoints include:

```text
GET  /api/health
POST /api/usage/refresh
GET  /api/state
POST /api/projects
POST /api/tasks/preview
POST /api/task-previews/:id/approve
POST /api/tasks      off by default, see "Plan preview and handovers"
POST /api/sessions/:id/message
POST /api/sessions/:id/interrupt
GET  /api/skills
GET  /api/ollama/models
POST /api/approvals/:id/approve
POST /api/approvals/:id/deny
POST /api/handovers/:id/continue
GET  /api/audit/verify
GET  /api/audit/export
GET  /api/events     WebSocket event stream
```

The full route surface is implemented in `packages/server/src/app.ts` and the shared request/state shapes live in `packages/shared`.

## Verification

Normal checks keep live providers disabled:

```bash
npm run typecheck
npm test
npm run build
npm run test:e2e
npm run dist:win
```

Opt-in real-provider smoke tests:

```bash
npm run smoke:agents
npm run smoke:orchestration
```

The exploratory first-run QA pass is:

```bash
npx tsx scripts/real-user-qa.ts
```

The automated tests use isolated projects. Live provider smoke tests are separate and may use your provider credits.

## Repository map

```text
packages/server   Local API, orchestration, adapters, SQLite persistence
packages/web      React cockpit, onboarding, settings, selectors
packages/shared   Shared state, task, approval, quota, and adapter types
packages/desktop  Electron shell and Windows packaging
scripts           Development, smoke, browser, and QA runners
packages/cli      CLI source and standalone package builder
extensions/vscode VS Code task viewer and VSIX builder
```

## License and contributions

This repository is currently an alpha project. Provider CLIs and local protocols remain subject to their own terms and availability. Changes should preserve localhost-only behavior, explicit mutation approval, project-scoped locks, and privacy-safe diagnostics.
