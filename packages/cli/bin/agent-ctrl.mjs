#!/usr/bin/env node
// The CLI is TypeScript run in place, like the service it talks to.
import { register } from "tsx/esm/api";

register();
await import("../src/main.ts");
