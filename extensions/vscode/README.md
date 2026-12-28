# Agent Control for VS Code

Open Agent Control in the Activity Bar or run **Agent Control: Open Overview**. Inspect tasks, select a lead and its steps, see pending approvals, or use **Show CLI Output** for the unmodified text from `agent-ctrl tasks list`. The extension is a viewer. Starting work, approving changes and assigning agents stay in the desktop app and CLI.

## Connect
- Use the existing local CLI data folder by default. Use **Agent Control: Open CLI Data Folder** for a different folder containing `control-plane.sqlite`. Use a closed CLI database, never a running desktop app's database. The CLI starts its own local service for each query, so it can initialize or migrate the database. Back up older data before opening.
- Use **Agent Control: Use Default CLI Data** to remove this choice. For a running Agent Control service, change **Agent Control › Connection** to `service` and start VS Code with the service's normal CLI environment. Never place session tokens in project settings.
- Requires a trusted local VS Code window, VS Code 1.90+ and Node.js 22.13+. Use **Agent Control › Node Path** for a nonstandard Node installation.
- Press Refresh for new results. The first eight tasks load expanded detail data. Click an older task to load its details.
- The project overview uses the CLI's active project. A folder open in VS Code does not change that selection. Local queries suppress provider probes. Results and CLI output stay on the machine. CLI output may include private local paths.

## Build from the repository

Run `npm ci`, then `npm run vscode:build` from the repository root. The installer is created in `dist/`. The extension includes the CLI and requires a separate Node.js installation. This preview is distributed on GitHub.
