import type { AppState, Project } from "@acs/shared";
import { ApiError } from "../client.js";
import { confirm, pick, type Context } from "../context.js";
import { UsageError } from "../errors.js";
import { agentName, formatTime, table } from "../words.js";

function listed(state: AppState, includeRemoved: boolean): Project[] {
  return state.projects.filter((project) => includeRemoved || project.status !== "archived");
}

export async function projectsList(ctx: Context): Promise<void> {
  const state = await ctx.state();
  const projects = listed(state, ctx.flags.all);
  ctx.result(
    projects.map((project) => ({ ...project, active: project.id === state.activeProjectId })),
    () => {
      if (!projects.length) {
        ctx.io.out("No folder is open. Open one with: agent-ctrl projects open <full path>");
        return;
      }
      for (const line of table(
        ["", "ID", "NAME", "LEAD", "STATE", "LAST OPENED", "FOLDER"],
        projects.map((project) => [
          project.id === state.activeProjectId ? "*" : "",
          project.id,
          project.name,
          state.agentProfiles.find((profile) => profile.id === project.primaryAgentProfileId)?.label ?? agentName(project.primaryAgentProfileId),
          project.status === "missing" ? "Folder missing" : project.status === "archived" ? "Removed" : "Open",
          formatTime(project.lastOpenedAt),
          project.rootPath,
        ]),
      )) {
        ctx.io.out(line);
      }
      ctx.io.out("");
      ctx.io.out("* is the project new tasks go to.");
    },
  );
}

export async function projectsOpen(ctx: Context): Promise<void> {
  const rootPath = ctx.args[0];
  if (!rootPath) throw new UsageError("Give the full path to the folder: agent-ctrl projects open <full path>");
  let project: Project;
  try {
    project = await ctx.client.post<Project>("/api/projects", { rootPath });
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "NESTED_PROJECT") throw error;
    ctx.say(error.message);
    if (!(await confirm(ctx, "Register both folders?"))) {
      ctx.result({ opened: false }, () => ctx.io.out("Nothing was opened."));
      return;
    }
    project = await ctx.client.post<Project>("/api/projects", { rootPath, confirmNested: true });
  }
  // Opening a folder makes it the project new tasks go to, as it does in the app.
  await ctx.client.post<AppState>(`/api/projects/${project.id}/activate`);
  ctx.result({ opened: true, project }, () => {
    ctx.io.out(`Opened ${project.name} (${project.id}).`);
    ctx.io.out(`Folder: ${project.rootPath}`);
    ctx.io.out("New tasks go to this project.");
  });
}

export async function projectsUse(ctx: Context): Promise<void> {
  const state = await ctx.state();
  const project = pick(listed(state, false), ctx.args[0], "project", "projects list");
  await ctx.client.post<AppState>(`/api/projects/${project.id}/activate`);
  ctx.result({ activeProject: project }, () => ctx.io.out(`New tasks now go to ${project.name} (${project.rootPath}).`));
}

export async function projectsRemove(ctx: Context): Promise<void> {
  const state = await ctx.state();
  const project = pick(listed(state, false), ctx.args[0], "project", "projects list");
  ctx.say(`This takes ${project.name} out of agent_ctrl. The folder ${project.rootPath} and its files are not touched.`);
  if (!(await confirm(ctx, "Remove this project from agent_ctrl?"))) {
    ctx.result({ removed: false }, () => ctx.io.out("Nothing was removed."));
    return;
  }
  const removed = await ctx.client.post<Project>(`/api/projects/${project.id}/remove`);
  ctx.result({ removed: true, project: removed }, () => {
    ctx.io.out(`Removed ${removed.name} from agent_ctrl. Its folder was not touched.`);
  });
}
