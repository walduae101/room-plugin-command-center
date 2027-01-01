import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { Touches } from "../shared/press-order";
import { DEFAULT_PHONE_PUSH_SETTINGS, ownerTime, type BoardLocale, type PhonePushSettings } from "../shared/ui-model";
import { ChoiceRows, SelectField, SwitchRow } from "./Choice";
import { Setting, useSavedSetting } from "./saved-setting";
import { placeName, type SettingsPlace } from "./settings-places";
import { useBoardUi } from "./store";
import { Fold } from "./ui";
import { arabic } from "../shared/arabic";

const KINDS = [
  { key: "onTakeover", ar: arabic`حين يطلب وكيل أن تكمل شيئاً بيدك`, en: "An agent asks you to finish something yourself" },
  { key: "onInteraction", ar: arabic`حين يحتاج إذنك لاستعمال أداة`, en: "It needs your permission to use a tool" },
  { key: "onEscalation", ar: arabic`حين يتعثر عمل أو تقترب الميزانية من حدها`, en: "Work is stuck, or a budget is almost used up" },
  { key: "onMilestone", ar: arabic`عند كل إنجاز كبير`, en: "Something big is finished" },
  { key: "onMergeConflict", ar: arabic`حين يتعارض عملان`, en: "Two tasks collide" },
] as const;
type Kind = (typeof KINDS)[number]["key"];

/** Everything that can only be done by him. */
const NEEDS_HIM: readonly Kind[] = ["onTakeover", "onInteraction", "onEscalation"];
const WAYS = {
  needed: Object.fromEntries(KINDS.map(({ key }) => [key, NEEDS_HIM.includes(key)])),
  all: Object.fromEntries(KINDS.map(({ key }) => [key, true])),
} as Record<"needed" | "all", Record<Kind, boolean>>;

const hoursOfDay = (locale: BoardLocale) =>
  Array.from({ length: 24 }, (_, value) => {
    const at = new Date().setHours(value, 0, 0, 0);
    return { value, title: ownerTime(at, at, locale) };
  });

/** When his phone rings, and when it stays silent. */
export function Alerts({ locale, at }: { locale: BoardLocale; at?: SettingsPlace }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const { save } = useSavedSetting(locale);
  const now = { ...DEFAULT_PHONE_PUSH_SETTINGS, ...useBoardUi().snapshot.phonePushSettings };
  const change = (setting: string, patch: Partial<PhonePushSettings>, touches?: Touches) =>
    save(
      setting,
      (press) => rpc.call("updatePhonePushSettings", { settings: patch, press }),
      ({ before }, press) => rpc.call("updatePhonePushSettings", { settings: before, press }),
      { touches },
    );
  const way = (["needed", "all"] as const).find((name) => KINDS.every(({ key }) => WAYS[name][key] === now[key])) ?? null;

  const hours = hoursOfDay(locale);
  const ways = { needed: ar ? arabic`عندما يحتاجني الفريق` : "When the team needs me", all: ar ? arabic`وعند كل إنجاز أيضاً` : "And whenever something is finished" };

  return (
    <>
      <Setting at="phone">
        <SwitchRow title={placeName("phone", ar)} on={now.enabled} save={(enabled) => change("phone", { enabled })} />
      </Setting>
      {now.enabled ? (
        <>
          <Fold startOpen={at === "morning report"} label={ar ? arabic`متى يرن هاتفك` : "When your phone rings"} now={way ? ways[way] : ar ? arabic`كما اخترت بنفسك` : "As you chose yourself"}>
            <Setting at="when it rings">
              <ChoiceRows
                label={ar ? arabic`متى يرن هاتفك` : "When your phone rings"}
                value={way}
                options={[
                  { value: "needed", title: ways.needed },
                  { value: "all", title: ways.all },
                ]}
                save={(next) => change("when it rings", WAYS[next], ["what rings"])}
              />
            </Setting>
            <Setting at="morning report">
              <SwitchRow
                title={placeName("morning report", ar)}
                note={ar ? arabic`رسالة واحدة كل صباح: ما أُنجز، وما تأخر، وما يحتاجك.` : "One message each morning: what was finished, what is late and what needs you."}
                on={now.onMorningHandover ?? true}
                save={(onMorningHandover) => change("morning report", { onMorningHandover })}
              />
            </Setting>
            <Fold label={ar ? arabic`اختر كل نوع وحده` : "Choose each kind yourself"}>
              {KINDS.map(({ key, ...name }) => (
                <Setting key={key} at={key}>
                  <SwitchRow title={name[locale]} on={now[key]} save={(on) => change(key, { [key]: on }, ["what rings", key])} />
                </Setting>
              ))}
            </Fold>
          </Fold>
          <Setting at="quiet hours">
            <SwitchRow
              title={placeName("quiet hours", ar)}
              note={ar ? arabic`يصمت هاتفك، ويصلك ما يحتاجك في رسالة واحدة بعدها.` : "Your phone stays silent. What needs you comes in one message afterwards."}
              on={now.quietHoursEnabled ?? false}
              save={(quietHoursEnabled) => change("quiet hours", { quietHoursEnabled })}
            />
            {now.quietHoursEnabled ? (
              <div className="cc-hours">
                <SelectField label={ar ? arabic`من` : "From"} value={now.quietStartHour ?? 23} options={hours} save={(quietStartHour) => change("quiet hours", { quietStartHour })} />
                <SelectField label={ar ? arabic`إلى` : "To"} value={now.quietEndHour ?? 7} options={hours} save={(quietEndHour) => change("quiet hours", { quietEndHour })} />
              </div>
            ) : null}
            {now.quietHoursEnabled && (now.quietStartHour ?? 23) === (now.quietEndHour ?? 7) ? (
              <p className="cc-setting-failed" role="alert">
                {ar ? arabic`اخترت الساعة نفسها للبداية والنهاية، فلن يصمت هاتفك.` : "Both are the same hour, so your phone will not be silent."}
              </p>
            ) : null}
          </Setting>
        </>
      ) : at === "morning report" || at === "quiet hours" ? (
        <p className="cc-owner-card-note" data-setting={at}>
          {ar ? arabic`فعّل التنبيهات على هاتفك أولاً، فتجده هنا.` : "Switch the alerts on your phone on first. Then you find it here."}
        </p>
      ) : null}
    </>
  );
}
