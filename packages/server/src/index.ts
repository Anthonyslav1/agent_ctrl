import { createControlServer } from "./app.js";

const { server, host, port } = await createControlServer();

server.listen(port, host, () => {
  console.log(`Agent Control System API listening on http://${host}:${port}`);
});
