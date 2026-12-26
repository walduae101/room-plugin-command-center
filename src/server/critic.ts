import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import {
  computeProjectProgress,
  type CriticVerdict,
  type ExecutiveBrief,
  type TaskItem,
} from "../shared/model";
import type { CommandCenterDb } from "./db";

export type CriticDecision = {
  verdict: Exclude<CriticVerdict, "none">;
  confidence: number;
  summary: string;
  gaps: string[];
};

const CRITIC_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    verdict: {
      type: "string",
      enum: ["pass", "revise", "escalate_owner"],
    },
    confidence: {
      type: "number",
      minimum: 0,
      maximum: 100,
    },
    summary: {
      type: "string",
    },
    gaps: {
      type: "array",
      items: { type: "string" },
    },
  },
  required: ["verdict", "confidence", "summary", "gaps"],
} as const;

const BRIEF_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string" },
    highlights: {
      type: "array",
      items: { type: "string" },
    },
  },
  required: ["summary", "highlights"],
} as const;

/**
 * Independent AI Critic that checks factual evidence, subtasks, and git diffs
 * before allowing autopilot auto-approval or triggering bounded self-revision.
 */
export async function evaluateTaskWithCritic(
  room: RoomPluginApi,
  db: CommandCenterDb,
  task: TaskItem,
): Promise<CriticDecision> {
  const snap = db.getSnapshot();
  const subtasks = snap.subtasks.filter((s) => s.taskId === task.id);
  const evidence = db.listEvidenceForTask(task.id);

  if (
    task.ownerKind === "human" ||
    subtasks.some((s) => s.ownerKind === "human" && s.status !== "done")
  ) {
    return {
      verdict: "escalate_owner",
      confidence: 100,
      summary: "Task includes pending human steps.",
      gaps: ["Pending human action required"],
    };
  }

  let diffCount = 0;
  let diffPreview = "No git diff environment linked.";
  if (task.environmentId) {
    try {
      const diff = await room.sdk.environments.diffFiles({
        environmentId: task.environmentId,
        target: "uncommitted",
      });
      if ("files" in diff && Array.isArray(diff.files)) {
        diffCount = diff.files.length;
        diffPreview =
          diffCount === 0
            ? "0 uncommitted files."
            : diff.files
                .slice(0, 12)
                .map((f) => `${f.changeKind}: ${f.path} (+${f.additions}/-${f.deletions})`)
                .join("\n");
      }
    } catch {
      diffPreview = "Could not inspect git diff.";
    }
  }

  if (evidence.length === 0 && diffCount === 0) {
    return {
      verdict: "escalate_owner",
      confidence: 100,
      summary: "No factual evidence or diff found.",
      gaps: ["Missing evidence"],
    };
  }

  const aiComplete = room.experimental_aiServices?.complete;
  if (typeof aiComplete !== "function") {
    return {
      verdict: "escalate_owner",
      confidence: 0,
      summary: "AI Critic unavailable; awaiting owner review.",
      gaps: [],
    };
  }

  const prompt = [
    "You are an independent strict QA Critic for Cloudroom Command Center.",
    "Decide whether this task can pass autonomously, needs concrete revision, or must escalate to the human owner.",
    `Task: ${task.title}`,
    `Risk level: ${task.riskLevel}`,
    task.targetOutcome ? `Target outcome: ${task.targetOutcome}` : "",
    subtasks.length > 0
      ? `Subtasks:\n${subtasks.map((s) => `- [${s.status}] (${s.ownerKind}) ${s.title}`).join("\n")}`
      : "Subtasks: none.",
    evidence.length > 0
      ? `Evidence:\n${evidence
          .slice(0, 6)
          .map((e) => {
            const parts = [`- (${e.kind}) ${e.summary}`];
            if (e.attachments.length > 0) {
              parts.push(`  attachments: ${e.attachments.map((a) => `${a.kind}:${a.label}`).join(", ")}`);
            }
            if (e.highlights.length > 0) {
              parts.push(`  highlights: ${e.highlights.slice(0, 4).join(" | ")}`);
            }
            if (e.caveats.length > 0) {
              parts.push(`  caveats: ${e.caveats.slice(0, 4).join(" | ")}`);
            }
            if (e.details) parts.push(`  ${e.details.slice(0, 600)}`);
            return parts.join("\n");
          })
          .join("\n")}`
      : "Evidence: none.",
    `Git diff summary:\n${diffPreview}`,
    "Rules:",
    "- confidence MUST be an integer from 0 to 100 (e.g. 92, NOT 0.92).",
    "- Never invent passing checks. If checks are missing or failed, return verdict='revise' with specific gaps.",
    "- If the task is an internal engineering/build/test/audit task with passing factual evidence and no failing checks, return verdict='pass' (confidence 85-100) — even if the evidence notes that actual public release stays HOLD for a separate later release task.",
    "- Only return verdict='escalate_owner' when the task itself requires real financial spend, live public/store launch, physical hardware/signing keys, legal sign-off, or unresolved HOLD/failing checks.",
    "- Keep summary <= 180 chars and gaps <= 5 short items.",
  ]
    .filter(Boolean)
    .join("\n\n");

  try {
    const raw = await aiComplete({
      prompt,
      outputSchema: CRITIC_OUTPUT_SCHEMA as unknown as Record<string, never>,
      reasoningEffort: "low",
      timeoutMs: 25_000,
    });
    const obj = (raw ?? {}) as Record<string, unknown>;
    const v = obj.verdict;
    const verdict: Exclude<CriticVerdict, "none"> =
      v === "pass" || v === "revise" || v === "escalate_owner"
        ? v
        : "escalate_owner";
    const confRaw = Number(obj.confidence);
    const normalizedConf = Number.isFinite(confRaw)
      ? confRaw > 0 && confRaw <= 1
        ? confRaw * 100
        : confRaw
      : 0;
    const confidence = Math.max(0, Math.min(100, Math.round(normalizedConf)));
    const summary = String(obj.summary ?? "").trim().slice(0, 600) || "Critic review completed.";
    const gaps = Array.isArray(obj.gaps)
      ? obj.gaps.map((g) => String(g).trim().slice(0, 180)).filter(Boolean).slice(0, 5)
      : [];
    return { verdict, confidence, summary, gaps };
  } catch (err) {
    room.log.warn(`AI Critic call failed for ${task.id}: ${String(err)}`);
    return {
      verdict: "escalate_owner",
      confidence: 0,
      summary: "AI Critic unavailable; awaiting owner review.",
      gaps: [],
    };
  }
}

/**
 * Generates a concise factual executive brief for the owner desk monitor.
 * Uses experimental_aiServices.complete with a deterministic local fallback.
 */
export async function generateExecutiveBrief(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId?: string | null,
): Promise<ExecutiveBrief> {
  const snap = db.getSnapshot();
  const ar = snap.locale === "ar";
  const project = projectId
    ? snap.projects.find((p) => p.projectId === projectId) ?? null
    : null;
  const tasks = project
    ? snap.tasks.filter((t) => t.projectId === project.projectId)
    : snap.tasks;
  const doing = tasks.filter((t) => t.stage === "doing");
  const ownerReview = tasks.filter(
    (t) => t.stage === "review" && t.reviewLane === "owner",
  );
  const gmReview = tasks.filter(
    (t) => t.stage === "review" && t.reviewLane !== "owner",
  );
  const blocked = tasks.filter((t) => t.stage === "blocked");
  const autoDone = tasks.filter(
    (t) =>
      t.stage === "done" &&
      (t.approvalSource === "auto_critic" ||
        t.approvalSource === "gm_project" ||
        t.approvalSource === "gm_executive"),
  );
  const openDecs = snap.decisions.filter(
    (d) => d.status === "open" && (!project || !d.projectId || d.projectId === project.projectId),
  );
  const progress = project
    ? computeProjectProgress(project.projectId, snap.tasks, snap.subtasks)
    : null;

  const fallbackSummary = ar
    ? `${project ? project.name : `جميع المشاريع (${snap.projects.length})`}: ${doing.length} قيد التنفيذ، ${ownerReview.length} بانتظار اعتمادك${gmReview.length > 0 ? `، ${gmReview.length} مراجعة GM` : ""}، ${blocked.length} متوقفة، ${autoDone.length} معتمدة آلياً.`
    : `${project ? project.name : `All projects (${snap.projects.length})`}: ${doing.length} running, ${ownerReview.length} awaiting review${gmReview.length > 0 ? `, ${gmReview.length} GM review` : ""}, ${blocked.length} blocked, ${autoDone.length} auto-approved.`;

  const fallbackHighlights = [
    ...(doing.slice(0, 2).map((t) => (ar ? `يعمل الآن: ${t.title}` : `Running: ${t.title}`))),
    ...(ownerReview.slice(0, 2).map((t) => (ar ? `بانتظارك: ${t.title}` : `Needs review: ${t.title}`))),
    ...(gmReview.length > 0
      ? [ar ? `قيد مراجعة GM: ${gmReview.length}` : `Under GM review: ${gmReview.length}`]
      : []),
    ...(openDecs.length > 0
      ? [ar ? `قرارات مفتوحة: ${openDecs.length}` : `Open decisions: ${openDecs.length}`]
      : []),
    ...(progress
      ? [ar ? `التقدم المعتمد: ${progress.verifiedPct}% / الجاري: ${progress.activePct}%` : `Progress: ${progress.verifiedPct}% verified / ${progress.activePct}% active`]
      : []),
  ].slice(0, 5);

  let summary = fallbackSummary;
  let highlights = fallbackHighlights;

  const aiComplete = room.experimental_aiServices?.complete;
  if (typeof aiComplete === "function") {
    const prompt = [
      `Write a factual executive brief in ${ar ? "Arabic using ONLY Western digits 0-9" : "English"}.`,
      "Return 1 short summary sentence plus up to 5 crisp bullet highlights covering: done, running now, auto-approved by critic, blockers, and owner decisions.",
      "Do not invent any metrics or claim unfinished tasks are done.",
      `Scope: ${project ? `${project.name} (goal: ${project.ultimateGoal || "unset"})` : `Portfolio (${snap.projects.length} projects)`}`,
      `Counts: total=${tasks.length}, doing=${doing.length}, ownerReview=${ownerReview.length}, gmReview=${gmReview.length}, blocked=${blocked.length}, autoApproved=${autoDone.length}, openDecisions=${openDecs.length}`,
      `Recent activity:\n${snap.activity
        .filter((a) => !project || a.projectId === project.projectId)
        .slice(0, 10)
        .map((a) => `- [${a.kind}] ${a.summary}`)
        .join("\n") || "- none"}`,
      `Provider health: ${snap.providerHealth.map((h) => `${h.providerId}=${h.status}${h.usedPercent !== null ? `(${h.usedPercent}%)` : ""}`).join(", ") || "unknown"}`,
    ].join("\n\n");

    try {
      const raw = await aiComplete({
        prompt,
        outputSchema: BRIEF_OUTPUT_SCHEMA as unknown as Record<string, never>,
        reasoningEffort: "low",
        timeoutMs: 25_000,
      });
      const obj = (raw ?? {}) as Record<string, unknown>;
      if (typeof obj.summary === "string" && obj.summary.trim()) {
        summary = obj.summary.trim().slice(0, 1000);
      }
      if (Array.isArray(obj.highlights) && obj.highlights.length > 0) {
        highlights = obj.highlights
          .map((h) => String(h).trim().slice(0, 260))
          .filter(Boolean)
          .slice(0, 5);
      }
    } catch (err) {
      room.log.warn(`Executive brief AI call failed, using factual fallback: ${String(err)}`);
    }
  }

  return db.addExecutiveBrief({
    projectId: project?.projectId ?? null,
    summary,
    highlights,
  });
}
