import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer as createNetServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { app, BrowserWindow, dialog, shell } from "electron";
import { createControlServer } from "../../server/src/app.js";
import { connectCodexExtra } from "../../server/src/codexExtra.js";
import type { AgentKind, ProviderConnectionAction } from "@acs/shared";

let mainWindow: BrowserWindow | undefined;
let controlServer: Awaited<ReturnType<typeof createControlServer>>["server"] | undefined;

app.setName("agent_ctrl");
app.setAppUserModelId("ai.agentctrl.desktop");

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) app.quit();

app.on("second-instance", () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

app.whenReady().then(startDesktop).catch((reason: unknown) => {
  // Without this the app would fail with no window and no message.
  dialog.showErrorBox(
    "agent_ctrl could not start",
    `${reason instanceof Error ? reason.message : String(reason)}\n\nClose this message and open agent_ctrl again. If it still does not start, restart the computer and try once more.`,
  );
  app.exit(1);
});

async function startDesktop(): Promise<void> {
  const dataDir = app.getPath("userData");
  mkdirSync(dataDir, { recursive: true });
  await offerLegacyImport(dataDir);

  const webDistPath = app.isPackaged
    ? join(process.resourcesPath, "web")
    : resolve(app.getAppPath(), "../web/dist");
  const port = await reservePort();
  // Other programs and other signed-in users can reach a loopback port. Only this window is given the secret.
  const sessionToken = randomBytes(32).toString("hex");
  const config = app.isPackaged ? join(dataDir, "codex-extra.json") : resolve(app.getAppPath(), "../../data/codex-extra.json");
  const control = await createControlServer({
    codexExtra: await connectCodexExtra(config, join(dataDir, "codex-extra-state")),
    cwd: process.cwd(),
    dataDir,
    port,
    sessionToken,
    appVersion: app.getVersion(),
    checkForUpdates: true,
    webDistPath,
    folderSelector: async () => {
      const result = await dialog.showOpenDialog(mainWindow!, {
        title: "Open a project folder",
        properties: ["openDirectory", "createDirectory"],
      });
      return result.canceled ? undefined : result.filePaths[0];
    },
    providerActionHandler: handleProviderAction,
  });
  controlServer = control.server;
  await new Promise<void>((resolveListen, rejectListen) => {
    control.server.once("error", rejectListen);
    control.server.listen(port, "127.0.0.1", resolveListen);
  });

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 760,
    minHeight: 560,
    backgroundColor: "#181818",
    show: false,
    title: "agent_ctrl",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged,
    },
  });
  mainWindow.removeMenu();
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(`http://127.0.0.1:${port}`)) event.preventDefault();
  });
  mainWindow.once("ready-to-show", () => mainWindow?.show());
  await mainWindow.webContents.session.cookies.set({
    url: `http://127.0.0.1:${port}`,
    name: "agent_ctrl_session",
    value: sessionToken,
    httpOnly: true,
    sameSite: "strict",
  });
  await mainWindow.loadURL(`http://127.0.0.1:${port}`);
}

app.on("window-all-closed", () => {
  controlServer?.close();
  if (process.platform !== "darwin") app.quit();
});

async function offerLegacyImport(dataDir: string): Promise<void> {
  const destination = join(dataDir, "control-plane.sqlite");
  const legacy = process.env.AGENT_CONTROL_LEGACY_DB ?? resolve(process.cwd(), "data", "control-plane.sqlite");
  if (existsSync(destination) || !existsSync(legacy) || destination === legacy) return;
  const result = await dialog.showMessageBox({
    type: "question",
    buttons: ["Import existing data", "Start fresh"],
    defaultId: 0,
    cancelId: 1,
    title: "Existing agent_ctrl data found",
    message: "Bring your current projects and task history into the desktop app?",
    detail: "The original database will be copied and left untouched.",
  });
  if (result.response !== 0) return;
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(legacy, destination);
}

function reservePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createNetServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

const installUrls: Partial<Record<AgentKind, string>> = {
  codex: "https://developers.openai.com/codex/cli/",
  claude: "https://code.claude.com/docs/en/installation",
  antigravity: "https://antigravity.google/docs/cli-getting-started",
  ollama: "https://ollama.com/download",
};

async function handleProviderAction(
  adapterId: AgentKind,
  action: ProviderConnectionAction,
): Promise<{ launched: boolean; instructions?: string }> {
  if (action === "install") {
    const url = installUrls[adapterId];
    if (!url) return { launched: false, instructions: "Open the provider's official installation page, then check again." };
    await shell.openExternal(url);
    return { launched: true, instructions: "The official installation page opened in your browser. Return here and check again when installation finishes." };
  }

  if (action === "open_app" && adapterId === "antigravity") {
    const executable = join(process.env.LOCALAPPDATA ?? "", "Programs", "Antigravity", "Antigravity.exe");
    if (existsSync(executable)) {
      const error = await shell.openPath(executable);
      return error
        ? { launched: false, instructions: "Open Antigravity from the Start menu, then check again." }
        : { launched: true, instructions: "Antigravity is opening. Wait until it finishes starting, then check again." };
    }
    return { launched: false, instructions: "Open Antigravity from the Start menu, then check again." };
  }

  if (action === "sign_in") {
    const command = adapterId === "codex"
      ? { binary: "codex", args: ["login"] }
      : adapterId === "claude"
        ? { binary: "claude", args: [] }
        : undefined;
    if (!command) return { launched: false, instructions: `Open ${adapterId} and finish signing in, then check again.` };
    if (process.platform === "win32") {
      const child = spawn("cmd.exe", ["/d", "/c", "start", "", "cmd.exe", "/k", command.binary, ...command.args], {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      });
      child.unref();
    } else {
      return { launched: false, instructions: `Run ${command.binary} ${command.args.join(" ")} in a terminal, then check again.`.trim() };
    }
    return { launched: true, instructions: "A sign-in window opened. Complete sign-in there, then choose Check again." };
  }

  return { launched: false };
}
