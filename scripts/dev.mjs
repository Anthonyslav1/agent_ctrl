import { spawn } from "node:child_process";

const children = [
  {
    name: "server",
    command: "npm",
    args: ["run", "dev", "-w", "@acs/server"],
  },
  {
    name: "web",
    command: "npm",
    args: ["run", "dev", "-w", "@acs/web"],
  },
];

const isWindows = process.platform === "win32";
let shuttingDown = false;

function prefix(name, chunk) {
  const lines = chunk.toString().split(/\r?\n/);
  for (const line of lines) {
    if (line.trim().length > 0) {
      console.log(`[${name}] ${line}`);
    }
  }
}

const processes = children.map(({ name, command, args }) => {
  const child = spawn(isWindows ? (process.env.ComSpec ?? "cmd.exe") : command, isWindows ? ["/d", "/c", command, ...args] : args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });

  child.stdout.on("data", (chunk) => prefix(name, chunk));
  child.stderr.on("data", (chunk) => prefix(name, chunk));
  child.on("exit", (code) => {
    if (!shuttingDown) {
      shuttingDown = true;
      console.log(`[dev] ${name} exited with ${code ?? 0}; stopping remaining processes`);
      stopAll();
      process.exit(code ?? 0);
    }
  });

  return child;
});

function stopAll() {
  for (const child of processes) {
    if (!child.killed) {
      child.kill("SIGTERM");
    }
  }
}

process.on("SIGINT", () => {
  shuttingDown = true;
  stopAll();
});

process.on("SIGTERM", () => {
  shuttingDown = true;
  stopAll();
});
