import fs from "node:fs";
import type { MessageDispatchHookContext, RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { ExecutiveCenterDb } from "./db";
import { checkedOutBranch, readHead } from "./git";
import { readLeftOverWork } from "./left-over-work";
import { hasArrived, isInside, runGit } from "./merge-train";
import { redactSensitiveText } from "./redaction";
import { enqueueSerializedThreadSendDetailed } from "./team-orchestrator";
import { countOwnCommits, isPlainName } from "./workspaces";

/** Cloudroom delivers no message anywhere while it waits for an answer, so a slow move goes on without it. */
const WAIT_MS = 2_000;
const DAY_MS = 24 * 60 * 60_000;
/** The project's own hooks are for the owner's work, not for a copy that is only read. */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];
/** Git overwrites a file that it ignores without a word, unless it is told not to. */
const KEEP_IGNORED = "--no-overwrite-ignore";

type Copy = { threadId: string; projectId: string; cwd: string; folder: string; branch: string | null };
type OwnWork = { mark: string; text: string };

/**
 * A manager and a permanent agent read the project in a folder of their own: a worktree that Cloudroom made
 * when their chat began and never moves again. Before a message wakes one of them, its folder is moved to
 * where the project stands now. Work of its own in there is never touched, only talked about.
 */
export function createReadingCopies(room: RoomPluginApi, db: ExecutiveCenterDb, isDisposed: () => boolean) {
  /** Where the project and a copy stood when the copy was looked at last. */
  const seen = new Map<string, string>();
  const running = new Map<string, Promise<void>>();

  /** Null when only Git can tell. */
  function readStamp({ cwd, folder }: Copy): string | null {
    const heads = [readHead(cwd), readHead(folder)];
    return heads.includes(null) ? null : heads.join(" ");
  }

  /** Moves a copy to where the project stands. Returns the work of its own that is in there. */
  async function moveForward({ cwd, projectId, folder, branch }: Copy): Promise<OwnWork | null> {
    const next = (await runGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"])).stdout;
    const own = (await runGit(folder, ["rev-parse", "--verify", "--quiet", "HEAD"])).stdout;
    const status = await runGit(folder, ["status", "--porcelain", "--untracked-files=normal"]);
    if (!next || !own || !status.ok) return null;
    const changes = status.stdout.split(/\r?\n/).filter(Boolean);
    const isEdited = changes.some((line) => !line.startsWith("??"));
    const isBehind = await isInside(folder, own, next);
    let commits = 0;
    let isInTheWay = false;
    const move = async (args: string[]) => {
      // Git refuses by itself when it would overwrite a file that is not committed.
      const { ok, stderr } = await runGit(folder, [...NO_HOOKS, ...args], 60_000);
      isInTheWay = !ok && /would be overwritten/.test(stderr);
    };
    if (isBehind) {
      if (own !== next && !isEdited) await move(["merge", "-q", "--ff-only", KEEP_IGNORED, next]);
    } else {
      commits = (await countOwnCommits(folder, own, branch ?? "")) ?? 1;
      const isNeeded =
        commits > 0 &&
        readLeftOverWork(db, projectId).notNeeded[branch ?? ""]?.tip !== own &&
        !(await hasArrived(folder, own, next));
      if (!isNeeded && !isEdited) {
        // The commits stay on the branch that they are on.
        const fresh = `${(branch ?? "room/copy").replace(/-[0-9a-f]{8}$/, "")}-${next.slice(0, 4)}${own.slice(0, 4)}`;
        await move(["switch", "-q", KEEP_IGNORED, "-c", fresh, next]);
      }
      if (!isNeeded) commits = 0;
    }
    // Among the changes stands every file that is not committed, except those that Git ignores.
    const isIgnored = isInTheWay && changes.length === 0;
    if (commits === 0 && changes.length === 0 && !isIgnored) return null;
    return {
      mark: `${commits > 0 ? own : ""} ${changes.length}${isIgnored ? " ignored" : ""}`,
      text: [
        commits > 0 ? `${commits} ${commits === 1 ? "commit" : "commits"}` : "",
        changes.length > 0 ? `uncommitted changes in ${changes.length} ${changes.length === 1 ? "file" : "files"}` : "",
        isIgnored ? "a file that Git ignores, where the project now has one of the same name" : "",
      ]
        .filter(Boolean)
        .join(" and "),
    };
  }

  /** Once for the same work, and not more than once a day. */
  function tellAboutOwnWork({ threadId, folder, branch }: Copy, work: OwnWork | null): void {
    const key = `reading_copy_told:${threadId}`;
    const [at = "0", mark] = (db.getMeta(key) ?? "").split("|");
    if (!work) {
      if (mark !== undefined) db.setMeta(key, null);
      return;
    }
    if (mark === work.mark || Date.now() - Number(at) < DAY_MS) return;
    db.setMeta(key, `${Date.now()}|${work.mark}`);
    const isManager = db.findStandingChat(threadId) === "manager";
    // Not awaited: it can only go out after the message that Cloudroom is waiting for here.
    enqueueSerializedThreadSendDetailed(
      room,
      threadId,
      [
        `[YOUR FOLDER] ${folder} is your copy of the project for reading, but it holds work that the project does not have: ${work.text}, on ${branch && isPlainName(branch) ? `branch \`${branch}\`` : "no branch"}.`,
        `What the project needs: commit it there and ${isManager ? "create one task that brings it in" : "ask the Project GM with hq_message_agent for a task that brings it in"}, with the name of the branch.`,
        `What nobody needs: undo it${isManager ? ", or take the branch off your list with hq_left_over_work" : ""}.`,
        "Until then the folder stays as it is and may show an older state of the project.",
      ].join(" "),
    ).catch(() => undefined);
  }

  /**
   * Until it stands where the project stands: that can move on meanwhile, and a message that comes then waits for
   * the same work. False when the project never stood still.
   */
  async function bringUp(copy: Copy, tries = 3): Promise<boolean> {
    const from = readHead(copy.cwd);
    const own = await moveForward(copy);
    if (isDisposed()) return false;
    if (readHead(copy.cwd) !== from) {
      return tries > 1 && bringUp({ ...copy, branch: checkedOutBranch(copy.folder) }, tries - 1);
    }
    tellAboutOwnWork(copy, own);
    return true;
  }

  /** The copy that a message is about to wake. */
  function findCopy({ thread, environment, attempt }: MessageDispatchHookContext): Copy | null {
    if (attempt !== "start-turn" || !environment?.managed || !environment.isWorktree || !environment.path) return null;
    if (!db.findStandingChat(thread.id)) return null;
    const { path: folder } = environment;
    const cwd = db.getProject(thread.projectId)?.sourcePath;
    // Without a branch in the project folder nobody knows where the project goes on.
    if (!cwd || !checkedOutBranch(cwd) || !fs.existsSync(folder)) return null;
    const branch = checkedOutBranch(folder);
    return { threadId: thread.id, projectId: thread.projectId, cwd, folder, branch };
  }

  /** Null when there is nothing to wait for. Otherwise it ends soon, and never fails. */
  function refreshBefore(context: MessageDispatchHookContext): Promise<void> | null {
    const { id } = context.thread;
    let work = running.get(id);
    if (!work) {
      const copy = findCopy(context);
      const stamp = copy && readStamp(copy);
      if (!copy || (stamp && seen.get(id) === stamp)) return null;
      work = bringUp(copy)
        .catch((err: unknown) => {
          room.log.warn(`The folder of a manager is not up to date: ${redactSensitiveText(String(err)).slice(0, 240)}`);
          return true;
        })
        .then((isDone) => {
          running.delete(id);
          seen.set(id, (isDone && readStamp(copy)) || "");
        });
      running.set(id, work);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, WAIT_MS)));
    return Promise.race([work, limit]).finally(() => clearTimeout(timer));
  }

  return { refreshBefore };
}
