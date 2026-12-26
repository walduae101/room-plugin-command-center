import fs from "node:fs";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import {
  classifyTaskRisk,
  type ProjectReferenceImage,
  type RiskLevel,
} from "../shared/model";
import type { CommandCenterDb } from "./db";
import { isSensitiveLocalFile } from "./evidence-media";

const TEXT_EXCERPT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
  ".csv",
  ".html",
  ".xml",
]);

const ENHANCE_GOAL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    enhancedGoal: { type: "string" },
    highlights: {
      type: "array",
      items: { type: "string" },
    },
  },
  required: ["enhancedGoal", "highlights"],
} as const;

const BOOTSTRAP_PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    milestones: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          title: { type: "string" },
          description: { type: "string" },
          tasks: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                title: { type: "string" },
                targetOutcome: { type: "string" },
                riskLevel: {
                  type: "string",
                  enum: ["low", "medium", "high", "critical"],
                },
                seatId: { type: "string" },
                subtasks: {
                  type: "array",
                  items: { type: "string" },
                },
              },
              required: ["title", "targetOutcome", "riskLevel", "subtasks"],
            },
          },
        },
        required: ["title", "description", "tasks"],
      },
    },
  },
  required: ["milestones"],
} as const;

function readSafeExcerpt(filePath: string, maxChars = 2000): string {
  if (!filePath || isSensitiveLocalFile(filePath)) return "";
  const ext = path.extname(filePath).toLowerCase();
  if (!TEXT_EXCERPT_EXTENSIONS.has(ext)) return "";
  try {
    if (!fs.existsSync(filePath)) return "";
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > 512 * 1024) return "";
    const raw = fs.readFileSync(filePath, "utf8");
    const trimmed = raw.trim();
    if (!trimmed) return "";
    return trimmed.length > maxChars
      ? `${trimmed.slice(0, maxChars)}\n... [truncated]`
      : trimmed;
  } catch {
    return "";
  }
}

function formatBytesShort(bytes: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Formats all project references (images, documents, files, links, notes) cleanly
 * for AI prompts (Goal Enhancer, Plan Bootstrapper, GM, and Workers).
 */
export function formatProjectReferencesForPrompt(
  refs: readonly ProjectReferenceImage[],
  opts?: { includeTextExcerpts?: boolean },
): string {
  if (refs.length === 0) return "";
  const lines: string[] = [];
  let excerptBudget = 6000;

  for (const ref of refs) {
    const kind = ref.kind ?? "image";
    if (kind === "link") {
      const target = ref.url || ref.filePath || "";
      const note = ref.noteText?.trim() ? ` — ${ref.noteText.trim().slice(0, 240)}` : "";
      lines.push(`- [link] ${ref.label}: ${target}${note}`);
      continue;
    }
    if (kind === "note") {
      lines.push(`- [note] ${ref.label}: ${(ref.noteText ?? "").trim().slice(0, 1200)}`);
      continue;
    }
    const name = ref.originalFilename || (ref.filePath ? path.basename(ref.filePath) : "");
    const size = formatBytesShort(ref.fileSize ?? 0);
    const metaParts = [name, size].filter(Boolean).join(", ");
    const baseLine = `- [${kind}] ${ref.label}${metaParts ? ` (${metaParts})` : ""}: ${ref.filePath}`;
    if (opts?.includeTextExcerpts && excerptBudget > 200 && ref.filePath) {
      const excerpt = readSafeExcerpt(ref.filePath, Math.min(2000, excerptBudget));
      if (excerpt) {
        excerptBudget -= excerpt.length;
        lines.push(`${baseLine}\n  Excerpt:\n  ${excerpt.replace(/\r?\n/g, "\n  ")}`);
        continue;
      }
    }
    lines.push(baseLine);
  }
  return lines.join("\n");
}

function detectsArabic(text: string, fallbackAr: boolean): boolean {
  if (/[\u0600-\u06FF]/.test(text)) return true;
  if (/[A-Za-z]{4,}/.test(text) && !/[\u0600-\u06FF]/.test(text)) return false;
  return fallbackAr;
}

/**
 * Enhances a user's raw multiline goal using AI services and attached project
 * references, preserving the user's exact language, scope, and constraints.
 */
export async function enhanceGoalWithAi(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: { projectId: string; rawGoal: string },
): Promise<{ enhancedGoal: string; usedAi: boolean; highlights: string[] }> {
  const cleanedRaw = input.rawGoal.trim().slice(0, 8000);
  if (!cleanedRaw) {
    return { enhancedGoal: "", usedAi: false, highlights: [] };
  }
  const project = db.getProject(input.projectId);
  const refs = db.listProjectReferenceImages(input.projectId);
  const ar = detectsArabic(cleanedRaw, db.getLocale() === "ar");

  const aiComplete = room.experimental_aiServices?.complete;
  if (typeof aiComplete !== "function") {
    return { enhancedGoal: cleanedRaw, usedAi: false, highlights: [] };
  }

  let topFiles: string[] = [];
  if (typeof room.sdk?.projects?.files === "function") {
    try {
      const res = await room.sdk.projects.files({ projectId: input.projectId, limit: 30 } as never);
      const files = (res as { files?: Array<{ path?: string }> } | null)?.files;
      if (Array.isArray(files)) {
        topFiles = files
          .map((f) => f.path ?? "")
          .filter(Boolean)
          .slice(0, 30);
      }
    } catch {
      // Optional context only.
    }
  }

  const refBlock = formatProjectReferencesForPrompt(refs, { includeTextExcerpts: true });
  const prompt = [
    `Rewrite and clarify this project goal into a crisp, actionable, multiline specification in ${ar ? "Arabic using ONLY Western digits 0-9" : "English using Western digits 0-9"}.`,
    "Rules:",
    "- Preserve EVERY explicit requirement, constraint, platform, and reference mentioned by the user.",
    "- Do NOT invent unrelated features, timelines, metrics, or marketing fluff.",
    "- Structure cleanly with short sections/bullets (Objective, Key Deliverables, Constraints & References).",
    "- Keep it concise and practical (max 1800 characters).",
    `Project: ${project?.name ?? input.projectId}`,
    `Raw goal:\n${cleanedRaw}`,
    refBlock ? `Attached project references:\n${refBlock}` : "",
    topFiles.length > 0 ? `Top-level repo paths:\n${topFiles.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  try {
    const raw = await aiComplete({
      prompt,
      outputSchema: ENHANCE_GOAL_SCHEMA as unknown as Record<string, never>,
      reasoningEffort: "low",
      timeoutMs: 25_000,
    });
    const obj = (raw ?? {}) as Record<string, unknown>;
    const enhanced =
      typeof obj.enhancedGoal === "string" && obj.enhancedGoal.trim()
        ? obj.enhancedGoal.trim().slice(0, 8000)
        : cleanedRaw;
    const highlights = Array.isArray(obj.highlights)
      ? obj.highlights
          .map((h) => String(h).trim().slice(0, 180))
          .filter(Boolean)
          .slice(0, 5)
      : [];
    return {
      enhancedGoal: enhanced,
      usedAi: enhanced !== cleanedRaw || highlights.length > 0,
      highlights,
    };
  } catch (err) {
    room.log.warn(`Goal enhancement AI call failed, keeping raw goal: ${String(err)}`);
    return { enhancedGoal: cleanedRaw, usedAi: false, highlights: [] };
  }
}

type PlannedTaskDraft = {
  title: string;
  targetOutcome: string;
  riskLevel: RiskLevel;
  seatId?: string;
  subtasks: string[];
};

type PlannedMilestoneDraft = {
  title: string;
  description: string;
  tasks: PlannedTaskDraft[];
};

function buildFallbackPlan(goal: string, ar: boolean): PlannedMilestoneDraft[] {
  const lines = goal
    .split(/\r?\n/)
    .map((ln) => ln.replace(/^[\s\-*•\d.)]+/, "").trim())
    .filter((ln) => ln.length >= 6)
    .slice(0, 6);

  if (lines.length >= 2) {
    return [
      {
        title: ar ? "المعلم 1: تنفيذ متطلبات الهدف" : "Milestone 1: Deliver goal requirements",
        description: goal.slice(0, 300),
        tasks: lines.map((line, i) => ({
          title: line.slice(0, 140),
          targetOutcome: ar
            ? `استكمال والتحقق من: ${line.slice(0, 200)}`
            : `Complete and verify: ${line.slice(0, 200)}`,
          riskLevel: classifyTaskRisk(line),
          seatId: i === 0 ? "seat_architect" : "seat_builder",
          subtasks: ar
            ? [
                "تحليل المتطلب وتحديد الملفات المتأثرة",
                "تنفيذ التغيير المطلوب وتغطيته بالاختبارات",
                "التحقق من النتيجة وتوثيق الأدلة",
              ]
            : [
                "Inspect requirements and impacted files",
                "Implement the scoped change with tests",
                "Verify outcome and record factual evidence",
              ],
        })),
      },
    ];
  }

  return [
    {
      title: ar ? "المعلم 1: التخطيط والتنفيذ والتحقق" : "Milestone 1: Plan, Build & Verify",
      description: goal.slice(0, 300),
      tasks: [
        {
          title: ar ? "تحليل الهدف وتحديد نطاق التنفيذ" : "Analyze goal & define execution scope",
          targetOutcome: ar
            ? "توثيق الخطة الفنية والاعتماديات وتقسيم خطوات العمل"
            : "Document technical plan, dependencies, and execution steps",
          riskLevel: "low",
          seatId: "seat_architect",
          subtasks: ar
            ? [
                "مراجعة بنية المستودع والمراجع المرفقة",
                "تحديد التغييرات المطلوبة ومعايير القبول",
              ]
            : [
                "Review repository structure and attached references",
                "Define required changes and acceptance criteria",
              ],
        },
        {
          title: ar ? "تنفيذ المتطلبات الأساسية للهدف" : "Implement core goal deliverables",
          targetOutcome: goal.slice(0, 240),
          riskLevel: "medium",
          seatId: "seat_builder",
          subtasks: ar
            ? [
                "تطبيق التعديلات البرمجية الأساسية",
                "معالجة الحالات الطرفية والتكامل",
                "تشغيل اختبارات البناء والوحدة",
              ]
            : [
                "Implement core functional changes",
                "Handle edge cases and integration",
                "Run build and unit tests",
              ],
        },
        {
          title: ar ? "التحقق الشامل وتجهيز أدلة القبول" : "Verify end-to-end & capture acceptance evidence",
          targetOutcome: ar
            ? "تأكيد عمل النتيجة النهائية دون أخطاء مع توثيق الأدلة"
            : "Confirm final deliverable works cleanly with factual evidence",
          riskLevel: "low",
          seatId: "seat_qa",
          subtasks: ar
            ? [
                "تشغيل الفحوص الشاملة ومراجعة الجودة",
                "توثيق الأدلة والملاحظات النهائية",
              ]
            : [
                "Run end-to-end checks and QA review",
                "Attach factual verification evidence and caveats",
              ],
        },
      ],
    },
  ];
}

/**
 * Dynamically breaks a project goal into milestones -> tasks -> subtasks in SQLite.
 * Strictly preserves all existing `done` and `doing` tasks when `reconcileExisting` is true.
 */
export async function bootstrapGoalPlan(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: { projectId: string; goal: string; reconcileExisting?: boolean },
): Promise<{
  createdMilestones: number;
  createdTasks: number;
  createdSubtasks: number;
  updatedTasks: number;
  usedAi: boolean;
}> {
  const project = db.getProject(input.projectId);
  if (!project) throw new Error(`Project not found: ${input.projectId}`);
  const cleanGoal = input.goal.trim();
  if (!cleanGoal) {
    return {
      createdMilestones: 0,
      createdTasks: 0,
      createdSubtasks: 0,
      updatedTasks: 0,
      usedAi: false,
    };
  }

  const snap = db.getSnapshot();
  const refs = db.listProjectReferenceImages(input.projectId);
  const existingMilestones = snap.milestones.filter((m) => m.projectId === input.projectId);
  const existingTasks = snap.tasks.filter((t) => t.projectId === input.projectId);
  const activeSeatIds = new Set(
    snap.seats.filter((s) => !s.archived && !s.isGm && s.lifecycleStatus === "active").map((s) => s.id),
  );
  const ar = detectsArabic(cleanGoal, snap.locale === "ar");

  let plannedMilestones: PlannedMilestoneDraft[] = [];
  let usedAi = false;

  const aiComplete = room.experimental_aiServices?.complete;
  if (typeof aiComplete === "function") {
    const refBlock = formatProjectReferencesForPrompt(refs, { includeTextExcerpts: true });
    const protectedTasks = existingTasks.filter(
      (t) => t.stage === "done" || t.stage === "doing" || t.stage === "review",
    );
    const prompt = [
      `Break down this software project goal into an execution plan in ${ar ? "Arabic using ONLY Western digits 0-9" : "English using Western digits 0-9"}.`,
      "Return 1 to 4 milestones, 2 to 8 tasks total, and 2 to 6 concrete subtasks per task.",
      "Rules:",
      "- Assign every task to an AI agent seatId when applicable (available seats: " +
        [...activeSeatIds].join(", ") +
        ").",
      "- Do NOT duplicate any already completed, active, or in-review task listed below.",
      "- Keep titles concise and outcomes measurable.",
      `Project: ${project.name}`,
      `Goal:\n${cleanGoal}`,
      refBlock ? `Project references:\n${refBlock}` : "",
      protectedTasks.length > 0
        ? `Existing completed/active tasks (DO NOT recreate or alter):\n${protectedTasks.map((t) => `- [${t.stage}] ${t.title}`).join("\n")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    try {
      const raw = await aiComplete({
        prompt,
        outputSchema: BOOTSTRAP_PLAN_SCHEMA as unknown as Record<string, never>,
        reasoningEffort: "medium",
        timeoutMs: 35_000,
      });
      const obj = (raw ?? {}) as { milestones?: unknown };
      if (Array.isArray(obj.milestones) && obj.milestones.length > 0) {
        plannedMilestones = obj.milestones
          .slice(0, 4)
          .map((m): PlannedMilestoneDraft | null => {
            const mo = (m ?? {}) as Record<string, unknown>;
            const tasks: PlannedTaskDraft[] = Array.isArray(mo.tasks)
              ? mo.tasks
                  .slice(0, 8)
                  .map((t): PlannedTaskDraft | null => {
                    const to = (t ?? {}) as Record<string, unknown>;
                    const title = String(to.title ?? "").trim().slice(0, 200);
                    if (!title) return null;
                    const riskRaw = String(to.riskLevel ?? "low");
                    const riskLevel: RiskLevel =
                      riskRaw === "medium" || riskRaw === "high" || riskRaw === "critical"
                        ? riskRaw
                        : classifyTaskRisk(title);
                    const subtasks = Array.isArray(to.subtasks)
                      ? to.subtasks
                          .map((s) => String(s ?? "").trim().slice(0, 240))
                          .filter(Boolean)
                          .slice(0, 6)
                      : [];
                    return {
                      title,
                      targetOutcome: String(to.targetOutcome ?? "").trim().slice(0, 500),
                      riskLevel,
                      seatId:
                        typeof to.seatId === "string" && activeSeatIds.has(to.seatId)
                          ? to.seatId
                          : undefined,
                      subtasks,
                    };
                  })
                  .filter((x): x is PlannedTaskDraft => x !== null)
              : [];
            const mTitle = String(mo.title ?? "").trim().slice(0, 200);
            if (!mTitle || tasks.length === 0) return null;
            return {
              title: mTitle,
              description: String(mo.description ?? "").trim().slice(0, 1000),
              tasks,
            };
          })
          .filter((x): x is PlannedMilestoneDraft => x !== null);
        usedAi = plannedMilestones.length > 0;
      }
    } catch (err) {
      room.log.warn(`Goal breakdown AI call failed, checking fallback: ${String(err)}`);
    }
  }

  const hasUnfinished = existingTasks.some((t) => t.stage !== "done");
  if (plannedMilestones.length === 0) {
    if (input.reconcileExisting && hasUnfinished) {
      return {
        createdMilestones: 0,
        createdTasks: 0,
        createdSubtasks: 0,
        updatedTasks: 0,
        usedAi: false,
      };
    }
    plannedMilestones = buildFallbackPlan(cleanGoal, ar);
  }

  const existingMilestoneByTitle = new Map(
    existingMilestones.map((m) => [m.title.trim().toLowerCase(), m]),
  );
  const existingTaskTitles = new Set(
    existingTasks.map((t) => t.title.trim().toLowerCase()),
  );

  let createdMilestones = 0;
  let createdTasks = 0;
  let createdSubtasks = 0;
  const updatedTasks = 0;
  let totalTasksPlanned = 0;

  for (const [mIdx, msDraft] of plannedMilestones.entries()) {
    if (totalTasksPlanned >= 8) break;
    const msKey = msDraft.title.trim().toLowerCase();
    let ms = existingMilestoneByTitle.get(msKey);
    if (!ms) {
      ms = db.upsertMilestone({
        projectId: input.projectId,
        title: msDraft.title,
        description: msDraft.description,
        orderIndex: existingMilestones.length + mIdx,
        status: mIdx === 0 ? "active" : "planned",
      });
      existingMilestoneByTitle.set(msKey, ms);
      createdMilestones += 1;
    }

    for (const tDraft of msDraft.tasks) {
      if (totalTasksPlanned >= 8) break;
      const tKey = tDraft.title.trim().toLowerCase();
      if (existingTaskTitles.has(tKey)) continue;

      const task = db.createTask({
        projectId: input.projectId,
        milestoneId: ms.id,
        title: tDraft.title,
        targetOutcome: tDraft.targetOutcome,
        assignedSeatId:
          tDraft.seatId && activeSeatIds.has(tDraft.seatId)
            ? tDraft.seatId
            : activeSeatIds.has("seat_builder")
              ? "seat_builder"
              : null,
        ownerKind: "agent",
        useSwarm: project.useSwarmByDefault,
        riskLevel: tDraft.riskLevel,
      });
      existingTaskTitles.add(tKey);
      createdTasks += 1;
      totalTasksPlanned += 1;

      const subs =
        tDraft.subtasks.length > 0
          ? tDraft.subtasks
          : ar
            ? ["تنفيذ المهمة والتحقق من النتيجة"]
            : ["Implement task and verify outcome"];
      for (const subTitle of subs) {
        db.createSubtask({
          taskId: task.id,
          title: subTitle,
          ownerKind: "agent",
        });
        createdSubtasks += 1;
      }
    }
  }

  if (createdMilestones > 0 || createdTasks > 0 || createdSubtasks > 0) {
    db.logActivity({
      projectId: input.projectId,
      taskId: null,
      actorSeatId: "seat_gm",
      kind: input.reconcileExisting ? "plan_dynamically_updated" : "plan_bootstrapped",
      summary: `${input.reconcileExisting ? "Updated" : "Generated"} plan: ${createdMilestones} milestone(s), ${createdTasks} task(s), ${createdSubtasks} subtask(s) (${usedAi ? "AI" : "structured fallback"}).`,
    });
  }

  return {
    createdMilestones,
    createdTasks,
    createdSubtasks,
    updatedTasks,
    usedAi,
  };
}
