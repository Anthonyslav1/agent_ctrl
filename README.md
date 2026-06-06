# Agent Control System

A local-first control plane for supervising Codex, Claude Code, and Antigravity agent sessions from one localhost cockpit.

## Run

```bash
npm install
npm run dev
```

The server binds to `127.0.0.1:4317`. The web cockpit runs at `http://127.0.0.1:5173`.

Live agent execution is disabled by default. Set `AGENT_CONTROL_LIVE_AGENTS=1` before starting the server to let approved turns invoke supported local CLIs.
