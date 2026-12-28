# agent-ctrl

`agent-ctrl` is the command-line client for agent_ctrl. It drives the same workflow as the cockpit from a terminal: open a project folder, describe a task, read the plan, start it, answer the requests the agents raise, and read the Lead's verdict.

It talks to the local service over the same HTTP routes and event socket the cockpit uses, so a task started in one can be followed in the other.

## Installation

### From GitHub Releases

```bash
npm install --global https://github.com/Anthonyslav1/agent_ctrl/releases/download/v0.1.0/agent-ctrl-0.1.0.tgz
agent-ctrl status --serve
```

The package needs Node.js 22.13 or later. It carries the local service, so `--serve` works with nothing else installed. The agents themselves (Codex, Claude Code, Antigravity, Ollama) are installed and signed in separately.

### From the repository

The CLI is a workspace package in this repository and runs from source, like the service.

```bash
npm ci
```

After the install, `agent-ctrl` is linked into the repository's `node_modules/.bin`:

```bash
npx agent-ctrl status
```

Two other ways to run it need no link:

```bash
npm run cli -- status
node packages/cli/bin/agent-ctrl.mjs status
```

The examples below write `agent-ctrl` for whichever form you use.

## Connection

By default the CLI talks to a service that is already running.

| Option | Environment variable | Default |
| --- | --- | --- |
| `--url <address>` | `AGENT_CONTROL_URL` | `http://127.0.0.1:4317` |
| `--token-file <path>` | `AGENT_CONTROL_SESSION_TOKEN` | none |
| `--serve` | | off |
| `--data-dir <path>` | `AGENT_CONTROL_DATA_DIR` | see below |

`npm run dev` and `npm start` serve the API on `127.0.0.1:4317`, which is the default address. The desktop app cannot be reached from the command line: it listens on an address chosen at each launch and requires a secret it gives only to its own window. Use `--serve` beside it.

The address must be on this computer. `127.0.0.1`, `localhost` and `[::1]` are accepted and anything else is refused, because the session secret is sent to the address you give.

When the service was started with a session secret, give the CLI the same value in one of two ways: set `AGENT_CONTROL_SESSION_TOKEN`, or keep the secret on the first line of a file and pass `--token-file <path>`. A file named on the command line is used in preference to the environment variable. The CLI sends the secret in the `x-agent-ctrl-token` header on every request and on the event socket. It is never printed: `status` reports only whether one is being sent.

The secret cannot be given on the command line itself. Other programs on the computer can read a command line, and that includes an agent the service has started. `--token` is refused with a message that names the two ways above.

A token file that does not exist is refused. On systems other than Windows, so is a file that other users can read: make it readable by you alone, for example with `chmod 600`. On Windows, keep the file in your own profile folder.

If nothing answers at the address, the CLI says so and suggests `--serve`.

### Service inside the command

`--serve` starts the service inside the command, on a free loopback port, and stops it when the command ends. Use it when no app is running.

```bash
agent-ctrl status --serve
agent-ctrl task new "Add a usage note to the README" --serve
```

- State is kept in a data folder, so the next `--serve` command sees the same projects, tasks and requests. The folder is `--data-dir`, then `AGENT_CONTROL_DATA_DIR`, then `agent_ctrl-cli` under your application data folder (`%APPDATA%` on Windows, `~/Library/Application Support` on macOS, `~/.local/share` elsewhere).
- The first run on an empty data folder registers the folder you ran it from as the first project.
- The service is given a random secret for the length of the command, so no other program on the computer can call it meanwhile.
- One `--serve` command at a time can use a data folder. A second one is refused until the first ends.
- Commands that set agents to work (`task new`, `approval allow`, `task follow`) follow the task until it needs you, because the work would stop with the service.
- Do not point `--data-dir` at the data folder of an app that is running. The service writes its state as a whole, and two services on one folder overwrite each other.
- The organization policy file on the computer applies, as it does for the app.

A new data folder starts in Safe mode.

## A first task

```bash
agent-ctrl projects open C:\work\my-app
agent-ctrl task new "Add a usage note to the README"
```

`task new` prints the plan and asks before anything starts:

```text
Plan for: Add a usage note to the README
Project:  my-app (C:\work\my-app)
Lead:     Codex leads and checks the result.
Helpers:
  1. Build the change
     Agent: Codex (can edit files, after your approval)
     Returns: A concise implementation result, changed areas, verification performed, and blockers.
     Why: Codex is available for this step.
  2. Double-check the result
     Agent: Antigravity (reads only)
     Returns: An independent review of the worker result and remaining risk.
     Why: Antigravity is available for this step.
Not used: Antigravity cannot edit files here.

Files:    This plan includes a step that can edit files. You are asked once, before that step starts. If you allow it, the agent can edit files and run commands in this folder until the step ends.
Warnings:
  - Safe mode is on, so this run is a simulation and nothing is sent to an agent. To run real agents: agent-ctrl settings live on
Nothing has started yet.

Start this plan? Type "start" to begin, or "cancel" to drop it:
```

After Start, the step that edits files waits for you:

```bash
agent-ctrl approvals list
agent-ctrl approval allow apr_694c9618126d430a
agent-ctrl task show task_9c3331ad53314553
```

An id can be shortened to its first characters when that is unambiguous.

## Commands

### Overview

| Command | What it does | Example |
| --- | --- | --- |
| `status` | The service address, Safe mode or Live, the current project, what is waiting for you, and the organization policy in force. | `agent-ctrl status` |
| `agents` | Each agent's readiness, sign-in state, whether it can edit or only review, and its usage. `--refresh` checks the agents again first. | `agent-ctrl agents --refresh` |

Usage carries the same tags as the cockpit. `LIVE` is a figure reported by the agent's own service, shown with its age in the cockpit's words, such as "Read 2 min ago." `EARLIER` is a figure the service reported before its latest read went unanswered. `MANUAL` is a figure set in configuration, used only when the agent's service reports none. `UNKNOWN` means the agent does not report how much usage is left. Usage that an agent reports by model family is listed by family and never merged into one figure. An agent that reports no usage is shown with no figure: no count of local activity stands in for one.

### Projects

| Command | What it does | Example |
| --- | --- | --- |
| `projects list` | Registered folders. `*` marks the project new tasks go to. | `agent-ctrl projects list` |
| `projects open <path>` | Registers a folder and makes it the current project. The path must be a full path. A relative path is refused by the service. | `agent-ctrl projects open C:\work\my-app` |
| `projects use <id>` | Chooses the project new tasks go to. | `agent-ctrl projects use proj_default` |
| `projects remove <id>` | Takes a project out of agent_ctrl. The folder and its files are not touched. | `agent-ctrl projects remove proj_3f2a` |

### Tasks

| Command | What it does | Example |
| --- | --- | --- |
| `task new "<request>"` | Creates the plan preview and prints the Lead, each helper step and its agent, whether the plan edits files, and any warnings. Then asks Start or Cancel. `--helpers <n>` caps the number of helpers and `--project <id>` picks another project. | `agent-ctrl task new "Fix the failing date test"` |
| `tasks list` | Tasks in the current project, with the request or handover each one waits on. `--all` covers every project and `--archived` includes archived tasks. | `agent-ctrl tasks list` |
| `task show <id>` | The steps, the conversation, the Lead's verdict, reported file changes, and the one thing waiting for you with the command for it. | `agent-ctrl task show task_9c33` |
| `task follow <id> "<message>"` | Sends a follow-up to the Lead as a question that cannot change files. With `--edit` the message may change files, so it becomes a request that waits for your approval. `--session <id>` sends it to another agent on the task. | `agent-ctrl task follow task_9c33 "Which file changed?"` |
| `task stop <id>` | Stops the agents that are working on the task. | `agent-ctrl task stop task_9c33` |
| `task recover <id>` | Stops every agent on the task, cancels requests that are waiting for you, and saves a checkpoint to continue from. | `agent-ctrl task recover task_9c33` |
| `task archive <id>` | Moves a finished task out of the list. The service refuses while the task is working or waiting for you. | `agent-ctrl task archive task_9c33 --yes` |

### Requests and handovers

| Command | What it does | Example |
| --- | --- | --- |
| `approvals list` | Requests that are waiting for you. `--all` includes answered ones. | `agent-ctrl approvals list` |
| `approval allow <id>` | Prints who is asking, what will happen, in which folder, what the action can touch, and whether it is real or simulated. Then asks before allowing it once. | `agent-ctrl approval allow apr_694c` |
| `approval deny <id>` | Refuses a request. The step does not run and the task pauses. `--reason` records why. | `agent-ctrl approval deny apr_694c --reason "Wrong folder"` |
| `handover continue <id>` | Prepares the next step of a paused task for the suggested agent. No agent runs yet: the step waits for your approval. | `agent-ctrl handover continue hnd_9866` |
| `handover dismiss <id>` | Leaves a paused task as it is. | `agent-ctrl handover dismiss hnd_9866 --yes` |

Handover ids appear in `tasks list` and `task show`.

### Events, audit and settings

| Command | What it does | Example |
| --- | --- | --- |
| `watch [taskId]` | Streams events from the service until you press Ctrl+C. With a task id it shows that task only. | `agent-ctrl watch task_9c33` |
| `audit verify` | Recomputes the audit chain and reports the first entry that was edited, removed or put out of order. Exits with 1 when the log does not check out. | `agent-ctrl audit verify` |
| `audit export [file]` | Writes the audit log to a file, or prints it when no file is named. An existing file is not overwritten. | `agent-ctrl audit export audit.jsonl` |
| `settings live on` | Switches connected agents on. From then on approved work reaches the real agents and uses their provider usage. | `agent-ctrl settings live on` |
| `settings live off` | Switches connected agents off. Tasks run as simulations. | `agent-ctrl settings live off --yes` |

### Options for every command

| Option | Meaning |
| --- | --- |
| `--json` | Prints the result as JSON on standard output. Questions, the plan and progress go to standard error. |
| `--yes`, `-y` | Answers yes to a confirmation that changes nothing in a project folder. |
| `--wait` | After `task new`, `approval allow` or `task follow`, follows the task until it needs you or finishes. |
| `--help`, `-h` | Lists the commands and options. |
| `--version`, `-v` | Prints the version. |

## Safety rules the CLI keeps

The CLI adds no way around the rules of the app.

- A plan starts only after a person has read it. `task new` prints the plan and waits for Start. `--yes` is refused for it, and so is a run with no interactive terminal, before any plan is created. Any answer other than Start cancels the plan.
- A request is allowed only by a person who has read it. `approval allow` prints what will happen and asks every time. There is no flag that approves file changes or commands, `--yes` is refused, and piped input is not taken as an answer.
- Starting a plan does not allow its steps. A step that can edit files still raises its own request.
- Switching connected agents on is a person's decision too. `settings live on` asks at the terminal and refuses `--yes`.
- `--yes` is accepted only where nothing in a project folder changes: `approval deny`, `task recover`, `task archive`, `handover continue`, `handover dismiss`, `projects remove` and `settings live off`. Without it those commands ask first.
- Safe mode and Demo mode never reach an agent. In Safe mode the plan and each request say that the run is a simulation. While the app is showing the Demo, `task new`, `task follow` and `handover continue` are refused, by the CLI and by the service itself.
- The session secret is never printed, in normal output, in `--json` output or in errors.
- Text that an agent or a request wrote is printed without control characters, so it cannot repaint a line you are about to answer. Under `--json` those characters are written as escapes and the data is unchanged.
- The CLI only talks to a service on this computer.
- Removing a project never deletes its folder.

## Errors and exit codes

When the service refuses something, the CLI prints the service's `error` and, when there is one, its `recoveryAction`:

```text
Error: This task is still working or waiting for you.
What to do: Stop the task or answer its request, then archive it.
```

With `--json` the same fields are printed on standard error as one JSON object with `error`, `code` and `recoveryAction`.

| Exit code | Meaning |
| --- | --- |
| 0 | Done. Declining a confirmation is also 0: nothing was changed, as asked. |
| 1 | The service refused the request, could not be reached, or the audit log did not check out. |
| 2 | The command line was wrong, or a rule above refused it. |
| 130 | Interrupted with Ctrl+C. |

## Tests

```bash
npm run typecheck -w @acs/cli
npm run test -w @acs/cli
```

The tests start the real service in the test process with fixed agent statuses, provider probes off, connected agents off, port 0 and a temporary data folder, so no provider is ever called. Confirmations are fed through a stand-in for the terminal. One test file builds the npm package and runs it as plain JavaScript.

## Publishing

The workspace package is private and runs TypeScript in place, so it is not what goes to npm. The published package is built from it:

```bash
npm run cli:build
```

This writes `packages/cli/dist/npm`, which holds the CLI and the local service compiled to JavaScript, this README, and a `package.json` of its own. Its only dependencies are `express` and `ws`. The build stops if any other third-party module ends up in the bundle, so a new dependency of the service has to be added to the list in `scripts/build-npm.mjs`.

The name, description, license and supported Node.js version of the published package are set in `npm/package.template.json`. The version comes from `packages/cli/package.json` and must match `VERSION` in `src/cli.ts`.

Package the compiled CLI with `npm pack ./packages/cli/dist/npm` from the repository root. The alpha is distributed as a GitHub release asset.
