import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { ProjectProfile } from "../shared/model";
import { sayInBoardLanguage } from "./board-language";
import type { CloudroomProjectRow, ExecutiveCenterDb } from "./db";
import { pauseHiddenProject, publishSnapshot, stopProjectAgents } from "./orchestrator";
import { redactError } from "./redaction";

/** One change in Cloudroom can send several events. */
const SYNC_DELAY_MS = 1_000;
/** Safety net for events that never arrived. */
const SYNC_INTERVAL_MS = 5 * 60_000;
const MAX_READS = 3;
const NOT_ABOUT_THE_LIST = ["threads-changed", "project-order-changed"];

type ProjectSyncOptions = {
  isDisposed: () => boolean;
  onFolderChanged: (projectId: string) => void;
};

/** True only when Cloudroom clearly says that the project does not exist, or no longer. */
export function isMissingInCloudroom(err: unknown): boolean {
  const { status, code } = (err ?? {}) as { status?: unknown; code?: unknown };
  // With "invalid_request" the project is there, but something in it is not, like its folder.
  return status === 404 && code !== "invalid_request";
}

async function readList(
  room: RoomPluginApi,
  args: { includePersonal: true } | { hidden: true },
): Promise<readonly CloudroomProjectRow[] | null> {
  try {
    return await room.sdk.projects.list(args);
  } catch (err) {
    room.log.warn(`Could not read Cloudroom's project list: ${redactError(err)}`);
    return null;
  }
}

async function isGone(room: RoomPluginApi, projectId: string): Promise<boolean> {
  try {
    await room.sdk.projects.get({ projectId });
    return false;
  } catch (err) {
    return isMissingInCloudroom(err);
  }
}

/** The part of the board's projects that Cloudroom decides; goals, modes and tasks are the board's own. */
function listState(projects: ProjectProfile[]): string {
  return JSON.stringify(
    projects.map((p) => [p.projectId, p.name, p.gitRemoteUrl, p.sourcePath, p.hidden, p.pauseReason]),
  );
}

/**
 * Brings the board's projects in line with Cloudroom's own list. A project that is gone there is
 * paused and leaves the board's lists, with its tasks and memory kept until the owner deletes them.
 * Returns how many projects Cloudroom shows, or null when it gave no usable answer; the board stays
 * as it is then.
 */
async function reconcileProjects(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  opts: ProjectSyncOptions,
): Promise<number | null> {
  for (let read = 0; read < MAX_READS; read += 1) {
    const before = db.listProjects();
    const [visible, hidden] = await Promise.all([
      readList(room, { includePersonal: true }),
      readList(room, { hidden: true }),
    ]);
    // Cloudroom always has a personal project, so an empty list is not an answer.
    if (!visible?.length) return null;
    const visibleIds = new Set(visible.map((p) => p.id));
    const hiddenIds = new Set(hidden?.map((p) => p.id).filter((id) => !visibleIds.has(id)));
    const nowHidden = before.filter((p) => !p.hidden && hiddenIds.has(p.projectId));
    const gone: ProjectProfile[] = [];
    for (const project of hidden ? before : []) {
      const { projectId } = project;
      if (visibleIds.has(projectId) || hiddenIds.has(projectId)) continue;
      if (project.pauseReason !== "removed" && (await isGone(room, projectId))) gone.push(project);
    }
    if (opts.isDisposed()) return null;
    // The owner changed a project on the board meanwhile, so this answer may be older than that.
    if (listState(db.listProjects()) !== listState(before)) continue;

    const known = new Map(before.map((p) => [p.projectId, p]));
    const say = sayInBoardLanguage(db);
    const log = (projectId: string, kind: string, summary: string) =>
      db.logActivity({ projectId, taskId: null, actorSeatId: null, kind, summary });

    const count = db.syncProjects(visible);
    for (const project of db.listProjects()) {
      if (!visibleIds.has(project.projectId)) continue;
      const was = known.get(project.projectId);
      if (!was) {
        if (known.size > 0) {
          log(
            project.projectId,
            "project_found",
            say(
              `أُضيف المشروع «${project.name}» من Cloudroom.`,
              `Project "${project.name}" was added from Cloudroom.`,
            ),
          );
        }
        continue;
      }
      if (was.hidden) {
        log(
          project.projectId,
          "project_unhidden",
          say("عاد المشروع إلى الظهور في Cloudroom.", "The project is shown again in Cloudroom.") +
            (project.pausedByOwner
              ? say(
                  " يبقى عمله متوقفاً حتى يُستأنف.",
                  " Its work stays paused until it is resumed.",
                )
              : ""),
        );
      }
      if (was.sourcePath !== project.sourcePath) opts.onFolderChanged(project.projectId);
    }

    for (const { projectId } of nowHidden) {
      db.updateProjectProfile({ projectId, hidden: true });
      log(
        projectId,
        "project_hidden",
        say(
          "أُخفي المشروع في Cloudroom، فتوقف عمله مؤقتاً. بقيت محادثاته ومهامه.",
          "The project was hidden in Cloudroom, so its work is paused. Its chats and tasks are kept.",
        ),
      );
    }
    for (const { projectId } of gone) {
      db.updateProjectProfile({
        projectId,
        hidden: true,
        pausedByOwner: true,
        pauseReason: "removed",
      });
      log(
        projectId,
        "project_removed",
        say(
          "حُذف المشروع في Cloudroom، فتوقف العمل عليه. تبقى مهامه وذاكرته محفوظة هنا حتى تحذفها.",
          "The project was deleted in Cloudroom, so its work has stopped. Its tasks and memory are kept here until you delete them.",
        ),
      );
    }
    const focusedId = db.getFocusedProjectId();
    if ([...nowHidden, ...gone].some((p) => p.projectId === focusedId)) db.setFocusedProjectId(null);

    if (listState(db.listProjects()) !== listState(before)) publishSnapshot(room, db);
    if (nowHidden.length + gone.length > 0) {
      await Promise.all([
        ...nowHidden.map((p) => pauseHiddenProject(room, db, p.projectId)),
        ...gone.map((p) => stopProjectAgents(room, db, p.projectId)),
      ]);
      if (!opts.isDisposed()) publishSnapshot(room, db);
    }
    return count;
  }
  return null;
}

/** Keeps the board's project list the same as Cloudroom's: at start, on every change, and on demand. */
export function createProjectSync(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  opts: ProjectSyncOptions,
) {
  let running: Promise<number | null> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let syncedOnce = false;
  let lastRunAt = 0;

  const run = (): Promise<number | null> => {
    lastRunAt = Date.now();
    running = reconcileProjects(room, db, opts)
      .then((count) => {
        syncedOnce ||= count !== null;
        return count;
      })
      .catch((err) => {
        if (!opts.isDisposed()) {
          room.log.warn(`Project list sync failed: ${redactError(err)}`);
        }
        return null;
      })
      .finally(() => {
        running = null;
      });
    return running;
  };

  /** Always reads the list again: a run that is under way may have read it before the change. */
  const syncNow = async (): Promise<number | null> => {
    while (running) await running;
    return opts.isDisposed() ? null : run();
  };

  const requestSync = () => {
    if (timer || opts.isDisposed()) return;
    timer = setTimeout(() => {
      timer = null;
      void syncNow();
    }, SYNC_DELAY_MS);
  };

  const unsubscribes: Array<() => void> = [];
  if (typeof room.sdk?.subscribe === "function") {
    try {
      unsubscribes.push(
        room.sdk.subscribe({
          event: "project:changed",
          callback: ({ changes }) => {
            if (changes.some((change) => !NOT_ABOUT_THE_LIST.includes(change))) requestSync();
          },
        }),
      );
      unsubscribes.push(
        room.sdk.subscribe({
          event: "realtime:connection",
          callback: ({ reconnected }) => {
            if (reconnected) requestSync();
          },
        }),
      );
    } catch {
      // Without events the schedule still compares the list.
    }
  }

  return {
    syncNow,
    /** Waits for the first comparison after a start; later calls return at once. */
    async ensureSynced(): Promise<void> {
      if (!syncedOnce) await (running ?? run());
    },
    syncIfDue(): void {
      if (running || (syncedOnce && Date.now() - lastRunAt < SYNC_INTERVAL_MS)) return;
      void run();
    },
    dispose(): void {
      if (timer) clearTimeout(timer);
      timer = null;
      for (const unsubscribe of unsubscribes) unsubscribe();
    },
  };
}
