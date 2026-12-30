import { useEffect, useMemo, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "./toast";
import type { rpcContract } from "../../server";
import { isolated } from "../shared/isolated";
import { ownerQueue } from "../shared/owner-queue";
import type { BoardLocale, BoardSnapshot, ProjectProfile } from "../shared/ui-model";
import { useCloseQuestion } from "./close-question";
import { ImportProjects } from "./ImportProjects";
import { FolderField, NamedField, Problem, ProjectWindow, useRun } from "./ProjectWindow";
import { useBoardUi } from "./store";
import { useSettled } from "./ui";
import { arabic } from "../shared/arabic";

export type ProjectManagerModalMode = "import_github" | "edit" | "delete";

type WindowProps = { project: ProjectProfile; locale: BoardLocale; onClose: () => void };
/** `onGone`: the project has left the board, deleted or hidden instead. */
type DeleteProps = WindowProps & { onGone?: (projectId: string) => void };

/** What hiding a project did; both places that can hide one use the same words. */
export function describeHiddenProject(name: string, stoppedAgents: number, ar: boolean): string {
  const stopped =
    stoppedAgents > 0
      ? ar
        ? arabic` عدد الوكلاء الذين أُوقفوا: ${stoppedAgents}.`
        : ` Agents stopped: ${stoppedAgents}.`
      : "";
  return ar
    ? arabic`أُخفي «${name}» وتوقف عمله مؤقتاً. محادثاته وبياناته محفوظة.${stopped}`
    : `"${name}" is hidden and its work is paused. Its chats and data are kept.${stopped}`;
}

/** The windows for what a new project is not: one or many from GitHub, a change of what he has, and its end. */
export function ProjectManagerModal({
  mode,
  project,
  projects,
  onAdded,
  onPasteLink,
  onWhenAsked,
  onGone,
  ...frame
}: Omit<DeleteProps, "project"> & {
  mode: ProjectManagerModalMode;
  project: ProjectProfile | null;
  projects: readonly ProjectProfile[];
  /** What he picked on GitHub is on its way. */
  onAdded: () => void;
  onPasteLink: () => void;
  onWhenAsked: () => void;
}) {
  if (mode === "import_github") return <ImportProjects {...frame} projects={projects} onAdded={onAdded} onPasteLink={onPasteLink} onWhenAsked={onWhenAsked} />;
  if (!project) return null;
  return mode === "edit" ? <EditProject {...frame} project={project} /> : <DeleteProject {...frame} project={project} onGone={onGone} />;
}

function EditProject({ project, locale, onClose }: WindowProps) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const { run, busy, problem, tell, isOpen } = useRun(ar);
  const [was] = useState({ name: project.name, directoryPath: project.sourcePath ?? "", gitRemoteUrl: project.gitRemoteUrl ?? "" });
  const [now, setNow] = useState(was);
  const change = (part: Partial<typeof was>) => {
    tell(null);
    setNow((before) => ({ ...before, ...part }));
  };
  const isNew = (field: keyof typeof was) => now[field].trim() !== was[field].trim();
  const changed = (["name", "directoryPath", "gitRemoteUrl"] as const).filter(isNew);
  const { close, question } = useCloseQuestion(changed.length > 0 && !busy, onClose, locale);

  const save = async () => {
    if (busy) return;
    if (!now.name.trim()) return tell(ar ? arabic`اكتب اسم المشروع.` : "Write the name of the project.");
    if (was.directoryPath && !now.directoryPath.trim()) return tell(ar ? arabic`اكتب مجلد المشروع.` : "Write the folder of the project.");
    if (changed.length > 0) {
      const wanted = Object.fromEntries(changed.map((field) => [field, now[field].trim()]));
      const res = await run(() => rpc.call("manageCloudroomProject", { projectId: project.projectId, ...wanted }));
      if (!res) return;
    }
    if (isOpen.current) onClose();
  };

  return (
    <>
      <ProjectWindow heading={ar ? arabic`تعديل المشروع` : "Edit project"} locale={locale} onClose={close} closeDisabled={busy} onSubmit={() => void save()}>
        <NamedField
          id="cc-project-name"
          label={ar ? arabic`الاسم` : "Name"}
          value={now.name}
          max={160}
          readOnly={busy}
          locale={locale}
          onChange={(name) => change({ name })}
        />
        <FolderField
          id="cc-project-folder"
          label={ar ? arabic`مجلده على الكمبيوتر` : "Its folder on your computer"}
          value={now.directoryPath}
          readOnly={busy}
          locale={locale}
          onChange={(directoryPath) => change({ directoryPath })}
          onProblem={tell}
        />
        <NamedField
          id="cc-project-link"
          label={ar ? arabic`رابط GitHub (اختياري)` : "GitHub link (optional)"}
          value={now.gitRemoteUrl}
          max={500}
          ltr
          readOnly={busy}
          locale={locale}
          onChange={(gitRemoteUrl) => change({ gitRemoteUrl })}
        />
        <Problem text={problem} />
        <div className="cc-new-project-start">
          <button type="submit" className="cc-answer-btn cc-answer-main" disabled={busy}>
            {ar ? arabic`احفظ` : "Save"}
          </button>
        </div>
      </ProjectWindow>
      {question}
    </>
  );
}

/** Nothing in it is finished and nothing waits for him. A project that the board does not know may hold anything. */
function holdsNothingYet(board: BoardSnapshot, projectId: string): boolean {
  if (!board.projects.some((p) => p.projectId === projectId)) return false;
  if (board.tasks.some((t) => t.projectId === projectId && (t.stage === "done" || t.stage === "review"))) return false;
  const { waiting, later } = ownerQueue(board, projectId);
  return waiting.length + later.length === 0;
}

function DeleteProject({ project, locale, onClose, onGone }: DeleteProps) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const { run, busy, problem, isOpen } = useRun(ar);
  const { snapshot } = useBoardUi();
  const needsName = useMemo(() => !holdsNothingYet(snapshot, project.projectId), [snapshot, project.projectId]);
  const [typed, setTyped] = useState("");
  const [isDeleted, setDeleted] = useState(false);
  const isSure = !needsName || typed.trim() === project.name.trim();
  const isGone = project.pauseReason === "removed";
  // The second click of a double click on the menu lands in this window.
  const [stands, setStands] = useState(false);
  useEffect(() => setStands(true), []);
  const settled = useSettled(`${stands} ${needsName}`);

  const remove = async () => {
    if (!isSure || busy) return;
    const res = await run(() => rpc.call("deleteCloudroomProject", { projectId: project.projectId, confirmName: project.name.trim() }));
    if (!res) return;
    setDeleted(true);
    onGone?.(project.projectId);
  };
  const hide = async () => {
    const res = await run(() => rpc.call("manageCloudroomProject", { projectId: project.projectId, hidden: true }));
    if (!res) return;
    toast.success(describeHiddenProject(project.name, res.stoppedAgents ?? 0, ar));
    onGone?.(project.projectId);
    if (isOpen.current) onClose();
  };

  const name = <bdi>{project.name}</bdi>;
  const address = project.gitRemoteUrl ?? "";
  if (isDeleted) {
    return (
      <ProjectWindow heading={ar ? arabic`حُذف ${isolated(project.name)}` : `${isolated(project.name)} is deleted`} locale={locale} onClose={onClose} onSubmit={onClose}>
        <button type="submit" className="cc-answer-btn cc-answer-main">
          {ar ? arabic`تم` : "Done"}
        </button>
      </ProjectWindow>
    );
  }
  return (
    <ProjectWindow
      heading={ar ? arabic`حذف المشروع نهائياً` : "Delete project permanently"}
      locale={locale}
      onClose={onClose}
      closeDisabled={busy}
      onSubmit={() => void remove()}
    >
      <p className="cc-owner-card-note">
        {isGone ? (
          ar ? (
            <>{arabic`لم يعد `}{name}{arabic` موجوداً في Cloudroom. يُحذف ما بقي منه هنا ولا يعود: `}</>
          ) : (
            <>{name} no longer exists in Cloudroom. What is left of it here is deleted for good: </>
          )
        ) : ar ? (
          <>{arabic`يُحذف ولا يعود: محادثات `}{name}{arabic` كلها في Cloudroom، و`}</>
        ) : (
          <>Deleted for good: all chats of {name} in Cloudroom, </>
        )}
        {ar
          ? arabic`هدفه ومهامه ونتائجه وما تعلّمه الفريق عنه، والملفات التي أرفقتها به، ونسخ الأمان المحفوظة هنا.`
          : "its goal, tasks and results, what the team learned about it, the files you attached to it, and the safety copies kept here."}
      </p>
      <p className="cc-owner-card-note">
        {ar ? arabic`وتبقى ملفات مجلده على الكمبيوتر` : "The files in its folder stay on your computer"}
        {/github\.com/i.test(address) ? (ar ? arabic`، ونسخته على GitHub` : ", and its copy on GitHub stays") : address ? (ar ? arabic`، ونسخته على الإنترنت` : ", and its copy online stays") : null}.
        {project.sourcePath ? (
          <>
            <br />
            <bdi dir="ltr">{project.sourcePath}</bdi>
          </>
        ) : null}
      </p>
      {needsName ? (
        <NamedField
          id="cc-project-sure"
          label={ar ? arabic`للتأكيد، اكتب اسم المشروع: ${isolated(project.name)}` : `To confirm, type the name of the project: ${isolated(project.name)}`}
          value={typed}
          max={160}
          readOnly={busy}
          locale={locale}
          onChange={setTyped}
        />
      ) : null}
      <Problem text={problem} />
      <button type="submit" className="cc-answer-btn cc-answer-danger" disabled={busy || !isSure} onClickCapture={settled}>
        {ar ? arabic`حذف المشروع نهائياً` : "Delete permanently"}
      </button>
      {isGone ? null : (
        <div className="cc-project-instead">
          <button type="button" className="cc-answer-btn" disabled={busy} onClick={() => void hide()}>
            {ar ? arabic`إخفاء المشروع بدلاً من الحذف` : "Hide instead (safe)"}
          </button>
        </div>
      )}
    </ProjectWindow>
  );
}
