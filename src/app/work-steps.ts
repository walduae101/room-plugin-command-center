import { ownName, type PipelineStep, type TaskItem } from "../shared/ui-model";
import type { OwnerText } from "./owner-errors";
import { arabic } from "../shared/arabic";

/** The steps that every team starts with: what they are called for him, and what happens during them. */
const KNOWN: Record<string, { name: OwnerText; now: OwnerText }> = {
  Plan: {
    name: { ar: arabic`ترتيب الخطوات`, en: "Put the steps in order" },
    now: { ar: arabic`يرتّب الفريق خطوات هذا العمل قبل أن يبدأه.`, en: "The team is putting the steps of this work in order before it starts." },
  },
  Implement: {
    name: { ar: arabic`تنفيذ العمل`, en: "Do the work" },
    now: { ar: arabic`ينفّذ الفريق هذا العمل الآن.`, en: "The team is doing this work now." },
  },
  Verify: {
    name: { ar: arabic`تجربة النتيجة`, en: "Try the result" },
    now: { ar: arabic`يجرّب الفريق النتيجة قبل أن تصلك.`, en: "The team is trying the result before it reaches you." },
  },
};

/** A name that somebody gave a step stays as it is. */
export function stepName({ name, gate }: Pick<PipelineStep, "name" | "gate">, ar: boolean): string {
  if (gate === "owner") return ar ? arabic`قرارك` : "Your decision";
  return KNOWN[name]?.name[ar ? "ar" : "en"] ?? ownName(name, ar);
}

export function stepNow(step: Pick<PipelineStep, "name"> | null, ar: boolean): string {
  const known = step && KNOWN[step.name];
  if (known) return known.now[ar ? "ar" : "en"];
  return ar ? arabic`يعمل الفريق على هذا الآن.` : "The team is working on this now.";
}

/** Why finished work is not in the project, and who sees to it. Null when nothing keeps it out. */
export function whyNotIn({ mergeStatus }: Pick<TaskItem, "mergeStatus">, ar: boolean): string | null {
  switch (mergeStatus) {
    case "waiting":
      return ar ? arabic`أُنجز، وينتظر ليدخل المشروع وحده متى أمكن.` : "It is finished, and goes into the project by itself as soon as it can.";
    case "conflict":
      return ar
        ? arabic`أُنجز، لكنه يغيّر ما غيّره عمل آخر. يحلّها مدير المشروع.`
        : "It is finished, but it changes what other work has changed too. The project's manager sorts it out.";
    case "failed":
      return ar
        ? arabic`أُنجز، لكن ضمّه إلى المشروع لم ينجح. يحلّها مدير المشروع.`
        : "It is finished, but bringing it into the project did not work. The project's manager sorts it out.";
    default:
      return null;
  }
}
