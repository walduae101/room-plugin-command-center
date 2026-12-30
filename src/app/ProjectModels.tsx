import { useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { ModelsChange } from "../server/rpc-contract";
import type { Press } from "../shared/press-order";
import {
  ownName,
  ownWork,
  resolveTextDir,
  type AgentSeat,
  type BoardLocale,
  type BoardSnapshot,
  type ProjectGmMode,
  type ProjectModels as OwnProjectModels,
  type ProjectProfile,
  type ProjectSeatMode,
  type ProjectSeatOverride,
} from "../shared/ui-model";
import { AgentFold, modelsOf, NEW_AGENT, NewAgent, OwnModels, WhoItIs, type SeatChange } from "./AgentModels";
import { countModels, managerEntries, seatEntries, useModelLists, useModelName } from "./model-settings";
import { Setting, useSavedSetting } from "./saved-setting";
import { getUiState } from "./store";
import { countOf, Fold, isolated } from "./ui";
import { arabic } from "../shared/arabic";

const MANAGER = "the manager";
const ITS_OWN = "the project itself";
const NEW = "a new agent";
const LEFT = "those who left";

/** What his choice for the manager of a project consists of. */
const managerOf = (p: ProjectProfile) => ({
  gmMode: p.gmMode,
  gmProviderId: p.gmProviderId,
  gmModel: p.gmModel,
  gmReasoningLevel: p.gmReasoningLevel,
  gmPermissionMode: p.gmPermissionMode,
  gmModelPool: p.gmModelPool ?? [],
  gmPoolStrategy: p.gmPoolStrategy ?? "priority_fallback",
});
type Manager = ReturnType<typeof managerOf>;
/** The models that he sees there, also while they rest. */
const managerPool = (p: ProjectProfile) => (p.gmMode === "custom" ? managerEntries(p) : (p.gmModelPool ?? []));

const agentsText = (n: number, ar: boolean): string =>
  ar
    ? countOf(n, ar, { one: arabic`واحد له اختيار آخر`, two: arabic`اثنان لهما اختيار آخر`, few: arabic`منهم لهم اختيار آخر`, many: arabic`منهم لهم اختيار آخر`, en: ["", ""] })
    : `${n} of them ${n === 1 ? "works" : "work"} differently`;

/** What one project works with: like all of them, or with models of its own, and behind one line each agent by itself. */
export function ProjectModels({ snapshot, project, locale }: { snapshot: BoardSnapshot; project: ProjectProfile; locale: BoardLocale }) {
  const ar = locale === "ar";
  const { projectId } = project;
  const rpc = useRpc<typeof rpcContract>();
  const { save } = useSavedSetting(locale);
  useModelLists(false);
  const nameOf = useModelName();
  const [open, setOpen] = useState<string | null>(null);
  const fold = (id: string) => ({ open: open === id, onToggle: () => setOpen((was) => (was === id ? null : id)) });

  /** The board as the change before this one has left it. */
  const boardNow = () => {
    const { projects, seats, projectSeatOverrides } = getUiState().snapshot;
    return {
      project: projects.find((p) => p.projectId === projectId) ?? project,
      seats,
      overrides: projectSeatOverrides.filter((o) => o.projectId === projectId && seats.some((s) => s.id === o.seatId)),
    };
  };

  const { on = false, pool = [] } = project.ownModels ?? {};
  const putModels = (ownModels: OwnProjectModels | null, press: Press) => rpc.call("updateProjectProfile", { projectId, ownModels, press });
  const setModels = (next: (now: OwnProjectModels) => OwnProjectModels) => {
    let before: OwnProjectModels | null = null;
    return save(
      `${projectId} models`,
      (press) => {
        before = boardNow().project.ownModels ?? null;
        return putModels(next(before ?? { on: false, pool: [] }), press);
      },
      (_, press) => putModels(before, press),
      { touches: modelsOf(projectId, ITS_OWN) },
    );
  };

  const seats = snapshot.seats.filter((s) => !s.isGm && !s.archived);
  const here = seats.filter((s) => s.scope === "project" && s.projectId === projectId);
  const left = here.filter((s) => s.lifecycleStatus === "retired");
  const team = [...seats.filter((s) => s.scope !== "project"), ...here].filter((s) => s.lifecycleStatus !== "retired");
  const overrides = snapshot.projectSeatOverrides.filter((o) => o.projectId === projectId);
  const overrideOf = (seat: AgentSeat) => overrides.find((o) => o.seatId === seat.id && o.modelMode !== "inherit");
  /** How an agent works here. Without a model of its own the choice "of its own" changes nothing yet. */
  const wayOf = (seat: AgentSeat): ProjectSeatMode => {
    const override = overrideOf(seat);
    if (override) return override.modelMode === "custom" && override.modelPool.length === 0 ? "inherit" : override.modelMode;
    return seat.scope === "project" && seatEntries(seat).length > 0 ? "custom" : "inherit";
  };

  const putManager = (now: Partial<Manager>, press: Press) => rpc.call("updateProjectProfile", { projectId, ...now, press });
  const changeManager = (next: (now: ProjectProfile) => Partial<Manager>) => {
    let before = project;
    return save(
      `${projectId} ${MANAGER}`,
      (press) => {
        before = boardNow().project;
        return putManager(next(before), press);
      },
      (_, press) => putManager(managerOf(before), press),
      { touches: modelsOf(projectId, MANAGER) },
    );
  };

  const putSeat = ({ id, name, role }: AgentSeat, change: SeatChange, press: Press) => rpc.call("upsertAgentSeat", { id, name, role, ...change, press });
  /** The agent itself. Its models belong to it only when it works in this project alone. */
  const changeSeat = (seat: AgentSeat, next: (now: AgentSeat) => SeatChange) => {
    let before: SeatChange = {};
    return save(
      `${projectId} ${seat.id}`,
      (press) => {
        const now = boardNow().seats.find((s) => s.id === seat.id) ?? seat;
        const patch = next(now);
        const touched: SeatChange = patch.modelPool ? { providerId: null, model: null, reasoningLevel: null, ...patch } : patch;
        before = Object.fromEntries(Object.keys(touched).map((key) => [key, now[key as keyof SeatChange]]));
        return putSeat(seat, patch, press);
      },
      (_, press) => putSeat(seat, before, press),
      { touches: modelsOf(projectId, seat.id) },
    );
  };
  const leave = ({ id }: AgentSeat) =>
    save(`${projectId} ${id}`, (press) => rpc.call("retireAgentSeat", { id, press }), (_, press) => rpc.call("reactivateAgentSeat", { id, press }), {
      touches: modelsOf(projectId, id),
    });
  const comeBack = ({ id, retireReason: reason }: AgentSeat) =>
    save(`${projectId} ${LEFT}`, (press) => rpc.call("reactivateAgentSeat", { id, press }), (_, press) => rpc.call("retireAgentSeat", { id, reason, press }), {
      touches: modelsOf(projectId, id),
    });
  /** What an agent of all projects does in this one. */
  const changeHere = (seatId: string, next: (now: ProjectSeatOverride | undefined) => Partial<Pick<ProjectSeatOverride, "modelMode" | "modelPool" | "poolStrategy" | "permissionMode">>) => {
    let before: ProjectSeatOverride | undefined;
    return save(
      `${projectId} ${seatId}`,
      (press) => {
        before = boardNow().overrides.find((o) => o.seatId === seatId);
        return rpc.call("upsertProjectSeatOverride", { projectId, seatId, ...next(before), press });
      },
      (_, press) => {
        if (!before) return rpc.call("resetProjectSeatOverrides", { projectId, seatId, press });
        const { modelMode, modelPool, poolStrategy, permissionMode } = before;
        return rpc.call("upsertProjectSeatOverride", { projectId, seatId, modelMode, modelPool, poolStrategy, permissionMode, press });
      },
      { touches: modelsOf(projectId, seatId) },
    );
  };

  /** What one press changes for more than one of them also goes back with one call: all of it or nothing. */
  const changeAll = (at: string, call: (press: Press) => Promise<{ change: ModelsChange; snapshot: BoardSnapshot }>) =>
    save(`${projectId} ${at}`, call, ({ change }, press) => rpc.call("changeModels", { back: change, press }), { touches: modelsOf(projectId) });
  const likeProject = () => changeAll("agents", (press) => rpc.call("changeModels", { likeProject: projectId, press }));
  const copyFrom = (fromProjectId: string) => changeAll("copy", (press) => rpc.call("copyProjectModels", { fromProjectId, toProjectId: projectId, press }));

  const others = snapshot.projects.filter(
    (p) =>
      !p.hidden &&
      p.projectId !== projectId &&
      (p.ownModels?.on || p.gmMode !== "inherit" || snapshot.projectSeatOverrides.some((o) => o.projectId === p.projectId && o.modelMode !== "inherit")),
  );
  // What he allowed this one holds however its models are chosen, else what all of them may do.
  const managerPermission =
    project.gmPermissionMode ?? snapshot.allProjectsGmDefault?.permissionMode ?? snapshot.seats.find((s) => s.isGm)?.permissionMode;
  const managerWay = project.gmMode === "custom" && managerEntries(project).length === 0 ? "auto" : project.gmMode;
  const different = [...team.map(wayOf), managerWay].filter((way) => way !== "inherit").length;

  const works = snapshot.unifiedModelController;
  const nowName = works?.effectiveModel && !works.noModelAvailable ? isolated(nameOf({ providerId: works.effectiveProviderId ?? "", model: works.effectiveModel })) : null;
  const likeProjectText = ar ? arabic`مثل المشروع` : "Like the project";
  const listText = ar ? arabic`بقائمتك` : "Your list";
  const threeWays = [
    { value: "inherit", title: likeProjectText },
    { value: "auto", title: listText },
  ] as const;

  return (
    <>
      <p className="cc-settings-now">
        {on && pool[0]
          ? ar
            ? arabic`يعمل بـ${isolated(nameOf(pool[0]))}${pool.length > 1 ? arabic`، وبعده ${countModels(pool.length - 1, ar)}` : ""}.`
            : `Works with ${isolated(nameOf(pool[0]))}${pool.length > 1 ? `, with ${countModels(pool.length - 1, ar)} after it` : ""}.`
          : ar
            ? arabic`يعمل مثل كل المشاريع${nowName ? arabic`، والآن بـ${nowName}` : ""}.`
            : `Works like all projects${nowName ? `, with ${nowName} now` : ""}.`}
      </p>
      <Setting at={`${projectId} models`}>
        <OwnModels<"all">
          mode={on ? "custom" : "all"}
          others={[{ value: "all", title: ar ? arabic`مثل كل المشاريع` : "Like all projects" }]}
          pool={pool}
          locale={locale}
          onMode={(mode) => setModels((now) => ({ ...now, on: mode === "custom" }))}
          onPool={(next) =>
            setModels((now) => {
              const models = next(now.pool);
              return { on: models.length > 0, pool: models };
            })
          }
        />
      </Setting>
      <Fold label={ar ? arabic`كل وكيل وحده` : "Each agent by itself"} now={different === 0 ? (ar ? arabic`كلهم مثل المشروع` : "All of them like the project") : agentsText(different, ar)}>
        <AgentFold name={ar ? arabic`مدير المشروع` : "The manager of the project"} entries={managerEntries(project)} note={noteOf(managerWay)} locale={locale} {...fold(MANAGER)}>
          <Setting at={`${projectId} ${MANAGER}`}>
            <OwnModels<ProjectGmMode>
              mode={project.gmMode}
              others={threeWays}
              pool={managerPool(project)}
              strategy={project.gmPoolStrategy ?? "priority_fallback"}
              permissionMode={managerPermission}
              locale={locale}
              onMode={(gmMode) => changeManager((now) => ({ gmMode, gmModelPool: now.gmModelPool ?? [] }))}
              onPool={(next) =>
                changeManager((now) => {
                  const gmModelPool = next(managerPool(now));
                  return { gmMode: gmModelPool.length > 0 ? "custom" : "inherit", gmModelPool };
                })
              }
              onStrategy={(gmPoolStrategy) => changeManager(() => ({ gmPoolStrategy }))}
              onPermission={(gmPermissionMode) => changeManager(() => ({ gmPermissionMode }))}
            />
          </Setting>
        </AgentFold>
        {team.map((seat) => {
          const override = overrideOf(seat);
          const itsOwn = seat.scope === "project";
          const allowedHere = overrides.find((o) => o.seatId === seat.id)?.permissionMode;
          return (
            <AgentFold
              key={seat.id}
              name={ownName(seat.name, ar)}
              entries={override ? (override.modelMode === "custom" ? override.modelPool : []) : itsOwn ? seatEntries(seat) : []}
              note={noteOf(wayOf(seat))}
              locale={locale}
              {...fold(seat.id)}
            >
              <Setting at={`${projectId} ${seat.id}`}>
                {itsOwn && !override ? (
                  <OwnModels<"auto">
                    mode={seat.modelMode === "custom" ? "custom" : "auto"}
                    others={[{ value: "auto", title: likeProjectText }]}
                    pool={seatEntries(seat)}
                    strategy={seat.poolStrategy}
                    permissionMode={allowedHere ?? seat.permissionMode}
                    locale={locale}
                    onMode={(modelMode) => changeSeat(seat, () => ({ modelMode }))}
                    onPool={(next) =>
                      changeSeat(seat, (now) => {
                        const modelPool = next(seatEntries(now));
                        return { modelPool, modelMode: modelPool.length > 0 ? "custom" : "auto" };
                      })
                    }
                    onStrategy={(poolStrategy) => changeSeat(seat, () => ({ poolStrategy }))}
                    onPermission={(permissionMode) => (allowedHere ? changeHere(seat.id, () => ({ permissionMode })) : changeSeat(seat, () => ({ permissionMode })))}
                  />
                ) : (
                  <OwnModels<ProjectSeatMode>
                    mode={override?.modelMode ?? "inherit"}
                    others={threeWays}
                    pool={override?.modelPool ?? []}
                    strategy={override?.poolStrategy ?? "priority_fallback"}
                    permissionMode={allowedHere ?? seat.permissionMode}
                    locale={locale}
                    onMode={(modelMode) => changeHere(seat.id, () => ({ modelMode }))}
                    onPool={(next) =>
                      changeHere(seat.id, (now) => {
                        const modelPool = next(now?.modelPool ?? []);
                        return { modelPool, modelMode: modelPool.length > 0 ? "custom" : "inherit" };
                      })
                    }
                    onStrategy={(poolStrategy) => changeHere(seat.id, () => ({ poolStrategy }))}
                    onPermission={(permissionMode) => changeHere(seat.id, () => ({ permissionMode }))}
                  />
                )}
                {itsOwn ? (
                  <>
                    <WhoItIs seat={seat} projects={snapshot.projects.filter((p) => !p.hidden)} locale={locale} change={(patch) => changeSeat(seat, () => patch)} />
                    <div className="cc-quiet-line">
                      <button type="button" className="cc-quiet-btn" onClick={() => void leave(seat)}>
                        {ar ? arabic`أبعده عن الفريق` : "Take it off the team"}
                      </button>
                    </div>
                  </>
                ) : null}
              </Setting>
            </AgentFold>
          );
        })}
        <Fold label={ar ? arabic`وكيل جديد لهذا المشروع` : "New agent for this project"} {...fold(NEW)}>
          <Setting at={`${projectId} ${NEW}`}>
            <NewAgent place={`${projectId} ${NEW}`} locale={locale} onAdd={add} />
          </Setting>
        </Fold>
        {left.length > 0 ? (
          <Fold label={ar ? arabic`غادروا الفريق (${left.length})` : `Left the team (${left.length})`} {...fold(LEFT)}>
            <Setting at={`${projectId} ${LEFT}`}>
              <ul className="cc-home-list">
                {left.map((seat) => (
                  <li key={seat.id} className="cc-service">
                    <span className="cc-answer-text">
                      <bdi className="cc-answer-title">{ownName(seat.name, ar)}</bdi>
                      <span className="cc-answer-note" dir={resolveTextDir(ownWork(seat.retireReason || seat.role, ar), locale)}>
                        {ownWork(seat.retireReason || seat.role, ar)}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="cc-quiet-btn"
                      aria-label={ar ? arabic`أعد ${ownName(seat.name, ar)} إلى الفريق` : `Bring ${seat.name} back`}
                      onClick={() => void comeBack(seat)}
                    >
                      {ar ? arabic`أعده` : "Bring back"}
                    </button>
                  </li>
                ))}
              </ul>
            </Setting>
          </Fold>
        ) : null}
        {different > 0 ? (
          <Setting at={`${projectId} agents`}>
            <div className="cc-quiet-line">
              <button type="button" className="cc-quiet-btn" onClick={() => void likeProject()}>
                {ar ? arabic`اجعلهم كلهم مثل المشروع` : "Make all of them like the project"}
              </button>
            </div>
          </Setting>
        ) : null}
      </Fold>
      {others.length > 0 ? (
        <Setting at={`${projectId} copy`}>
          <select
            className="cc-field"
            value=""
            aria-label={ar ? arabic`انسخ النماذج من مشروع آخر` : "Copy the models of another project"}
            onChange={(e) => {
              if (e.target.value) void copyFrom(e.target.value);
            }}
          >
            <option value="">{ar ? arabic`انسخ النماذج من مشروع آخر…` : "Copy the models of another project…"}</option>
            {others.map((p) => (
              <option key={p.projectId} value={p.projectId}>
                {p.name}
              </option>
            ))}
          </select>
        </Setting>
      ) : null}
    </>
  );

  function noteOf(mode: ProjectSeatMode): string | undefined {
    return mode === "inherit" ? likeProjectText : mode === "auto" ? listText : undefined;
  }

  function add(name: string, role: string) {
    const there = new Set(snapshot.seats.map((s) => s.id));
    let id: string | undefined;
    return save(
      `${projectId} ${NEW}`,
      async () => {
        const answer = await rpc.call("upsertAgentSeat", { ...NEW_AGENT, name, role, scope: "project", projectId });
        id = answer.snapshot.seats.find((s) => !there.has(s.id))?.id;
        // It opens, so that he can give it the rest.
        if (id) setOpen(id);
        return answer;
      },
      async () => (id ? await rpc.call("archiveAgentSeat", { id }) : {}),
    );
  }
}
