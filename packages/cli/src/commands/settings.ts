import type { AppState } from "@acs/shared";
import { askPerson, confirm, saidYes, type Context } from "../context.js";
import { UsageError } from "../errors.js";
import { diagnosticLabel } from "../words.js";
import { modeLine, modeOf } from "./overview.js";

export async function settingsLive(ctx: Context): Promise<void> {
  const choice = ctx.args[0];
  if (choice !== "on" && choice !== "off") throw new UsageError("Say which way: agent-ctrl settings live on, or agent-ctrl settings live off");
  const state = await ctx.state();

  if (choice === "on") {
    // Switching connected agents on is the consent to real provider use, so a person gives it at the keyboard.
    if (ctx.flags.yes) {
      throw new UsageError("--yes is not accepted for switching connected agents on. A person confirms it at the terminal.");
    }
    const ready = state.providerDiagnostics.filter((diagnostic) => diagnostic.status === "ready").map((diagnostic) => diagnostic.label);
    const notReady = state.providerDiagnostics.filter((diagnostic) => diagnostic.status !== "ready");
    ctx.say("Live sends approved work to the real agents on this computer and uses their provider usage.");
    ctx.say("A plan still starts only after you read it, and file edits and commands still wait for your approval.");
    ctx.say(`Ready now: ${ready.length ? ready.join(", ") : "none"}.`);
    for (const diagnostic of notReady) ctx.say(`  ${diagnostic.label}: ${diagnosticLabel(diagnostic.status)}`);
    if (!saidYes(await askPerson(ctx, "Switch connected agents on? [y/N] "))) {
      ctx.result({ changed: false, mode: modeOf(state) }, () => ctx.io.out("Nothing was changed."));
      return;
    }
  } else if (!(await confirm(ctx, "Switch connected agents off? Tasks will run as simulations."))) {
    ctx.result({ changed: false, mode: modeOf(state) }, () => ctx.io.out("Nothing was changed."));
    return;
  }

  const updated = await ctx.client.patch<AppState>("/api/settings", { liveExecutionEnabled: choice === "on" });
  ctx.result({ changed: true, mode: modeOf(updated), liveAgentsEnabled: updated.liveAgentsEnabled }, () => {
    ctx.io.out(modeLine(updated));
    if (choice === "off" && updated.liveAgentsEnabled) {
      ctx.io.out("This service was started with AGENT_CONTROL_LIVE_AGENTS=1, which keeps agents connected until it is restarted without it.");
    }
  });
}
