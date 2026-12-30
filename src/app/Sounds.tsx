import { useEffect, useState } from "react";
import type { BoardLocale } from "../shared/ui-model";
import {
  CC_SOUND_SAMPLES,
  playCcAwarenessSound,
  SOUND_VOLUME_MAX,
  unlockCcAudioContext,
  type CcAwarenessPrefs,
  type CcSoundKind,
} from "../shared/sound-catalog";
import { SelectField, SwitchRow } from "./Choice";
import { updateAwarenessPrefs, useAwareness } from "./notifications-store";
import { Setting, useSavedSetting } from "./saved-setting";
import { placeName, type SettingsPlace } from "./settings-places";
import { Fold } from "./ui";
import { arabic } from "../shared/arabic";

const KINDS: readonly { kind: CcSoundKind; key: "approvalSample" | "escalationSample" | "milestoneSample"; ar: string; en: string }[] = [
  { kind: "approval", key: "approvalSample", ar: arabic`نتيجة جاهزة لك`, en: "A result is ready for you" },
  { kind: "escalation", key: "escalationSample", ar: arabic`يحتاجك الفريق الآن`, en: "Your team needs you now" },
  { kind: "milestone", key: "milestoneSample", ar: arabic`أنجز الفريق شيئاً`, en: "Your team finished something" },
];

const REST_MS = 300;

/** What he hears from this board. It is kept in this browser, so it never waits for the server. */
export function Sounds({ locale, at }: { locale: BoardLocale; at?: SettingsPlace }) {
  const ar = locale === "ar";
  const { prefs } = useAwareness();
  const { save } = useSavedSetting(locale);
  const change = (patch: Partial<CcAwarenessPrefs>) => {
    const before = Object.fromEntries(Object.keys(patch).map((key) => [key, prefs[key as keyof CcAwarenessPrefs]]));
    const put = (next: Partial<CcAwarenessPrefs>) => async () => {
      updateAwarenessPrefs(next);
      return {};
    };
    return save("sound", put(patch), put(before));
  };
  const play = (kind: CcSoundKind, next: CcAwarenessPrefs) => {
    unlockCcAudioContext();
    playCcAwarenessSound(kind, { force: true, prefs: next });
  };
  /** While he moves it. It counts once he lets it rest. */
  const [moving, setMoving] = useState<number | null>(null);
  useEffect(() => {
    if (moving === null) return;
    const timer = setTimeout(() => {
      setMoving(null);
      if (moving === prefs.volume) return;
      play("approval", { ...prefs, volume: moving });
      void change({ volume: moving });
    }, REST_MS);
    return () => clearTimeout(timer);
  }, [moving]);
  const volume = moving ?? prefs.volume;

  return (
    <Fold at="sounds" startOpen={at === "sounds"} label={placeName("sounds", ar)} now={prefs.enabled ? (ar ? arabic`تعمل` : "On") : ar ? arabic`صامتة` : "Off"}>
      <Setting at="sound">
        <SwitchRow title={ar ? arabic`أصوات هذه اللوحة` : "Sounds of this board"} on={prefs.enabled} save={(enabled) => change({ enabled })} />
        {prefs.enabled ? (
          <>
            <label className="cc-setting-row">
              <span className="cc-answer-title">{ar ? arabic`مستوى الصوت` : "Volume"}</span>
              <input
                type="range"
                className="cc-volume"
                min={0}
                max={SOUND_VOLUME_MAX}
                step={5}
                value={volume}
                aria-valuetext={`${volume}%`}
                onChange={(e) => setMoving(Number(e.target.value))}
              />
            </label>
            {KINDS.map(({ kind, key, ...name }) => (
              <SelectField
                key={kind}
                label={name[locale]}
                value={prefs[key]}
                options={CC_SOUND_SAMPLES[kind].map((sample) => ({ value: sample.id, title: ar ? sample.name : sample.nameEn }))}
                save={(id) => {
                  play(kind, { ...prefs, [key]: id });
                  return change({ [key]: id });
                }}
              />
            ))}
          </>
        ) : null}
      </Setting>
    </Fold>
  );
}
