import { useRef, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "./toast";
import type { rpcContract } from "../../server";
import { resolveTextDir, type BoardLocale, type BoardSnapshot, type ProjectProfile } from "../shared/ui-model";
import { ChoiceRows } from "./Choice";
import { ProjectAvatar } from "./ProjectAvatar";
import { NamedField, Problem, ProjectWindow, useRun } from "./ProjectWindow";
import { Fold, isolated } from "./ui";
import { arabic } from "../shared/arabic";

type FileMode = "subfolder" | "root";
type After = "hide" | "delete" | "keep";
type Preview = {
  targetProjectId: string;
  fileMode: FileMode;
  sources: { destinationPath: string | null; activeThreadCount: number; canBeDeleted: boolean }[];
  warnings: string[];
};
type Result = {
  sourceOutcomes: { outcome: "hidden" | "deleted" | "kept" }[];
  movedThreads: number;
  movedTasks: number;
  copiedFiles: number;
  renamedConflicts: string[];
  warnings: string[];
};

/** Where the files go and what a merge leaves out. He is asked for the rest. */
const FILES = { subfolderPrefix: "merged", excludeHeavyDirs: true };

/** Puts one project into another. It asks with which one, says what happens, and does it after his yes. */
export function ProjectMergeModal({
  projects,
  initialSourceProjectId,
  locale,
  onClose,
  onMerged,
}: {
  projects: readonly ProjectProfile[];
  initialSourceProjectId?: string | null;
  locale: BoardLocale;
  onClose: () => void;
  onMerged?: (targetProjectId: string) => void;
}) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const looking = useRun(ar);
  const merging = useRun(ar);
  // Once it is merged it leaves the list, and this window still speaks of it.
  const [source] = useState(() => projects.find((p) => p.projectId === initialSourceProjectId));
  const [target, setTarget] = useState<ProjectProfile | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  /** Only the answer to his last press counts. */
  const asked = useRef(0);
  const [fileMode, setFileMode] = useState<FileMode>("subfolder");
  const [wanted, setWanted] = useState<After>("hide");
  const [typed, setTyped] = useState("");
  const [result, setResult] = useState<Result | null>(null);
  if (!source) return null;

  const others = projects.filter((p) => !p.hidden && p.projectId !== source.projectId);
  const [from, into] = [isolated(source.name), isolated(target?.name ?? "")];
  const found = target && preview?.targetProjectId === target.projectId ? preview : null;
  const [facts] = found?.sources ?? [];
  const after = wanted === "delete" && !facts?.canBeDeleted ? "hide" : wanted;
  const isSure = after !== "delete" || typed.trim() === source.name.trim();
  const isReady = facts !== undefined && found?.fileMode === fileMode && isSure;
  const notes = found?.warnings ?? [];

  const look = async (at: ProjectProfile, mode: FileMode) => {
    setTarget(at);
    setFileMode(mode);
    const mine = ++asked.current;
    const res = await looking.run((): Promise<{ snapshot?: BoardSnapshot; preview: Preview }> =>
      rpc.call("previewMergeProjects", { targetProjectId: at.projectId, sourceProjectIds: [source.projectId], fileMode: mode, ...FILES }),
    );
    if (res && mine === asked.current) setPreview(res.preview);
  };
  const back = () => {
    setTarget(null);
    merging.tell(null);
  };
  const merge = async () => {
    if (!target || !isReady || merging.busy) return;
    let answered = true;
    const res = await merging.run(async () => {
      try {
        return await rpc.call("mergeCloudroomProjects", {
          targetProjectId: target.projectId,
          sourceProjectIds: [source.projectId],
          fileMode,
          ...FILES,
          mergeGoals: true,
          afterMergeSourceAction: after,
          ...(after === "delete" ? { confirmSourceNames: { [source.projectId]: typed } } : {}),
        });
      } catch (err) {
        answered = err instanceof Error && "code" in err;
        throw err;
      }
    });
    if (res) {
      setResult(res.result);
      if (merging.isOpen.current) onMerged?.(target.projectId);
      else toast.success(ar ? arabic`صار ${from} جزءاً من ${into}.` : `${from} is part of ${into} now.`);
    } else if (!answered) {
      // A merge can take minutes and goes on without this window.
      merging.tell(
        ar
          ? arabic`انقطع الاتصال قبل وصول النتيجة، وقد يكون الدمج مستمراً. انظر إلى المشاريع بعد دقائق قبل أن تعيده.`
          : "The connection dropped before the result arrived, and the merge may still be running. Look at your projects in a few minutes before you merge again.",
      );
    }
  };

  const folderStays = source.sourcePath ? (ar ? arabic`، ويبقى مجلده على الكمبيوتر كما هو` : ", and its folder on the computer stays as it is") : "";
  const says = (texts: readonly string[]) =>
    texts.map((text) => (
      <p key={text} className="cc-owner-card-note" dir={resolveTextDir(text, locale)}>
        {text}
      </p>
    ));

  if (result) {
    const outcome = result.sourceOutcomes[0]?.outcome;
    return (
      <ProjectWindow heading={ar ? arabic`صار ${from} جزءاً من ${into}` : `${from} is part of ${into} now`} locale={locale} onClose={onClose} onSubmit={onClose}>
        <p className="cc-work-text">
          {outcome === "deleted"
            ? ar ? arabic`حُذف ${from}${folderStays}.` : `${from} is deleted${folderStays}.`
            : outcome === "hidden"
              ? ar ? arabic`خرج ${from} من قائمتك وتوقف عمله، وتجده في المشاريع المخفية.` : `${from} has left your list and its work is paused. You find it among the hidden projects.`
              : ar ? arabic`بقي ${from} في قائمتك.` : `${from} is still in your list.`}
        </p>
        <p className="cc-owner-card-note">
          {ar
            ? arabic`المحادثات التي انتقلت: ${result.movedThreads}. الأعمال: ${result.movedTasks}. الملفات التي نُسخت: ${result.copiedFiles}.`
            : `Chats moved: ${result.movedThreads}. Work moved: ${result.movedTasks}. Files copied: ${result.copiedFiles}.`}
        </p>
        {result.renamedConflicts.length > 0 ? (
          <div className="cc-field-group">
            <span className="cc-form-label">{ar ? arabic`حُفظت بأسماء جديدة، ولم يُستبدل شيء` : "Saved under new names, and nothing was replaced"}</span>
            <bdi dir="ltr" className="cc-owner-card-note">
              {result.renamedConflicts.slice(0, 8).join(", ")}
              {result.renamedConflicts.length > 8 ? "…" : ""}
            </bdi>
          </div>
        ) : null}
        {says(result.warnings)}
        <button type="submit" className="cc-answer-btn cc-answer-main">
          {ar ? arabic`تم` : "Done"}
        </button>
      </ProjectWindow>
    );
  }

  if (!target) {
    return (
      <ProjectWindow heading={ar ? arabic`مع أي مشروع تدمج ${from}؟` : `Which project do you merge ${from} with?`} locale={locale} onClose={onClose} onSubmit={() => undefined}>
        {others.length > 0 ? (
          <div className="cc-answers">
            {others.map((project) => (
              <button key={project.projectId} type="button" className="cc-answer-btn cc-tick-btn" onClick={() => void look(project, "subfolder")}>
                <ProjectAvatar projectId={project.projectId} name={project.name} size="sm" />
                <bdi>{project.name}</bdi>
              </button>
            ))}
          </div>
        ) : (
          <p className="cc-work-text">{ar ? arabic`ليس عندك مشروع آخر تدمجه معه.` : "You have no other project to merge it with."}</p>
        )}
      </ProjectWindow>
    );
  }

  return (
    <ProjectWindow
      heading={ar ? arabic`هل تدمج ${from} مع ${into}؟` : `Merge ${from} with ${into}?`}
      locale={locale}
      onClose={onClose}
      closeDisabled={merging.busy}
      onSubmit={() => void merge()}
    >
      {facts ? (
        <>
          <p className="cc-work-text">
            {ar
              ? arabic`تنتقل محادثات ${from} وأعماله وهدفه إلى ${into}${facts.destinationPath ? arabic`، وتُنسخ ملفاته إلى مجلد ${into}` : ""}. `
              : `The chats, the work and the goal of ${from} move to ${into}${facts.destinationPath ? `, and its files are copied into the folder of ${into}` : ""}. `}
            {after === "delete"
              ? ar ? arabic`بعدها يُحذف ${from} من Cloudroom ولا يعود${folderStays}.` : `After that ${from} is deleted from Cloudroom for good${folderStays}.`
              : after === "keep"
                ? ar ? arabic`ويبقى ${from} في قائمتك${folderStays}.` : `${from} stays in your list${folderStays}.`
                : ar ? arabic`بعدها يختفي ${from} من قائمتك${folderStays}.` : `After that ${from} leaves your list${folderStays}.`}
            {facts.activeThreadCount > 0
              ? ar ? arabic` ما يعمل فيه الآن يتوقف، ثم يبدأ من جديد في ${into}.` : ` What is running in it now stops, and starts again in ${into}.`
              : null}
          </p>
          <Fold label={(ar ? arabic`خيارات أخرى وملاحظات` : "More choices and notes") + (notes.length > 0 ? ` (${notes.length})` : "")}>
            {says(notes)}
            <div className="cc-field-group">
              <span className="cc-form-label">{ar ? arabic`ماذا يحدث لـ${from} بعدها` : `What happens to ${from} after that`}</span>
              <ChoiceRows
                label={ar ? arabic`ماذا يحدث لـ${from} بعدها` : `What happens to ${from} after that`}
                value={after}
                save={async (next) => setWanted(next)}
                options={[
                  { value: "hide", title: ar ? arabic`يختفي من قائمتك` : "It leaves your list", note: ar ? arabic`تجده في المشاريع المخفية متى أردته.` : "You find it among the hidden projects whenever you want it." },
                  { value: "keep", title: ar ? arabic`يبقى في قائمتك` : "It stays in your list", note: ar ? arabic`دون محادثاته وأعماله.` : "Without its chats and its work." },
                  {
                    value: "delete",
                    title: ar ? arabic`يُحذف ولا يعود` : "It is deleted for good",
                    note: facts.canBeDeleted
                      ? ar ? arabic`بعد أن تنتقل محادثاته كلها. إن بقي شيء منها، يختفي ولا يُحذف.` : "Once all its chats have moved. If any is left, it is hidden and not deleted."
                      : ar ? arabic`لا يمكن الآن، والسبب في الملاحظات.` : "Not possible now. The notes say why.",
                    disabled: !facts.canBeDeleted,
                  },
                ]}
              />
            </div>
            {facts.destinationPath ? (
              <div className="cc-field-group">
                <span className="cc-form-label">{ar ? arabic`أين تُنسخ ملفاته` : "Where its files are copied to"}</span>
                <ChoiceRows
                  label={ar ? arabic`أين تُنسخ ملفاته` : "Where its files are copied to"}
                  value={fileMode}
                  save={(next) => look(target, next)}
                  options={[
                    { value: "subfolder", title: ar ? arabic`في مجلد وحدها` : "Into a folder of their own", note: ar ? arabic`داخل مجلد ${into}.` : `Inside the folder of ${into}.` },
                    { value: "root", title: ar ? arabic`بين ملفات ${into}` : `Among the files of ${into}`, note: ar ? arabic`إن تكرر اسم، يُحفظ الملف باسم جديد ولا يُستبدل شيء.` : "A name that is there already gets a new one, and nothing is replaced." },
                  ]}
                />
              </div>
            ) : null}
          </Fold>
          {after === "delete" ? (
            <NamedField
              id="cc-merge-sure"
              label={ar ? arabic`سيُحذف نهائياً. للتأكيد، اكتب اسمه: ${from}` : `It is deleted for good. To confirm, type its name: ${from}`}
              value={typed}
              max={160}
              readOnly={merging.busy}
              locale={locale}
              onChange={setTyped}
            />
          ) : null}
        </>
      ) : found ? (
        says(notes)
      ) : looking.busy ? (
        <p className="cc-work-text" role="status">
          {ar ? arabic`ننظر ما في ${from}…` : `Looking at what is in ${from}…`}
        </p>
      ) : null}
      <Problem text={merging.problem ?? looking.problem} />
      {merging.busy ? (
        <p className="cc-owner-card-note" role="status">
          {ar ? arabic`قد يستغرق هذا دقائق. إن أغلقت النافذة فالدمج مستمر.` : "This can take minutes. It goes on if you close this window."}
        </p>
      ) : null}
      <div className="cc-answers cc-answers-even">
        <button type="submit" className={`cc-answer-btn ${after === "delete" ? "cc-answer-danger" : "cc-answer-main"}`} aria-busy={merging.busy} disabled={merging.busy || !isReady}>
          {merging.busy ? (ar ? arabic`يُدمج الآن…` : "Merging…") : after === "delete" ? (ar ? arabic`ادمجه ثم احذفه` : "Merge, then delete") : ar ? arabic`نعم، ادمجه` : "Yes, merge"}
        </button>
        <button type="button" className="cc-answer-btn" disabled={merging.busy} onClick={back}>
          {ar ? arabic`رجوع` : "Back"}
        </button>
      </div>
    </ProjectWindow>
  );
}
