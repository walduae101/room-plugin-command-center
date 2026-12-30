import { useEffect, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { BoardLocale, FolderKeptReason, WorkFolders } from "../shared/ui-model";
import { placeName } from "./settings-places";
import { countOf, Fold } from "./ui";
import { arabic } from "../shared/arabic";

/** At most 2 folders go in a minute. */
const POLL_MS = 15_000;

const KEPT_BECAUSE: Record<FolderKeptReason, { ar: string; en: string }> = {
  at_work: { ar: arabic`ما زال وكيل يعمل فيها`, en: "An agent still works there" },
  owner: { ar: arabic`كتبت في محادثاتها أو ثبّتها أو توليت العمل فيها`, en: "You wrote in its chat, pinned it or took it over" },
  unmerged: { ar: arabic`فيها عمل لم يدخل المشروع`, en: "It holds work that is not in the project" },
  only_copy: { ar: arabic`فيها ملفات لا توجد في مكان آخر`, en: "It holds files that exist nowhere else" },
  files: { ar: arabic`تعذّر نسخ ملف تعرضه إحدى البطاقات`, en: "A file that a card shows could not be copied" },
  cloudroom: { ar: arabic`أبقى Cloudroom المجلد`, en: "Cloudroom kept the folder" },
  error: { ar: arabic`تعذّرت قراءة حالتها`, en: "Its state could not be read" },
};

/** The folders that finished work of earlier versions left behind, and the way to clear them. Without any the line stays away. */
export function WorkFoldersPanel({ locale, open, onToggle }: { locale: BoardLocale; open: boolean; onToggle: () => void }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const [folders, setFolders] = useState<WorkFolders | null>(null);
  const [failed, setFailed] = useState(false);
  const [noAnswer, setNoAnswer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [round, setRound] = useState(0);
  const cleanUp = folders?.cleanUp ?? null;
  const running = cleanUp?.status === "running";

  useEffect(() => {
    let current = true;
    const look = () =>
      rpc.call("getWorkFolders", null).then(
        (res) => {
          if (!current) return;
          setFolders(res);
          setFailed(false);
        },
        () => {
          if (current) setFailed(true);
        },
      );
    void look();
    const timer = running ? setInterval(() => void look(), POLL_MS) : undefined;
    return () => {
      current = false;
      clearInterval(timer);
    };
    // `rpc` is new on every render.
  }, [running, round]);

  const act = async (what: "startFolderCleanUp" | "stopFolderCleanUp") => {
    setBusy(true);
    setNoAnswer(false);
    try {
      setFolders(await rpc.call(what, null));
    } catch {
      setNoAnswer(true);
      setRound((n) => n + 1);
    } finally {
      setBusy(false);
    }
  };

  const kept = cleanUp?.kept ?? [];
  const keptCount = kept.reduce((sum, { count }) => sum + count, 0);
  const summary = () => {
    if (failed && !folders) return ar ? arabic`تعذّر عدّ المجلدات الآن.` : "The folders could not be counted right now.";
    if (!folders) return ar ? arabic`نعدّ المجلدات…` : "Counting the folders…";
    if (running) {
      return ar
        ? arabic`أُزيل ${cleanUp.removed} من ${cleanUp.total}. يزول مجلدان على الأكثر في الدقيقة، وعمل الوكلاء أولاً.`
        : `${cleanUp.removed} of ${cleanUp.total} removed. At most 2 go in a minute, and the work of your agents comes first.`;
    }
    if (folders.old === 0) return ar ? arabic`لا توجد مجلدات قديمة.` : "There are no old folders.";
    return ar
      ? arabic`مجلدات قديمة باقية على الكمبيوتر: ${folders.old}`
      : `${folders.old} old ${folders.old === 1 ? "folder is" : "folders are"} still on your computer.`;
  };

  if (!open && !cleanUp && !folders?.old) return null;
  const old = folders?.old ?? 0;
  const now = running
    ? ar ? arabic`تُنظّف الآن` : "Being cleaned up"
    : old > 0
      ? countOf(old, ar, { one: arabic`مجلد واحد`, two: arabic`مجلدان`, few: arabic`مجلدات`, many: arabic`مجلداً`, hundred: arabic`مجلد`, en: ["folder", "folders"] })
      : ar ? arabic`لا شيء للتنظيف` : "Nothing to clean up";
  return (
    <Fold at="old folders" label={placeName("old folders", ar)} now={now} open={open} onToggle={onToggle}>
      <p className="cc-settings-now" role="status">
        {summary()}
      </p>
      {folders && (running || folders.old > 0) ? (
        <p className="cc-owner-card-note">
          {ar
            ? arabic`ما لم يُحفظ فيها يُحفظ أولاً، ولا يضيع عمل، وتنتقل محادثاتها إلى الأرشيف.`
            : "What is not saved there is saved first, no work is lost, and the chats go to the archive."}
        </p>
      ) : null}
      {failed && !folders ? (
        <button type="button" className="cc-answer-btn" onClick={() => setRound((n) => n + 1)}>
          {ar ? arabic`حاول من جديد` : "Try again"}
        </button>
      ) : running ? (
        <button type="button" className="cc-answer-btn" disabled={busy} onClick={() => void act("stopFolderCleanUp")}>
          {ar ? arabic`أوقف التنظيف` : "Stop"}
        </button>
      ) : folders && folders.old > 0 ? (
        <button type="button" className="cc-answer-btn" disabled={busy} onClick={() => void act("startFolderCleanUp")}>
          {ar ? arabic`نظّفها` : "Clean up"}
        </button>
      ) : null}
      {noAnswer ? (
        <p className="cc-setting-failed" role="alert">
          {ar ? arabic`لم يصل رد من Executive Center. حاول من جديد بعد قليل.` : "No answer from Executive Center. Try again in a moment."}
        </p>
      ) : null}
      {cleanUp && !running ? (
        <p className="cc-owner-card-note">
          {cleanUp.status === "stopped"
            ? ar
              ? arabic`أُوقف التنظيف. أُزيل: ${cleanUp.removed}، وبقي: ${keptCount + cleanUp.waiting}.`
              : `The clean-up was stopped. Removed: ${cleanUp.removed}, still there: ${keptCount + cleanUp.waiting}.`
            : ar
              ? arabic`اكتمل التنظيف. أُزيل: ${cleanUp.removed}، وبقي: ${keptCount}.`
              : `The clean-up is complete. Removed: ${cleanUp.removed}, kept: ${keptCount}.`}
        </p>
      ) : null}
      {kept.length > 0 ? (
        <ul className="cc-names">
          {kept.map(({ reason, count }) => (
            <li key={reason}>
              {KEPT_BECAUSE[reason][locale]}: {count}
            </li>
          ))}
        </ul>
      ) : null}
    </Fold>
  );
}
