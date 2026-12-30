import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { DEFAULT_ALL_PROJECTS_GM_DEFAULT, isSeatActive, resolveTextDir, type BoardLocale, type TastePreference } from "../shared/ui-model";
import { AgentModels } from "./AgentModels";
import { BoardPage } from "./BoardPage";
import { SwitchRow } from "./Choice";
import { LimitNote } from "./LimitNote";
import { seatEntries, useModelSettings } from "./model-settings";
import { Setting, useSavedSetting } from "./saved-setting";
import { SETTINGS_PLACES, placeName, type SettingsPlace } from "./settings-places";
import { Skills } from "./Skills";
import { useBoardUi } from "./store";
import { UnusedOwnModels } from "./UnusedOwnModels";
import { amount, UsageAndQuality } from "./UsageAndQuality";
import { WorkFoldersPanel } from "./WorkFoldersPanel";
import { countOf, FirstFew, Fold, isolated, useKept } from "./ui";
import { arabic } from "../shared/arabic";

const FIRST: SettingsPlace = "agent models";

/** Whether a setting stands behind the last line of the page. */
const isRare = (at: SettingsPlace | undefined): boolean => {
  const ids: string[] = SETTINGS_PLACES.map(({ id }) => id);
  return at !== undefined && ids.indexOf(at) >= ids.indexOf(FIRST);
};

/** What most people never need: one line for each, and one of them open at a time. */
export function AdvancedSettings({ locale, at, onReadProjects }: { locale: BoardLocale; at?: SettingsPlace; onReadProjects: () => void }) {
  const ar = locale === "ar";
  const [open, setOpen] = useState(isRare(at));
  const part = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  // It stands at the end of the page: without this nothing would seem to happen.
  useEffect(() => {
    if (open && pressed.current) part.current?.scrollIntoView?.({ block: "nearest" });
  }, [open]);
  return (
    <div ref={part}>
      <Fold
        open={open}
        onToggle={() => {
          pressed.current = true;
          setOpen((was) => !was);
        }}
        label={ar ? arabic`متقدم` : "Advanced"}
      >
        <Rows locale={locale} at={at} onReadProjects={onReadProjects} />
      </Fold>
    </div>
  );
}

function Rows({ locale, at, onReadProjects }: { locale: BoardLocale; at?: SettingsPlace; onReadProjects: () => void }) {
  const ar = locale === "ar";
  const { snapshot } = useBoardUi();
  const { policy, change } = useModelSettings(locale);
  const [open, setOpen] = useState<SettingsPlace | null>(at ?? null);
  const row = (id: SettingsPlace, now: string, children: ReactNode) => (
    <Fold at={id} label={placeName(id, ar)} now={now} open={open === id} onToggle={() => setOpen((was) => (was === id ? null : id))}>
      {children}
    </Fold>
  );
  const taste = snapshot.tasteProfile.filter((t) => t.weight > 0);
  const managers = snapshot.allProjectsGmDefault ?? DEFAULT_ALL_PROJECTS_GM_DEFAULT;
  const withOwn =
    snapshot.seats.filter((s) => isSeatActive(s) && s.scope !== "project" && seatEntries(s).length > 0).length + (managers.mode === "custom" && managers.modelPool.length > 0 ? 1 : 0);
  const today = snapshot.costSummary?.todayTokens ?? 0;

  return (
    <div className="cc-advanced">
      {row(
        "agent models",
        withOwn === 0
          ? ar ? arabic`كلهم بقائمتك` : "All of them with your list"
          : ar
            ? countOf(withOwn, ar, { one: arabic`واحد منهم بنماذج خاصة`, two: arabic`اثنان منهم بنماذج خاصة`, few: arabic`منهم بنماذج خاصة`, many: arabic`منهم بنماذج خاصة`, en: ["", ""] })
            : `${withOwn} of them with models of their own`,
        <AgentModels locale={locale} />,
      )}
      {row(
        "taste",
        taste.length === 0
          ? ar ? arabic`لم يتعلّم شيئاً بعد` : "Nothing learned yet"
          : countOf(taste.length, ar, { one: arabic`شيء واحد`, two: arabic`شيئان`, few: arabic`أشياء`, many: arabic`شيئاً`, hundred: arabic`شيء`, en: ["thing", "things"] }),
        <Taste taste={taste} locale={locale} />,
      )}
      {row("web page", snapshot.publishedSite ? (ar ? arabic`منشورة` : "Published") : ar ? arabic`غير منشورة` : "Not published", <BoardPage site={snapshot.publishedSite} locale={locale} />)}
      <Skills locale={locale} open={open === "skills"} onToggle={() => setOpen((was) => (was === "skills" ? null : "skills"))} />
      <WorkFoldersPanel locale={locale} open={open === "old folders"} onToggle={() => setOpen((was) => (was === "old folders" ? null : "old folders"))} />
      {row("usage", ar ? arabic`اليوم: ${amount(today, ar)} وحدة` : `Today: ${amount(today, ar)} units`, <UsageAndQuality locale={locale} />)}
      <UnusedOwnModels policy={policy} locale={locale} />
      <Setting at="new chats">
        <SwitchRow
          title={placeName("new chats", ar)}
          note={ar ? arabic`في Cloudroom كله، لا هنا فقط.` : "Everywhere in Cloudroom, not only here."}
          on={policy.syncCloudroomDefaultProvider}
          save={(on) => change("new chats", () => ({ syncCloudroomDefaultProvider: on }))}
        />
      </Setting>
      <button type="button" className="cc-toggle-row" data-setting="read projects" onClick={onReadProjects}>
        <span className="cc-answer-text">
          <span className="cc-answer-title">{placeName("read projects", ar)}</span>
          <span className="cc-answer-note">{ar ? arabic`إن نقص هنا مشروع تراه في Cloudroom.` : "When a project that you see in Cloudroom is missing here."}</span>
        </span>
      </button>
    </div>
  );
}

const EVERYWHERE = "";
/** The strongest come first. More than these are behind one line. */
const MOST_TASTE = 6;

/** What the team has learned from his choices. He can strike one out, and tell them more himself. */
function Taste({ taste, locale }: { taste: readonly TastePreference[]; locale: BoardLocale }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const { save } = useSavedSetting(locale);
  const { snapshot } = useBoardUi();
  const [text, setText] = useKept("the taste he writes", "");
  const [projectId, setProjectId] = useKept("where that taste holds", EVERYWHERE);
  const projects = snapshot.projects.filter((p) => !p.hidden);
  const nameOf = (id: string | null) => projects.find((p) => p.projectId === id)?.name;
  /** The project may have gone since he chose it. */
  const holdsIn = nameOf(projectId) ? projectId : EVERYWHERE;

  const add = async () => {
    const trait = text.trim();
    if (!trait) return;
    const there = new Set(snapshot.tasteProfile.map((t) => t.id));
    let id: string | undefined;
    const saved = await save(
      "taste words",
      async (press) => {
        const answer = await rpc.call("upsertTastePreference", { projectId: holdsIn || null, trait, category: "design", weight: 3, evidence: "Added manually", press });
        id = answer.snapshot.tasteProfile.find((t) => !there.has(t.id))?.id;
        return answer;
      },
      async (_, press) => (id ? await rpc.call("deleteTastePreference", { id, press }) : {}),
      { touches: ["taste", trait] },
    );
    if (saved) setText(() => "");
  };
  const strike = ({ id, projectId: of, trait, category, weight, evidence }: TastePreference) =>
    save(
      "taste words",
      (press) => rpc.call("deleteTastePreference", { id, press }),
      (_, press) => rpc.call("upsertTastePreference", { projectId: of, trait, category, weight, evidence, press }),
      { touches: ["taste", trait] },
    );

  const list = (some: readonly TastePreference[]) => (
    <ul className="cc-home-list">
      {some.map((t) => (
        <li key={t.id} className="cc-service">
          <span className="cc-answer-text">
            <span className="cc-answer-title" dir={resolveTextDir(t.trait, locale)}>
              {t.trait}
            </span>
            {nameOf(t.projectId) ? <span className="cc-answer-note">{ar ? arabic`في ${isolated(nameOf(t.projectId)!)} فقط` : `Only in ${isolated(nameOf(t.projectId)!)}`}</span> : null}
          </span>
          <button type="button" className="cc-quiet-btn" aria-label={ar ? arabic`احذف «${t.trait}»` : `Remove “${t.trait}”`} onClick={() => void strike(t)}>
            {ar ? arabic`احذفه` : "Remove"}
          </button>
        </li>
      ))}
    </ul>
  );

  return (
    <Setting at="taste words">
      {taste.length === 0 ? (
        <p className="cc-owner-card-note">{ar ? arabic`لم يتعلّم الفريق شيئاً بعد. يتعلّم من التصاميم التي تختارها.` : "The team has learned nothing yet. It learns from the designs you choose."}</p>
      ) : (
        <FirstFew items={taste} most={MOST_TASTE} ar={ar}>
          {list}
        </FirstFew>
      )}
      <form
        className="cc-setting"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <input
          className="cc-field"
          dir="auto"
          maxLength={80}
          value={text}
          aria-label={ar ? arabic`شيء تحبه أو لا تحبه في التصميم` : "Something you like or dislike in a design"}
          placeholder={ar ? arabic`مثل: ألوان هادئة` : "Like: big text"}
          onChange={(e) => setText(() => e.target.value)}
        />
        <LimitNote value={text} max={80} ar={ar} />
        <label className="cc-select-row">
          <span className="cc-answer-title">{ar ? arabic`أين يسري` : "Where it holds"}</span>
          <select className="cc-field" value={holdsIn} onChange={(e) => setProjectId(() => e.target.value)}>
            <option value={EVERYWHERE}>{ar ? arabic`في كل المشاريع` : "In every project"}</option>
            {projects.map((p) => (
              <option key={p.projectId} value={p.projectId}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" className="cc-answer-btn" disabled={!text.trim()}>
          {ar ? arabic`أخبر الفريق` : "Tell the team"}
        </button>
      </form>
    </Setting>
  );
}
