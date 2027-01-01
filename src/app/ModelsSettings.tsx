import {
  getStandardTaskPlan,
  isStrictModelAllowlistActive,
  isUncensoredModel,
  mayPayForRefused,
  modelKey,
  type BoardLocale,
  type ModelOrder,
  type ProviderCatalogGroup,
  type SmartHarnessPolicy,
} from "../shared/ui-model";
import { ChoiceRows, SwitchRow } from "./Choice";
import { countModels, creditsText, listOf, newEntry, useModelLists, useModelName, useModelSettings } from "./model-settings";
import { ModelQuotas, quotasNow } from "./ModelQuotas";
import { Setting } from "./saved-setting";
import { placeName, type SettingsPlace } from "./settings-places";
import { useBoardUi } from "./store";
import { countOf, Fold, isolated, Onward } from "./ui";
import { arabic } from "../shared/arabic";

type OwnerWords = { ar: [title: string, note: string]; en: [title: string, note: string] };

export const ORDERS: Record<ModelOrder, OwnerWords> = {
  strongest: {
    ar: [arabic`الأقوى أولاً`, arabic`كل عمل بأقوى نموذج متاح، السهل والصعب.`],
    en: ["Strongest first", "All work goes to the strongest model available, easy or hard."],
  },
  balanced: {
    ar: [arabic`المتوازن`, arabic`السهل بنموذج خفيف، والصعب بالأقوى. يوفّر من حصتك.`],
    en: ["Balanced", "Easy work goes to a light model, hard work to the strongest. Saves quota."],
  },
  free: {
    ar: [arabic`المجاني أولاً`, arabic`يبدأ بما لا يستهلك حصتك.`],
    en: ["Free first", "Starts with what does not use up your quota."],
  },
  own: {
    ar: [arabic`ترتيبي`, arabic`الأول في قائمتك يعمل أولاً.`],
    en: ["My own order", "The first one of your list works first."],
  },
};
const NO_FREE = { ar: arabic`لا نموذج مجانياً في قائمتك.`, en: "Your list has no free model." };

/** What he types to find the free ones; the list opens with it. */
const FREE_WORD = { ar: arabic`مجاني`, en: "free" };

/** The part of the settings about the models: what works now, by which rule, and what may be spent. */
export function ModelsSettings({
  locale,
  at,
  onOpenList,
}: {
  locale: BoardLocale;
  /** The setting that the page opens at. */
  at?: SettingsPlace;
  onOpenList: (search: string) => void;
}) {
  const ar = locale === "ar";
  const words = ar ? "ar" : "en";
  const { snapshot } = useBoardUi();
  const { modelsAtFullEffort = false, providerHealth } = snapshot;
  const { policy, change, setOrder, setEffort } = useModelSettings(locale);
  const { lists, known } = useModelLists(false);
  const list = listOf(policy);
  const paused = list.filter((e) => e.enabled === false).length;
  const hasOwnEffort = list.some((e) => e.reasoningEffort && e.reasoningEffort !== "auto");
  const left = providerHealth.find((p) => ["uncensored", "cloudroom-agent"].includes(p.providerId) && p.creditsLimit && p.creditsRemaining != null);
  const hasFree = list.length === 0 || known.size === 0 || list.some((e) => known.get(modelKey(e))?.isFreeUnlimited);

  return (
    <section className="cc-home-section cc-settings-part" aria-labelledby="cc-settings-models">
      <h2 id="cc-settings-models">{ar ? arabic`النماذج` : "Models"}</h2>
      <p className="cc-settings-now">
        <WorksNow policy={policy} locale={locale} />
      </p>
      <Setting at="order">
        <ChoiceRows
          label={placeName("order", ar)}
          value={policy.modelOrder}
          options={(["strongest", "balanced", "free", "own"] as const).map((value) => {
            const [title, note] = ORDERS[value][words];
            const missing = value === "free" && !hasFree && policy.modelOrder !== "free";
            return missing
              ? { value, title, note: NO_FREE[words], open: () => onOpenList(FREE_WORD[words]) }
              : { value, title, note };
          })}
          save={setOrder}
        />
      </Setting>
      {policy.modelOrder === "own" ? (
        <Setting at="balance">
          <SwitchRow
            title={placeName("balance", ar)}
            note={ar ? arabic`قد يسبق الأولَ نموذج قريب منه إن كان أنسب للعمل أو لحصتك.` : "One close behind the first may go before it when it fits the work or your quota better."}
            on={policy.allowSmartRerankWithinPlan}
            save={(on) => change("balance", () => ({ allowSmartRerankWithinPlan: on }))}
          />
        </Setting>
      ) : at === "balance" ? (
        <p className="cc-owner-card-note" data-setting="balance">
          {ar ? arabic`الموازنة حسب صعوبة العمل خيار لترتيبك أنت: اختر «ترتيبي» أولاً، أو «المتوازن».` : "Balancing by how hard the work is belongs to your own order: choose “My own order” first, or “Balanced”."}
        </p>
      ) : null}
      <Setting at="effort">
        <SwitchRow
          title={placeName("effort", ar)}
          note={ar ? arabic`كل نموذج بأعلى جهد عنده. أبطأ، ويستهلك أكثر.` : "Slower, and uses more."}
          on={modelsAtFullEffort}
          save={(on) => setEffort(on ? "full" : "auto")}
        />
      </Setting>
      {policy.lighterEasyWork || hasOwnEffort ? (
        <Setting at="easy">
          <SwitchRow
            title={placeName("easy", ar)}
            note={
              ar
                ? arabic`العمل الصغير القليل الخطر يبدأ بجهد متوسط، فيوفّر من حصتك. إن أُعيد مرة، يكمل بأقوى نموذج وأعلى جهد.`
                : "Small work with little risk starts at medium effort and saves quota. Sent back once, it goes on with the strongest model and full effort."
            }
            on={policy.lighterEasyWork}
            save={(on) => change("easy", () => ({ lighterEasyWork: on }))}
          />
        </Setting>
      ) : at === "easy" ? (
        <p className="cc-owner-card-note" data-setting="easy">
          {ar ? arabic`جهد كل عمل يناسب صعوبته الآن. يظهر هذا الخيار عندما تختار جهداً لنماذجك.` : "The effort already fits how hard the work is. This choice appears once you set an effort for your models."}
        </p>
      ) : null}
      <button type="button" className="cc-toggle-row" data-setting="list" onClick={() => onOpenList("")}>
        <span className="cc-answer-text">
          <span className="cc-answer-title">
            {ar ? arabic`قائمتك: ` : "Your list: "}
            {list.length > 0 ? countModels(list.length, ar) : ar ? arabic`كل النماذج` : "every model"}
          </span>
          {paused > 0 ? (
            <span className="cc-answer-note">
              {ar
                ? arabic`منها ${countOf(paused, ar, { one: arabic`واحد متوقف`, two: arabic`اثنان متوقفان`, few: arabic`متوقفة`, many: arabic`متوقفاً`, hundred: arabic`متوقف`, en: ["", ""] })} مؤقتاً`
                : `${paused} of them paused`}
            </span>
          ) : null}
        </span>
        <Onward />
      </button>
      <Fold
        at="credits"
        startOpen={at === "credits"}
        label={placeName("credits", ar)}
        now={`${creditsUse(policy, ar)} ${left ? creditsText(left, ar) : ar ? arabic`لا نعرف الآن كم بقي` : "How much is left is not known right now"}`}
      >
        <Credits policy={policy} change={change} lists={lists} locale={locale} />
      </Fold>
      <Fold at="quotas" startOpen={at === "quotas"} label={placeName("quotas", ar)} now={quotasNow(snapshot, ar)}>
        <ModelQuotas policy={policy} change={change} locale={locale} />
      </Fold>
    </section>
  );
}

/** Whether the credits may be spent at all, and on what. */
function creditsUse(policy: SmartHarnessPolicy, ar: boolean): string {
  if (policy.allowCloudCreditsForStandardTasks) return ar ? arabic`يُصرف منه عند الحاجة.` : "Spent when needed.";
  if (mayPayForRefused(policy)) return ar ? arabic`فقط لما ترفضه النماذج الأخرى.` : "Only for what the other models refuse.";
  return ar ? arabic`لا يُصرف منه شيء.` : "None of it is spent.";
}

/** One sentence: who works now and who comes after him, or why nobody can and what helps. */
export function WorksNow({
  policy,
  locale,
}: {
  policy: SmartHarnessPolicy;
  locale: BoardLocale;
}) {
  const ar = locale === "ar";
  const nameOf = useModelName();
  const now = useBoardUi().snapshot.unifiedModelController;
  const working = listOf(policy).filter((e) => e.enabled !== false);
  const hasList = isStrictModelAllowlistActive(policy);
  if (hasList && working.length === 0) {
    return ar
      ? arabic`كل نماذج قائمتك متوقفة، لذلك لا يبدأ أي عمل. شغّل واحداً منها أو أضف غيره.`
      : "Every model in your list is paused, so no work starts. Turn one on or add another.";
  }
  const at = working.findIndex((e) => e.providerId === now?.effectiveProviderId && e.model === now.effectiveModel);
  const name = now?.effectiveModel ? isolated(nameOf({ providerId: now.effectiveProviderId ?? "", model: now.effectiveModel })) : null;
  if (now?.noModelAvailable) {
    const why = now.noModelMessage?.[locale] ?? (ar ? arabic`لا يعمل أي نموذج الآن.` : "No model can work now.");
    if (!now.nextModelAvailableAt || !name) return why;
    return ar
      ? arabic`${why} يعود أولاً ${name}. إن لم ترد الانتظار فأضف نموذجاً آخر إلى قائمتك.`
      : `${why} ${name} is back first. If you do not want to wait, add another model to your list.`;
  }
  if (!name) return ar ? arabic`يختار فريقك نموذجاً متاحاً عند بدء كل عمل.` : "Your team picks an available model when work starts.";
  if (!hasList) return ar ? arabic`يعمل فريقك الآن بـ${name}، وكل النماذج مسموحة له.` : `Your team works with ${name} now. Every model is allowed.`;
  const first = getStandardTaskPlan(policy)[0];
  if (now?.fallbackActive && first && first !== working[at]) {
    return ar
      ? arabic`نموذجك الأول ${isolated(nameOf(first))} غير متاح الآن، فيعمل فريقك بـ${name}.`
      : `Your first model ${isolated(nameOf(first))} is not available now, so your team works with ${name}.`;
  }
  const others = working.length - 1;
  if (others === 0) return ar ? arabic`يعمل فريقك الآن بـ${name} وحده.` : `Your team works with ${name} now, and with no other model.`;
  return ar
    ? arabic`يعمل فريقك الآن بـ${name}، وبعده ${countModels(others, ar)}.`
    : `Your team works with ${name} now, with ${countModels(others, ar)} after it.`;
}

type PartProps = { policy: SmartHarnessPolicy; change: ReturnType<typeof useModelSettings>["change"]; locale: BoardLocale };

/** What the credits may be spent on. */
function Credits({ policy, change, lists, locale }: PartProps & { lists: readonly ProviderCatalogGroup[] }) {
  const ar = locale === "ar";
  // His own choice counts, then those of his list. Without either Cloudroom takes one of them.
  const inList = listOf(policy).filter((e) => e.enabled !== false && isUncensoredModel(e.providerId, e.model));
  const chosen = policy.uncensoredModelPlan.length > 0 ? policy.uncensoredModelPlan : inList;
  const chosenAs = new Map(chosen.map((e) => [modelKey(e), e]));
  const offered = lists.flatMap((g) => g.models).filter((m) => m.isUncensored && m.offer !== "existing_only").map(newEntry);
  const models = [...new Map([...inList, ...offered, ...chosen].map((e) => [modelKey(e), chosenAs.get(modelKey(e)) ?? e])).values()];
  const forRefused = mayPayForRefused(policy);
  const nameOf = useModelName();

  return (
    <>
      <Setting at="credits for ordinary work">
        <SwitchRow
          title={ar ? arabic`للأعمال العادية أيضاً` : "For ordinary work too"}
          note={ar ? arabic`فقط عندما لا يبقى نموذج آخر متاحاً.` : "Only when no other model is available."}
          on={policy.allowCloudCreditsForStandardTasks}
          save={(on) => change("credits for ordinary work", () => ({ allowCloudCreditsForStandardTasks: on }))}
        />
      </Setting>
      <Setting at="credits for refused work">
        <SwitchRow
          title={ar ? arabic`لما ترفضه النماذج الأخرى` : "For what the other models refuse"}
          note={ar ? arabic`يكمل العمل بنموذج أقل قيوداً.` : "The work goes on with a model that has fewer limits."}
          on={forRefused}
          save={(on) =>
            change("credits for refused work", () => ({
              allowCloudCreditsForUncensored: on,
              safetyRefusalFallback: on,
              uncensoredEscalationEnabled: on,
            }))
          }
        />
      </Setting>
      {forRefused && models.length > 0 ? (
        <Setting at="models for refused work">
          <p className="cc-owner-card-note">
            {chosen.length > 0
              ? ar
                ? arabic`بهذه النماذج:`
                : "With these models:"
              : ar
                ? arabic`يختار Cloudroom واحداً منها:`
                : "Cloudroom picks one of these:"}
          </p>
          <div className="cc-answers" role="group" aria-label={ar ? arabic`نماذج لما ترفضه النماذج الأخرى` : "Models for what the others refuse"}>
            {models.map((m) => {
              const on = chosenAs.has(modelKey(m));
              // Without any choice the ones of his list would count again.
              const last = on && chosen.length === 1 && inList.length > 0;
              return (
                <button
                  key={modelKey(m)}
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  className="cc-answer-btn cc-tick-btn"
                  disabled={last}
                  onClick={() =>
                    void change("models for refused work", () => ({
                      uncensoredModelPlan: on ? chosen.filter((c) => c !== m) : [...chosen, m].slice(0, 20),
                    }))
                  }
                >
                  <span className="cc-tick" aria-hidden="true" />
                  <span>
                    <bdi>{nameOf(m)}</bdi>
                  </span>
                </button>
              );
            })}
          </div>
        </Setting>
      ) : null}
    </>
  );
}
