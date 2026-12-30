import { useId, useState } from "react";
import { ownerQueue } from "../shared/owner-queue";
import { resolveTextDir, typedTextDir, startedProjects, taskName, type BoardLocale, type BoardSnapshot, type ProjectProfile } from "../shared/ui-model";
import { ModalPortal } from "./ModalPortal";
import { nameOf } from "./OwnerCards";
import { restsForHim, workState } from "./project-work";
import { fitOf, searchable, searchWords, type Searchable } from "./search-words";
import { PROJECT_WORDS, SETTINGS_PLACES, type SettingsPlace } from "./settings-places";
import { plainGoal } from "./what-changed";
import { arabic } from "../shared/arabic";

type SearchProps = {
  open: boolean;
  /** What he has already typed in the search of the page. */
  startWith?: string;
  /** Whether somebody works in this chat right now. */
  isAtWork: (threadId: string | null | undefined) => boolean;
  onClose: () => void;
  snapshot: BoardSnapshot;
  visibleProjects: readonly ProjectProfile[];
  locale: BoardLocale;
  onShowCard: (key: string) => void;
  onOpenProject: (projectId: string) => void;
  onOpenProjectSettings: (projectId: string) => void;
  /** Opens the window that asks before it deletes a project, and offers to hide it instead. */
  onDeleteProject: (project: ProjectProfile) => void;
  onOpenTask: (taskId: string) => void;
  onOpenAllProjects: () => void;
  onOpenResults: () => void;
  /** Null for the manager of all projects. */
  onOpenChat: (projectId: string | null) => void;
  onOpenSettings: (place?: SettingsPlace) => void;
  onOpenNight: () => void;
  /** Leads to the question before this project stops, or all of them for null. Where the work rests, it leads to «استئناف». */
  onStop: (projectId: string | null) => void;
  onNewProject: () => void;
  onOpenGithubImport: () => void;
  onToggleLocale: () => void;
};

const GROUPS = {
  waiting: { ar: arabic`ينتظرك`, en: "Needs you" },
  projects: { ar: arabic`المشاريع`, en: "Projects" },
  // Before the work: there are few of these, and his word stands in many tasks.
  more: { ar: arabic`أشياء تفعلها`, en: "Things you can do" },
  work: { ar: arabic`الأعمال والنتائج`, en: "Work and results" },
} as const;

type Entry = Searchable & {
  id: string;
  group: keyof typeof GROUPS;
  title: string;
  /** The project it belongs to, or what it is. */
  note?: string;
  state?: string;
  /** Without a word of his this one stays away. */
  onlyFound?: boolean;
  run: () => void;
};

const STOP_WORDS = arabic`stop pause halt resume continue work agents أوقف وقف إيقاف توقف توقيف استأنف استئناف كمل أكمل واصل شغل عمل وكلاء`;

/** No more rows of one group than he reads. */
const MOST = 12;

function entries(p: SearchProps): Entry[] {
  const { snapshot, visibleProjects, locale } = p;
  const ar = locale === "ar";
  const queue = ownerQueue(snapshot);
  const { waiting } = queue;
  const rests = restsForHim(snapshot, queue);
  /** Found under what waits for him. */
  const told = new Set(waiting.flatMap((item) => item.taskId ?? []));
  const projects = new Map(snapshot.projects.filter((project) => !project.hidden).map((project) => [project.projectId, project]));
  const tasks = new Map(snapshot.tasks.map((task) => [task.id, task]));
  const all: Entry[] = [];

  for (const item of waiting) {
    const title = nameOf(item, snapshot, ar);
    const project = projects.get(item.projectId ?? "")?.name ?? "";
    const task = tasks.get(item.taskId ?? "");
    all.push({
      id: item.key,
      group: "waiting",
      title,
      note: project,
      ...searchable(`${title} ${task ? `${taskName(task)} ${task.title}` : ""} ${item.kind === "escalation" ? item.esc.plainSummary : ""}`, project),
      run: () => p.onShowCard(item.key),
    });
  }

  for (const project of visibleProjects) {
    all.push({
      id: project.projectId,
      group: "projects",
      title: project.name,
      note: plainGoal(project.ultimateGoal, ar),
      ...searchable(project.ultimateGoal, project.name),
      run: () => p.onOpenProject(project.projectId),
    });
  }

  const work = snapshot.tasks
    .filter((task) => !told.has(task.id) && projects.has(task.projectId))
    .sort((a, b) => Number(a.stage === "done") - Number(b.stage === "done") || (b.finishedAt ?? b.updatedAt) - (a.finishedAt ?? a.updatedAt));
  for (const task of work) {
    const project = projects.get(task.projectId)!;
    all.push({
      id: task.id,
      group: "work",
      title: taskName(task),
      note: project.name,
      state: workState(task, snapshot, project, rests, ar, p.isAtWork(project.gmThreadId)).text,
      onlyFound: true,
      ...searchable(`${taskName(task)} ${task.title} ${task.targetOutcome}`, project.name),
      run: () => p.onOpenTask(task.id),
    });
  }

  const can = (id: string, title: string, words: string, run: () => void, extra: Partial<Entry> = {}) =>
    all.push({ id, group: "more", title, ...searchable(`${title} ${words}`), run, ...extra });
  can("night", ar ? arabic`الليل` : "Night", arabic`night overnight sleep morning start end work ليل ليلة نوم صباح ابدأ أنه شغل يشتغل يعمل`, p.onOpenNight);
  can("new", ar ? arabic`مشروع جديد` : "New project", arabic`new project add idea start مشروع جديد إضافة فكرة ابدأ أنشئ`, p.onNewProject);
  can("projects", ar ? arabic`كل المشاريع` : "All projects", arabic`all projects hidden كل المشاريع المخفية`, p.onOpenAllProjects);
  if (snapshot.tasks.some((task) => task.stage === "done" && projects.has(task.projectId))) {
    can("results", ar ? arabic`كل النتائج` : "All results", arabic`result finished done completed نتيجة منجز أنجز أنجزتم انتهى اكتمل`, p.onOpenResults, { onlyFound: true });
  }
  const started = startedProjects(visibleProjects, [...snapshot.tasks, ...waiting, ...queue.later]);
  if (started.length > 0) {
    can("stop", ar ? arabic`أوقف كل المشاريع أو استأنفها` : "Stop or resume all projects", arabic`${STOP_WORDS} everything all كل شيء`, () => p.onStop(null), { onlyFound: true });
  }
  can("chat", ar ? arabic`تحدّث مع المدير التنفيذي` : "Talk to the Executive GM", arabic`chat talk manager محادثة كلام مدير اسأل`, () => p.onOpenChat(null));
  can("github", ar ? arabic`اختر من حسابك في GitHub` : "Choose from your GitHub account", arabic`github import repo استيراد مستودع`, p.onOpenGithubImport, { onlyFound: true });
  can("settings", ar ? arabic`كل الإعدادات` : "All settings", arabic`الإعدادات خيارات ضبط settings options preferences`, () => p.onOpenSettings());
  for (const { id, ar: name, en, words } of SETTINGS_PLACES) {
    can(`settings ${id}`, ar ? name : en, `${words} ${name} ${en}`, () => p.onOpenSettings(id), { note: ar ? arabic`الإعدادات` : "Settings", onlyFound: true });
  }
  can("language", ar ? "English" : arabic`العربية`, arabic`language لغة إنجليزي عربي english arabic`, p.onToggleLocale, { note: ar ? arabic`لغة الصفحة` : "Language of this page" });
  for (const project of visibleProjects) {
    const { projectId, name } = project;
    const chat = ar ? arabic`تحدّث مع مدير ${name}` : `Talk to the manager of ${name}`;
    const settings = ar ? arabic`إعدادات ${name}` : `Settings of ${name}`;
    can(`chat ${projectId}`, chat, "", () => p.onOpenChat(projectId), {
      ...searchable(arabic`chat talk manager محادثة كلام مدير اسأل`, name),
      onlyFound: true,
    });
    can(`settings ${projectId}`, settings, "", () => p.onOpenProjectSettings(projectId), {
      ...searchable(arabic`settings checks rules models إعدادات فحص قواعد نماذج أسئلة ${PROJECT_WORDS}`, name),
      onlyFound: true,
    });
    if (started.includes(project) && project.status !== "completed") {
      can(`stop ${projectId}`, ar ? arabic`أوقف ${name} أو استأنفه` : `Stop or resume ${name}`, "", () => p.onStop(projectId), {
        ...searchable(STOP_WORDS, name),
        onlyFound: true,
      });
    }
    can(`delete ${projectId}`, ar ? arabic`احذف ${name} أو أخفه` : `Delete or hide ${name}`, "", () => p.onDeleteProject(project), {
      ...searchable(arabic`delete remove erase hide project حذف احذف امسح مسح إزالة أزل إخفاء أخف اخفي مشروع`, name),
      onlyFound: true,
    });
  }
  return all;
}

type Rated = { entry: Entry; /** So many of his words fit. */ hits: number; /** How well they fit together. */ fit: number };
const byFit = (a: Rated, b: Rated) => b.hits - a.hits || b.fit - a.fit;
/** Whether he wrote the name of something he can do: «النتائج» for «كل النتائج». In a long question it is one word of many. */
const isCalled = ({ entry }: Rated, words: readonly string[]) =>
  entry.group === "more" && searchWords(entry.title).every((word) => word === arabic`كل` || word === "all" || words.includes(word));

/**
 * What fits the most of his words comes first, with its group. A word that fits nothing hides nothing, and a piece of
 * work that has all of his words does not hide what he can do. Among equals comes first what he can do under the
 * name that he wrote; the others stay in the order that they have without words.
 */
function search(p: SearchProps, query: string): Entry[] {
  const words = searchWords(query);
  const rated = entries(p).map((entry): Rated => {
    const fits = words.map((word) => fitOf(entry, word)).filter((fit) => fit > 0);
    return { entry, hits: fits.length, fit: fits.reduce((sum, fit) => sum + fit, 0) };
  });
  const most = (some: Rated[]) => Math.max(1, ...some.map(({ hits }) => hits));
  const best = most(rated);
  const groups = (Object.keys(GROUPS) as (keyof typeof GROUPS)[]).flatMap((group) => {
    const own = rated.filter(({ entry }) => entry.group === group);
    const enough = group === "more" ? most(own) : best;
    const found = own.filter(({ entry, hits }) => (words.length === 0 ? !entry.onlyFound : hits === enough)).sort(byFit);
    return found.length > 0 ? [found.slice(0, MOST)] : [];
  });
  return groups.sort(([a], [b]) => byFit(a!, b!) || Number(isCalled(b!, words)) - Number(isCalled(a!, words))).flatMap((own) => own.map(({ entry }) => entry));
}

/** One field that finds everything: what waits for him, projects, work, results and settings. */
export function CommandPalette(props: SearchProps) {
  return (
    <ModalPortal open={props.open} onClose={props.onClose}>
      <SearchWindow {...props} />
    </ModalPortal>
  );
}

/**
 * Lives as long as the search is open. The list is made when it opens and at every change of the
 * search text, and stays as it is in between: news on the board must not put another entry under Enter.
 */
function SearchWindow(props: SearchProps) {
  const { startWith = "", onClose, locale } = props;
  const ar = locale === "ar";
  const id = useId();
  const [query, setQuery] = useState(startWith);
  const [found, setFound] = useState(() => search(props, startWith));
  const [activeIdx, setActiveIdx] = useState(0);
  const optionId = (idx: number) => `${id}option-${idx}`;

  const choose = (entry: Entry) => {
    onClose();
    entry.run();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || found.length === 0) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = (activeIdx + (e.key === "ArrowDown" ? 1 : -1) + found.length) % found.length;
      setActiveIdx(next);
      document.getElementById(optionId(next))?.scrollIntoView?.({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(found[activeIdx]!);
    }
  };

  const name = ar ? arabic`بحث سريع` : "Quick search";
  return (
    <div className="cc-modal-backdrop" dir={ar ? "rtl" : "ltr"}>
      <div className="cc-sheet" role="dialog" aria-modal="true" aria-labelledby={`${id}name`}>
        <div className="cc-sheet-head">
          <h2 id={`${id}name`}>{name}</h2>
          <button type="button" className="cc-round-btn" onClick={onClose} aria-label={ar ? arabic`إغلاق` : "Close"}>
            <span aria-hidden="true">×</span>
          </button>
        </div>
        <input
          data-cc-autofocus=""
          type="search"
          className="cc-field"
          role="combobox"
          aria-label={ar ? arabic`ابحث في كل شيء` : "Search everything"}
          aria-autocomplete="list"
          aria-expanded={found.length > 0}
          aria-controls={`${id}list`}
          aria-activedescendant={found.length > 0 ? optionId(activeIdx) : undefined}
          autoComplete="off"
          dir={typedTextDir(query, locale)}
          placeholder={ar ? arabic`ابحث عن أي شيء` : "Find anything"}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setFound(search(props, e.target.value));
            setActiveIdx(0);
          }}
          onKeyDown={handleKeyDown}
        />
        <div className="cc-sheet-rows">
          <div role="listbox" id={`${id}list`} aria-label={name} className="cc-found">
            {[...new Set(found.map((entry) => entry.group))].map((group) => (
              <div key={group} role="group" aria-label={GROUPS[group][locale]}>
                <div className="cc-list-heading" aria-hidden="true">
                  {GROUPS[group][locale]}
                </div>
                {found.map((entry, idx) =>
                  entry.group !== group ? null : (
                    <button
                      key={entry.id}
                      type="button"
                      role="option"
                      id={optionId(idx)}
                      // The arrow keys choose while the search field keeps the focus, so Tab does not
                      // have to walk through the whole list.
                      tabIndex={-1}
                      aria-selected={idx === activeIdx}
                      className="cc-found-row"
                      // Not "enter": the list also scrolls below a mouse that nobody moves.
                      onMouseMove={() => setActiveIdx(idx)}
                      onClick={() => choose(entry)}
                    >
                      <span className="cc-found-title" dir={resolveTextDir(entry.title, locale)}>
                        {entry.title}
                      </span>
                      {entry.note || entry.state ? (
                        <span className="cc-result-meta">
                          {entry.note ? <bdi className="cc-found-note">{entry.note}</bdi> : null}
                          {entry.state ? <span>{entry.state}</span> : null}
                        </span>
                      ) : null}
                    </button>
                  ),
                )}
              </div>
            ))}
          </div>
          {/* Always there: a screen reader tells only what changes in it. */}
          <p className="cc-owner-card-note" role="status">
            {found.length > 0 ? null : ar ? arabic`لا شيء بهذا الاسم. جرّب كلمة أخرى.` : "Nothing found. Try another word."}
          </p>
        </div>
      </div>
    </div>
  );
}
