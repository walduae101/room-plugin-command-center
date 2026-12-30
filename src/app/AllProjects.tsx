import { useEffect, useRef, useState, type ComponentProps } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { typedTextDir, startedProjects, type BoardLocale, type ProjectProfile } from "../shared/ui-model";
import { boardAction } from "./board-action";
import { useScrollPlace } from "./page-place";
import { ProjectList } from "./ProjectList";
import { hasWord, searchable, searchWords } from "./search-words";
import { countOf, Fold } from "./ui";
import { arabic } from "../shared/arabic";

/** From this many on, looking for a name is quicker than reading them all, and the page has a search of its own. */
export const SEARCH_FROM = 8;

/** Every project he has. Those without a goal follow the others, and behind quiet lines stand the hidden and deleted ones. */
export function AllProjects({
  projects,
  place,
  onNewProject,
  onSearchAll,
  onShowAgain,
  onDeleteRest,
  ...rows
}: Omit<ComponentProps<typeof ProjectList>, "most" | "onlySome"> & {
  onNewProject: () => void;
  /** Opens the quick search, which begins with his words from here. */
  onSearchAll: () => void;
  /** Shows a hidden project again. True once it is back. */
  onShowAgain: (projectId: string, name: string) => Promise<boolean>;
  /** Deletes what the board kept of a project that is gone in Cloudroom. */
  onDeleteRest: (project: ProjectProfile) => void;
}) {
  const { snapshot, queue, locale } = rows;
  const ar = locale === "ar";
  const page = useScrollPlace(place);
  const [query, setQuery] = useState(place.query ?? "");
  // It stays until he leaves the page: when projects go meanwhile, his word would still hide the others.
  const hasSearch = useRef(query !== "");
  hasSearch.current ||= projects.length >= SEARCH_FROM;
  const words = searchWords(query);
  const found = projects.filter((p) => words.every((word) => hasWord(searchable(p.ultimateGoal, p.name), word)));
  const started = new Set(startedProjects(found, [...snapshot.tasks, ...queue.waiting, ...queue.later]));
  const putAway = snapshot.projects.filter((p) => p.hidden);
  const gone = putAway.filter((p) => p.pauseReason === "removed");
  const allHidden = projects.length === 0 && putAway.length > gone.length;
  return (
    <main ref={page} className="cc-home" aria-label={ar ? arabic`كل المشاريع` : "All projects"}>
      <div className="cc-home-column">
        {hasSearch.current ? (
          <input
            type="search"
            className="cc-field"
            value={query}
            dir={typedTextDir(query, locale)}
            aria-label={ar ? arabic`ابحث في المشاريع` : "Search the projects"}
            placeholder={ar ? arabic`ابحث عن مشروع` : "Find a project"}
            onChange={(e) => setQuery((place.query = e.target.value))}
          />
        ) : null}
        {projects.length === 0 ? (
          <section className="cc-home-welcome">
            <h2 className="cc-status-sentence">
              {allHidden ? (ar ? arabic`كل مشاريعك مخفية` : "All your projects are hidden") : ar ? arabic`لا مشاريع بعد` : "No projects yet"}
            </h2>
            <p className="cc-owner-card-note">
              {ar
                ? arabic`قل في جملة ما تريد أن يبنيه فريقك. وما تضيفه في Cloudroom يظهر هنا وحده.`
                : "Say in one sentence what your team should build. What you add in Cloudroom appears here by itself."}
            </p>
            <button type="button" className="cc-answer-btn cc-answer-main" onClick={onNewProject}>
              {ar ? arabic`مشروع جديد` : "New project"}
            </button>
          </section>
        ) : (
          <>
            {found.length > 0 ? (
              <ProjectList {...rows} place={place} projects={[...found.filter((p) => started.has(p)), ...found.filter((p) => !started.has(p))]} most={Infinity} onlySome={words.length > 0} />
            ) : (
              <p className="cc-owner-card-note" role="status">
                {ar ? arabic`لا مشروع بهذا الاسم. جرّب كلمة أخرى.` : "Nothing found. Try another word."}
              </p>
            )}
            <div className="cc-home-links">
              {words.length > 0 ? (
                <button type="button" className="cc-quiet-btn" onClick={onSearchAll}>
                  {ar ? arabic`ابحث في الأعمال والإعدادات أيضاً` : "Search the work and the settings too"}
                </button>
              ) : null}
              <button type="button" className="cc-quiet-btn" onClick={onNewProject}>
                {ar ? arabic`مشروع جديد` : "New project"}
              </button>
            </div>
          </>
        )}
        {gone.length > 0 ? (
          <Fold
            label={countOf(gone.length, ar, {
              one: arabic`مشروع حُذف من Cloudroom`,
              two: arabic`مشروعان حُذفا من Cloudroom`,
              few: arabic`مشاريع حُذفت من Cloudroom`,
              many: arabic`مشروعاً حُذف من Cloudroom`,
              hundred: arabic`مشروع حُذف من Cloudroom`,
              en: ["project deleted in Cloudroom", "projects deleted in Cloudroom"],
            })}
          >
            <p className="cc-owner-card-note">
              {ar ? arabic`توقف العمل فيها. تبقى أعمالها وذاكرتها هنا حتى تحذفها.` : "Work there has stopped. The tasks and the memory stay here until you delete them."}
            </p>
            <ul className="cc-home-list">
              {gone.map((project) => (
                <li key={project.projectId} className="cc-quiet-line">
                  <span className="cc-project-row-text">
                    <bdi className="cc-project-row-name">{project.name}</bdi>
                  </span>
                  <button
                    type="button"
                    className="cc-quiet-btn"
                    aria-label={ar ? arabic`احذف ما بقي من ${project.name}` : `Delete what is left of ${project.name}`}
                    onClick={() => onDeleteRest(project)}
                  >
                    {ar ? arabic`احذف ما بقي` : "Delete the rest"}
                  </button>
                </li>
              ))}
            </ul>
          </Fold>
        ) : null}
        <Fold label={ar ? arabic`المشاريع المخفية` : "Hidden projects"} startOpen={allHidden}>
          <HiddenProjects locale={locale} changed={putAway.length} onShowAgain={onShowAgain} />
        </Fold>
      </div>
    </main>
  );
}

type Hidden = { id: string; name: string; sourcePath: string | null };

/** Cloudroom knows them all, also those that were hidden before the board existed. */
function HiddenProjects({
  locale,
  changed,
  onShowAgain,
}: {
  locale: BoardLocale;
  /** The list is read again when it changes. */
  changed: number;
  onShowAgain: (projectId: string, name: string) => Promise<boolean>;
}) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const [hidden, setHidden] = useState<Hidden[] | "failed" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let current = true;
    void act(() => rpc.call("listHiddenCloudroomProjects", null), {
      failed: { ar: arabic`تعذّر عرض المشاريع المخفية. حاول مرة أخرى.`, en: "The hidden projects could not be shown. Please try again." },
    }).then((res) => {
      if (current) setHidden((was) => res?.projects ?? was ?? "failed");
    });
    return () => {
      current = false;
    };
  }, [changed, round]);

  if (hidden === null) {
    return (
      <p className="cc-owner-card-note" role="status">
        {ar ? arabic`لحظة…` : "One moment…"}
      </p>
    );
  }
  if (hidden === "failed") {
    return (
      <button type="button" className="cc-answer-btn" onClick={() => setRound((n) => n + 1)}>
        {ar ? arabic`حاول مرة أخرى` : "Try again"}
      </button>
    );
  }
  if (hidden.length === 0) return <p className="cc-owner-card-note">{ar ? arabic`لا مشاريع مخفية.` : "No hidden projects."}</p>;
  return (
    <ul className="cc-home-list" aria-label={ar ? arabic`المشاريع المخفية` : "Hidden projects"}>
      {hidden.map((project) => (
        <li key={project.id} className="cc-quiet-line">
          <span className="cc-project-row-text">
            <bdi className="cc-project-row-name">{project.name}</bdi>
          </span>
          <button
            type="button"
            className="cc-quiet-btn"
            aria-label={ar ? arabic`أظهر ${project.name}` : `Show ${project.name} again`}
            disabled={busy !== null}
            onClick={() => {
              setBusy(project.id);
              void onShowAgain(project.id, project.name).then((back) => {
                if (back) setHidden((was) => (Array.isArray(was) ? was.filter((p) => p.id !== project.id) : was));
                setBusy(null);
              });
            }}
          >
            {ar ? arabic`أظهره` : "Show again"}
          </button>
        </li>
      ))}
    </ul>
  );
}
