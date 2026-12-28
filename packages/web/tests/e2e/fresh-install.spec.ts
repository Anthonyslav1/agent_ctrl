import { tmpdir } from "node:os";
import { expect, test } from "@playwright/test";

test.describe.serial("fresh install", () => {
  test("practices a complete approval safely in Demo", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "One place for your coding agents" })).toBeVisible();
    await page.getByRole("button", { name: "Try a safe demo" }).click();

    await expect(page.getByText("Demo mode", { exact: true })).toBeVisible();
    await expect(page.getByText("Codex wants to edit a file")).toHaveCount(1);
    await page.getByRole("button", { name: "Allow once" }).click();
    await expect(page.getByText("Task complete")).toBeVisible();
    await expect(page.getByText("Mission complete")).toHaveCount(0);
    await expect(page.getByText("Operator", { exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: "Changes" }).click();
    await expect(page.getByText("src/App.tsx")).toBeVisible();
    await expect(page.getByText("Welcome back", { exact: false })).toBeVisible();
    await expect(page.getByText("Agent reported")).toBeVisible();

    // Task info opens, names its close control after itself, and marks Demo usage figures as made up.
    await page.getByRole("button", { name: /Open task info/ }).click();
    await expect(page.getByText("Agents, usage, and instructions")).toBeVisible();
    await expect(page.getByText("DEMO").first()).toBeVisible();
    await expect(page.getByText("LIVE", { exact: true })).toHaveCount(0);
    // A usage card holds usage figures only. No count of local activity sits beside them.
    await expect(page.getByText(/seen locally/i)).toHaveCount(0);
    await expect(page.locator(".quota-card").first()).toBeVisible();
    await expect(page.locator(".quota-card").filter({ hasText: /\bturns\b/i })).toHaveCount(0);
    await page.getByRole("button", { name: "Close Task info" }).first().click();
    await expect(page.getByText("Agents, usage, and instructions")).toHaveCount(0);

    // The task list filters by title, says so when nothing matches, and opens the task that is clicked.
    const search = page.getByPlaceholder("Search tasks");
    await search.fill("no task has this title");
    await expect(page.getByText("No matching tasks.")).toBeVisible();
    await search.fill("");
    await page.locator(".task-row").first().click();
    await page.getByRole("button", { name: "Chat" }).click();
    await expect(page.getByText("Task complete")).toBeVisible();

    await page.getByRole("button", { name: "Exit demo" }).click();
    await expect(page.getByRole("heading", { name: "One place for your coding agents" })).toBeVisible();
  });

  test("completes setup and reaches a plain task workspace", async ({ page }) => {
    await page.goto("/");
    // Shortcuts stay out of the setup wizard.
    await expect(page.getByRole("button", { name: "Set up agent_ctrl" })).toBeVisible();
    await page.keyboard.press("Control+,");
    await expect(page.getByRole("dialog", { name: "Settings" })).toHaveCount(0);
    await page.getByRole("button", { name: "Set up agent_ctrl" }).click();
    await expect(page.getByRole("heading", { name: "Open a project folder" })).toBeVisible();
    await page.getByRole("button", { name: "Continue" }).click();

    await expect(page.getByRole("heading", { name: "Connect your agents" })).toBeVisible();
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("heading", { name: "Choose who leads" })).toBeVisible();
    const wizardLeads = await page.locator(".lead-options label b").allTextContents();
    await page.getByRole("button", { name: "Continue" }).click();

    await expect(page.getByRole("heading", { name: "You stay in control" })).toBeVisible();
    await page.getByRole("button", { name: "Test connections" }).click();
    await expect(page.getByText(/agent.*ready|No agent is ready/i)).toBeVisible();
    await page.getByRole("button", { name: "Open workspace" }).click();

    await expect(page.getByRole("button", { name: "New task" })).toBeVisible();
    await page.getByRole("button", { name: "New task" }).click();
    await expect(page.getByRole("heading", { name: "Start a task" })).toBeVisible();
    await expect(page.getByText("Lead plan and delegation brief")).toHaveCount(0);
    await expect(page.getByText("No tasks in this folder yet.")).toBeVisible();

    // The Lead can be changed after setup, from one place, and only to an agent the wizard offered.
    await page.getByRole("button", { name: "Open settings" }).click();
    const lead = page.getByRole("combobox", { name: "Lead for new tasks" });
    await expect(lead).toBeVisible();
    const choices = await lead.locator("option:not([disabled])").allTextContents();
    expect(choices).toEqual(wizardLeads);
    if (choices.length) {
      const chosen = choices[choices.length - 1];
      await lead.selectOption({ label: chosen });
      await page.getByRole("button", { name: "Close settings" }).click();
      await expect(page.locator(".bar-stat").first()).toContainText(chosen);
    } else {
      await page.getByRole("button", { name: "Close settings" }).click();
    }
  });

  test("supports keyboard navigation and responsive workspace sizes", async ({ page }) => {
    await page.goto("/");
    // Shortcuts act once the workspace is on screen, not while the app is still starting.
    await expect(page.getByRole("button", { name: "New task" })).toBeVisible();
    await page.keyboard.press("Control+,");
    await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
    await page.getByRole("button", { name: "Close settings" }).click();

    await page.keyboard.press("Control+n");
    await expect(page.getByRole("heading", { name: "Start a task" })).toBeVisible();

    for (const viewport of [{ width: 1280, height: 800 }, { width: 820, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      expect(overflow).toBe(false);
    }
  });

  test("closes the side panels with Escape and keeps focus where it belongs", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("button", { name: "New task" })).toBeVisible();
    const settings = page.getByRole("dialog", { name: "Settings" });
    const taskInfo = page.getByRole("dialog", { name: "Task info" });
    const openSettings = page.getByRole("button", { name: "Open settings" });
    const openTaskInfo = page.getByRole("button", { name: /Open task info/ });
    const focusIsInside = (panel: string) => page.evaluate((name) => Boolean(document.activeElement?.closest(`[data-panel="${name}"]`)), panel);

    // Opening moves focus into the panel. Escape closes it along its closing path and gives focus back to its opener.
    await openSettings.click();
    await expect(settings).toBeVisible();
    await expect(settings).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(settings).toHaveAttribute("data-state", "closed");
    await expect(settings).toHaveCount(0);
    await expect(openSettings).toBeFocused();

    await openTaskInfo.click();
    await expect(taskInfo).toBeVisible();
    await expect(taskInfo).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(taskInfo).toHaveCount(0);
    await expect(openTaskInfo).toBeFocused();

    // Opened with nothing focused, a panel gives focus to its own button in the top bar when it closes.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press("Control+,");
    await expect(settings).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
    await expect(openSettings).toBeFocused();

    // With both open, Escape closes only the topmost, and focus goes back into the panel beneath it.
    await openTaskInfo.click();
    await expect(taskInfo).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Close Task info" }).first()).toBeFocused();
    await page.keyboard.press("Control+,");
    await expect(settings).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
    await expect(taskInfo).toBeVisible();
    await expect(page.getByRole("button", { name: "Close Task info" }).first()).toBeFocused();

    // An open panel holds focus: Tab goes round its controls in both directions and never reaches the page behind.
    for (let press = 0; press < 30; press += 1) {
      await page.keyboard.press(press % 5 === 4 ? "Shift+Tab" : "Tab");
      expect(await focusIsInside("task-info"), `Task info, key press ${press + 1}`).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(taskInfo).toHaveCount(0);
    await expect(openTaskInfo).toBeFocused();

    await openSettings.click();
    await expect(settings).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    expect(await focusIsInside("settings")).toBe(true);
    await expect(settings).not.toBeFocused();
    for (let press = 0; press < 60; press += 1) {
      await page.keyboard.press("Tab");
      expect(await focusIsInside("settings"), `Settings, key press ${press + 1}`).toBe(true);
    }

    // A selection list keeps Escape only while its list may be open. Opened from the keyboard, Escape
    // belongs to the list: the panel stays and the choice is kept.
    const lead = page.getByRole("combobox", { name: "Lead for new tasks" });
    const chosen = await lead.inputValue();
    await lead.focus();
    await page.keyboard.press("Alt+ArrowDown");
    await page.keyboard.press("Escape");
    await expect(settings).toBeVisible();
    await expect(settings).toHaveAttribute("data-state", "open");
    await expect(lead).toHaveValue(chosen);

    // Dismissing a native dialog leaves the panel open.
    page.once("dialog", (dialog) => void dialog.dismiss());
    await page.getByRole("button", { name: "Remove from agent_ctrl" }).click();
    await expect(settings).toBeVisible();
    await expect(settings).toHaveAttribute("data-state", "open");

    // Escape in a field that holds typed text does not close the panel or lose the text. Settings has no
    // text field of its own today, so one is placed in it to hold the rule for the day it gets one.
    await page.evaluate(() => {
      const field = document.createElement("input");
      field.type = "text";
      field.setAttribute("aria-label", "Stand-in field");
      document.querySelector("[data-panel='settings'] .settings-scroll")!.append(field);
    });
    const field = page.getByRole("textbox", { name: "Stand-in field" });
    await field.fill("words that must survive");
    await page.keyboard.press("Escape");
    await expect(settings).toHaveAttribute("data-state", "open");
    await expect(field).toHaveValue("words that must survive");
    // Once the field is empty there is nothing to lose, and Escape closes the panel.
    await field.fill("");
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
  });

  test("says that agents are off, and closes Settings with Escape from a list that only has focus", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("button", { name: "New task" })).toBeVisible();

    // Safe mode is stated where the work happens, with the way to change it.
    const notice = page.locator(".safe-mode-notice");
    await expect(notice).toContainText("Safe mode: agents are switched off.");
    await expect(notice).toContainText("No agent is contacted and no file changes.");
    const settings = page.getByRole("dialog", { name: "Settings" });
    await notice.getByRole("button", { name: "Switch agents on" }).click();
    await expect(settings).toBeVisible();

    // A selection list that only has focus has nothing open to close, so Escape closes the panel from it.
    const lead = page.getByRole("combobox", { name: "Lead for new tasks" });
    await lead.focus();
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
    await expect(notice.getByRole("button", { name: "Switch agents on" })).toBeFocused();
  });

  test("shows a quiet notice of a newer version, which Settings can switch off", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("button", { name: "New task" })).toBeVisible();

    // The test service asks a release feed on this computer, which names version 9.9.9.
    const notice = page.locator(".update-notice");
    await expect(notice).toContainText("Version 9.9.9 of agent_ctrl is available.");
    const link = notice.getByRole("link", { name: "Open the download page" });
    await expect(link).toHaveAttribute("href", /^http:\/\/127\.0\.0\.1:\d+\/download$/);
    await expect(link).toHaveAttribute("target", "_blank");
    // The notice is not an alert and starts no download: the page itself asked for nothing but its own service.
    await expect(page.getByRole("alert")).toHaveCount(0);

    await page.getByRole("button", { name: "Open settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await expect(settings.getByText("Version 9.9.9 is available.")).toBeVisible();
    // Starting a plan without showing it is off until a person switches it on, and says what it does not do.
    const scripted = settings.getByRole("checkbox", { name: /Let scripts start a plan without showing it to you/ });
    await expect(scripted).not.toBeChecked();
    await expect(scripted).toBeEnabled();
    await expect(settings.getByText("Steps that change files still wait for your approval", { exact: false })).toBeVisible();
    const check = settings.getByRole("checkbox", { name: /Check for new versions/ });
    await expect(check).toBeChecked();
    await expect(check).toBeEnabled();
    // The switch shows what the service has stored, so it changes a moment after the click.
    await check.click();
    await expect(check).not.toBeChecked();
    await expect(settings.getByText("Version 9.9.9 is available.")).toHaveCount(0);
    await expect(notice).toHaveCount(0);

    await check.click();
    await expect(check).toBeChecked();
    await expect(settings.getByText("Version 9.9.9 is available.")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
    await expect(notice).toBeVisible();

    // Put aside, the notice stays away for that version, and Settings still says a newer one exists.
    await notice.getByRole("button", { name: "Hide this notice" }).click();
    await expect(notice).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("button", { name: "New task" })).toBeVisible();
    await expect(notice).toHaveCount(0);
    await page.getByRole("button", { name: "Open settings" }).click();
    await expect(settings.getByText("Version 9.9.9 is available.")).toBeVisible();
  });

  test("plans, cancels, starts, follows up, recovers and continues a task in Safe mode", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("button", { name: "New task" })).toBeVisible();
    await page.getByRole("button", { name: "New task" }).click();

    // A plan says whether it edits files and that Safe mode only simulates. Cancel gives the request back.
    const question = "Review the README and say what is unclear";
    const prompt = page.getByRole("textbox", { name: "Task prompt" });
    await prompt.fill(question);
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByText("Who will do what")).toBeVisible();
    await expect(page.getByText("This plan does not edit files.", { exact: false })).toBeVisible();
    await expect(page.getByText("this run will be a simulation", { exact: false })).toBeVisible();
    await expect(page.getByText("quota_saver")).toHaveCount(0);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("heading", { name: "Start a task" })).toBeVisible();
    await expect(prompt).toHaveValue(question);

    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await expect(page.locator(".task-row")).toHaveCount(1);

    // A follow-up is sent with Enter, and an unsent draft stays with its own task.
    const message = page.getByRole("textbox", { name: "Message" });
    await expect(message).toBeEnabled();
    await message.fill("What did you look at first?");
    await message.press("Enter");
    await expect(message).toHaveValue("");
    await expect(page.getByText("What did you look at first?")).toBeVisible();
    await message.fill("a note I have not sent yet");

    await page.getByRole("button", { name: "New task" }).click();
    await prompt.fill("Implement a small change to the page heading");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByText("This plan includes a step that can edit files.", { exact: false })).toBeVisible();
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await expect(page.locator(".task-row")).toHaveCount(2);
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue("");

    // A task that is waiting for an answer cannot be archived, and its request text can be edited.
    await expect(page.getByText("wants to work on your files")).toBeVisible();
    await expect(page.getByText("until the step ends, without asking again", { exact: false })).toBeVisible();
    await expect(page.getByText("needs approval for worker implementation pass", { exact: false })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Archive" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Edit request" })).toBeVisible();

    // Recover saves the task and offers to continue. Declining removes the offer; continuing asks first.
    await page.getByRole("button", { name: "Recover" }).click();
    await expect(page.getByText("This task was stopped and its progress was saved.", { exact: false })).toBeVisible();
    await expect(page.getByText("checkpoint for")).toHaveCount(0);
    await page.getByRole("button", { name: "Not now" }).click();
    await expect(page.getByRole("button", { name: "Not now" })).toHaveCount(0);

    await page.getByRole("button", { name: "Recover" }).click();
    await page.getByRole("button", { name: /^Continue with / }).click();
    await expect(page.getByText("wants to work on your files")).toBeVisible();

    await page.locator(".task-row").nth(1).click();
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue("a note I have not sent yet");

    // Agents have now worked on two tasks here, and the usage cards still show no count of that work.
    await page.getByRole("button", { name: /Open task info/ }).click();
    await expect(page.locator(".quota-card").first()).toBeVisible();
    await expect(page.getByText(/seen locally/i)).toHaveCount(0);
    await expect(page.locator(".quota-card").filter({ hasText: /\bturns\b/i })).toHaveCount(0);
  });

  test("names each folder's parent in the project switcher and switches between projects", async ({ page, request }) => {
    const created = await request.post("/api/projects", { data: { rootPath: tmpdir() } });
    expect(created.ok()).toBe(true);
    const relative = await request.post("/api/projects", { data: { rootPath: "not/a/full/path" } });
    expect(relative.status()).toBe(400);
    // A plan cannot be started in one request unless a person has switched that on. Nobody has.
    const unread = await request.post("/api/tasks", { data: { prompt: "Explain how the README is organized" } });
    expect(unread.status()).toBe(403);
    expect((await unread.json()).code).toBe("SCRIPTED_PLAN_START_OFF");

    await page.goto("/");
    const switcher = page.getByRole("combobox", { name: "Current folder" });
    await expect(switcher).toBeVisible();
    const labels = await switcher.locator("option").allTextContents();
    expect(labels).toHaveLength(2);
    for (const label of labels) expect(label).toMatch(/ \(in .+\)$/);

    const before = await page.locator(".project-path").textContent();
    const other = await switcher.locator("option").evaluateAll((options, current) => (options as HTMLOptionElement[]).find((option) => option.value !== current)?.value, await switcher.inputValue());
    await switcher.selectOption(other!);
    await expect(page.locator(".project-path")).not.toHaveText(before ?? "");
    await expect(page.getByText("No tasks in this folder yet.")).toBeVisible();
  });

  test("uses separate worktree tasks only when selected and defaults back to supervision", async ({ page }) => {
    await page.goto("/");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("New task").click();
    await expect(button("Supervised")).toHaveAttribute("aria-pressed", "true");
    await button("Parallel worktrees").click();
    await page.getByLabel("Assignment 1", { exact: true }).fill("Fix the checkout total");
    await page.getByLabel("Assignment 2", { exact: true }).fill("Review discount rounding");
    await page.getByLabel("Agent 1", { exact: true }).selectOption("codex/default");
    await page.getByLabel("Agent 2", { exact: true }).selectOption("antigravity/default");
    await page.getByLabel("Access 1", { exact: true }).selectOption("may_modify");
    await page.getByLabel("Task prompt").fill("Keep checkout totals accurate.");
    await button("Continue").click();
    await expect(page.locator(".branch-preview")).toHaveCount(2);
    await button("Cancel").click();
    await expect(button("Parallel worktrees")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByLabel("Assignment 2", { exact: true })).toHaveValue("Review discount rounding");
    await expect(page.getByLabel("Access 1", { exact: true })).toHaveValue("may_modify");
    const projects = await page.locator(".project-select option").count();
    await button("Continue").click();
    await expect(page.getByText("Simulated branches.", { exact: false })).toBeVisible();
    await button("Start").click();
    await expect(page.locator(".task-row")).toHaveCount(2);
    await button("Allow once").click();
    await expect(page.getByText("Task complete", { exact: true })).toBeVisible();
    await page.locator(".task-row").filter({ hasText: "Review discount rounding" }).click();
    await expect(page.locator(".task-meta")).toContainText("agent-ctrl/antigravity-");
    await expect(page.locator(".bar-stat-button")).toContainText("Antigravity");
    await expect(page.locator(".project-select option")).toHaveCount(projects);
    await button("New task").click();
    await expect(button("Supervised")).toHaveAttribute("aria-pressed", "true");
  });
});
