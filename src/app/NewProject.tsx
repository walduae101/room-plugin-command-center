import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { experimental_VoiceInputTextarea as VoiceInputTextarea, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { FIELD_LIMITS } from "../shared/field-limits";
import type { HeldAction } from "../shared/held-action";
import { readProjectIdea, startsWithOtherLink, usualParentFolder, type ProjectIdea } from "../shared/new-project";
import { typedTextDir, type BoardLocale, type ProjectProfile } from "../shared/ui-model";
import { boardAction } from "./board-action";
import { LimitNote } from "./LimitNote";
import { heldErrorText, type OwnerText } from "./owner-errors";
import { FolderField, NamedField, Problem, ProjectWindow, useFolderChoice, useRun } from "./ProjectWindow";
import { recall, remember } from "./remember";
import { keptState } from "./ui";
import { HowItStarts } from "./WhenAsked";
import { arabic } from "../shared/arabic";

/** Name and folder stay empty until he chooses them himself. */
type Draft = { text: string; name: string; parentFolder: string };

/** Everything he wrote for new projects. */
type Words = {
  /**
   * What stands in the window. `from`: he sent these words before, by their key in `sent`. `press`: they are on
   * their way since he pressed, and it is not certain that they have arrived.
   */
  draft: Draft & { from?: string; press?: string };
  /** What he sent, by the key of its line in the strip. `back`: it did not become a project, so it is his again. */
  sent: Record<string, Draft & { back?: boolean }>;
};

const NOTHING: Draft = { text: "", name: "", parentFolder: "" };
const NO_WORDS: Words = { draft: NOTHING, sent: {} };
const KEPT = "new project";
const STORAGE_KEY = "cc_new_project";
const FIELD = "cc-new-project-text";
const OLD_LINE_STAYS: OwnerText = {
  ar: arabic`ما زالت محاولتك السابقة ظاهرة. يمكنك إخفاؤها.`,
  en: "Your earlier attempt is still shown. You can hide it.",
};

const START: OwnerText = { ar: arabic`ابدأ`, en: "Start" };
const OPEN: OwnerText = { ar: arabic`افتح المشروع`, en: "Open the project" };
const SHOW: OwnerText = { ar: arabic`أظهره من جديد`, en: "Show it again" };
const SEND: OwnerText = { ar: arabic`أرسل إلى مديره`, en: "Send to its manager" };

/** A phone forgets a page that he leaves for a moment. What he wrote is still there when it comes back. */
function wordsOfLastVisit(): Words {
  try {
    const { draft, sent } = JSON.parse(recall(STORAGE_KEY)!) as Words;
    return { draft: { ...NOTHING, ...draft }, sent: { ...sent } };
  } catch {
    return NO_WORDS;
  }
}
keptState.set(KEPT, wordsOfLastVisit());

const watchers = new Set<() => void>();
const watchWords = (redraw: () => void) => {
  watchers.add(redraw);
  return () => void watchers.delete(redraw);
};
const allWords = () => (keptState.get(KEPT) as Words | undefined) ?? NO_WORDS;

function keepWords(next: Words): void {
  keptState.set(KEPT, next);
  remember(STORAGE_KEY, JSON.stringify(next));
  for (const redraw of watchers) redraw();
}

const isSame = (a: Draft, b: Draft | undefined) => a.text === b?.text && a.name === b.name && a.parentFolder === b.parentFolder;

type Written = Pick<HeldAction, "text" | "name" | "parentFolder">;
/** What he wrote for this line, as the server keeps it. */
const wordsOf = ({ text = "", name = "", parentFolder = "" }: Written): Draft => ({ text, name, parentFolder });

/** What the server gets of his words. */
export function newProjectAct(words: Draft) {
  const [text, name, parentFolder] = [words.text.trim(), words.name.trim(), words.parentFolder.trim()];
  return {
    kind: "new_project" as const,
    text,
    ...(name ? { name } : {}),
    ...(parentFolder && readProjectIdea(text).kind !== "folder" ? { parentFolder } : {}),
  };
}

/** He has sent these words. They stay with their line in the strip, so that he can have them back. */
export function keepSent({ from, press: _, ...words }: Words["draft"], lines: readonly HeldAction[]): void {
  const { draft, sent } = allWords();
  const line = lines.find((a) => a.kind === "new_project" && a.state !== "failed" && isSame(wordsOf(a), wordsOf(newProjectAct(words))));
  const waiting = Object.entries(sent).filter(([key, { back }]) => key !== from && (back || lines.some((a) => a.key === key)));
  keepWords({
    // What he began to write while this was on its way stays.
    draft: isSame(draft, words) ? NOTHING : draft,
    sent: { ...Object.fromEntries(waiting), ...(line ? { [line.key]: { ...words, back: false } } : {}) },
  });
}

/**
 * He took a new project back: its words stand in the window again, as he left them. What he began to write
 * after that comes back when they are sent. `held`: the line of the strip, which carries his words also when he
 * sent them from another window or from his phone. Its key alone finds what this window sent, nothing the last of it.
 */
export function bringBackNewProject(held?: string | ({ key: string } & Written)): void {
  const { draft, sent } = allWords();
  const line = typeof held === "string" ? { key: held } : (held ?? { key: Object.keys(sent).at(-1) ?? "" });
  const { [line.key]: words = wordsOf(line), ...others } = sent;
  if (!words.text) return;
  const isKept = !draft.text.trim() || isSame(draft, others[draft.from ?? ""]);
  keepWords({ draft: words, sent: isKept ? others : { ...others, [`begun ${Date.now()}`]: { ...draft, back: true } } });
}

/**
 * While the window is closed. What did not become a project is his to change again, until it is tried once more:
 * the last of it stands in the window, unless he has begun something else there.
 */
function followSent(acts: readonly HeldAction[]): void {
  const before = allWords();
  let { draft, sent } = before;
  for (const { key, state } of acts) {
    const words = sent[key];
    const back = state === "failed";
    if (!words || Boolean(words.back) === back) continue;
    sent = { ...sent, [key]: { ...words, back } };
    if (!back && draft.from === key && isSame(draft, words)) draft = NOTHING;
  }
  const [from, words] = Object.entries(sent).filter(([, { back }]) => back).at(-1) ?? [];
  // He may have cleared the field himself.
  if (words && from !== draft.from && !draft.text.trim()) draft = { ...words, from };
  if (draft !== before.draft || sent !== before.sent) keepWords({ draft, sent });
}

const plainPath = (path: string) => path.replace(/[\\/]+/g, "/").replace(/\/$/, "").toLowerCase();

/** The project that this folder or this link belongs to already. One that is gone from Cloudroom keeps nothing to itself. */
function alreadyHis(idea: ProjectIdea, projects: readonly ProjectProfile[]): ProjectProfile | undefined {
  if (idea.kind === "idea") return undefined;
  return projects.find(({ sourcePath, gitRemoteUrl, pauseReason }) => {
    if (pauseReason === "removed") return false;
    if (idea.kind === "folder") return sourcePath && plainPath(sourcePath) === plainPath(idea.path);
    const copyOf = readProjectIdea(gitRemoteUrl ?? "");
    return copyOf.kind === "github" && copyOf.fullName.toLowerCase() === idea.fullName.toLowerCase();
  });
}

type SheetProps = {
  onClose: () => void;
  /** Opens the list of what he keeps on GitHub. */
  onFromAccount: () => void;
  /** Opens the setting that says when the team asks him. His words stay in the window. */
  onWhenAsked: () => void;
  /** He named the folder or the link of a project that he has. A hidden one is to be shown again. */
  onOpenProject: (project: ProjectProfile) => void;
  projects: readonly ProjectProfile[];
  /** What he pressed and what is not done yet, as the board lists it. */
  acts?: readonly HeldAction[];
  locale: BoardLocale;
};

/** A project out of one line: what he wants, a folder, or a link to GitHub. The team does the rest. */
export function NewProject({ open, ...sheet }: SheetProps & { open: boolean }) {
  useEffect(() => {
    if (!open) followSent(sheet.acts ?? []);
  }, [open, sheet.acts]);
  return open ? <Sheet {...sheet} /> : null;
}

function Sheet({ onClose, onFromAccount, onWhenAsked, onOpenProject, projects, acts = [], locale }: SheetProps) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const { draft, sent } = useSyncExternalStore(watchWords, allWords);
  const [wantsChange, setWantsChange] = useState(false);
  const [listening, setListening] = useState(false);
  const { run, busy, problem, tell, isOpen } = useRun(ar);
  const act = boardAction(ar);
  useEffect(() => {
    // He goes on writing where he stopped, not in front of it.
    const field = document.getElementById(FIELD) as HTMLTextAreaElement | null;
    field?.setSelectionRange(field.value.length, field.value.length);
  }, []);

  const usual = useMemo(() => usualParentFolder(projects.map((p) => p.sourcePath)), [projects]);
  const idea = readProjectIdea(draft.text);
  const name = draft.name.trim();
  const already = alreadyHis(idea, projects);
  /** What he wrote below the folder or behind the link of a project that he has is for its manager. */
  const forManager = Boolean(already && idea.words);
  const wantedName = (name || (idea.kind === "idea" ? "" : idea.name)).toLowerCase();
  const nameIsTaken = Boolean(wantedName) && projects.some((p) => !p.hidden && p.name.trim().toLowerCase() === wantedName);
  const failed = isSame(draft, sent[draft.from ?? ""]) ? acts.find((a) => a.key === draft.from && a.state === "failed") : undefined;

  const change = (part: Partial<Draft>) => {
    tell(null);
    // The two fields stay while he empties them.
    if (part.text === undefined) setWantsChange(true);
    const now = allWords();
    // Other words are another project.
    keepWords({ ...now, draft: { ...now.draft, ...part, press: undefined } });
  };

  /** A folder of his takes the place of another one or of a link. What he wrote about it stays below. */
  const folder = useFolderChoice(ar, (path) => change({ text: [path, readProjectIdea(allWords().draft.text).words].filter(Boolean).join("\n") }), tell);

  const start = async () => {
    if (!draft.text.trim() || busy || listening) return;
    if (already && !forManager) {
      keepWords({ ...allWords(), draft: NOTHING });
      onOpenProject(already);
      return;
    }
    const press = draft.press ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
    keepWords({ ...allWords(), draft: { ...draft, press } });
    const res = await run(() => rpc.call("holdOwnerAction", { ...newProjectAct(draft), press }));
    if (!res) return;
    const lines = res.snapshot.heldActions ?? [];
    keepSent(draft, lines);
    if (isOpen.current) onClose();
    const { from } = draft;
    // He changed what had not worked and sent it again, so the strip has nothing left to say about it.
    if (from && lines.some((a) => a.key === from && a.state === "failed")) {
      void act(() => rpc.call("undoOwnerAction", { key: from }), { failed: OLD_LINE_STAYS });
    }
  };

  const facts =
    idea.kind === "folder" ? (
      <>
        {ar ? arabic`المجلد: ` : "Folder: "}
        <bdi dir="ltr">{idea.path}</bdi>
        {ar ? arabic`، الاسم: ` : ", Name: "}
        <bdi>{idea.name}</bdi>
      </>
    ) : idea.kind === "github" ? (
      <>
        {ar ? arabic`نسخة من ` : "A copy of "}
        <bdi dir="ltr">{idea.fullName}</bdi>
      </>
    ) : ar ? (
      arabic`الاسم يختاره الفريق`
    ) : (
      "The team chooses the name"
    );

  return (
    <ProjectWindow
      name={ar ? arabic`مشروع جديد` : "New project"}
      heading={
        <label className="cc-form-label" htmlFor={FIELD}>
          {ar ? arabic`ماذا تريد أن يبني فريقك؟` : "What should your team build?"}
        </label>
      }
      locale={locale}
      onClose={onClose}
      onSubmit={() => void start()}
    >
      <VoiceInputTextarea
        id={FIELD}
        data-cc-autofocus
        className="cc-field cc-new-project-text"
        rows={3}
        value={draft.text}
        maxLength={FIELD_LIMITS.projectGoal}
        readOnly={busy}
        dir={typedTextDir(draft.text, locale)}
        placeholder={ar ? arabic`مثال: متجر عطور على الإنترنت، سهل على الهاتف` : "For example: an online perfume shop that is easy to use on a phone"}
        onValueChange={(text) => change({ text })}
        onVoiceInputActiveChange={setListening}
      />
      <LimitNote value={draft.text} max={FIELD_LIMITS.projectGoal} ar={ar} />
      {already ? (
        <p className="cc-owner-card-note" role="status">
          {ar ? arabic`لديك هذا المشروع من قبل: ` : "You already have this project: "}
          <bdi>{already.name}</bdi>
          {already.hidden ? (ar ? arabic`. وهو مخفي.` : ". It is hidden.") : null}
        </p>
      ) : wantsChange || draft.name || draft.parentFolder ? (
        <div className="cc-new-project-more">
          <NamedField
            id="cc-new-project-name"
            label={ar ? arabic`الاسم` : "Name"}
            // Only when he asked for it: a window that opens with a name he chose before starts at its first field.
            autoFocus={wantsChange}
            value={draft.name}
            max={160}
            readOnly={busy}
            placeholder={idea.kind === "idea" ? (ar ? arabic`يختاره الفريق` : "Chosen for you") : idea.name}
            locale={locale}
            onChange={(name) => change({ name })}
          />
          {idea.kind === "folder" ? null : (
            <FolderField
              id="cc-new-project-folder"
              label={ar ? arabic`المجلد الذي يُحفظ فيه` : "Folder to save it in"}
              value={draft.parentFolder}
              readOnly={busy}
              placeholder={usual ?? "Projects"}
              locale={locale}
              onChange={(parentFolder) => change({ parentFolder })}
              onProblem={tell}
            />
          )}
        </div>
      ) : (
        <div className="cc-new-project-line">
          <span className="cc-owner-card-note">
            {draft.text.trim()
              ? facts
              : ar
                ? arabic`أو الصق رابط GitHub.`
                : "Or paste a GitHub link."}
          </span>
          {draft.text.trim() ? (
            <button type="button" className="cc-quiet-btn" onClick={() => setWantsChange(true)}>
              {ar ? arabic`خيارات أخرى` : "More options"}
            </button>
          ) : null}
        </div>
      )}
      {startsWithOtherLink(draft.text) ? (
        <p className="cc-owner-card-note" role="status">
          {ar
            ? arabic`لا تُجلب الملفات إلا من رابط مشروع على GitHub. يأخذ فريقك هذا الرابط جزءاً من فكرتك.`
            : "Files are only fetched from the link of a project on GitHub. Your team takes this link as part of your idea."}
        </p>
      ) : null}
      {nameIsTaken && !already ? (
        <p className="cc-owner-card-note" role="status">
          {ar ? arabic`لديك مشروع بهذا الاسم.` : "You already have a project with this name."}
        </p>
      ) : null}
      <div className="cc-new-project-account">
        <button type="button" className="cc-quiet-btn" onClick={onFromAccount}>
          {ar ? arabic`اختر من حسابك في GitHub` : "Choose from your GitHub account"}
        </button>
        <button type="button" className="cc-quiet-btn" disabled={busy || listening || folder.choosing} onClick={() => void folder.choose()}>
          {ar ? arabic`اختر مجلداً من الكمبيوتر` : "Choose a folder on your computer"}
        </button>
      </div>
      {folder.says}
      <Problem text={problem ?? (failed ? heldErrorText(failed.error, ar) : null)} />
      {draft.text.trim() && !already ? <HowItStarts projects={projects} locale={locale} onWhenAsked={onWhenAsked} /> : null}
      <div className="cc-new-project-start">
        <button
          type="submit"
          className="cc-answer-btn cc-answer-main"
          data-empty={draft.text.trim() ? undefined : ""}
          disabled={busy || listening || !draft.text.trim()}
        >
          {(forManager ? SEND : !already ? START : already.hidden ? SHOW : OPEN)[locale]}
        </button>
      </div>
    </ProjectWindow>
  );
}
