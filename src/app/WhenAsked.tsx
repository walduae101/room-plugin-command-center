import type { AutonomyMode, BoardLocale, ProjectProfile } from "../shared/ui-model";
import { MODE_OF_A_NEW_PROJECT } from "../shared/common-choice";
import { ChoiceRows, SwitchRow } from "./Choice";
import { placeName } from "./settings-places";
import { useBoardUi } from "./store";
import { arabic } from "../shared/arabic";

type Words = readonly [title: string, note: string];

export const WHEN_ASKED: Record<AutonomyMode, { ar: Words; en: Words }> = {
  full_autonomous: {
    ar: [arabic`عند الضرورة فقط`, arabic`المال، والنشر للناس، والأجهزة والمفاتيح، والقانون، والإطلاق النهائي. كل ما عدا ذلك يقرره فريقك ويخبرك به، ولا يطلب التحكم بجهازك.`],
    en: ["Only when it must be you", "Money, publishing to people, devices and keys, law, and the final launch. Your team decides everything else and tells you. It never asks to control your computer."],
  },
  autopilot_gated: {
    ar: [arabic`وعند الأعمال الحساسة أيضاً`, arabic`يبدأ فريقك وحده، ويعرض عليك قبل اعتماده كل عمل فيه خطر أكبر، وكل أداة يريد استعمالها.`],
    en: ["For delicate work as well", "Your team starts by itself. It shows you riskier work before it counts, and every tool it wants to use."],
  },
  supervised: {
    ar: [arabic`قبل كل عمل`, arabic`لا يبدأ عمل ولا يُعتمد إلا بإذنك.`],
    en: ["Before every task", "Nothing starts and nothing counts without your yes."],
  },
};

type Row<T> = { value: T; save: (next: T) => Promise<unknown>; locale: BoardLocale };

export function WhenAsked({ value, save, locale }: Row<AutonomyMode>) {
  return (
    <ChoiceRows
      label={placeName("asked", locale === "ar")}
      value={value}
      options={(["full_autonomous", "autopilot_gated", "supervised"] as const).map((mode) => {
        const [title, note] = WHEN_ASKED[mode][locale];
        return { value: mode, title, note };
      })}
      save={save}
    />
  );
}

/** What a new project sets off, before he presses. Not known to him until one of his projects works that way. */
const STARTS: Record<AutonomyMode, { ar: string; en: string }> = {
  full_autonomous: {
    ar: arabic`يبدأ فريقك فوراً ويعمل وحده. ينفّذ الأوامر ويغيّر الملفات على جهازك دون استئذان، ويستهلك من اشتراكات الذكاء لديك.`,
    en: "Your team starts at once and works by itself. It runs commands and changes files on your computer without asking, and it uses your AI plans.",
  },
  autopilot_gated: {
    ar: arabic`يبدأ فريقك فوراً ويستهلك من اشتراكات الذكاء لديك. يستأذنك قبل استعمال الأدوات وقبل اعتماد الأعمال الأكثر خطراً.`,
    en: "Your team starts at once and uses your AI plans. It asks before it uses a tool and before riskier work counts.",
  },
  supervised: { ar: arabic`لا يبدأ عمل إلا بإذنك.`, en: "Nothing starts without your yes." },
};

export function HowItStarts({ projects, locale, onWhenAsked }: { projects: readonly ProjectProfile[]; locale: BoardLocale; onWhenAsked: () => void }) {
  const { snapshot } = useBoardUi();
  const mode = snapshot.chosenForAll?.autonomyMode ?? MODE_OF_A_NEW_PROJECT;
  if (projects.some((p) => p.autonomyMode === mode && p.ultimateGoal.trim())) return null;
  return (
    <div className="cc-new-project-line">
      <p className="cc-owner-card-note">{STARTS[mode][locale]}</p>
      <button type="button" className="cc-quiet-btn" onClick={onWhenAsked}>
        {locale === "ar" ? arabic`تغيير` : "Change"}
        <span className="cc-sr-only">{`: ${placeName("asked", locale === "ar")}`}</span>
      </button>
    </div>
  );
}

export function DesignsFirst({ value, save, locale }: Row<boolean>) {
  const ar = locale === "ar";
  return (
    <SwitchRow
      title={placeName("designs", ar)}
      note={ar ? arabic`تختار بين صور. إن لم ترد خلال ساعتين يبني الفريق ما يوصي به، ويمكنك تغييره.` : "You choose between pictures. After two hours your team chooses."}
      on={value}
      save={save}
    />
  );
}
