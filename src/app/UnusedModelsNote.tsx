import {
  getModelExclusionReason,
  type ModelExclusionReason,
} from "../shared/ui-model";
import { useBoardUi } from "./store";
import { arabic } from "../shared/arabic";

const REASON: Record<ModelExclusionReason, { ar: string; en: string }> = {
  list_empty: { ar: arabic`قائمتك فارغة، غير مستخدم`, en: "Your list is empty, not used" },
  not_in_list: { ar: arabic`خارج قائمتك، غير مستخدم`, en: "Outside your list, not used" },
  uncensored_only_after_refusal: { ar: arabic`يعمل فقط حين ترفض النماذج الأخرى`, en: "Works only when the others refuse" },
  cloudroom_credits_off: {
    ar: arabic`متوقف: منعت صرف الرصيد له`,
    en: "Off: you allow no credits for it",
  },
  no_longer_offered: {
    ar: arabic`لم يعد المزوّد يقدّمه، غير مستخدم`,
    en: "No longer offered, not used",
  },
};

/**
 * The server keeps to the owner's list and credit switches and to what the providers offer, so this says which
 * of the saved models it does not use, and why. Null when it uses all of them.
 */
export function useUnusedText(entries: ReadonlyArray<{ providerId: string; model: string }>, locale: "ar" | "en"): string | null {
  const { smartHarnessPolicy: policy, noLongerOfferedModels = [] } = useBoardUi().snapshot;
  if (!policy) return null;
  const isGone = (e: { providerId: string; model: string }) =>
    noLongerOfferedModels.some((m) => m.providerId === e.providerId && m.model === e.model);
  const reasons = entries.flatMap(
    (e) =>
      getModelExclusionReason(policy, e.providerId, e.model) ??
      (isGone(e) ? "no_longer_offered" : []),
  );
  const first = reasons[0];
  if (!first) return null;
  return reasons.length < entries.length
    ? locale === "ar"
      ? arabic`غير مستخدم: ${reasons.length} من ${entries.length}`
      : `Not used: ${reasons.length} of ${entries.length}`
    : reasons.every((r) => r === first)
      ? REASON[first][locale]
      : locale === "ar"
        ? arabic`غير مستخدم`
        : "Not used";
}

/** Stands beside the models that the owner saved for one agent or manager. */
export function UnusedModelsNote(props: { entries: ReadonlyArray<{ providerId: string; model: string }>; locale: "ar" | "en" }) {
  const text = useUnusedText(props.entries, props.locale);
  return text ? <span className="cc-harness-regime-pill cc-harness-regime-redeem">{text}</span> : null;
}
