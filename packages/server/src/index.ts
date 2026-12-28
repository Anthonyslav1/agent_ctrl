import { resolve } from "node:path";
import { createControlServer } from "./app.js";
import { connectCodexExtra } from "./codexExtra.js";

// `npm run dev` serves the cockpit from its own development server, whose page calls this API.
// That page is accepted only when the service is started for development.
const development = process.argv.includes("--dev");

// A service started for a person checks once a day whether a newer version has been released.
// A development service does not.
const { server, host, port } = await createControlServer({
  codexExtra: await connectCodexExtra(resolve(import.meta.dirname, "../../../data/codex-extra.json"),
    resolve(process.env.AGENT_CONTROL_DATA_DIR ?? "data", "codex-extra-state")),
  checkForUpdates: !development,
  ...(development && !process.env.AGENT_CONTROL_ALLOWED_ORIGINS
    ? { allowedOrigins: ["http://127.0.0.1:5173", "http://localhost:5173"] }
    : {}),
});

server.listen(port, host, () => {
  console.log(`Agent Control System API listening on http://${host}:${port}`);
});
