import type { SupervisorPlan, SupervisorProvider } from "./SupervisorProvider.js";
import type { PlanTaskInput } from "./SupervisorProvider.js";
import { promptLooksMutating } from "../approvals/classifier.js";

export class RuleBasedSupervisorProvider implements SupervisorProvider {
  readonly id = "provider-agnostic-rule-supervisor";
  readonly label = "Provider-agnostic supervisor";

  async planTask(input: PlanTaskInput): Promise<SupervisorPlan> {
    const mutating = promptLooksMutating(input.prompt);
    const verificationNeedsDesktop = /ui|browser|visual|screen|desktop|antigravity|click|open/i.test(input.prompt);

    return {
      supervisorId: this.id,
      steps: [
        {
          adapterId: "claude",
          title: "Scope and risk review",
          prompt: [
            "Analyze this task in read-only mode.",
            "Return a concise implementation brief, risks, likely touched areas, and acceptance checks.",
            "",
            input.prompt,
          ].join("\n"),
          mutating: false,
          requiresApproval: false,
        },
        {
          adapterId: "codex",
          title: mutating ? "Implement approved workspace change" : "Produce implementation plan",
          prompt: [
            "Work under the local agent control system.",
            mutating
              ? "After human approval, implement the requested workspace change and report the verification performed."
              : "Do not edit files. Produce a concise plan and identify any approval-gated actions needed.",
            "",
            input.prompt,
          ].join("\n"),
          mutating,
          requiresApproval: mutating,
          approvalDescription: mutating
            ? "Allow Codex to run a workspace-writing agent turn under the single-writer lock."
            : undefined,
        },
        {
          adapterId: "antigravity",
          title: verificationNeedsDesktop ? "Visual and desktop verification" : "Independent verification pass",
          prompt: [
            verificationNeedsDesktop
              ? "Use semantic Antigravity controls to verify UI/desktop behavior where available."
              : "Verify the result independently and summarize any remaining risk.",
            "Do not perform destructive actions.",
            "",
            input.prompt,
          ].join("\n"),
          mutating: false,
          requiresApproval: verificationNeedsDesktop,
          approvalDescription: verificationNeedsDesktop
            ? "Allow Antigravity semantic desktop/IDE observation for this verification step."
            : undefined,
        },
      ],
    };
  }
}
