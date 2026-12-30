import type { ReactNode } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { commonChoice, policyInUse } from "../shared/common-choice";
import {
  CAPABILITY_PERMISSION_MODES,
  isSeatActive,
  permissionInUse,
  type BoardLocale,
  type CapabilityPermissionMode,
  type ExecutionCapabilityPolicy,
  type ProjectProfile,
} from "../shared/ui-model";
import { ChoiceRows, SelectField, SwitchRow } from "./Choice";
import { exceptText, LikeTheOthers, rightsOf, useChoiceForAll } from "./for-all";
import { PERMISSION } from "./model-settings";
import { Setting, useSavedSetting } from "./saved-setting";
import { placeName } from "./settings-places";
import { useBoardUi } from "./store";
import { Fold } from "./ui";
import { arabic } from "../shared/arabic";

const ALL = "all projects";

type Words = readonly [title: string, note: string];
type Ability = Exclude<keyof ExecutionCapabilityPolicy, "defaultPermissionMode" | "allowLocalModelFallback">;

const USUAL: ReadonlyArray<{ key: Ability; ar: Words; en: Words }> = [
  { key: "allowBrowserAutomation", ar: [arabic`المتصفح`, arabic`يفتح الصفحات ويجرّبها ويلتقط صورها.`], en: ["The browser", "Opens pages, tries them and takes pictures."] },
  { key: "allowMcpConnectors", ar: [arabic`خدماتك المتصلة`, arabic`مثل GitHub وFigma.`], en: ["Your connected services", "Like GitHub and Figma."] },
  {
    key: "autoApproveSafeInteractions",
    ar: [arabic`الأوامر الآمنة دون سؤالك`, arabic`وما يحتاجه على جهازك، في العمل الذي بدأه فقط.`],
    en: ["Safe commands without asking you", "And what it needs on your computer, only for the work it has begun."],
  },
  {
    key: "neverEscalateCodeBugsToHuman",
    ar: [arabic`يصلح أخطاءه بنفسه`, arabic`يحاول حتى 4 مرات قبل أن يخبرك.`],
    en: ["Mends its own mistakes", "Tries up to 4 times before it tells you."],
  },
  { key: "allowStagingDeploys", ar: [arabic`ينشر نسخاً للتجربة`, arabic`لا يراها الناس. النشر للناس يبقى قرارك.`], en: ["Publishes versions for testing", "The public does not see them. Publishing for people stays your decision."] },
];

const RARE: ReadonlyArray<{ key: Ability; ar: Words; en: Words }> = [
  { key: "allowComputerUse", ar: [arabic`يتحكم بجهازك`, arabic`الفأرة ولوحة المفاتيح، حين لا توجد طريقة أخرى.`], en: ["Controls your computer", "Mouse and keyboard, when there is no other way."] },
  { key: "allowPersistentTerminals", ar: [arabic`برامج تبقى تعمل`, arabic`مثل خادم التجربة أثناء البناء.`], en: ["Programs that keep running", "Like a test server while it builds."] },
  { key: "allowExternalPluginsCli", ar: [arabic`أدوات الإضافات`, arabic`ما ثبّتَّه من إضافات في Cloudroom.`], en: ["Tools of the plugins", "What the plugins you installed in Cloudroom bring along."] },
  { key: "allowLiveTakeover", ar: [arabic`تتولى العمل مكانه`, arabic`تكمل بنفسك ثم تعيده إليه.`], en: ["You can take over", "You go on yourself and then hand it back."] },
  { key: "autoUnhideOnTakeover", ar: [arabic`أظهر المحادثة عندما تتولى العمل`, arabic`تظهر في Cloudroom إن كانت مخفية.`], en: ["Show the chat when you take over", "It appears in Cloudroom if it was hidden."] },
  { key: "autoAnswerRoutineQuestions", ar: [arabic`يجيب المدير عن الأسئلة العادية`, arabic`كلمات السر وما يخصك أنت يبقى لك.`], en: ["The manager answers everyday questions", "Passwords and what only you can decide stay with you."] },
  { key: "autoContinuePrematureIdle", ar: [arabic`يكمل إن توقف قبل النهاية`, arabic`حتى 3 مرات.`], en: ["Goes on when it stops too early", "Up to 3 times."] },
];

const all = <T extends boolean>(value: T) => Object.fromEntries([...USUAL, ...RARE].map(({ key }) => [key, value])) as Record<Ability, T>;
/** The switch for models on this computer is gone. Its value stays as it is. */
type Preset = Omit<ExecutionCapabilityPolicy, "allowLocalModelFallback">;
const PRESETS: ReadonlyArray<{ id: "conservative" | "balanced" | "max_autonomy"; ar: Words; en: Words; policy: Preset }> = [
  {
    id: "conservative",
    ar: [arabic`القليل`, arabic`يسألك قبل الأوامر، ولا ينشر ولا يتحكم بجهازك.`],
    en: ["Little", "Asks before commands, publishes nothing and does not control your computer."],
    policy: {
      ...all(false),
      defaultPermissionMode: "accept-edits",
      allowBrowserAutomation: true,
      allowMcpConnectors: true,
      allowPersistentTerminals: true,
      allowLiveTakeover: true,
      autoUnhideOnTakeover: true,
    },
  },
  {
    id: "balanced",
    ar: [arabic`ما يحتاجه (نوصي به)`, arabic`يعمل ويصلح أخطاءه وحده، ولا ينشر ولا يتحكم بجهازك.`],
    en: ["What it needs (recommended)", "Works and mends its mistakes by itself, publishes nothing and does not control your computer."],
    policy: { ...all(true), defaultPermissionMode: "auto", allowComputerUse: false, allowStagingDeploys: false },
  },
  {
    id: "max_autonomy",
    ar: [arabic`كل شيء`, arabic`كل ما في الأسفل، ومنه جهازك والنشر للتجربة.`],
    en: ["Everything", "All of what is below, also your computer and publishing for testing."],
    policy: { ...all(true), defaultPermissionMode: "full" },
  },
];

const presetOf = (policy: ExecutionCapabilityPolicy) =>
  PRESETS.find((p) => Object.entries(p.policy).every(([key, value]) => policy[key as keyof Preset] === value));

/** From one press for everything down to each single ability. */
function Abilities({
  at,
  policy,
  permission,
  save,
  locale,
  extra,
  children,
}: {
  /** What the names of these settings begin with. */
  at: string;
  policy: ExecutionCapabilityPolicy;
  permission: CapabilityPermissionMode;
  save: (at: string, patch: Partial<ExecutionCapabilityPolicy>) => Promise<unknown>;
  locale: BoardLocale;
  /** What stands below a setting. */
  extra?: (key: keyof Preset) => ReactNode;
  /** One more among the single abilities. */
  children?: ReactNode;
}) {
  const ar = locale === "ar";
  const chosen = presetOf(policy)?.id ?? null;
  const row = ({ key, ...words }: (typeof USUAL)[number]) => {
    const [title, note] = words[locale];
    return (
      <Setting key={key} at={`${at} ${key}`}>
        <SwitchRow title={title} note={note} on={Boolean(policy[key])} save={(on) => save(`${at} ${key}`, { [key]: on })} />
        {extra?.(key)}
      </Setting>
    );
  };
  return (
    <>
      <Setting at={`${at} preset`}>
        <ChoiceRows
          label={ar ? arabic`ما يُسمح للفريق باستعماله` : "What the team may use"}
          value={chosen}
          options={PRESETS.map((p) => ({ value: p.id, title: p[locale][0], note: p[locale][1] }))}
          save={(id) => save(`${at} preset`, PRESETS.find((p) => p.id === id)!.policy)}
        />
        {chosen ? null : <p className="cc-owner-card-note">{ar ? arabic`اخترت بنفسك من القائمة التالية.` : "You have made your own choice below."}</p>}
      </Setting>
      <Setting at={`${at} permission`}>
        <SelectField
          label={ar ? arabic`أقصى ما يفعله الوكيل وحده` : "The most an agent does by itself"}
          value={permission}
          options={CAPABILITY_PERMISSION_MODES.map((mode) => ({ value: mode, title: PERMISSION[mode][locale] }))}
          save={(defaultPermissionMode) => save(`${at} permission`, { defaultPermissionMode })}
        />
        {extra?.("defaultPermissionMode")}
      </Setting>
      <Fold label={ar ? arabic`اختر بنفسك` : "Choose yourself"}>
        {USUAL.map(row)}
        {children}
        {RARE.map(row)}
      </Fold>
    </>
  );
}

/** What the agents of one project may do without asking. */
export function TeamMayUse({ project, locale }: { project: ProjectProfile; locale: BoardLocale }) {
  const ar = locale === "ar";
  const { projectId } = project;
  const rpc = useRpc<typeof rpcContract>();
  const { save } = useSavedSetting(locale);
  const { snapshot } = useBoardUi();

  // The computer or a stricter agent may allow less than the project does. He sees what holds.
  const computer = snapshot.capabilities?.maxPermissionMode;
  const seats = snapshot.seats.filter((s) => isSeatActive(s) && (!s.projectId || s.projectId === projectId));
  const here = snapshot.projectSeatOverrides.filter((o) => o.projectId === projectId);
  const given = [
    project.gmPermissionMode ?? snapshot.allProjectsGmDefault?.permissionMode,
    ...seats.map((s) => here.find((o) => o.seatId === s.id)?.permissionMode ?? s.permissionMode),
  ].filter(Boolean).map((own) => permissionInUse(own, project, computer));
  const inUse = CAPABILITY_PERMISSION_MODES.filter((mode) => given.some((g) => g === mode));

  return (
    <Abilities
      at={projectId}
      policy={policyInUse(project)}
      permission={project.ownPermissionMode ?? "inherit"}
      save={(at, policy) =>
        save(
          at,
          (press) => rpc.call("updateProjectCapabilityPolicy", { projectId, policy, press }),
          ({ before }, press) => rpc.call("setAllProjectsAutonomy", { back: before, press }),
          { touches: rightsOf(projectId, policy) },
        )
      }
      locale={locale}
      extra={(key) =>
        key === "defaultPermissionMode" && inUse.length > 0 ? (
          <p className="cc-owner-card-note" role="status">
            {ar ? arabic`الساري الآن: ` : "Holds now: "}
            {inUse.map((mode) => PERMISSION[mode][locale]).join(ar ? arabic`؛ ` : "; ")}.
          </p>
        ) : null
      }
    >
      <Setting at={`${projectId} research`}>
        <SwitchRow
          title={ar ? arabic`يبحث عن الجواب قبل أن يسألك` : "Looks for the answer before it asks you"}
          on={project.autoResearchBeforeHuman}
          save={(on) =>
            save(
              `${projectId} research`,
              (press) => rpc.call("setProjectAutonomy", { projectId, autoResearchBeforeHuman: on, press }),
              ({ before }, press) => rpc.call("setAllProjectsAutonomy", { back: before, press }),
              { touches: [...rightsOf(projectId), "research"] },
            )
          }
        />
      </Setting>
    </Abilities>
  );
}

/** The same once for all projects and for those that come later. There is at least one project. */
export function AllMayUse({ projects, locale, open }: { projects: readonly ProjectProfile[]; locale: BoardLocale; open: boolean }) {
  const ar = locale === "ar";
  const { snapshot } = useBoardUi();
  const change = useChoiceForAll(locale);
  const { policy } = commonChoice(projects, snapshot.overnightMission, snapshot.chosenForAll);
  const keys = Object.keys(all(true)).concat("defaultPermissionMode") as Array<keyof Preset>;
  const others = (some: typeof keys) => projects.filter((p) => some.some((key) => policyInUse(p)[key] !== policy[key]));
  const differ = others(keys);
  const preset = presetOf(policy)?.[locale][0] ?? (ar ? arabic`كما اخترت بنفسك` : "As you chose yourself");
  return (
    <Fold at="may use" startOpen={open} label={placeName("may use", ar)} now={[preset, exceptText(differ, projects.length, ar)].filter(Boolean).join(ar ? arabic`، ` : ". ")}>
      <Abilities
        at={ALL}
        policy={policy}
        permission={policy.defaultPermissionMode}
        save={(at, patch) => change(at, { policy: patch })}
        locale={locale}
        extra={(key) => {
          const text = exceptText(others([key]), projects.length, ar);
          return text ? <p className="cc-owner-card-note">{text}</p> : null;
        }}
      />
      {differ.length > 0 ? (
        <Setting at={`${ALL} others`}>
          <LikeTheOthers
            others={differ}
            ar={ar}
            onPress={() => void change(`${ALL} others`, { policy: Object.fromEntries(keys.map((key) => [key, policy[key]])), exceptionsToo: true })}
          />
        </Setting>
      ) : null}
    </Fold>
  );
}
