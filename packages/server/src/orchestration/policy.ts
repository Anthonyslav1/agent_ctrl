import type { ProjectOrchestrationPolicy } from "@acs/shared";

export const DEFAULT_ORCHESTRATION_POLICY: ProjectOrchestrationPolicy = {
  primaryAuthority: "preview_first",
  leadMode: "judge_mostly",
  maxWorkerCount: 2,
  schedulingMode: "staged_saver",
  optimizationMode: "quota_saver",
  workerProfileIds: ["codex/default", "antigravity/default"],
};

export function normalizeOrchestrationPolicy(
  input: Partial<ProjectOrchestrationPolicy> | undefined,
): ProjectOrchestrationPolicy {
  const maxWorkerCount =
    typeof input?.maxWorkerCount === "number" && Number.isFinite(input.maxWorkerCount)
      ? Math.max(1, Math.min(5, Math.round(input.maxWorkerCount)))
      : DEFAULT_ORCHESTRATION_POLICY.maxWorkerCount;

  return {
    primaryAuthority:
      input?.primaryAuthority === "preview_first"
        ? input.primaryAuthority
        : DEFAULT_ORCHESTRATION_POLICY.primaryAuthority,
    leadMode:
      input?.leadMode === "judge_mostly" || input?.leadMode === "equal_worker" || input?.leadMode === "judge_only"
        ? input.leadMode
        : DEFAULT_ORCHESTRATION_POLICY.leadMode,
    maxWorkerCount,
    schedulingMode:
      input?.schedulingMode === "staged_saver" ||
      input?.schedulingMode === "parallel_pool" ||
      input?.schedulingMode === "per_phase"
        ? input.schedulingMode
        : DEFAULT_ORCHESTRATION_POLICY.schedulingMode,
    optimizationMode:
      input?.optimizationMode === "quota_saver" ||
      input?.optimizationMode === "fastest_finish" ||
      input?.optimizationMode === "highest_confidence"
        ? input.optimizationMode
        : DEFAULT_ORCHESTRATION_POLICY.optimizationMode,
    workerProfileIds: Array.isArray(input?.workerProfileIds)
      ? [...new Set(input.workerProfileIds.filter((value): value is string => typeof value === "string" && value.length > 0))]
      : [...DEFAULT_ORCHESTRATION_POLICY.workerProfileIds],
  };
}
