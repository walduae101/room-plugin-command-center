import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { Press } from "../shared/press-order";
import { MACHINE_LIMIT_CHOICES, type MachineLimitStatus } from "../shared/machine-limit";
import { commonChoice, MODE_OF_A_NEW_PROJECT, modeWithoutNight } from "../shared/common-choice";
import type { BoardLocale, ProjectProfile } from "../shared/ui-model";
import { AdvancedSettings } from "./AdvancedSettings";
import { Alerts } from "./Alerts";
import { SelectField } from "./Choice";
import { tabStops } from "./focus";
import { exceptText, LikeTheOthers, MOST_NAMES, PROJECTS, useChoiceForAll } from "./for-all";
import { ModelList } from "./ModelList";
import { ModelsSettings } from "./ModelsSettings";
import { useScrollPlace } from "./page-place";
import type { Place } from "./page-steps";
import { Setting, useSavedSetting } from "./saved-setting";
import { Services } from "./Services";
import { placeName, type SettingsPlace } from "./settings-places";
import { Sounds } from "./Sounds";
import { useBoardUi } from "./store";
import { AllMayUse } from "./TeamMayUse";
import { DesignsFirst, WHEN_ASKED, WhenAsked } from "./WhenAsked";
import { countOf, Fold, isolated, Onward } from "./ui";
import { arabic } from "../shared/arabic";

type SettingsPageProps = {
  /** Those he sees on the board. */
  projects: readonly ProjectProfile[];
  locale: BoardLocale;
  place: Place;
  /** The setting he looked for: the page opens there. */
  at?: SettingsPlace;
  /** He was at `at` before, so the page stands where he left it. */
  comesBack?: boolean;
  onOpenModelList: (search: string) => void;
  onOpenProjectSettings: (projectId: string) => void;
  onChangeLocale: (next: BoardLocale) => unknown;
  onReadProjects: () => void;
};

/** All settings on one page. What is rare stands behind one line, and every change is saved with the press. */
export function SettingsPage({ projects, locale, place, at, comesBack, onOpenModelList, onOpenProjectSettings, onChangeLocale, onReadProjects }: SettingsPageProps) {
  const ar = locale === "ar";
  const page = useScrollPlace(place, !at || comesBack);
  /** Goes to the setting he looked for. One that is still being read comes later, unless he is somewhere else by then. */
  const arrive = () => {
    const setting = at && page.current?.querySelector<HTMLElement>(`[data-setting="${at}"]`);
    if (!setting || page.current?.contains(document.activeElement)) return;
    const stop = setting.matches("button") ? setting : tabStops(setting)[0];
    // Nothing to press there yet, so the words themselves are what he goes on from.
    if (!stop) setting.tabIndex = -1;
    // Not the whole setting: what is open in it can be taller than the screen.
    const first = stop ?? setting;
    if (!comesBack) first.scrollIntoView?.({ block: "center" });
    first.focus({ preventScroll: true });
  };
  useEffect(arrive, []);

  return (
    <main ref={page} className="cc-home" aria-label={ar ? arabic`الإعدادات` : "Settings"}>
      <div className="cc-home-column">
        <ModelsSettings locale={locale} at={at} onOpenList={onOpenModelList} />
        <Part name={ar ? arabic`الوكلاء والمشاريع` : "Agents and projects"}>
          <AllProjectsChoices projects={projects} locale={locale} at={at} />
          <ComputerShare locale={locale} />
          {projects.length > 0 ? (
            <Fold
              at="projects"
              startOpen={at === "projects"}
              label={placeName("projects", ar)}
              now={countOf(projects.length, ar, PROJECTS)}
            >
              <div className="cc-answers">
                {projects.map(({ projectId, name }) => (
                  <button key={projectId} type="button" className="cc-toggle-row" onClick={() => onOpenProjectSettings(projectId)}>
                    <span className="cc-answer-text">
                      <bdi className="cc-answer-title">{name}</bdi>
                    </span>
                    <Onward />
                  </button>
                ))}
              </div>
            </Fold>
          ) : null}
        </Part>
        <Part name={ar ? arabic`القدرات والخدمات` : "Abilities and services"}>
          {projects.length > 0 ? <AllMayUse projects={projects} locale={locale} open={at === "may use"} /> : null}
          <Services projects={projects} locale={locale} at={at} onRead={arrive} />
        </Part>
        <Part name={ar ? arabic`التفضيلات والتنبيهات` : "Preferences and alerts"}>
          <Alerts locale={locale} at={at} />
          <Sounds locale={locale} at={at} />
          <div className="cc-setting" data-setting="language">
            <SelectField
              label={placeName("language", ar)}
              value={locale}
              options={[
                { value: "ar", title: arabic`العربية` },
                { value: "en", title: "English" },
              ]}
              save={async (next) => onChangeLocale(next)}
            />
          </div>
        </Part>
        <AdvancedSettings locale={locale} at={at} onReadProjects={onReadProjects} />
      </div>
    </main>
  );
}

/** The models he allows, as a page of their own above the settings. */
export function ModelListPage({ locale, search }: { locale: BoardLocale; search: string }) {
  return (
    <main className="cc-home">
      <div className="cc-home-column">
        <ModelList locale={locale} search={search} />
      </div>
    </main>
  );
}

function Part({ name, children }: { name: string; children: ReactNode }) {
  return (
    <section className="cc-home-section cc-settings-part" aria-label={name}>
      <h2>{name}</h2>
      {children}
    </section>
  );
}

/** When the team asks him, for all projects at once and for those that come later. */
function AllProjectsChoices({ projects, locale, at }: { projects: readonly ProjectProfile[]; locale: BoardLocale; at?: SettingsPlace }) {
  const ar = locale === "ar";
  const { snapshot } = useBoardUi();
  const change = useChoiceForAll(locale);
  if (projects.length === 0) {
    const mode = snapshot.chosenForAll?.autonomyMode ?? MODE_OF_A_NEW_PROJECT;
    return (
      <>
        <Fold at="asked" startOpen={at === "asked"} label={placeName("asked", ar)} now={WHEN_ASKED[mode][locale][0]}>
          <Setting at="when asked">
            <WhenAsked value={mode} save={(next) => change("when asked", { autonomyMode: next })} locale={locale} />
          </Setting>
        </Fold>
        <p className="cc-owner-card-note" data-setting={at === "projects" || at === "may use" ? at : "designs"}>
          {ar ? arabic`عندما تضيف مشروعاً، تظهر هنا بقية إعداداته.` : "Once you add a project, the rest of its settings stand here."}
        </p>
      </>
    );
  }

  const night = snapshot.overnightMission;
  const { autonomyMode, designAutopilot } = commonChoice(projects, night, snapshot.chosenForAll);
  const others = projects.filter((p) => modeWithoutNight(p, night) !== autonomyMode);
  const exceptions =
    others.length > MOST_NAMES
      ? [exceptText(others, projects.length, ar)]
      : others.map((p) => `${isolated(p.name)}: ${WHEN_ASKED[modeWithoutNight(p, night)][locale][0]}.`);
  const usual = WHEN_ASKED[autonomyMode][locale][0];
  const otherDesigns = projects.filter((p) => p.designAutopilot !== designAutopilot);
  return (
    <>
      <Fold at="asked" startOpen={at === "asked"} label={placeName("asked", ar)} now={others.length > 0 ? `${usual}. ${exceptions.join(" ")}` : usual}>
        <Setting at="when asked">
          <WhenAsked value={autonomyMode} save={(mode) => change("when asked", { autonomyMode: mode })} locale={locale} />
          <LikeTheOthers others={others} ar={ar} onPress={() => void change("when asked", { autonomyMode, exceptionsToo: true })} />
        </Setting>
      </Fold>
      <Setting at="designs">
        <DesignsFirst value={!designAutopilot} save={(on) => change("designs", { designAutopilot: !on })} locale={locale} />
        {otherDesigns.length > 0 ? (
          <div className="cc-quiet-line">
            <p className="cc-owner-card-note">{exceptText(otherDesigns, projects.length, ar)}</p>
            <LikeTheOthers others={otherDesigns} ar={ar} onPress={() => void change("designs", { designAutopilot, exceptionsToo: true })} />
          </div>
        ) : null}
      </Setting>
    </>
  );
}

const LOOK_AGAIN_MS = 30_000;
/** What all agents together may take from this computer, and what they take now. */
function ComputerShare({ locale }: { locale: BoardLocale }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const { save } = useSavedSetting(locale);
  const [limit, setLimit] = useState<MachineLimitStatus | null>(null);
  const last = useRef<MachineLimitStatus | null>(null);
  const show = (next: MachineLimitStatus) => {
    last.current = next;
    setLimit(next);
  };
  const [unread, setUnread] = useState(false);

  useEffect(() => {
    let isHere = true;
    const look = () =>
      rpc.call("getMachineLimit", {}).then(
        (answer) => {
          if (!isHere) return;
          show(answer.limit);
          setUnread(false);
        },
        () => {
          if (isHere) setUnread(true);
        },
      );
    void look();
    const timer = setInterval(() => void look(), LOOK_AGAIN_MS);
    return () => {
      isHere = false;
      clearInterval(timer);
    };
    // `rpc` is new on every render.
  }, []);

  const choose = async (percent: number, press: Press): Promise<{ was: number; snapshot?: undefined }> => {
    const was = last.current!.percent;
    show((await rpc.call("setMachineLimit", { percent: percent as (typeof MACHINE_LIMIT_CHOICES)[number], press })).limit);
    return { was };
  };
  const name = placeName("computer", ar);
  return (
    <Setting at="computer">
      {limit?.supported ? (
        <SelectField
          label={name}
          value={limit.percent as number}
          options={MACHINE_LIMIT_CHOICES.map((percent) => ({ value: percent as number, title: percent === 100 ? (ar ? arabic`بلا حد` : "No limit") : `${percent}%` }))}
          save={(next) => save("computer", (press) => choose(next, press), ({ was }, press) => choose(was, press))}
        />
      ) : (
        <h3>{name}</h3>
      )}
      <p className="cc-owner-card-note" role="status">
        {limit ? shareText(limit, ar) : unread ? (ar ? arabic`تعذّرت قراءة هذا الإعداد. نحاول من جديد بعد قليل.` : "This setting could not be read. We try again in a moment.") : ar ? arabic`نقرأ هذا الإعداد…` : "Reading this setting…"}
      </p>
    </Setting>
  );
}

function shareText({ supported, failed, holding, processorPercent, memoryPercent }: MachineLimitStatus, ar: boolean): string {
  if (!supported) return ar ? arabic`هذا الحد يعمل على Windows فقط.` : "This limit works on Windows only.";
  if (failed) {
    return ar
      ? arabic`تعذّر تطبيق الحد على بعض البرامج. تُعاد المحاولة خلال دقيقتين.`
      : "The limit could not be applied to some programs. It is tried again within 2 minutes.";
  }
  if (processorPercent === null || memoryPercent === null) return ar ? arabic`يظهر الاستهلاك هنا خلال دقيقتين.` : "What your team uses shows here within 2 minutes.";
  const now = ar
    ? arabic`يستعمل الآن ${processorPercent}% من المعالج و${memoryPercent}% من الذاكرة.`
    : `Now ${processorPercent}% of the processor, ${memoryPercent}% of the memory.`;
  if (!holding) return now;
  return ar ? arabic`${now} بلغت الذاكرة الحد، فالعمل الجديد ينتظر.` : `${now} The memory has reached the limit, so new work waits.`;
}
