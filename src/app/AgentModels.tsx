import { useState, type ReactNode } from "react";
import {
  experimental_ProviderModelPicker as ProviderModelPicker,
  useRpc,
  type ExperimentalProviderModelPickerValue,
} from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { Press, Touches } from "../shared/press-order";
import {
  DEFAULT_ALL_PROJECTS_GM_DEFAULT,
  modelKey,
  ownName,
  ownWork,
  strictestPermission,
  type AgentSeat,
  type AllProjectsGmDefaultConfig,
  type AllProjectsGmMode,
  type BoardLocale,
  type ModelChoiceEntry,
  type PoolStrategy,
  type ProjectProfile,
} from "../shared/ui-model";
import { ChoiceRows, SelectField, TextRow } from "./Choice";
import { LimitNote } from "./LimitNote";
import { EFFORT, PERMISSION, seatEntries, useModelLists, useModelName } from "./model-settings";
import { Setting, useSavedSetting } from "./saved-setting";
import { getUiState, useBoardUi } from "./store";
import { UnusedModelsNote, useUnusedText } from "./UnusedModelsNote";
import { afterComma, Fold, isolated, useKept } from "./ui";
import { arabic } from "../shared/arabic";

/** So many models of its own one agent can have. */
const MOST = 8;
const EVERYWHERE = "global";
/** What a new agent begins with. */
export const NEW_AGENT = { color: "#4d88f7", avatarKind: "capsule", hat: "none", modelMode: "auto", modelPool: [], hiredBy: "owner", autoRetireWhenIdle: false } satisfies Partial<AgentSeat>;
const GM = "the general manager";
const MANAGERS = "the managers of the projects";
const NEW = "a new agent";

export type SeatChange = Partial<
  Pick<AgentSeat, "name" | "role" | "specialty" | "color" | "scope" | "projectId" | "modelMode" | "modelPool" | "poolStrategy" | "permissionMode" | "providerId" | "model" | "reasoningLevel">
>;

type ManagersChange = Partial<AllProjectsGmDefaultConfig>;

/** What stands now where a change will write. */
const only = <T extends object>(now: T, change: Partial<T>): Partial<T> =>
  Object.fromEntries(Object.keys(change).map((key) => [key, now[key as keyof T] ?? null])) as Partial<T>;

/** The models of one agent or manager, or of everybody there. `where`: a project, or everywhere. */
export const modelsOf = (where: string, who?: string): Touches => ["models", where, ...(who ? [who] : [])];

type Entry = Pick<ModelChoiceEntry, "providerId" | "model"> & { reasoningLevel?: string | null };
const isSame = (a: Entry, b: Entry) => a.providerId === b.providerId && a.model === b.model && a.reasoningLevel === b.reasoningLevel;

function moveUp(pool: readonly ModelChoiceEntry[], entry: ModelChoiceEntry): ModelChoiceEntry[] {
  const idx = pool.findIndex((e) => isSame(e, entry));
  return idx < 1 ? [...pool] : [...pool.slice(0, idx - 1), pool[idx]!, pool[idx - 1]!, ...pool.slice(idx + 1)];
}

/** Models of its own for one agent, instead of the list that all of them follow. */
export function AgentModels({ locale }: { locale: BoardLocale }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const { save } = useSavedSetting(locale);
  const { snapshot } = useBoardUi();
  // Their names come from there.
  useModelLists(false);
  const [open, setOpen] = useState<string | null>(null);
  const fold = (id: string) => ({ open: open === id, onToggle: () => setOpen((was) => (was === id ? null : id)) });

  const seats = snapshot.seats.filter((s) => !s.archived && s.lifecycleStatus !== "retired");
  const gm = seats.find((s) => s.isGm);
  const agents = seats.filter((s) => !s.isGm && s.scope !== "project");
  const projects = snapshot.projects.filter((p) => !p.hidden);
  const managers = snapshot.allProjectsGmDefault ?? DEFAULT_ALL_PROJECTS_GM_DEFAULT;

  const put = (id: string, change: SeatChange & { archived?: false }, press: Press) => rpc.call("upsertAgentSeat", { id, ...change, press });
  /** The seat as the change before this one has left it. */
  const nowOf = (seat: AgentSeat) => getUiState().snapshot.seats.find((s) => s.id === seat.id) ?? seat;
  const change = (seat: AgentSeat, next: SeatChange | ((now: AgentSeat) => SeatChange)) => {
    let before: SeatChange = {};
    return save(
      seat.id,
      (press) => {
        const now = nowOf(seat);
        const patch = typeof next === "function" ? next(now) : next;
        const touched: SeatChange = patch.modelPool ? { providerId: null, model: null, reasoningLevel: null, ...patch } : patch;
        before = only(now, touched);
        return put(seat.id, patch, press);
      },
      (_, press) => put(seat.id, before, press),
      { touches: modelsOf(EVERYWHERE, seat.id) },
    );
  };
  const changeManagers = (next: ManagersChange | ((now: typeof managers) => ManagersChange)) => {
    let before: ManagersChange = {};
    return save(
      MANAGERS,
      (press) => {
        const now = getUiState().snapshot.allProjectsGmDefault ?? managers;
        const patch = typeof next === "function" ? next(now) : next;
        before = only(now, patch);
        return rpc.call("updateAllProjectsGmDefault", { ...patch, press });
      },
      (_, press) => rpc.call("updateAllProjectsGmDefault", { ...before, press }),
      { touches: modelsOf(EVERYWHERE, MANAGERS) },
    );
  };

  /** Everybody gets the models of this one. The way back gives each its own again. */
  const toAll = (from: AgentSeat) =>
    save(
      from.id,
      (press) => {
        const { modelMode, modelPool, poolStrategy } = nowOf(from);
        return rpc.call("applySeatPoolToAll", { scope: "global", modelMode: modelMode === "custom" ? "custom" : "auto", modelPool, poolStrategy, press });
      },
      ({ change: done }, press) => rpc.call("changeModels", { back: done, press }),
      { touches: modelsOf(EVERYWHERE) },
    );

  return (
    <>
      <p className="cc-owner-card-note">
        {ar ? arabic`يعمل كل وكيل بنماذج قائمتك. اختر هنا فقط لمن تريد له نماذج أخرى.` : "Every agent works with the models of your list. Choose here only for one that should use others."}
      </p>
      {gm ? (
        <AgentFold name={ar ? arabic`المدير التنفيذي` : "The Executive GM"} entries={seatEntries(gm)} locale={locale} {...fold(GM)}>
          <Setting at={gm.id}>
            <OwnModels
              mode={gm.modelMode === "custom" ? "custom" : "auto"}
              pool={seatEntries(gm)}
              // He is one person: one model at a time.
              most={1}
              permissionMode={gm.permissionMode}
              locale={locale}
              onMode={(modelMode) => change(gm, { modelMode })}
              onPool={(next) => change(gm, (now) => ({ modelPool: next(seatEntries(now)) }))}
              onPermission={(permissionMode) => change(gm, { permissionMode })}
            />
          </Setting>
        </AgentFold>
      ) : null}
      <AgentFold
        name={ar ? arabic`مديرو المشاريع` : "The managers of the projects"}
        entries={managers.mode === "custom" ? managers.modelPool : []}
        note={managers.mode === "inherit_exec" ? (ar ? arabic`كالمدير التنفيذي` : "Like the Executive GM") : undefined}
        locale={locale}
        {...fold(MANAGERS)}
      >
        <Setting at={MANAGERS}>
          <OwnModels<AllProjectsGmMode>
            mode={managers.mode}
            others={[
              { value: "auto", title: ar ? arabic`بقائمتك` : "Your list" },
              { value: "inherit_exec", title: ar ? arabic`كالمدير التنفيذي` : "Like the Executive GM" },
            ]}
            pool={managers.modelPool}
            strategy={managers.poolStrategy}
            permissionMode={managers.permissionMode ?? gm?.permissionMode}
            locale={locale}
            onMode={(mode) => changeManagers({ mode })}
            onPool={(next) => changeManagers((now) => ({ modelPool: next(now.modelPool) }))}
            onStrategy={(poolStrategy) => changeManagers({ poolStrategy })}
            onPermission={(permissionMode) => changeManagers({ permissionMode })}
          />
        </Setting>
      </AgentFold>
      {agents.map((seat) => (
        <AgentFold key={seat.id} name={ownName(seat.name, ar)} entries={seatEntries(seat)} locale={locale} {...fold(seat.id)}>
          <Setting at={seat.id}>
            <OwnModels
              mode={seat.modelMode === "custom" ? "custom" : "auto"}
              pool={seatEntries(seat)}
              strategy={seat.poolStrategy}
              permissionMode={seat.permissionMode}
              locale={locale}
              onMode={(modelMode) => change(seat, { modelMode })}
              onPool={(next) =>
                change(seat, (now) => {
                  const modelPool = next(seatEntries(now));
                  return { modelPool, ...(modelPool.length === 0 ? { modelMode: "auto" } : {}) };
                })
              }
              onStrategy={(poolStrategy) => change(seat, { poolStrategy })}
              onPermission={(permissionMode) => change(seat, { permissionMode })}
            />
            <WhoItIs seat={seat} projects={projects} locale={locale} change={(patch) => change(seat, patch)} />
            <div className="cc-quiet-line">
              <button type="button" className="cc-quiet-btn" onClick={() => void toAll(seat)}>
                {ar ? arabic`أعطِ نماذجه لكل الوكلاء` : "Give its models to every agent"}
              </button>
              <button
                type="button"
                className="cc-quiet-btn"
                onClick={() =>
                  void save(seat.id, (press) => rpc.call("archiveAgentSeat", { id: seat.id, press }), (_, press) => put(seat.id, { archived: false }, press), {
                    touches: modelsOf(EVERYWHERE, seat.id),
                  })
                }
              >
                {ar ? arabic`أبعده عن الفريق` : "Take it off the team"}
              </button>
            </div>
          </Setting>
        </AgentFold>
      ))}
      <Fold label={ar ? arabic`وكيل جديد` : "New agent"} {...fold(NEW)}>
        <Setting at={NEW}>
          <NewAgent place={NEW} locale={locale} onAdd={add} />
        </Setting>
      </Fold>
    </>
  );

  function add(name: string, role: string) {
    const there = new Set(snapshot.seats.map((s) => s.id));
    let id: string | undefined;
    return save(
      NEW,
      async () => {
        const answer = await rpc.call("upsertAgentSeat", { ...NEW_AGENT, name, role, scope: "global", projectId: null });
        id = answer.snapshot.seats.find((s) => !there.has(s.id))?.id;
        // It opens, so that he can give it the rest.
        if (id) setOpen(id);
        return answer;
      },
      async () => (id ? await rpc.call("archiveAgentSeat", { id }) : {}),
    );
  }
}

/** The line of one agent or manager: what it works with now, and whether that is used at all. */
export function AgentFold({ name, entries, note, locale, ...fold }: { name: string; entries: readonly ModelChoiceEntry[]; note?: string; locale: BoardLocale; open: boolean; onToggle: () => void; children: ReactNode }) {
  const ar = locale === "ar";
  const unused = useUnusedText(entries, locale);
  const own = entries.map(useModelName()).join(ar ? arabic`، ` : ", ");
  return <Fold label={<bdi>{name}</bdi>} now={note ?? (own ? (unused ? isolated(own) + afterComma(unused, ar) : own) : ar ? arabic`بقائمتك` : "Your list")} {...fold} />;
}

/** Its name, its job and where it works. */
export function WhoItIs({ seat, projects, change, locale }: { seat: AgentSeat; projects: readonly ProjectProfile[]; change: (patch: SeatChange) => Promise<unknown>; locale: BoardLocale }) {
  const ar = locale === "ar";
  return (
    <>
      <TextRow ar={ar} label={ar ? arabic`الاسم` : "Name"} value={ownName(seat.name, ar)} max={80} save={(name) => change({ name })} />
      <TextRow ar={ar} label={ar ? arabic`عمله` : "Its job"} value={ownWork(seat.role, ar)} max={120} save={(role) => change({ role })} />
      <TextRow ar={ar} label={ar ? arabic`ما يتقنه` : "What it is good at"} value={ownWork(seat.specialty, ar)} max={400} optional save={(specialty) => change({ specialty })} />
      <SelectField
        label={ar ? arabic`يعمل في` : "Works in"}
        value={seat.projectId ?? EVERYWHERE}
        options={[{ value: EVERYWHERE, title: ar ? arabic`كل المشاريع` : "Every project" }, ...projects.map((p) => ({ value: p.projectId, title: p.name }))]}
        save={(to) => change(to === EVERYWHERE ? { scope: "global", projectId: null } : { scope: "project", projectId: to })}
      />
      <TextRow ar={ar} label={ar ? arabic`لونه` : "Its colour"} type="color" value={seat.color} save={(color) => change({ color })} />
    </>
  );
}

/** `place` keeps apart what he writes for all projects and for one. `onAdd` answers with null when it was not saved. */
export function NewAgent({ place, locale, onAdd }: { place: string; locale: BoardLocale; onAdd: (name: string, role: string) => Promise<unknown> }) {
  const ar = locale === "ar";
  const [name, setName] = useKept(`${place}: name`, "");
  const [role, setRole] = useKept(`${place}: job`, "");
  const add = async () => {
    if (!name.trim() || !role.trim() || !(await onAdd(name.trim(), role.trim()))) return;
    setName(() => "");
    setRole(() => "");
  };
  return (
    <form
      className="cc-setting"
      onSubmit={(e) => {
        e.preventDefault();
        void add();
      }}
    >
      <label className="cc-select-row">
        <span className="cc-answer-title">{ar ? arabic`الاسم` : "Name"}</span>
        <input className="cc-field" dir="auto" maxLength={80} required value={name} onChange={(e) => setName(() => e.target.value)} />
      </label>
      <LimitNote value={name} max={80} ar={ar} />
      <label className="cc-select-row">
        <span className="cc-answer-title">{ar ? arabic`عمله` : "Its job"}</span>
        <input className="cc-field" dir="auto" maxLength={120} required value={role} onChange={(e) => setRole(() => e.target.value)} />
      </label>
      <LimitNote value={role} max={120} ar={ar} />
      <button type="submit" className="cc-answer-btn">
        {ar ? arabic`أضفه إلى الفريق` : "Add it to the team"}
      </button>
    </form>
  );
}

/** Follows the list, or works with models of its own: which, in which order, and what they may do. */
export function OwnModels<M extends string = "auto" | "custom">({
  mode,
  others,
  pool,
  most = MOST,
  strategy,
  permissionMode = null,
  locale,
  onMode,
  onPool,
  onStrategy,
  onPermission,
}: {
  mode: M | "custom";
  /** The ways to work without models of its own. */
  others?: readonly { value: M; title: string }[];
  pool: readonly ModelChoiceEntry[];
  most?: number;
  strategy?: PoolStrategy;
  permissionMode?: string | null;
  locale: BoardLocale;
  onMode: (next: M | "custom") => Promise<unknown>;
  /** Gets the models as they stand there when the change goes out. */
  onPool: (next: (now: readonly ModelChoiceEntry[]) => ModelChoiceEntry[]) => Promise<unknown>;
  onStrategy?: (next: PoolStrategy) => Promise<unknown>;
  /** Without it this is set elsewhere. */
  onPermission?: (next: string) => Promise<unknown>;
}) {
  const ar = locale === "ar";
  const nameOf = useModelName();
  const first = pool[0];
  const [draft, setDraft] = useState<ExperimentalProviderModelPickerValue>({
    providerId: first?.providerId ?? "codex",
    model: first?.model ?? "",
    reasoningLevel: (first?.reasoningLevel ?? "high") as ExperimentalProviderModelPickerValue["reasoningLevel"],
  });
  // The picker can add more of its own, which the server would refuse.
  const { providerId, model, reasoningLevel } = draft;
  const isThere = pool.some((e) => isSame(e, draft));
  const label = ar ? arabic`بماذا يعمل` : "What it works with";
  return (
    <>
      <ChoiceRows<M | "custom">
        label={label}
        value={mode}
        short
        options={[
          ...(others ?? [{ value: "auto" as M, title: ar ? arabic`بقائمتك` : "Your list" }]),
          { value: "custom", title: ar ? arabic`بنماذج تختارها له` : "Models you choose" },
        ]}
        save={onMode}
      />
      {mode === "custom" ? (
        <>
          {pool.length > 0 ? (
            <ol className="cc-home-list">
              {pool.map((entry, idx) => {
                const name = nameOf(entry);
                return (
                  <li key={`${modelKey(entry)} ${entry.reasoningLevel} ${idx}`} className="cc-service">
                    <span className="cc-answer-text">
                      <bdi className="cc-answer-title">{name}</bdi>
                      <span className="cc-answer-note">{EFFORT[entry.reasoningLevel]?.[locale] ?? entry.reasoningLevel}</span>
                      <UnusedModelsNote entries={[entry]} locale={locale} />
                    </span>
                    {idx > 0 ? (
                      <button type="button" className="cc-quiet-btn" aria-label={ar ? arabic`قدّم ${name}` : `Move ${name} up`} onClick={() => void onPool((now) => moveUp(now, entry))}>
                        {ar ? arabic`قدّمه` : "Up"}
                      </button>
                    ) : null}
                    <button type="button" className="cc-quiet-btn" aria-label={ar ? arabic`احذف ${name}` : `Remove ${name}`} onClick={() => void onPool((now) => now.filter((e) => !isSame(e, entry)))}>
                      {ar ? arabic`احذفه` : "Remove"}
                    </button>
                  </li>
                );
              })}
            </ol>
          ) : (
            <p className="cc-owner-card-note">{ar ? arabic`اختر نموذجاً. حتى تختاره لا يتغير شيء.` : "Choose a model. Nothing changes until you do."}</p>
          )}
          <div className="cc-quiet-line">
            <ProviderModelPicker value={draft} onChange={setDraft} align="start" />
            <button
              type="button"
              className="cc-quiet-btn"
              disabled={!model.trim() || isThere || (most > 1 && pool.length >= most)}
              onClick={() => void onPool((now) => [...(most > 1 ? now.filter((e) => !isSame(e, draft)) : []), { providerId, model, reasoningLevel, permissionMode }])}
            >
              {most > 1 ? (ar ? arabic`أضفه` : "Add") : ar ? arabic`استعمله` : "Use it"}
            </button>
          </div>
          {strategy && pool.length > 1 ? (
            <SelectField
              label={ar ? arabic`كيف يتناوبون` : "How they take turns"}
              value={strategy}
              options={[
                { value: "priority_fallback", title: ar ? arabic`الأول يعمل، والبقية عند غيابه` : "The first one works, the others when it cannot" },
                { value: "round_robin", title: ar ? arabic`كل عمل للذي بعده` : "Each task goes to the next one" },
              ]}
              save={onStrategy!}
            />
          ) : null}
          {onPermission ? (
            <SelectField
              label={ar ? arabic`ما يُسمح له` : "What it may do"}
              // A name of an older version counts as the strictest, as it does for the agent.
              value={permissionMode ? (strictestPermission(permissionMode) ?? "accept-edits") : "auto"}
              options={(["accept-edits", "auto", "full"] as const).map((value) => ({ value, title: PERMISSION[value][locale] }))}
              save={onPermission}
            />
          ) : null}
        </>
      ) : null}
    </>
  );
}
