import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { UrlLink, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "./toast";
import type { rpcContract } from "../../server";
import { FIELD_LIMITS } from "../shared/field-limits";
import type { Press } from "../shared/press-order";
import type { BoardLocale, ProjectReferenceImage } from "../shared/ui-model";
import { boardAction } from "./board-action";
import { buildPreviewImageUrl } from "./design-preview";
import { LimitNote } from "./LimitNote";
import { useFilePreview } from "./local-files";
import { FILE_NOT_OPENED, NOT_DELETED, NOT_SAVED } from "./owner-errors";
import { Setting, useSavedSetting } from "./saved-setting";
import { Sheet } from "./Sheet";
import { FirstFew, MoreText, useKept, useSettled, OwnDir } from "./ui";
import { arabic } from "../shared/arabic";

/** More than these are behind one line. */
const MOST = 6;

type ProjectReferencesPanelProps = {
  projectId: string;
  references: readonly ProjectReferenceImage[];
  locale: BoardLocale;
};

const MAX_FILE_BYTES = 15 * 1024 * 1024;
const BLOCKED_EXTS = new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".com",
  ".msi",
  ".ps1",
  ".vbs",
  ".vbe",
  ".scr",
  ".dll",
  ".so",
  ".dylib",
  ".pif",
  ".lnk",
  ".reg",
  ".hta",
  ".url",
  ".wsf",
  ".wsh",
  ".jse",
  ".js",
  ".chm",
  ".msc",
  ".cpl",
  ".jar",
  ".iso",
  ".img",
  ".vhd",
  ".vhdx",
  ".html",
  ".htm",
]);

const getExt = (name: string) => /\.[^.]*$/.exec(name)?.[0].toLowerCase() ?? "";
const withoutExt = (name: string) => name.replace(/\.[^.]+$/, "");

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error("File read failed"));
    reader.readAsDataURL(file);
  });
}

/** What he reads under the name: the website of a link, or the name of a file that is called something else here. */
function aboutIt({ kind, label, url, originalFilename }: ProjectReferenceImage): string {
  if (kind === "link") {
    const host = /^https?:\/\/([^/?#]+)/i.exec(url ?? "")?.[1] ?? "";
    return label.startsWith(host) ? "" : host;
  }
  return originalFilename && withoutExt(originalFilename) !== label ? originalFilename : "";
}

/** The pictures, files, links and notes that he gives the team for this project. */
export function ProjectReferencesPanel({ projectId, references, locale }: ProjectReferencesPanelProps) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const { save } = useSavedSetting(locale);
  const showInCloudroom = useFilePreview(projectId);
  const inputRef = useRef<HTMLInputElement>(null);
  const formOpener = useRef<HTMLButtonElement>(null);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [adding, setAdding] = useState<"link" | "note" | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [bigId, setBigId] = useState<string | null>(null);
  const [fullSize, setFullSize] = useState(false);
  /** By picture: whether it did not load, and how often he has tried again. */
  const [loads, setLoads] = useState<Record<string, { lost: boolean; tries: number }>>({});
  // The second tap of a finger must not land on what came under it.
  const settled = useSettled(`${adding} ${asking}`);
  const at = `${projectId} references`;

  const isPicture = (r: ProjectReferenceImage) => (r.kind ?? "image") === "image" && Boolean(r.filePath);
  const isLost = (r: ProjectReferenceImage) => loads[r.id]?.lost === true;
  const big = references.find((r) => r.id === bigId && isPicture(r));

  const addFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    for (const file of Array.from(files)) {
      if (BLOCKED_EXTS.has(getExt(file.name))) {
        toast.error(ar ? arabic`لا يُضاف «${file.name}»: قد يشغّل ملف من هذا النوع برنامجاً.` : `“${file.name}” is not added: a file of this kind can run a program.`);
        continue;
      }
      if (file.size === 0) {
        toast.error(ar ? arabic`الملف «${file.name}» فارغ.` : `“${file.name}” is empty.`);
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        toast.error(ar ? arabic`الملف «${file.name}» أكبر من 15 ميغابايت.` : `“${file.name}” is larger than 15 MB.`);
        continue;
      }
      await act(
        async () =>
          rpc.call("addProjectReferenceFile", {
            projectId,
            label: withoutExt(file.name).slice(0, 120) || "reference",
            filename: file.name,
            mimeType: file.type || undefined,
            dataBase64: await readFileAsBase64(file),
          }),
        { failed: { ar: arabic`تعذّرت إضافة هذا الملف.`, en: "Could not add this file." }, about: file.name },
      );
    }
    setUploading(false);
    if (inputRef.current) inputRef.current.value = "";
  };

  const remove = async ({ id, kind, label, url, noteText }: ProjectReferenceImage) => {
    const about = { touches: [at, id], otherwise: NOT_DELETED };
    const strike = (press: Press) => rpc.call("deleteProjectReferenceImage", { id, press });
    if (kind === "link" && url) {
      await save(at, strike, (_, press) => rpc.call("addProjectReferenceLink", { projectId, label, url, noteText: noteText || undefined, press }), about);
    } else if (kind === "note" && noteText) {
      await save(at, strike, (_, press) => rpc.call("addProjectReferenceNote", { projectId, label, noteText, press }), about);
    } else if (asking !== id) {
      // A file is gone for good with its row, so he is asked first.
      setAsking(id);
    } else {
      setAsking(null);
      await save(at, strike, null, about);
    }
  };

  const openFile = async ({ id, filePath }: ProjectReferenceImage) => {
    if (filePath && (await showInCloudroom(filePath))) return;
    await act(() => rpc.call("openProjectReference", { id }), { failed: FILE_NOT_OPENED });
  };

  const picture = (r: ProjectReferenceImage, className: string, alt = "") => {
    const src = buildPreviewImageUrl(r.filePath);
    const tries = loads[r.id]?.tries ?? 0;
    return (
      <img
        src={tries > 0 ? `${src}&r=${tries}` : src}
        alt={alt}
        className={className}
        onError={() => setLoads((was) => ({ ...was, [r.id]: { tries, lost: true } }))}
      />
    );
  };
  const notShown = ar ? arabic`تعذّر عرض الصورة` : "The picture could not be shown";
  const tryAgain = ({ id, label }: ProjectReferenceImage) => (
    <button
      type="button"
      className="cc-quiet-btn"
      aria-label={ar ? arabic`حاول من جديد: ${label}` : `Try again: ${label}`}
      onClick={() => setLoads((was) => ({ ...was, [id]: { lost: false, tries: (was[id]?.tries ?? 0) + 1 } }))}
    >
      {ar ? arabic`حاول من جديد` : "Try again"}
    </button>
  );

  const row = (r: ProjectReferenceImage) => {
    const about = isPicture(r) && isLost(r) ? notShown : aboutIt(r);
    const name = (
      <span className="cc-answer-text">
        <span className="cc-answer-title">
          <OwnDir>{r.label}</OwnDir>
        </span>
        {about ? (
          <span className="cc-answer-note">
            <OwnDir>{about}</OwnDir>
          </span>
        ) : null}
      </span>
    );
    const removeAct = ar ? arabic`احذف` : "Remove";
    const removeBtn = (
      <button type="button" className="cc-quiet-btn" aria-label={`${removeAct}: ${r.label}`} onClick={() => void remove(r)}>
        {removeAct}
      </button>
    );
    if (asking === r.id) {
      return (
        <li key={r.id} className="cc-lesson">
          {name}
          <p className="cc-owner-card-note">{ar ? arabic`لا يمكن التراجع عن الحذف.` : "It cannot be brought back."}</p>
          <div className="cc-answers cc-answers-even">
            <button type="button" className="cc-answer-btn cc-answer-danger" onClick={() => void remove(r)}>
              {ar ? arabic`نعم، احذف` : "Yes, remove it"}
            </button>
            <button type="button" className="cc-answer-btn" autoFocus onClick={() => setAsking(null)}>
              {ar ? arabic`رجوع` : "Back"}
            </button>
          </div>
        </li>
      );
    }
    if (r.kind === "note") {
      return (
        <li key={r.id} className="cc-lesson">
          {name}
          <MoreText text={r.noteText ?? ""} locale={locale} className="cc-owner-card-note" />
          <div className="cc-other-row">{removeBtn}</div>
        </li>
      );
    }
    let opener: ReactNode;
    if (r.kind === "link") {
      opener = r.url ? (
        <UrlLink href={r.url} className="cc-ref-open">
          {name}
        </UrlLink>
      ) : (
        name
      );
    } else if (isPicture(r)) {
      opener = isLost(r) ? (
        name
      ) : (
        <button
          type="button"
          className="cc-ref-open"
          onClick={() => {
            setFullSize(false);
            setBigId(r.id);
          }}
        >
          {picture(r, "cc-result-thumb")}
          {name}
        </button>
      );
    } else {
      opener = (
        <button type="button" className="cc-ref-open" onClick={() => void openFile(r)}>
          {name}
        </button>
      );
    }
    return (
      <li key={r.id} className="cc-service">
        {opener}
        {isPicture(r) && isLost(r) ? tryAgain(r) : null}
        {removeBtn}
      </li>
    );
  };

  const formButton = (what: "link" | "note", words: string) => (
    <button
      type="button"
      className="cc-other-btn"
      aria-pressed={adding === what}
      onClick={(e) => {
        formOpener.current = e.currentTarget;
        setAdding((was) => (was === what ? null : what));
      }}
    >
      {words}
    </button>
  );
  const formDone = () => {
    formOpener.current?.focus({ preventScroll: true });
    setAdding(null);
  };

  return (
    <div
      className={dragging ? "cc-refs cc-refs-drag" : "cc-refs"}
      onClickCapture={settled}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        void addFiles(e.dataTransfer.files);
      }}
    >
      {references.length === 0 ? (
        <p className="cc-owner-card-note">
          {ar ? arabic`لا شيء بعد. يهتدي الفريق بما تضيفه هنا في كل عمل.` : "Nothing yet. The team goes by what you add here in all its work."}
        </p>
      ) : null}
      <input ref={inputRef} type="file" multiple hidden onChange={(e) => void addFiles(e.target.files)} />
      <div className="cc-other-ways">
        <button type="button" className="cc-other-btn" disabled={uploading} onClick={() => inputRef.current?.click()}>
          {uploading ? (ar ? arabic`تُضاف الآن…` : "Adding…") : ar ? arabic`أضف صوراً أو ملفات` : "Add pictures or files"}
        </button>
        {formButton("link", ar ? arabic`أضف رابطاً` : "Add a link")}
        {formButton("note", ar ? arabic`اكتب ملاحظة` : "Write a note")}
      </div>
      {adding === "link" ? <LinkForm projectId={projectId} ar={ar} onDone={formDone} /> : null}
      {adding === "note" ? <NoteForm projectId={projectId} ar={ar} onDone={formDone} /> : null}
      {references.length > 0 ? (
        <Setting at={at}>
          <FirstFew items={references} most={MOST} ar={ar}>
            {(some) => <ul className="cc-home-list">{some.map(row)}</ul>}
          </FirstFew>
        </Setting>
      ) : null}
      <Sheet open={Boolean(big)} onClose={() => setBigId(null)} title={big?.label ?? ""} locale={locale}>
        {big && isLost(big) ? (
          <div className="cc-lightbox-fallback" role="status">
            <span className="cc-owner-card-note">{notShown}</span>
            {tryAgain(big)}
          </div>
        ) : big ? (
          <div className={fullSize ? "cc-lightbox-stage cc-lightbox-stage-zoomed" : "cc-lightbox-stage"}>
            <button
              type="button"
              className="cc-lightbox-zoom"
              aria-label={ar ? arabic`بحجمها الكامل` : "Full size"}
              aria-pressed={fullSize}
              onClick={() => setFullSize((was) => !was)}
            >
              {picture(big, fullSize ? "cc-lightbox-img cc-lightbox-img-zoomed" : "cc-lightbox-img", big.label)}
            </button>
          </div>
        ) : null}
      </Sheet>
    </div>
  );
}

/** What he has begun to write stays while the form is closed. */
const NO_LINK = { linkUrls: "", name: "" };
const NO_NOTE = { title: "", text: "" };
type AddFormProps = { projectId: string; ar: boolean; onDone: () => void };

function LinkForm({ projectId, ar, onDone }: AddFormProps) {
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const [{ linkUrls, name }, setDraft] = useKept(`${projectId} new link`, NO_LINK);
  const [saving, setSaving] = useState(false);
  const lines = linkUrls
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (lines.length === 0) return;
    setSaving(true);
    const left: string[] = [];
    for (const url of lines) {
      const label = (lines.length === 1 && name.trim()) || undefined;
      const saved = await act(() => rpc.call("addProjectReferenceLink", { projectId, label, url }), { failed: NOT_SAVED, about: url.slice(0, 80) });
      if (!saved) left.push(url);
    }
    setSaving(false);
    // Only the links that were not saved stay, so trying again adds none of them twice.
    setDraft((was) => (left.length > 0 ? { ...was, linkUrls: left.join("\n") } : NO_LINK));
    if (left.length === 0) onDone();
  };

  const nameWords = ar ? arabic`اسمه (اختياري)` : "Its name (optional)";
  return (
    <form className="cc-setting" onSubmit={(e) => void add(e)}>
      <label className="cc-setting">
        <span className="cc-form-label">{ar ? arabic`الرابط. إن كانت أكثر فكل رابط في سطر.` : "The link. For more than one, each on its own line."}</span>
        <textarea className="cc-field cc-rules-field" rows={3} dir="ltr" autoFocus placeholder="https://" readOnly={saving} value={linkUrls} onChange={({ target }) => setDraft((was) => ({ ...was, linkUrls: target.value }))} />
      </label>
      {lines.length > 1 ? null : (
        <>
          <label className="cc-setting">
            <span className="cc-form-label">{nameWords}</span>
            <input className="cc-field" dir="auto" maxLength={FIELD_LIMITS.referenceTitle} value={name} onChange={({ target }) => setDraft((was) => ({ ...was, name: target.value }))} />
          </label>
          <LimitNote value={name} max={FIELD_LIMITS.referenceTitle} ar={ar} field={nameWords} />
        </>
      )}
      <button type="submit" className="cc-answer-btn" disabled={saving || lines.length === 0}>
        {saving ? (ar ? arabic`لحظة…` : "One moment…") : ar ? arabic`أضف` : "Add"}
      </button>
    </form>
  );
}

function NoteForm({ projectId, ar, onDone }: AddFormProps) {
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const [{ title, text }, setDraft] = useKept(`${projectId} new note`, NO_NOTE);
  const [saving, setSaving] = useState(false);

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !text.trim()) return;
    setSaving(true);
    const saved = await act(() => rpc.call("addProjectReferenceNote", { projectId, label: title.trim(), noteText: text.trim() }), { failed: NOT_SAVED });
    setSaving(false);
    if (!saved) return;
    setDraft(() => NO_NOTE);
    onDone();
  };

  const titleWords = ar ? arabic`العنوان` : "Title";
  const textWords = ar ? arabic`الملاحظة` : "The note";
  return (
    <form className="cc-setting" onSubmit={(e) => void add(e)}>
      <label className="cc-setting">
        <span className="cc-form-label">{titleWords}</span>
        <input className="cc-field" dir="auto" autoFocus maxLength={FIELD_LIMITS.referenceTitle} value={title} onChange={({ target }) => setDraft((was) => ({ ...was, title: target.value }))} />
      </label>
      <LimitNote value={title} max={FIELD_LIMITS.referenceTitle} ar={ar} field={titleWords} />
      <label className="cc-setting">
        <span className="cc-form-label">{textWords}</span>
        <textarea className="cc-field cc-rules-field" rows={3} maxLength={FIELD_LIMITS.referenceNote} value={text} onChange={({ target }) => setDraft((was) => ({ ...was, text: target.value }))} />
      </label>
      <LimitNote value={text} max={FIELD_LIMITS.referenceNote} ar={ar} field={textWords} />
      <button type="submit" className="cc-answer-btn" disabled={saving || !title.trim() || !text.trim()}>
        {saving ? (ar ? arabic`لحظة…` : "One moment…") : ar ? arabic`احفظ الملاحظة` : "Save the note"}
      </button>
    </form>
  );
}
