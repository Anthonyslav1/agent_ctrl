import { chromium, type Page } from "@playwright/test";
import type { AdapterStatus, AgentKind } from "@acs/shared";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createControlServer } from "../packages/server/src/app.js";

type Issue = {
  severity: "critical" | "high" | "medium" | "low";
  title: string;
  evidence: string;
  userImpact: string;
  suggestion: string;
};

const cwd = process.cwd();
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = resolve(cwd, ".gstack", "qa-reports", `real-user-${runId}`);
const screenshotDir = join(outDir, "screenshots");
mkdirSync(screenshotDir, { recursive: true });

const issues: Issue[] = [];
const consoleErrors: string[] = [];
const networkErrors: string[] = [];
let expectedValidationResponse = false;

process.env.AGENT_CONTROL_PROVIDER_PROBES = "0";
process.env.AGENT_CONTROL_LIVE_AGENTS = "0";

const control = await createControlServer({
  cwd,
  dataDir: resolve(tmpdir(), `agent-ctrl-real-user-${runId}`),
  port: 5173,
  webDistPath: resolve(cwd, "packages", "web", "dist"),
  adapterStatuses: deterministicStatuses(),
});

await new Promise<void>((resolveReady) => {
  control.server.listen(control.port, control.host, resolveReady);
});

const baseUrl = `http://${control.host}:${control.port}`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1366, height: 820 } });
page.on("console", (msg) => {
  if (msg.type() === "error" && !(expectedValidationResponse && msg.text().includes("status of 400"))) consoleErrors.push(msg.text());
});
page.on("pageerror", (error) => consoleErrors.push(error.message));
page.on("response", async (response) => {
  if (response.status() < 400) return;
  const request = response.request();
  const body = await response.text().catch(() => "");
  if (response.status() === 400 && request.url().endsWith("/api/projects") && body.includes("PROJECT_FOLDER_NOT_FOUND")) {
    expectedValidationResponse = true;
    return;
  }
  networkErrors.push(`${request.method()} ${response.status()} ${response.url()}${body ? ` :: ${body.slice(0, 500)}` : ""}`);
});
page.on("requestfailed", (request) => {
  networkErrors.push(`${request.method()} FAILED ${request.url()} :: ${request.failure()?.errorText ?? "unknown error"}`);
});

try {
  await visitFirstRun(page);
  await tryDemoFlow(page);
  await exploreWorkspace(page);
  await mobilePass(page);
  await setupAfterDemo(page);
} finally {
  await browser.close();
  await new Promise<void>((resolveClosed) => control.server.close(() => resolveClosed()));
}

writeReport();
console.log(`Real-user QA report: ${join(outDir, "report.md")}`);

async function visitFirstRun(page: Page) {
  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await shot(page, "01-first-run");

  await expectVisibleText(page, "Set up agent_ctrl", "First-run setup title is missing.");

  const buttons = await visibleButtons(page);
  if (!buttons.some((label) => /try.*demo/i.test(label))) {
    issues.push({
      severity: "high",
      title: "Demo entry is not obvious on first launch",
      evidence: `Visible buttons: ${buttons.join(", ")}`,
      userImpact: "A new user without providers needs a safe way to try the product immediately.",
      suggestion: "Keep Try Demo as a primary action on the first screen.",
    });
  }
}

async function tryDemoFlow(page: Page) {
  const demo = page.getByRole("button", { name: /try.*demo/i }).first();
  if (!(await demo.count())) {
    issues.push({
      severity: "high",
      title: "Demo button is not discoverable to automation or assistive tech",
      evidence: `Visible buttons: ${(await visibleButtons(page)).join(", ")}`,
      userImpact: "A new user may not find the safe trial path, especially through keyboard/screen-reader navigation.",
      suggestion: "Use an accessible name that plainly includes Try Demo, such as Try demo safely.",
    });
    return;
  }
  await demo.click();
  await page.waitForLoadState("networkidle");
  await shot(page, "02-demo-home");

  await expectVisibleText(page, "Demo mode", "Demo banner is missing after choosing Try Demo.");

  const allow = page.getByRole("button", { name: /allow once/i });
  if (!(await allow.count())) {
    issues.push({
      severity: "high",
      title: "Demo does not present an obvious next action",
      evidence: "After entering Demo, no Allow once approval action was visible.",
      userImpact: "A first-time user cannot practice the core approval workflow.",
      suggestion: "Demo should land on a task with one clearly visible next action.",
    });
    return;
  }

  await allow.first().click();
  await page.waitForTimeout(700);
  await shot(page, "03-demo-after-allow");

  const completed = await page.getByText(/complete|done|finished/i).count();
  if (!completed) {
    issues.push({
      severity: "medium",
      title: "Demo approval does not clearly show completion",
      evidence: "Clicked Allow once, but the workspace did not show a clear completion word.",
      userImpact: "The user cannot tell whether the action worked.",
      suggestion: "After approval, show a compact success checkpoint in the conversation.",
    });
  }
}

async function exploreWorkspace(page: Page) {
  await clickAndObserve(page, /settings/i, "04-settings", "Settings button");
  const dialog = page.getByRole("dialog", { name: /settings/i });
  if (await dialog.count()) {
    await shot(page, "05-settings-open");
    const closeButtons = await page.getByRole("button", { name: /close settings/i }).count();
    if (closeButtons !== 1) {
      issues.push({
        severity: "medium",
        title: "Settings exposes confusing duplicate close controls",
        evidence: `Found ${closeButtons} controls named Close settings.`,
        userImpact: "Keyboard and screen-reader users get ambiguous controls.",
        suggestion: "Keep one accessible Close settings button; make backdrop non-focusable.",
      });
    }
    await page.getByRole("button", { name: /close settings/i }).click();
  }

  await clickAndObserve(page, /new task/i, "06-new-task", "New Task button");
  await shot(page, "07-new-task-state");
  if (!(await page.getByRole("heading", { name: /start a task/i }).count())) {
    issues.push({
      severity: "high",
      title: "New Task does not open a clear task composer",
      evidence: "Clicked New Task, but no Start a task heading appeared.",
      userImpact: "The primary creation flow feels broken or hidden.",
      suggestion: "New Task should always open the task composer as the center focus.",
    });
  }

  const more = page.getByRole("button", { name: /more options/i });
  if (await more.count()) {
    await more.first().click();
    await page.waitForTimeout(300);
    await shot(page, "08-more-options");
    const labels = await page.locator("label, button, select, input").evaluateAll((nodes) =>
      nodes.map((node) => (node.textContent || node.getAttribute("aria-label") || node.getAttribute("placeholder") || "").trim()).filter(Boolean),
    );
    if (labels.some((label) => /adapter|route|lock|session/i.test(label))) {
      issues.push({
        severity: "medium",
        title: "Advanced agent internals leak into the main composer",
        evidence: `More options labels: ${labels.join(" | ")}`,
        userImpact: "Non-technical users see implementation terms before they understand the workflow.",
        suggestion: "Use plain labels like Agent, Mode, and Save conversation details behind an Advanced disclosure.",
      });
    }
  }

  await checkDeadButtons(page);
}

async function mobilePass(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  await shot(page, "09-mobile");
  const bodyWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  if (bodyWidth > 430) {
    issues.push({
      severity: "medium",
      title: "Mobile layout horizontally overflows",
      evidence: `Viewport width 390px, document scrollWidth ${bodyWidth}px.`,
      userImpact: "Mobile/tablet users have to pan sideways or lose controls.",
      suggestion: "Collapse rails earlier and make long path/status text wrap.",
    });
  }
}

async function setupAfterDemo(page: Page) {
  await page.setViewportSize({ width: 1366, height: 820 });
  const exitDemo = page.getByRole("button", { name: /exit demo/i });
  if (await exitDemo.count()) {
    await exitDemo.first().click();
    await page.waitForLoadState("networkidle");
  }
  await shot(page, "10-after-exit-demo");

  const setup = page.getByRole("button", { name: /set up agent_ctrl/i }).first();
  if (!(await setup.count())) {
    issues.push({
      severity: "high",
      title: "Exiting Demo does not return to setup",
      evidence: "After clicking Exit demo, the Set up agent_ctrl button was not visible.",
      userImpact: "A user who tries Demo first may not know how to move into real setup.",
      suggestion: "Exit Demo should return to the setup wizard or show a Start setup action.",
    });
    return;
  }

  await setup.click();
  await page.waitForTimeout(400);
  await shot(page, "11-setup-folder");

  const manualPath = page.locator("#setup-folder-path");
  if (!(await manualPath.count())) {
    issues.push({
      severity: "high",
      title: "Setup has no manual folder path fallback",
      evidence: "The setup folder step did not expose #setup-folder-path.",
      userImpact: "If the native picker fails or is hidden, setup feels blocked.",
      suggestion: "Show a plain path input under the folder picker.",
    });
    return;
  }

  await manualPath.fill("Z:\\\\definitely-missing-agent-ctrl-folder");
  await page.locator(".setup-manual-path button[type='submit']").click();
  await page.waitForTimeout(800);
  await shot(page, "12-setup-invalid-folder");
  const invalidText = await page.locator("body").innerText();
  if (!/existing local directory|folder path|No folder|Enter/i.test(invalidText)) {
    issues.push({
      severity: "medium",
      title: "Invalid folder path feedback is unclear",
      evidence: "Entered a missing folder path, but no plain recovery text was visible.",
      userImpact: "A typo in the path feels like a dead button.",
      suggestion: "Show a plain error beside the path field: That folder does not exist.",
    });
  }

  await manualPath.fill(cwd);
  await page.locator(".setup-manual-path button[type='submit']").click();
  await page.waitForTimeout(800);
  await shot(page, "13-setup-valid-folder");

  await page.getByRole("button", { name: /continue/i }).last().click();
  await page.waitForTimeout(400);
  await shot(page, "14-setup-providers");
  await page.getByRole("button", { name: /continue/i }).last().click();
  await page.waitForTimeout(400);
  await shot(page, "15-setup-team");
  await page.getByRole("button", { name: /continue/i }).last().click();
  await page.waitForTimeout(400);
  await shot(page, "16-setup-finish");
  await page.getByRole("button", { name: /test connections/i }).click();
  await page.waitForTimeout(500);
  await shot(page, "17-setup-test-connections");
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: /open workspace/i }).click();
  await page.waitForTimeout(800);
  await shot(page, "18-setup-workspace");
  if (!(await page.getByRole("button", { name: /new task/i }).count())) {
    issues.push({
      severity: "high",
      title: "Setup finish does not land in the workspace",
      evidence: "Clicked Open workspace, but New task was not visible.",
      userImpact: "A first-time user finishes setup and does not know what to do next.",
      suggestion: "After setup, land in the project workspace with New task visible.",
    });
  }
}

async function clickAndObserve(page: Page, name: RegExp, shotName: string, label: string) {
  const before = await page.locator("body").innerText({ timeout: 3000 }).catch(() => "");
  const locator = page.getByRole("button", { name }).first();
  if (!(await locator.count())) {
    issues.push({
      severity: "high",
      title: `${label} is missing`,
      evidence: `Could not find a button matching ${name}.`,
      userImpact: "A user cannot complete the expected workflow.",
      suggestion: `Add or relabel the ${label} so it is discoverable.`,
    });
    return;
  }
  await locator.click();
  await page.waitForTimeout(500);
  await shot(page, shotName);
  const after = await page.locator("body").innerText({ timeout: 3000 }).catch(() => "");
  if (before === after) {
    issues.push({
      severity: "medium",
      title: `${label} appears to do nothing`,
      evidence: `Clicked ${label}; body text did not change after 500ms.`,
      userImpact: "This feels unclickable even if work happens invisibly.",
      suggestion: "Show immediate visual feedback: open a panel, focus a field, or display progress.",
    });
  }
}

async function checkDeadButtons(page: Page) {
  const buttons = await page.locator("button:visible").evaluateAll((nodes) =>
    nodes.map((node, index) => ({
      index,
      text: (node.textContent || node.getAttribute("aria-label") || "").trim(),
      disabled: (node as HTMLButtonElement).disabled,
      rect: node.getBoundingClientRect().toJSON(),
    })),
  );
  const unnamed = buttons.filter((button) => !button.text && !button.disabled);
  if (unnamed.length) {
    issues.push({
      severity: "medium",
      title: "Clickable controls have no readable label",
      evidence: `${unnamed.length} visible enabled buttons have no text or aria-label.`,
      userImpact: "Users relying on keyboard/screen readers cannot tell what they do.",
      suggestion: "Add aria-labels or visible text for every icon-only button.",
    });
  }
}

async function expectVisibleText(page: Page, text: string, fallback: string) {
  if (!(await page.getByText(text, { exact: false }).count())) {
    issues.push({
      severity: "high",
      title: fallback,
      evidence: `Expected text not found: ${text}`,
      userImpact: "The user loses orientation.",
      suggestion: "Make the state title visible and plain.",
    });
  }
}

async function visibleButtons(page: Page) {
  return page.locator("button:visible").evaluateAll((nodes) =>
    nodes.map((node) => (node.textContent || node.getAttribute("aria-label") || "").trim()).filter(Boolean),
  );
}

async function shot(page: Page, name: string) {
  await page.screenshot({ path: join(screenshotDir, `${name}.png`), fullPage: true });
}

function writeReport() {
  const severityOrder = { critical: 0, high: 1, medium: 2, low: 3 } as const;
  const reportedConsoleErrors = consoleErrors.filter(
    (error) => !(expectedValidationResponse && error.includes("status of 400")),
  );
  issues.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);
  const health = Math.max(0, 100 - issues.reduce((sum, issue) => {
    if (issue.severity === "critical") return sum + 25;
    if (issue.severity === "high") return sum + 15;
    if (issue.severity === "medium") return sum + 8;
    return sum + 3;
  }, 0) - Math.min(reportedConsoleErrors.length * 5, 25));

  const report = [
    "# agent_ctrl Real-User QA",
    "",
    `Date: ${new Date().toISOString()}`,
    `URL: ${baseUrl}`,
    `Health score: ${health}/100`,
    `Screenshots: ${screenshotDir}`,
    "",
    "## Method",
    "",
    "Exploratory first-run pass: enter Demo, approve a safe action, open settings, create a task, inspect advanced options, and check mobile overflow. This report records friction, not only assertion failures.",
    "",
    "## Issues",
    "",
    issues.length
      ? issues.map((issue, index) => [
          `### ISSUE-${String(index + 1).padStart(3, "0")} [${issue.severity.toUpperCase()}] ${issue.title}`,
          "",
          `Evidence: ${issue.evidence}`,
          "",
          `User impact: ${issue.userImpact}`,
          "",
          `Suggested fix: ${issue.suggestion}`,
          "",
        ].join("\n")).join("\n")
      : "No issues found in this pass.",
    "",
    "## Console Errors",
    "",
    reportedConsoleErrors.length ? reportedConsoleErrors.map((error) => `- ${error}`).join("\n") : "No browser console errors captured.",
    "",
    "## Network Errors",
    "",
    networkErrors.length ? networkErrors.map((error) => `- ${error}`).join("\n") : "No failed or error responses captured.",
    "",
  ].join("\n");
  writeFileSync(join(outDir, "report.md"), report);
}

function deterministicStatuses(): AdapterStatus[] {
  const checkedAt = new Date().toISOString();
  const labels: Record<AgentKind, string> = {
    codex: "Codex",
    claude: "Claude Code",
    antigravity: "Antigravity",
    ollama: "Ollama",
  };
  return (Object.keys(labels) as AgentKind[]).map((adapterId) => ({
    id: adapterId,
    label: labels[adapterId],
    health: adapterId === "codex" || adapterId === "antigravity" ? "ready" : adapterId === "claude" ? "disabled" : "missing",
    installed: adapterId !== "ollama",
    authStatus: adapterId === "claude" ? "unauthenticated" : "authenticated",
    executionMode: adapterId === "antigravity" ? "managed_read_only" : adapterId === "claude" ? "disabled" : "managed",
    capabilities: {
      startSession: true,
      resumeSession: true,
      streamEvents: true,
      interrupt: true,
      semanticControl: true,
      desktopObservation: false,
      approvalGatedMutation: adapterId !== "antigravity",
    },
    limits: {
      adapterId,
      label: labels[adapterId],
      source: "unavailable",
      level: "unknown",
      message: "Provider usage is unavailable in exploratory QA.",
      thresholdPercent: 50,
      lastCheckedAt: checkedAt,
    },
    lastCheckedAt: checkedAt,
  }));
}
