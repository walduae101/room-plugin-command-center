import { useEffect, useMemo, useState } from "react";
import { latestResults } from "../shared/latest-results";
import { buildEvidenceMediaUrl } from "../shared/project-identity";
import { resolveTextDir, taskName, type BoardLocale, type BoardSnapshot, type TaskStage } from "../shared/ui-model";
import { ProjectAvatar } from "./ProjectAvatar";
import { recall, remember } from "./remember";
import { agoText } from "./ui";
import { arabic } from "../shared/arabic";

const SEEN_KEY = "cc-results-seen";
const SHOWN = 12;

function stageText(stage: TaskStage, ar: boolean): { text: string; tone: string } {
  if (stage === "done") return { text: ar ? arabic`أُنجزت` : "Finished", tone: "done" };
  if (stage === "review") return { text: ar ? arabic`قيد المراجعة` : "In review", tone: "review" };
  if (stage === "doing") return { text: ar ? arabic`قيد العمل` : "In progress", tone: "doing" };
  return { text: ar ? arabic`متوقفة الآن` : "Not running", tone: "backlog" };
}

/** A phone's screen is shown whole; of everything else the top fills the card. */
function isPhoneScreen({ naturalWidth: w, naturalHeight: h }: HTMLImageElement): boolean {
  return h > w * 1.3 && h < w * 2.6;
}

/** What the team really made: the newest pictures out of its finished and running tasks. */
export function LatestResults({
  snapshot,
  projectId,
  finishedOnly = false,
  large = false,
  locale,
  onInspectTask,
}: {
  snapshot: BoardSnapshot;
  /** Null for all projects. */
  projectId: string | null;
  /** Without the work that still goes on, for a page that already has a heading for it. */
  finishedOnly?: boolean;
  /** The newest one across the whole page. */
  large?: boolean;
  locale: BoardLocale;
  onInspectTask: (taskId: string) => void;
}) {
  const ar = locale === "ar";
  const tasks = useMemo(() => new Map(snapshot.tasks.map((task) => [task.id, task])), [snapshot.tasks]);
  const results = useMemo(() => {
    const found = latestResults(snapshot, { projectId, limit: finishedOnly ? Infinity : SHOWN, finishedOnly });
    if (!finishedOnly) return found;
    // The same order and time as in the list of all results: a picture is often much older than the end of its work.
    return found
      .map((result) => {
        const { finishedAt, updatedAt } = tasks.get(result.taskId)!;
        return { ...result, at: finishedAt ?? updatedAt };
      })
      .sort((a, b) => b.at - a.at)
      .slice(0, SHOWN);
  }, [snapshot.projects, tasks, snapshot.evidence, projectId, finishedOnly]);
  // What came after the last visit is marked until the next one.
  const [seenAt] = useState(() => Number(recall(SEEN_KEY)) || 0);
  const [broken, setBroken] = useState<ReadonlySet<string>>(new Set());
  const newest = projectId === null ? (results[0]?.at ?? 0) : 0;
  useEffect(() => {
    if (newest > 0) remember(SEEN_KEY, String(newest));
  }, [newest]);
  if (results.length === 0) return null;
  const names = new Map(snapshot.projects.map((p) => [p.projectId, p.name]));
  const now = Date.now();

  return (
    <section className={large ? "cc-results cc-results-large" : "cc-results"} aria-label={ar ? arabic`آخر ما أنجزه فريقك` : "Latest from your team"}>
      {finishedOnly ? null : <h3 className="cc-results-heading">{ar ? arabic`آخر ما أنجزه فريقك` : "Latest from your team"}</h3>}
      <ul className="cc-results-row">
        {results.map((result) => {
          const stage = stageText(result.stage, ar);
          const name = names.get(result.projectId) ?? "";
          const title = taskName(tasks.get(result.taskId)!);
          const isNew = seenAt > 0 && result.at > seenAt;
          const image = result.images.find((path) => !broken.has(path));
          return (
            <li key={result.taskId} className="cc-results-item">
              <button
                type="button"
                className={isNew ? "cc-result-card cc-result-new" : "cc-result-card"}
                onClick={() => onInspectTask(result.taskId)}
              >
                <span className="cc-result-picture">
                  {image === undefined ? (
                    <ProjectAvatar projectId={result.projectId} name={name} size="lg" />
                  ) : (
                    <img
                      key={image}
                      src={buildEvidenceMediaUrl(image)}
                      alt={result.caption || title}
                      loading="lazy"
                      decoding="async"
                      onLoad={(e) => e.currentTarget.classList.toggle("cc-result-phone", isPhoneScreen(e.currentTarget))}
                      onError={() => setBroken((was) => new Set(was).add(image))}
                    />
                  )}
                  {finishedOnly ? null : <span className={`cc-result-stage cc-result-${stage.tone}`}>{stage.text}</span>}
                  {isNew ? <span className="cc-result-badge">{ar ? arabic`جديد` : "New"}</span> : null}
                </span>
                <span className="cc-result-title" dir={resolveTextDir(title, locale)}>
                  {title}
                </span>
                <span className="cc-result-meta">
                  <bdi>{name}</bdi>
                  <span>{agoText(result.at, now, ar)}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
