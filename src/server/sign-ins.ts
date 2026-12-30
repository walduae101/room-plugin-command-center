import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { lacksSignIn, signInTitle, whatWaitsForSignIn } from "../shared/sign-in";
import { getEnabledAutoModelPlan, type CapabilityInventory, type SignInNeeded } from "../shared/ui-model";
import { sayInBoardLanguage } from "./board-language";
import { discoverHostCapabilities, getCachedCapabilities } from "./capability-registry";
import type { ExecutiveCenterDb } from "./db";
import { questionAbout } from "./escalations";
import { queueOf } from "./live-board";
import { scheduleDebouncedPublish } from "./orchestrator";
import { sendPhonePushAlert } from "./phone-push";
import { askAboutSignIn, readSignedOut } from "./provider-telemetry";
import { redactError } from "./redaction";
import { sendScreenNotice } from "./screen-notice";
import { isExplicitlyStoppedTask } from "./task-start";
import { findNoModelReason } from "./unified-model-controller";

type Service = CapabilityInventory["connectors"][number];
/** What an agent asks of the owner, or is stuck on. */
type Request = { kind: "takeover" | "obstacle"; id: string; taskId: string; since: number; text: string; asksForSignIn: boolean };

/** The sign-ins he has heard of, until he has done them. A card that comes back does not ring again. */
const TOLD_KEY = "owner_sign_ins_told";
const ABOUT_A_SERVICE = /\bconnectors?\b|\bmcp\b|موصل/i;

const providerKey = (providerId: string) => `provider:${providerId}`;
const serviceKey = (service: Service) => `service:${service.id}`;
/** Empty also when Cloudroom could not say which there are. */
const servicesNow = (): Service[] => getCachedCapabilities()?.connectors ?? [];

/** The open requests of work that is under way, and not in his own hands. */
function openRequests(db: ExecutiveCenterDb): Request[] {
  const isUnderWay = ({ taskId, projectId }: { taskId: string; projectId: string }) => {
    const project = db.getProject(projectId);
    const task = db.getTask(taskId);
    const isStarted = project?.status === "active" && !project.pausedByOwner && !project.hidden;
    const isHis = db.findOpenTakeoverByTask(taskId)?.status === "human_active";
    return isStarted && !isHis && task !== null && task.stage !== "done" && !isExplicitlyStoppedTask(task);
  };
  const takeovers = db.listTakeoverSessions(null, true).filter((s) => s.status === "waiting_human" && isUnderWay(s));
  const obstacles = db.listEscalations({ openOnly: true }).filter(isUnderWay);
  return [
    // A page in the agent's own browser is signed in there, not in Cloudroom.
    ...takeovers.flatMap((s): Request[] =>
      s.browserTabId
        ? []
        : [
            {
              kind: "takeover",
              id: s.id,
              taskId: s.taskId,
              since: s.createdAt,
              text: [s.summary, s.instructionsAr, s.instructionsEn].join("\n"),
              asksForSignIn: s.kind === "browser_auth" && !s.targetUrl,
            },
          ],
    ),
    ...obstacles.map(
      (e): Request => ({
        kind: "obstacle",
        id: e.id,
        taskId: e.taskId,
        since: e.createdAt,
        text: [e.obstacleSummary, e.rawDetails].join("\n"),
        asksForSignIn: false,
      }),
    ),
  ];
}

/** Those that wait for this service: they name it, and say that they mean a service of Cloudroom. */
function requestsAbout({ ref, name }: Pick<SignInNeeded, "ref" | "name">, requests: readonly Request[]): Request[] {
  const names = [ref, name].map((text) => text.replace(/[^\p{L}\p{N}]/gu, "\\$&")).join("|");
  const named = new RegExp(`(?<![A-Za-z0-9])(?:${names})(?![A-Za-z0-9])`, "i");
  return requests.filter(({ text, asksForSignIn }) => named.test(text) && (asksForSignIn || ABOUT_A_SERVICE.test(text)));
}

/**
 * Notes where only the owner can sign in, and tells him once of each: the providers on his own list, and the
 * services that work of his started projects waits for. While nobody knows better, a sign-in stays as it was.
 */
export function noteSignIns(room: RoomPluginApi, db: ExecutiveCenterDb, now = Date.now()): void {
  const before = new Map(db.listSignIns().map((signIn) => [signIn.id, signIn]));
  const health = new Map(db.listProviderHealth().map((h) => [h.providerId, h]));
  const signedOut = readSignedOut(room);
  const signIns: SignInNeeded[] = [];

  const planned = new Set(getEnabledAutoModelPlan(db.getSmartHarnessPolicy()).map((entry) => entry.providerId));
  for (const ref of planned) {
    const id = providerKey(ref);
    const known = before.get(id);
    if (health.get(ref)?.enabledInCloudroom === false || !(signedOut.get(ref) ?? known)) continue;
    const name = health.get(ref)?.displayName || ref;
    signIns.push({ id, kind: "provider", ref, name, since: known?.since ?? now, stopsAll: findNoModelReason(db, now) !== null, taskIds: [] });
  }

  const services = servicesNow();
  const labels = new Map(getCachedCapabilities()?.connectorCatalog.map((entry) => [entry.slug, entry.label]));
  const requests = openRequests(db);
  for (const service of services) {
    if (!lacksSignIn(service)) continue;
    const id = serviceKey(service);
    const names = { ref: service.name, name: labels.get(service.name) || service.name };
    const waiting = requestsAbout(names, requests);
    if (waiting.length === 0) continue;
    const since = before.get(id)?.since ?? Math.min(...waiting.map((request) => request.since));
    const taskIds = [...new Set(waiting.map((request) => request.taskId))].slice(0, 100);
    signIns.push({ id, kind: "service", ...names, since, stopsAll: false, taskIds });
  }
  if (services.length === 0) signIns.push(...[...before.values()].filter((signIn) => signIn.kind === "service"));
  if (db.setSignIns(signIns)) scheduleDebouncedPublish(room, db);

  const done = new Set([
    ...[...signedOut].flatMap(([providerId, isOut]) => (isOut ? [] : [providerKey(providerId)])),
    ...services.filter((service) => service.status === "connected").map(serviceKey),
  ]);
  tellOwner(room, db, done, now);
}

function tellOwner(room: RoomPluginApi, db: ExecutiveCenterDb, done: ReadonlySet<string>, now: number): void {
  const heard = (JSON.parse(db.getMeta(TOLD_KEY) ?? "[]") as string[]).filter((id) => !done.has(id));
  const news = queueOf(db, now).waiting.flatMap((item) => (item.kind === "sign_in" && !heard.includes(item.id) ? [item] : []));
  const told = JSON.stringify([...heard, ...news.map((item) => item.id)]);
  // First, so that an alert that fails is not sent again and again.
  if (told !== (db.getMeta(TOLD_KEY) ?? "[]")) db.setMeta(TOLD_KEY, told);
  const ar = db.getLocale() === "ar";
  for (const { key, projectId, taskId, signIn } of news) {
    const project = projectId ? db.getProject(projectId) : null;
    const title = signInTitle(signIn, ar);
    const text = whatWaitsForSignIn(signIn, db.getSnapshot().tasks, ar);
    sendScreenNotice(room, {
      key,
      kind: "takeover",
      projectId,
      projectName: project?.name ?? "",
      taskId,
      title,
      reason: text,
      createdAt: now,
    });
    const about = { kind: "card", id: key } as const;
    void sendPhonePushAlert(room, db, { category: "takeover", about, threadId: project?.gmThreadId ?? null, title, text, now }).catch(
      () => undefined,
    );
  }
}

/** `handBack` and `answerObstacle` do what his own buttons on the card of such a request do. */
export function createSignIns(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  deps: {
    handBack: (takeoverId: string, note: string) => Promise<unknown>;
    answerObstacle: (escalationId: string, words: string) => Promise<unknown>;
  },
) {
  const letGoOn = async (requests: readonly Request[], words: string): Promise<void> => {
    for (const { kind, id, taskId } of requests) {
      try {
        await (kind === "takeover" ? deps.handBack(id, words) : deps.answerObstacle(id, words));
      } catch (err) {
        // Its own card comes back, and he can answer it himself.
        room.log.warn(`${taskId} did not go on after a sign-in: ${redactError(err)}`);
      }
    }
  };

  /** The regular look. It asks nobody: the watchdog has just heard from the providers and services. */
  const look = async (): Promise<void> => {
    const say = sayInBoardLanguage(db);
    const connected = new Set(servicesNow().flatMap((service) => (service.status === "connected" ? [serviceKey(service)] : [])));
    for (const signIn of db.listSignIns()) {
      if (!connected.has(signIn.id)) continue;
      // Where its manager asked him a question about it, his answer to that settles it.
      const settled = requestsAbout(signIn, openRequests(db)).filter((r) => r.kind === "takeover" || !questionAbout(db, r.taskId));
      await letGoOn(settled, say(`تم تسجيل الدخول إلى ${signIn.name}. أكمل العمل.`, `${signIn.name} is signed in now. Go on with the work.`));
    }
    noteSignIns(room, db);
  };

  let asking: Promise<void> | null = null;
  const askAndLook = async (): Promise<void> => {
    const open = db.listSignIns();
    for (const { ref } of open.filter(({ kind }) => kind === "provider")) {
      await askAboutSignIn(room, db, ref).catch((err) => room.log.warn(`Could not ask whether ${ref} is signed in: ${redactError(err)}`));
    }
    if (open.some(({ kind }) => kind === "service")) await discoverHostCapabilities(room, { force: true });
    await look();
  };

  return {
    look,
    /** He may just have signed in: asks about the open ones now. */
    check: (): Promise<void> => (asking ??= askAndLook().finally(() => (asking = null))),
    /** He does not sign in to this service: whoever waits for it goes on without. */
    goOnWithout: async (id: string): Promise<void> => {
      const signIn = db.listSignIns().find((other) => other.id === id && other.kind === "service");
      if (!signIn) return;
      const say = sayInBoardLanguage(db);
      await letGoOn(requestsAbout(signIn, openRequests(db)), say(`أكمل العمل من دون ${signIn.name}.`, `Go on with the work without ${signIn.name}.`));
      noteSignIns(room, db);
    },
  };
}
