import { useEffect, useMemo, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { usualParentFolder } from "../shared/new-project";
import { normalizeForMatching } from "../shared/owner-gates";
import { resolveTextDir, typedTextDir, type BoardLocale, type ProjectProfile } from "../shared/ui-model";
import { useCloseQuestion } from "./close-question";
import { keepSent, newProjectAct } from "./NewProject";
import { projectErrorText } from "./owner-errors";
import { FolderField, Problem, ProjectWindow, useRun } from "./ProjectWindow";
import { applySnapshot } from "./store";
import { countOf, useKept } from "./ui";
import { HowItStarts } from "./WhenAsked";
import { arabic } from "../shared/arabic";

type Repo = {
  fullName: string;
  owner: string;
  name: string;
  description: string;
  cloneUrl: string;
  archived: boolean;
  alreadyImportedProjectId: string | null;
};
/** `name`: of the project and of its folder. */
type Wanted = { fullName: string; cloneUrl: string; name: string };
/**
 * Several projects are copied one after the other. `folder`: without one the server takes the place it knows.
 * `troubles`: it is over, and these need a word.
 */
type Copying = { folder?: string; repos: Wanted[]; at: number; troubles: Array<{ repo: Wanted; text: string }> | null };

/** So many he sees at a glance: with more he can search, or take all of them. */
const FEW = 6;
const NO_REPOS: Repo[] = [];

/** His projects on GitHub: he picks one or many, and they become projects here. */
export function ImportProjects({
  projects,
  locale,
  onClose,
  onAdded,
  onPasteLink,
  onWhenAsked,
}: {
  projects: readonly ProjectProfile[];
  locale: BoardLocale;
  onClose: () => void;
  /** What he picked is on its way, or here already. */
  onAdded: () => void;
  /** Nothing can be picked: he can still paste a link. */
  onPasteLink: () => void;
  onWhenAsked: () => void;
}) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const { run, busy, problem, tell, isOpen } = useRun(ar);
  const [found, setFound] = useState<{ account: { ghInstalled: boolean; authenticated: boolean }; repos: Repo[] } | null>(null);
  const [notRead, setNotRead] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<readonly string[]>([]);
  // It goes on while the window is closed, and is shown when he opens it again.
  const [copying, setCopying] = useKept<Copying | null>("projects from GitHub", null);
  const isCopying = Boolean(copying && !copying.troubles);
  const usual = useMemo(() => usualParentFolder(projects.map((p) => p.sourcePath)), [projects]);
  const [folder, setFolder] = useState(copying?.folder && copying.folder !== usual ? copying.folder : "");
  const [wantsFolder, setWantsFolder] = useState(false);

  const read = async () => {
    setNotRead(null);
    setFound(null);
    try {
      setFound(await rpc.call("scanGithubRepos", null));
    } catch (err) {
      setNotRead(projectErrorText(err, ar));
    }
  };
  useEffect(() => {
    if (!isCopying && !found) void read();
  }, [isCopying]);

  const repos = found?.repos ?? NO_REPOS;
  /** Repositories that share a name get their owner in front, so each has its own folder and name. */
  const names = useMemo(() => {
    const uses = new Map<string, number>();
    for (const { name } of repos) uses.set(name.toLowerCase(), (uses.get(name.toLowerCase()) ?? 0) + 1);
    return new Map(repos.map((r) => [r.fullName, uses.get(r.name.toLowerCase())! > 1 ? `${r.owner}-${r.name}`.slice(0, 120) : r.name]));
  }, [repos]);
  const titleOf = (repo: Repo) => (names.get(repo.fullName) === repo.name ? repo.name : repo.fullName);

  const words = normalizeForMatching(query).split(/\s+/).filter(Boolean);
  const shown = repos.filter((r) => {
    const text = normalizeForMatching(`${r.fullName} ${r.description}`);
    return words.every((word) => text.includes(word));
  });
  const his = shown.filter((r) => r.alreadyImportedProjectId);
  const old = shown.filter((r) => !r.alreadyImportedProjectId && r.archived);
  const fresh = shown.filter((r) => !r.alreadyImportedProjectId && !r.archived);
  const open = repos.filter((r) => !r.alreadyImportedProjectId);
  const picked = open.filter((r) => chosen.includes(r.fullName));
  const takesAll = fresh.every((r) => chosen.includes(r.fullName));
  const leave = () => {
    // He has read what did not work.
    if (copying?.troubles) setCopying(() => null);
    onClose();
  };
  const { close, question } = useCloseQuestion(picked.length > 0 && !copying, leave, locale);

  /** One repository per call: a copy can take minutes, and a lost connection then costs one answer. */
  const copyAll = async (wanted: Wanted[], parentDirectory?: string) => {
    const troubles: NonNullable<Copying["troubles"]> = [];
    const added = new Map<string, string>();
    let refusal: string | null = null;
    tell(null);
    for (const [index, repo] of wanted.entries()) {
      setCopying(() => ({ folder: parentDirectory, repos: wanted, at: index + 1, troubles: null }));
      try {
        const res = await rpc.call("importGithubProjects", { ...(parentDirectory ? { parentDirectory } : {}), repos: [{ ...repo, customDirName: repo.name }] });
        applySnapshot(res.snapshot);
        const { projectId, message } = res.results[0]!;
        if (projectId) added.set(repo.fullName, projectId);
        const project = res.snapshot.projects.find((p) => p.projectId === projectId);
        if (!project || project.hidden) troubles.push({ repo, text: message });
      } catch (err) {
        // An answer with a code comes from the server and would be the same for every repository.
        if (err instanceof Error && "code" in err) {
          refusal = projectErrorText(err, ar);
          break;
        }
        troubles.push({
          repo,
          text: ar
            ? arabic`انقطع الاتصال قبل وصول النتيجة، وقد يكون النسخ مستمراً. حاول مرة أخرى بعد دقائق.`
            : "The connection dropped before the result arrived, and the copy may still be running. Try again in a few minutes.",
        });
      }
    }
    setFound((was) => was && { ...was, repos: was.repos.map((r) => ({ ...r, alreadyImportedProjectId: added.get(r.fullName) ?? r.alreadyImportedProjectId })) });
    setCopying(() => (refusal || troubles.length === 0 ? null : { folder: parentDirectory, repos: wanted, at: wanted.length, troubles }));
    if (refusal) tell(refusal);
    else if (troubles.length === 0) {
      if (isOpen.current) onAdded();
    } else if (!isOpen.current) {
      tell(
        ar
          ? arabic`لم تُضف كل المشاريع. افتح «اختر من حسابك في GitHub» لترى السبب.`
          : 'Not all projects were added. Open "Choose from your GitHub account" to see why.',
      );
    }
  };

  const add = async () => {
    const wanted = copying?.troubles?.map((t) => t.repo) ?? picked.map(({ fullName, cloneUrl }) => ({ fullName, cloneUrl, name: names.get(fullName)! }));
    const [first] = wanted;
    if (!first) return;
    // One is a new project like any other: he can take it back, and the team reads what it is for.
    if (wanted.length === 1 && !copying) {
      const draft = { text: `https://github.com/${first.fullName}`, name: first.name === picked[0]!.name ? "" : first.name, parentFolder: folder };
      const res = await run(() => rpc.call("holdOwnerAction", newProjectAct(draft)));
      if (!res) return;
      keepSent(draft, res.snapshot.heldActions ?? []);
      if (isOpen.current) onAdded();
      return;
    }
    return copyAll(wanted, folder.trim() || usual || undefined);
  };

  const cannotRead =
    notRead ??
    (!found || found.account.authenticated
      ? null
      : found.account.ghInstalled
        ? ar
          ? arabic`تعذّر فتح حسابك في GitHub. سجّل الدخول إليه على الكمبيوتر.`
          : "Your GitHub account could not be opened. Sign in to GitHub on your computer."
        : ar
          ? arabic`لا يمكن قراءة حسابك، لأن برنامج GitHub غير مثبّت على الكمبيوتر.`
          : "Your account cannot be read, because the GitHub program is not installed on your computer.");

  const row = (repo: Repo) => (
    <button
      key={repo.fullName}
      type="button"
      role="checkbox"
      aria-checked={chosen.includes(repo.fullName)}
      className="cc-answer-btn cc-tick-btn"
      disabled={busy}
      onClick={() => setChosen((was) => (was.includes(repo.fullName) ? was.filter((n) => n !== repo.fullName) : [...was, repo.fullName]))}
    >
      <span className="cc-tick" aria-hidden="true" />
      <span className="cc-answer-text cc-pick-text">
        <bdi className="cc-answer-title" dir="ltr">
          {titleOf(repo)}
        </bdi>
        {repo.description ? (
          <span className="cc-answer-note" dir={resolveTextDir(repo.description, locale)}>
            {repo.description}
          </span>
        ) : null}
      </span>
    </button>
  );

  const place =
    wantsFolder || folder ? (
      <FolderField
        id="cc-github-folder"
        label={ar ? arabic`المجلد الذي تُحفظ فيه` : "Folder to save them in"}
        value={folder}
        readOnly={busy}
        placeholder={usual ?? undefined}
        autoFocus={wantsFolder}
        locale={locale}
        onChange={(path) => {
          tell(null);
          setWantsFolder(true);
          setFolder(path);
        }}
        onProblem={tell}
      />
    ) : (
      <div className="cc-new-project-line">
        <span className="cc-owner-card-note">
          {ar ? arabic`تُحفظ في ` : "Saved in "}
          {usual ? <bdi dir="ltr">{usual}</bdi> : ar ? arabic`مجلد Projects على الكمبيوتر` : "the Projects folder on your computer"}
        </span>
        <button type="button" className="cc-quiet-btn" onClick={() => setWantsFolder(true)}>
          {ar ? arabic`تغيير` : "Change"}
        </button>
      </div>
    );

  const list = (
    <>
      {open.length > FEW ? (
        <div className="cc-new-project-line">
          <input
            type="search"
            className="cc-field"
            value={query}
            dir={typedTextDir(query, locale)}
            aria-label={ar ? arabic`ابحث بالاسم` : "Search by name"}
            placeholder={ar ? arabic`ابحث بالاسم` : "Find by name"}
            onChange={(e) => setQuery(e.target.value)}
            // It searches while he types. This key must not add what he has chosen so far.
            onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
          />
          {fresh.length > 1 ? (
            <button
              type="button"
              className="cc-other-btn"
              onClick={() => {
                const here = fresh.map((r) => r.fullName);
                setChosen((was) => [...was.filter((n) => !here.includes(n)), ...(takesAll ? [] : here)]);
              }}
            >
              {takesAll ? (ar ? arabic`ألغِ الاختيار` : "Choose none") : ar ? arabic`اختر الكل` : "Choose all"}
            </button>
          ) : null}
        </div>
      ) : null}
      {fresh.length > 0 ? (
        <div className="cc-answers" role="group" aria-label={ar ? arabic`مشاريعك على GitHub` : "Your projects on GitHub"}>
          {fresh.map(row)}
        </div>
      ) : null}
      {old.length > 0 ? (
        <div className="cc-answers" role="group" aria-labelledby="cc-github-old">
          <span id="cc-github-old" className="cc-form-label">
            {ar ? arabic`مؤرشفة` : "Archived"}
          </span>
          {old.map(row)}
        </div>
      ) : null}
      {his.length > 0 ? (
        <p className="cc-owner-card-note">
          {ar ? arabic`لديك من قبل: ` : "You already have: "}
          {his.map((repo, i) => (
            <span key={repo.fullName}>
              {i > 0 ? (ar ? arabic`، ` : ", ") : null}
              <bdi dir="ltr">{titleOf(repo)}</bdi>
              {projects.find((p) => p.projectId === repo.alreadyImportedProjectId)?.hidden ? (ar ? arabic` (مخفي)` : " (hidden)") : null}
            </span>
          ))}
        </p>
      ) : null}
      {shown.length === 0 ? (
        <p className="cc-owner-card-note" role="status">
          {ar ? arabic`لا شيء بهذا الاسم. جرّب كلمة أخرى.` : "Nothing found. Try another word."}
        </p>
      ) : null}
    </>
  );

  let content;
  if (copying && isCopying) {
    content = (
      <>
        <p className="cc-owner-card-note" role="status">
          {ar ? arabic`يُنسخ الآن ${copying.at} من ${copying.repos.length}: ` : `Copying ${copying.at} of ${copying.repos.length}: `}
          <bdi dir="ltr">{copying.repos[copying.at - 1]!.name}</bdi>
        </p>
        <p className="cc-owner-card-note">
          {ar ? arabic`يمكنك إغلاق هذه النافذة. يستمر النسخ ما دامت اللوحة مفتوحة.` : "You can close this window. Copying goes on while the board stays open."}
        </p>
      </>
    );
  } else if (!copying && (cannotRead || open.length === 0)) {
    content = (
      <>
        {cannotRead ? (
          <Problem text={cannotRead} />
        ) : (
          <p className="cc-owner-card-note" role="status">
            {!found
              ? ar
                ? arabic`نقرأ حسابك في GitHub…`
                : "Reading your GitHub account…"
              : repos.length > 0
                ? ar
                  ? arabic`كل ما في حسابك على GitHub موجود هنا.`
                  : "Everything in your GitHub account is here already."
                : ar
                  ? arabic`لا مشاريع في حسابك على GitHub.`
                  : "There are no projects in your GitHub account."}
          </p>
        )}
        {cannotRead || found ? (
          <div className="cc-answers">
            <button type="button" className="cc-answer-btn cc-answer-main" onClick={onPasteLink}>
              {ar ? arabic`الصق رابطاً` : "Paste a link"}
            </button>
            {cannotRead ? (
              <button type="button" className="cc-answer-btn" onClick={() => void read()}>
                {ar ? arabic`حاول مرة أخرى` : "Try again"}
              </button>
            ) : null}
          </div>
        ) : null}
      </>
    );
  } else {
    const count = countOf(picked.length, ar, {
      one: arabic`المشروع`,
      two: arabic`مشروعين`,
      few: arabic`مشاريع`,
      many: arabic`مشروعاً`,
      hundred: arabic`مشروع`,
      en: ["project", "projects"],
    });
    content = (
      <>
        {place}
        {copying?.troubles ? (
          <ul className="cc-step-list">
            {copying.troubles.map(({ repo, text }) => (
              <li key={repo.fullName} className="cc-answer-text cc-pick-text">
                <bdi className="cc-answer-title" dir="ltr">
                  {repo.fullName}
                </bdi>
                <span className="cc-answer-note" dir={resolveTextDir(text, locale)}>
                  {text}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          list
        )}
        <Problem text={problem} />
        {picked.length > 0 || copying ? <HowItStarts projects={projects} locale={locale} onWhenAsked={onWhenAsked} /> : null}
        <div className="cc-new-project-start">
          <button type="submit" className="cc-answer-btn cc-answer-main" disabled={busy || !(copying || picked.length > 0)}>
            {copying ? (ar ? arabic`حاول مرة أخرى` : "Try again") : picked.length === 0 ? (ar ? arabic`اختر واحداً على الأقل` : "Choose at least one") : ar ? arabic`أضف ${count}` : `Add ${count}`}
          </button>
        </div>
      </>
    );
  }

  return (
    <>
      <ProjectWindow heading={ar ? arabic`اختر من حسابك في GitHub` : "Choose from your GitHub account"} locale={locale} onClose={close} onSubmit={() => void add()}>
        {content}
      </ProjectWindow>
      {question}
    </>
  );
}
