import { emptyBoardSnapshot } from "../src/shared/ui-model";
import type { AgentSeat, BoardSnapshot, ProjectProfile, TaskItem } from "../src/shared/ui-model";

/** Small, typed rows for the tests of the frame (header, project list, Now page, GM room). */
export function makeProject(
  projectId: string,
  name: string,
  patch: Partial<ProjectProfile> = {},
): ProjectProfile {
  return {
    projectId,
    name,
    kind: "standard",
    gitRemoteUrl: null,
    sourcePath: null,
    ultimateGoal: "",
    status: "active",
    defaultPipelineTemplateId: "pipe_standard",
    autoAdvancePipeline: true,
    gmMode: "auto",
    gmProviderId: null,
    gmModel: null,
    gmReasoningLevel: null,
    gmPermissionMode: null,
    gmThreadId: null,
    autopilotEnabled: true,
    useSwarmByDefault: true,
    designAutopilot: true,
    hasDesignReference: false,
    intakeStatus: "idle",
    autonomyMode: "full_autonomous",
    autoApproveMaxRisk: "medium",
    maxConcurrentSwarms: 2,
    maxAutoRevisions: 2,
    pausedByOwner: false,
    autoPublishSiteOnMilestone: false,
    projectGmOpsThreadId: null,
    autoResearchBeforeHuman: true,
    hidden: false,
    updatedAt: 1,
    ...patch,
  };
}

export function makeTask(
  id: string,
  projectId: string,
  title: string,
  patch: Partial<TaskItem> = {},
): TaskItem {
  return {
    id,
    projectId,
    milestoneId: null,
    title,
    targetOutcome: "",
    description: "",
    assignedSeatId: null,
    ownerKind: "agent",
    stage: "doing",
    priority: 1,
    progressPct: 40,
    pipelineTemplateId: "pipe_standard",
    currentStepIndex: 0,
    activeThreadId: null,
    environmentId: null,
    branchName: null,
    threadVisibility: "hidden",
    useSwarm: false,
    swarmMaxAgents: 2,
    riskLevel: "low",
    approvalSource: "none",
    reviewLane: "owner",
    approvedBySeatId: null,
    approvalAuditNote: "",
    reviewLaneEnteredAt: null,
    autoRevisionCount: 0,
    criticVerdict: "none",
    criticSummary: "",
    lastHeartbeatAt: null,
    lastError: null,
    blockedKind: "none",
    blockedReason: "",
    humanOnlyReason: null,
    humanOnlyJustification: "",
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

export function makeSeat(id: string, name: string, patch: Partial<AgentSeat> = {}): AgentSeat {
  return {
    id,
    name,
    role: "Implementation Engineer",
    specialty: "",
    color: "#4d88f7",
    avatarKind: "capsule",
    hat: "none",
    providerId: null,
    model: null,
    reasoningLevel: null,
    permissionMode: null,
    modelMode: "auto",
    modelPool: [],
    poolStrategy: "priority_fallback",
    scope: "global",
    projectId: null,
    lifecycleStatus: "active",
    hiredBy: "system",
    hireReason: "",
    retireReason: "",
    autoRetireWhenIdle: false,
    retiredAt: null,
    isGm: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

/** Boards in the order the server would send them: each one is newer than the one before. */
export function boardFeed(base: Partial<BoardSnapshot> = {}): (patch?: Partial<BoardSnapshot>) => BoardSnapshot {
  let updatedAt = Date.now();
  return (patch = {}) => ({
    ...emptyBoardSnapshot(1),
    locale: "en",
    ...base,
    ...patch,
    updatedAt: (updatedAt += 1),
  });
}
