import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  balancesByDifficulty,
  isCloudCreditsBilledModel,
  isStrictModelAllowlistActive,
  modelKey,
  typedTextDir,
  type AutoModelPlanEntry,
  type BoardLocale,
  type ModelListProblem,
  type ProviderCatalogGroup,
  type ProviderCatalogModelItem,
  type SmartHarnessPolicy,
} from "../shared/ui-model";
import { DotsMenu, MenuRow } from "./DotsMenu";
import { countModels, EFFORT, EVERYBODY, listOf, newEntry, useModelLists, useModelName, useModelSettings, type ModelChange } from "./model-settings";
import { ORDERS, WorksNow } from "./ModelsSettings";
import type { OwnerText } from "./owner-errors";
import { useStep } from "./page-steps";
import { Setting } from "./saved-setting";
import { useBoardUi } from "./store";
import { useUnusedText } from "./UnusedModelsNote";
import { afterComma, Fold, isolated } from "./ui";
import { arabic } from "../shared/arabic";

/** So many models fit into the list. */
const MOST = 60;
/** More of one provider than this opens on request. */
const FIRST_MODELS = 6;

const HARNESS = "Settings > Agents > Harness";
/** What to do when a provider cannot say what it offers. */
const PROBLEM: Record<ModelListProblem, OwnerText> = {
  unavailable: { ar: arabic`غير متاح في Cloudroom الآن.`, en: "Not available in Cloudroom right now." },
  not_installed: {
    ar: arabic`برنامجه غير مثبّت على الكمبيوتر. ثبّته في Cloudroom من ${HARNESS}.`,
    en: `Its program is not installed on your computer. Install it in Cloudroom under ${HARNESS}.`,
  },
  outdated: {
    ar: arabic`برنامجه يحتاج إلى تحديث. حدّثه في Cloudroom من ${HARNESS}.`,
    en: `Its program needs an update. Update it in Cloudroom under ${HARNESS}.`,
  },
  sign_in: {
    ar: arabic`يحتاج تسجيل دخولك. سجّل الدخول في Cloudroom من ${HARNESS}.`,
    en: `Needs your sign-in. Sign in in Cloudroom under ${HARNESS}.`,
  },
  timeout: { ar: arabic`لم يجب في الوقت المحدد.`, en: "It did not answer in time." },
  offline: { ar: arabic`الكمبيوتر غير متصل بـCloudroom الآن.`, en: "Your computer is not connected to Cloudroom right now." },
  unreadable: { ar: arabic`تعذّرت قراءة نماذجه.`, en: "Its models could not be read." },
};
const NOT_READY: OwnerText = {
  ar: arabic`غير جاهز. ثبّته أو سجّل الدخول إليه في Cloudroom من ${HARNESS}.`,
  en: `Not ready. Install it or sign in to it in Cloudroom under ${HARNESS}.`,
};

const NO_NEWS: OwnerText = { ar: arabic`لم يتغير شيء.`, en: "Nothing has changed." };
const NOT_CONFIRMED: OwnerText = {
  ar: arabic`لم يؤكد المزوّد هذه القائمة بعد، وقد تتغير.`,
  en: "The provider has not confirmed this list yet. It may change.",
};

const without = (list: readonly AutoModelPlanEntry[], key: string) => list.filter((e) => modelKey(e) !== key);

/** A list that is empty would let nobody work. Without a list every model may. */
const listOrAll = (autoModelPlan: AutoModelPlanEntry[]): Partial<SmartHarnessPolicy> =>
  autoModelPlan.length > 0
    ? { autoModelPlan, autoModelPlanMode: "strict_allowlist" }
    : { autoModelPlan, autoModelPlanMode: "auto_all", modelOrder: "balanced", ownOrder: [] };

/** Every model may work, and his list waits in his own order until he wants it again. */
const everyModel: ModelChange = (was) => ({
  autoModelPlanMode: "auto_all",
  modelOrder: "balanced",
  ...(was.modelOrder === "own" ? { ownOrder: was.autoModelPlan.map(modelKey) } : {}),
});

function waitingList({ autoModelPlan, ownOrder }: SmartHarnessPolicy): AutoModelPlanEntry[] {
  const place = (e: AutoModelPlanEntry) => (ownOrder.includes(modelKey(e)) ? ownOrder.indexOf(modelKey(e)) : ownOrder.length);
  return [...autoModelPlan].sort((a, b) => place(a) - place(b));
}

const inHisOrder = (autoModelPlan: AutoModelPlanEntry[]): Partial<SmartHarnessPolicy> => ({
  autoModelPlan,
  autoModelPlanMode: "strict_allowlist",
  modelOrder: "own",
  ownOrder: autoModelPlan.map(modelKey),
});
const hisListAgain: ModelChange = (was) => inHisOrder(waitingList(was));

function placed(list: readonly AutoModelPlanEntry[], key: string, to: number): AutoModelPlanEntry[] {
  const rest = without(list, key);
  rest.splice(to, 0, ...list.filter((e) => modelKey(e) === key));
  return rest;
}

const moveTo =
  (key: string, to: number): ModelChange =>
  (was) => ({ autoModelPlan: placed(was.autoModelPlan, key, to) });

const remove =
  (key: string): ModelChange =>
  (was) => listOrAll(without(listOf(was), key));

const edit =
  (key: string, change: Partial<AutoModelPlanEntry>): ModelChange =>
  (was) => ({ autoModelPlan: was.autoModelPlan.map((e) => (modelKey(e) === key ? { ...e, ...change } : e)) });

const add =
  (entries: readonly AutoModelPlanEntry[]): ModelChange =>
  (was) => {
    const waits = !isStrictModelAllowlistActive(was) && was.autoModelPlan.length > 0;
    const list = waits ? waitingList(was) : listOf(was);
    const missing = entries.filter((e) => !list.some((there) => modelKey(there) === modelKey(e)));
    return (waits ? inHisOrder : listOrAll)([...list, ...missing].slice(0, MOST));
  };

/** The models he allows, in the order in which they work. The header of the board says where he is and leads back. */
export function ModelList({ locale, search }: { locale: BoardLocale; search: string }) {
  const ar = locale === "ar";
  const { policy, change } = useModelSettings(locale);
  const offers = useModelLists(true);
  const page = useRef<HTMLElement>(null);
  const list = listOf(policy);

  // On a low screen the whole board scrolls, and it stays where the settings were.
  useLayoutEffect(() => void page.current?.scrollIntoView?.({ block: "start" }), []);

  return (
    <section ref={page} className="cc-home-section cc-settings-part cc-model-page" aria-label={ar ? arabic`قائمتك` : "Your list"}>
      <p className="cc-owner-card-note">
        {list.length === 0
          ? ar
            ? arabic`يستعمل فريقك كل النماذج. إذا أضفت نموذجاً هنا، استعمل ما في قائمتك فقط.`
            : "Your team uses every model. Once you add one here, it uses only what is in your list."
          : list.every((e) => e.enabled === false)
            ? <WorksNow policy={policy} locale={locale} />
            : policy.modelOrder === "own"
              ? balancesByDifficulty(policy)
                ? ar
                  ? arabic`يعمل الأول أولاً. قد يسبقه نموذج قريب منه إن كان أنسب للعمل أو لحصتك.`
                  : "The first one works first. One close behind it may go before it when it fits the work or your quota better."
                : ar
                  ? arabic`يعمل الأول أولاً، ثم الذي بعده حين لا يكون متاحاً.`
                  : "The first one works first, and the next one when it is not available."
              : ar
                ? arabic`الترتيب الآن: ${ORDERS[policy.modelOrder].ar.join(". ")} إذا غيّرت مكان نموذج صار الترتيب ترتيبك.`
                : `Sorted by: ${ORDERS[policy.modelOrder].en.join(". ")} Once you move a model, the order is your own.`}
      </p>
      <AddModels list={list} offers={offers} change={change} search={search} locale={locale} />
      {list.length > 0 ? (
        <>
          <Rows list={list} known={offers.known} change={change} locale={locale} />
          <Setting at="all models">
            <button type="button" className="cc-quiet-btn" onClick={() => void change("all models", everyModel)}>
              {ar ? arabic`استعمل كل النماذج بدل القائمة` : "Use every model instead of a list"}
            </button>
          </Setting>
        </>
      ) : policy.autoModelPlan.length > 0 ? (
        <Setting at="his list">
          <button type="button" className="cc-quiet-btn" onClick={() => void change("his list", hisListAgain)}>
            {ar ? arabic`ارجع إلى قائمتك: ` : "Go back to your list: "}
            {countModels(policy.autoModelPlan.length, ar)}
          </button>
        </Setting>
      ) : null}
    </section>
  );
}

type Change = ReturnType<typeof useModelSettings>["change"];

/** So close to the edge of the page a dragged model takes the page along. */
const EDGE = 72;

function Rows({
  list,
  known,
  change,
  locale,
}: {
  list: readonly AutoModelPlanEntry[];
  known: ReadonlyMap<string, ProviderCatalogModelItem>;
  change: Change;
  locale: BoardLocale;
}) {
  const ar = locale === "ar";
  const nameOf = useModelName();
  const rows = useRef<HTMLOListElement>(null);
  /** What he drags, and where it comes to stand when he lets go. */
  const held = useRef<{ key: string; to: number; y: number; moved: boolean; frame: number } | null>(null);
  const [drag, setDrag] = useState<{ key: string; to: number } | null>(null);
  /** What he moves with the arrow keys. It is saved when he lets go of the key. */
  const [keyed, setKeyed] = useState<{ key: string; to: number } | null>(null);
  const [said, setSaid] = useState("");
  const shown = keyed ? placed(list, keyed.key, keyed.to) : list;
  const placeOf = (key: string) => list.findIndex((e) => modelKey(e) === key);

  const aim = () => {
    const now = held.current;
    if (!now) return;
    const others = [...(rows.current?.children ?? [])].filter((row) => (row as HTMLElement).dataset.key !== now.key);
    now.to = others.filter((row) => {
      const { top, height } = row.getBoundingClientRect();
      return top + height / 2 < now.y;
    }).length;
    setDrag({ key: now.key, to: now.to });
  };
  const follow = () => {
    const now = held.current;
    if (!now) return;
    const page = rows.current?.closest(".cc-home");
    if (page && now.moved) {
      const { top, bottom } = page.getBoundingClientRect();
      const step = now.y < top + EDGE ? -12 : now.y > bottom - EDGE ? 12 : 0;
      page.scrollTop += step;
      if (step) aim();
    }
    now.frame = requestAnimationFrame(follow);
  };
  const letGo = (save: boolean) => {
    const now = held.current;
    if (!now) return;
    cancelAnimationFrame(now.frame);
    held.current = null;
    setDrag(null);
    if (save && now.to !== placeOf(now.key)) void change(now.key, moveTo(now.key, now.to));
  };
  useEffect(() => () => cancelAnimationFrame(held.current?.frame ?? 0), []);

  const settleKeys = () => {
    if (!keyed) return;
    setKeyed(null);
    if (keyed.to !== placeOf(keyed.key)) void change(keyed.key, moveTo(keyed.key, keyed.to));
  };
  const byKey = (e: KeyboardEvent, key: string, name: string) => {
    if (e.key === "Escape") {
      letGo(false);
      setKeyed(null);
    }
    const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const to = Math.max(0, Math.min(list.length - 1, (keyed?.to ?? placeOf(key)) + step));
    setKeyed({ key, to });
    setSaid(ar ? arabic`${isolated(name)} في المكان ${to + 1} من ${list.length}` : `${isolated(name)} is number ${to + 1} of ${list.length}`);
  };

  const others = drag ? without(list, drag.key) : [];
  const sideOf = (key: string): string => {
    if (!drag || drag.key === key || drag.to === placeOf(drag.key)) return drag?.key === key ? "cc-dragged" : "";
    const at = others.findIndex((e) => modelKey(e) === key);
    return at === drag.to ? "cc-drop-before" : at === others.length - 1 && drag.to === others.length ? "cc-drop-after" : "";
  };

  return (
    <>
      <ol ref={rows} className="cc-home-list cc-model-rows">
        {shown.map((entry, i) => {
          const key = modelKey(entry);
          const name = nameOf(entry);
          return (
            <li key={key} data-key={key} className={sideOf(key) || undefined}>
              <Setting at={key}>
                <div className="cc-model-row">
                  <button
                    type="button"
                    className="cc-round-btn cc-model-grip"
                    aria-label={ar ? arabic`انقل ${name}، مكانه ${i + 1} من ${list.length}` : `Move ${name}, number ${i + 1} of ${list.length}`}
                    aria-keyshortcuts="ArrowUp ArrowDown"
                    title={ar ? arabic`اسحبه، أو حرّكه بالسهمين أعلى وأسفل` : "Drag it, or move it with the up and down arrows"}
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      e.currentTarget.setPointerCapture?.(e.pointerId);
                      held.current = { key, to: i, y: e.clientY, moved: false, frame: requestAnimationFrame(follow) };
                      setDrag({ key, to: i });
                    }}
                    onPointerMove={(e) => {
                      if (!held.current) return;
                      held.current.y = e.clientY;
                      held.current.moved = true;
                      aim();
                    }}
                    onPointerUp={() => letGo(true)}
                    onPointerCancel={() => letGo(false)}
                    onKeyDown={(e) => byKey(e, key, name)}
                    onKeyUp={settleKeys}
                    onBlur={settleKeys}
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <path d="M9 4a2 2 0 1 1 0 4 2 2 0 0 1 0-4Zm6 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4ZM9 10a2 2 0 1 1 0 4 2 2 0 0 1 0-4Zm6 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4ZM9 16a2 2 0 1 1 0 4 2 2 0 0 1 0-4Zm6 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4Z" />
                    </svg>
                  </button>
                  <span className="cc-model-place">{i + 1}</span>
                  <About entry={entry} name={name} known={known.get(key)} locale={locale} />
                  <span className="cc-model-acts">
                    <Effort entry={entry} name={name} known={known.get(key)} locale={locale} save={(reasoningEffort) => void change(key, edit(key, { reasoningEffort }))} />
                    {i > 0 ? (
                      <button
                        type="button"
                        className="cc-quiet-btn"
                        aria-label={ar ? arabic`إلى الأعلى: ${name}` : `To the top: ${name}`}
                        onClick={(e) => {
                          // The first row has no such button, so the keyboard goes on at its grip.
                          e.currentTarget.closest("li")?.querySelector("button")?.focus();
                          void change(key, moveTo(key, 0));
                        }}
                      >
                        {ar ? arabic`إلى الأعلى` : "To the top"}
                      </button>
                    ) : null}
                  </span>
                  <DotsMenu label={ar ? arabic`المزيد عن ${name}` : `More about ${name}`} locale={locale}>
                    <p className="cc-menu-note">
                      <bdi>{name}</bdi>
                    </p>
                    <MenuRow onPress={() => void change(key, edit(key, { enabled: entry.enabled === false }))}>
                      {entry.enabled === false ? (ar ? arabic`شغّله من جديد` : "Turn it on again") : ar ? arabic`أوقفه مؤقتاً` : "Pause it"}
                    </MenuRow>
                    <MenuRow
                      danger
                      onPress={() => {
                        // Its row leaves with the press, so the keyboard goes on in the row that takes its place.
                        rows.current?.children[i === list.length - 1 ? i - 1 : i + 1]?.querySelector("button")?.focus();
                        void change(key, remove(key));
                      }}
                    >
                      {ar ? arabic`احذفه من القائمة` : "Remove it from the list"}
                    </MenuRow>
                  </DotsMenu>
                </div>
              </Setting>
            </li>
          );
        })}
      </ol>
      <span className="cc-sr-only" role="status">
        {said}
      </span>
    </>
  );
}

type RowPart = { entry: AutoModelPlanEntry; name: string; known: ProviderCatalogModelItem | undefined; locale: BoardLocale };

/** Its name and its provider, and in words what is special about it now. */
function About({ entry, name, known, locale }: RowPart) {
  const ar = locale === "ar";
  const { providerHealth, unifiedModelController: now, usedUpModels = [] } = useBoardUi().snapshot;
  const health = providerHealth.find((p) => p.providerId === entry.providerId);
  const unused = useUnusedText([entry], locale);
  const on = entry.enabled !== false;
  const usedUp = usedUpModels.some((m) => modelKey(m) === modelKey(entry));
  const worksNow = !now?.noModelAvailable && now?.effectiveProviderId === entry.providerId && now.effectiveModel === entry.model;
  const notes = [
    !on && (ar ? arabic`متوقف مؤقتاً` : "Paused"),
    on && worksNow && (ar ? arabic`يعمل الآن` : "Working now"),
    on && usedUp && (ar ? arabic`نفدت حصته الآن` : "Used up for now"),
    on && !usedUp && health?.status === "blocked" && (ar ? arabic`لا يعمل الآن` : "Not working right now"),
    known?.isFreeUnlimited && (ar ? arabic`مجاني` : "Free"),
    (known?.isCloudCreditsBilled ?? isCloudCreditsBilledModel(entry.providerId, entry.model)) && (ar ? arabic`من رصيد Cloudroom` : "From Cloudroom credits"),
    known?.offer === "existing_only" && (ar ? arabic`نموذج أقدم يعمل ما دام في قائمتك` : "Older model, works while it is in your list"),
    on && unused,
  ].filter((note) => typeof note === "string");
  return (
    <span className="cc-model-about">
      <span className="cc-answer-title">
        <bdi>{name}</bdi>
      </span>
      <span className="cc-model-notes">
        <bdi>{health?.displayName || entry.providerId}</bdi>
        {notes.map((note) => (
          <span key={note}>{afterComma(note, ar)}</span>
        ))}
      </span>
    </span>
  );
}

function Effort({ entry, name, known, locale, save }: RowPart & { save: (effort: string) => void }) {
  const efforts = [...new Set(["auto", ...(known?.supportedEfforts ?? ["low", "medium", "high", "xhigh", "max"]), entry.reasoningEffort])];
  return (
    <select
      className="cc-field cc-model-effort"
      aria-label={locale === "ar" ? arabic`جهد ${name}` : `Effort of ${name}`}
      value={entry.reasoningEffort}
      onChange={(e) => save(e.target.value)}
    >
      {efforts.map((effort) => (
        <option key={effort} value={effort}>
          {EFFORT[effort]?.[locale] ?? effort}
        </option>
      ))}
    </select>
  );
}

/** The field above the list. It searches every model of every provider; before he types it shows the providers he uses. */
function AddModels({
  list,
  offers,
  change,
  search,
  locale,
}: {
  list: readonly AutoModelPlanEntry[];
  offers: ReturnType<typeof useModelLists>;
  change: Change;
  search: string;
  locale: BoardLocale;
}) {
  const ar = locale === "ar";
  const nameOf = useModelName();
  const { unifiedModelController: now } = useBoardUi().snapshot;
  const [query, setQuery] = useState(search);
  const [open, setOpen] = useState(search !== "");
  const { lists, asking, failed, ask } = offers;
  const close = () => {
    setQuery("");
    setOpen(false);
  };
  // One step back leads to his list, not out of the page.
  useStep(open, close);

  const inUse = (g: ProviderCatalogGroup) =>
    g.ready && (now?.cloudroomConfigSynced && now.activeCloudroomProviderIds.length > 0 ? now.activeCloudroomProviderIds.includes(g.providerId) : g.enabledInCloudroom !== false);
  const groups = [...lists.filter(inUse), ...lists.filter((g) => !inUse(g))];
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (text: string) => words.every((word) => text.toLowerCase().includes(word));
  const found = (g: ProviderCatalogGroup) =>
    g.models.filter(
      (m) =>
        m.offer !== "existing_only" &&
        matches([g.providerId, g.displayName, m.model, m.displayName, nameOf(m), m.description, m.isFreeUnlimited ? arabic`free unlimited مجاني` : "", m.isUncensored ? "uncensored" : ""].join(" ")),
    );
  const shown = groups.map((g) => ({ group: g, models: found(g) })).filter(({ group, models }) => (words.length > 0 ? models.length > 0 || matches(`${group.providerId} ${group.displayName}`) : inUse(group)));
  const others = words.length > 0 ? [] : groups.filter((g) => !inUse(g));
  const part = (group: ProviderCatalogGroup, models: ProviderCatalogModelItem[]) => (
    <Offers
      key={group.providerId}
      group={group}
      models={models}
      list={list}
      asking={asking === group.providerId}
      failed={failed === group.providerId}
      onAsk={() => ask(group.providerId)}
      change={change}
      locale={locale}
    />
  );

  return (
    <Setting at="add">
      <div className="cc-model-add">
        <input
          type="search"
          className="cc-field"
          value={query}
          dir={typedTextDir(query, locale)}
          aria-label={ar ? arabic`أضف نموذجاً` : "Add a model"}
          placeholder={ar ? arabic`أضف نموذجاً…` : "Add a model…"}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.stopPropagation();
            close();
          }}
        />
        {open ? (
          <button type="button" className="cc-quiet-btn" onClick={close}>
            {ar ? arabic`تم` : "Done"}
          </button>
        ) : null}
      </div>
      {open ? (
        <div className="cc-model-offers" role="region" aria-label={ar ? arabic`نماذج يمكنك إضافتها` : "Models you can add"}>
          {list.length >= MOST ? (
            <p className="cc-owner-card-note">
              {ar ? arabic`قائمتك ممتلئة: ${MOST} نموذجاً. احذف واحداً لتضيف غيره.` : `Your list is full with ${MOST} models. Remove one to add another.`}
            </p>
          ) : null}
          {shown.map(({ group, models }) => part(group, models))}
          {others.length > 0 ? (
            <Fold label={ar ? arabic`مزوّدون آخرون (${others.length})` : `Other providers (${others.length})`}>{others.map((g) => part(g, found(g)))}</Fold>
          ) : null}
          <div className="cc-quiet-line" role="status">
            <span className="cc-owner-card-note">
              {asking === EVERYBODY
                ? ar
                  ? arabic`تُقرأ قوائم المزوّدين الآن…`
                  : "Reading the lists of the providers…"
                : failed === EVERYBODY
                  ? ar
                    ? arabic`تعذّرت قراءة قوائم المزوّدين.`
                    : "The lists of the providers could not be read."
                  : words.length > 0 && shown.length === 0
                    ? ar
                      ? arabic`لا نموذج بهذا الاسم. جرّب كلمة أخرى.`
                      : "No model with this name. Try another word."
                    : null}
            </span>
            {asking === EVERYBODY ? null : (
              <button type="button" className="cc-quiet-btn" onClick={() => ask()}>
                {ar ? arabic`اقرأ القوائم من جديد` : "Read the lists again"}
              </button>
            )}
          </div>
        </div>
      ) : null}
    </Setting>
  );
}

/** One provider: all of its models with one press, or each by itself. A press on a chosen one takes it out again. */
function Offers({
  group,
  models,
  list,
  asking,
  failed,
  onAsk,
  change,
  locale,
}: {
  group: ProviderCatalogGroup;
  /** Those that fit what he typed. */
  models: ProviderCatalogModelItem[];
  list: readonly AutoModelPlanEntry[];
  asking: boolean;
  /** He has just asked this provider again, and it did not help. */
  failed: boolean;
  onAsk: () => void;
  change: Change;
  locale: BoardLocale;
}) {
  const ar = locale === "ar";
  const [all, setAll] = useState(false);
  const nameOf = useModelName();
  const name = group.displayName || group.providerId;
  const offered = group.models.filter((m) => m.offer !== "existing_only");
  const has = (m: ProviderCatalogModelItem) => list.some((e) => modelKey(e) === modelKey(m));
  const problem = group.loadError ? PROBLEM[group.loadError] : group.ready ? null : NOT_READY;
  const nothing = offered.length === 0 ? { ar: arabic`لا يقدّم نماذج الآن.`, en: "It offers no models right now." } : null;
  const unconfirmed = offered.some((m) => m.offer === "unconfirmed") ? NOT_CONFIRMED : null;
  // One line: what is wrong and what helps, and whether the models below it are certain.
  const trouble = [failed && NO_NEWS, problem ?? nothing, unconfirmed].flatMap((text) => (text ? text[locale] : [])).join(" ");
  const shown = all ? models : models.slice(0, FIRST_MODELS);

  return (
    <section className="cc-model-offer" aria-label={name}>
      <div className="cc-home-heading">
        <h3>
          <bdi>{name}</bdi>
        </h3>
        {offered.length > 1 ? (
          <button type="button" className="cc-quiet-btn" disabled={offered.every(has) || list.length >= MOST} onClick={() => void change("add", add(offered.map(newEntry)))}>
            {ar ? arabic`كل نماذج ${isolated(name)} (${offered.length})` : `All models of ${isolated(name)} (${offered.length})`}
          </button>
        ) : null}
      </div>
      {trouble ? (
        <div className="cc-quiet-line">
          <span className="cc-owner-card-note" role="status">
            {trouble}
          </span>
          <button type="button" className="cc-quiet-btn" disabled={asking} onClick={onAsk}>
            {asking ? (ar ? arabic`يُسأل الآن` : "Asking") : ar ? arabic`حاول من جديد` : "Try again"}
          </button>
        </div>
      ) : null}
      {shown.length > 0 ? (
        <div className="cc-model-choices">
          {shown.map((m) => (
            <button
              key={m.model}
              type="button"
              role="checkbox"
              aria-checked={has(m)}
              className="cc-answer-btn cc-tick-btn"
              disabled={!has(m) && list.length >= MOST}
              onClick={() => void change("add", has(m) ? remove(modelKey(m)) : add([newEntry(m)]))}
            >
              <span className="cc-tick" aria-hidden="true" />
              <span className="cc-answer-text">
                <span className="cc-answer-title">
                  <bdi>{nameOf(m)}</bdi>
                </span>
                {m.isFreeUnlimited || m.isCloudCreditsBilled ? (
                  <span className="cc-answer-note">
                    {m.isFreeUnlimited ? (ar ? arabic`مجاني` : "Free") : ar ? arabic`من رصيد Cloudroom` : "From Cloudroom credits"}
                  </span>
                ) : null}
              </span>
            </button>
          ))}
        </div>
      ) : null}
      {models.length > shown.length ? (
        <button type="button" className="cc-quiet-btn" onClick={() => setAll(true)}>
          {ar ? arabic`أظهر الباقي (${models.length - shown.length})` : `Show the rest (${models.length - shown.length})`}
        </button>
      ) : null}
    </section>
  );
}
