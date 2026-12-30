import { useEffect, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { OWN_SKILLS, PUBLIC_SKILLS, skillName, skillSource, type PublicSkill } from "../shared/agent-skills";
import type { BoardLocale } from "../shared/ui-model";
import { placeName } from "./settings-places";
import { countOf, Fold, isolated } from "./ui";
import { arabic } from "../shared/arabic";

const SKILLS = { one: arabic`مهارة واحدة`, two: arabic`مهارتان`, few: arabic`مهارات`, many: arabic`مهارة`, en: ["skill", "skills"] } satisfies Parameters<typeof countOf>[2];
const SOURCES = [...new Set(PUBLIC_SKILLS.map(skillSource))];

/** Rules that the agents read before they design, animate or write. The public ones are installed with one press. */
export function Skills({ locale, open, onToggle }: { locale: BoardLocale; open: boolean; onToggle: () => void }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const [missing, setMissing] = useState<readonly PublicSkill[] | null>(null);
  const [unread, setUnread] = useState(false);
  /** How many of those he asked for are done. */
  const [progress, setProgress] = useState<{ done: number; of: number } | null>(null);
  const [failed, setFailed] = useState(0);

  const look = async () => {
    const answer = await rpc.call("getAgentSkills", {}).catch(() => null);
    setMissing(answer?.missing ?? null);
    setUnread(!answer?.missing);
  };
  useEffect(() => void look(), []);

  const install = async (wanted: readonly PublicSkill[]) => {
    setFailed(0);
    let lost = 0;
    for (const [done, id] of wanted.entries()) {
      setProgress({ done, of: wanted.length });
      const answer = await rpc.call("installAgentSkill", { id }).catch(() => null);
      if (!answer?.ok) lost += 1;
    }
    await look();
    setProgress(null);
    setFailed(lost);
  };

  const all = OWN_SKILLS.length + PUBLIC_SKILLS.length;
  const there = missing
    ? ar ? arabic`${all - missing.length} من ${all}` : `${all - missing.length} of ${all}`
    : ar ? arabic`${OWN_SKILLS.length} مع الإضافة` : `${OWN_SKILLS.length} with the plugin`;
  return (
    <Fold at="skills" open={open} onToggle={onToggle} label={placeName("skills", ar)} now={there}>
      <p className="cc-owner-card-note">
        {ar
          ? arabic`قواعد يقرؤها وكلاؤك قبل التصميم والحركة والكتابة.`
          : "Rules your agents read before they design, animate or write."}
      </p>
      <ul className="cc-names">
        {[...OWN_SKILLS, ...PUBLIC_SKILLS.filter((id) => !missing?.includes(id)).map(skillName)].map((name) =>
          missing || (OWN_SKILLS as readonly string[]).includes(name) ? (
            <li key={name}>
              <bdi>{name}</bdi>
            </li>
          ) : null,
        )}
      </ul>
      {missing && missing.length > 0 ? (
        <>
          <p className="cc-owner-card-note">
            {ar ? arabic`الباقي مهارات عامة من مستودعات أصحابها على GitHub: ` : "The rest are public skills from the GitHub repositories of their authors: "}
            {SOURCES.map(isolated).join(ar ? arabic`، ` : ", ")}.
          </p>
          <button type="button" className="cc-answer-btn" disabled={progress !== null} onClick={() => void install(missing)}>
            {progress
              ? ar ? arabic`نثبّت ${progress.done + 1} من ${progress.of}…` : `Installing ${progress.done + 1} of ${progress.of}…`
              : ar ? arabic`ثبّت ${countOf(missing.length, ar, SKILLS)}` : `Install ${countOf(missing.length, ar, SKILLS)}`}
          </button>
        </>
      ) : null}
      {unread ? (
        <div className="cc-quiet-line">
          <p className="cc-owner-card-note" role="status">{ar ? arabic`تعذّرت قراءة المهارات العامة الآن.` : "The public skills could not be read right now."}</p>
          <button type="button" className="cc-quiet-btn" onClick={() => void look()}>
            {ar ? arabic`حاول من جديد` : "Try again"}
          </button>
        </div>
      ) : null}
      {failed > 0 ? (
        <p className="cc-setting-failed" role="alert">
          {ar ? arabic`لم تُثبَّت: ${countOf(failed, ar, SKILLS)}. حاول من جديد.` : `Not installed: ${countOf(failed, ar, SKILLS)}. Try again.`}
        </p>
      ) : null}
    </Fold>
  );
}
