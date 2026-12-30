import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { Touches } from "../shared/press-order";
import type { BoardLocale, ChoiceForAll, ExecutionCapabilityPolicy, ProjectProfile } from "../shared/ui-model";
import { useSavedSetting } from "./saved-setting";
import { countOf, isolated } from "./ui";
import { arabic } from "../shared/arabic";

export const PROJECTS = { one: arabic`مشروع واحد`, two: arabic`مشروعان`, few: arabic`مشاريع`, many: arabic`مشروعاً`, hundred: arabic`مشروع`, en: ["project", "projects"] } satisfies Parameters<typeof countOf>[2];

/** So many names are read faster than a number. */
export const MOST_NAMES = 3;

/** How far the team goes decides what it may use as well, so both are one setting, down to a single ability. Null: all projects. */
export function rightsOf(projectId: string | null, policy: Partial<ExecutionCapabilityPolicy> = {}): Touches {
  const keys = Object.keys(policy);
  return ["rights", projectId, ...(keys.length === 1 ? keys : [])];
}
export const designsOf = (projectId: string | null): Touches => ["designs", projectId];

/** One choice for all projects at once, and back to what each of them had. */
export function useChoiceForAll(locale: BoardLocale) {
  const rpc = useRpc<typeof rpcContract>();
  const { save } = useSavedSetting(locale);
  return (at: string, choice: ChoiceForAll & { exceptionsToo?: boolean }) =>
    save(
      at,
      (press) => rpc.call("setAllProjectsAutonomy", { ...choice, press }),
      ({ before }, press) => rpc.call("setAllProjectsAutonomy", { back: before, press }),
      { touches: choice.designAutopilot === undefined ? rightsOf(null, choice.policy) : designsOf(null) },
    );
}

/** The projects that he has set differently. Empty when there are none. */
export function exceptText(others: readonly ProjectProfile[], all: number, ar: boolean): string {
  if (others.length === 0) return "";
  if (others.length <= MOST_NAMES) return `${ar ? arabic`ما عدا: ` : "Except: "}${others.map((p) => isolated(p.name)).join(ar ? arabic`، ` : ", ")}.`;
  return ar ? arabic`ما عدا ${others.length} من ${countOf(all, ar, PROJECTS)}.` : `Except ${others.length} of ${countOf(all, ar, PROJECTS)}.`;
}

export function LikeTheOthers({ others, ar, onPress }: { others: readonly ProjectProfile[]; ar: boolean; onPress: () => void }) {
  const [first, second] = others;
  if (!first) return null;
  const which = ar ? (second ? (others.length === 2 ? arabic`اجعلهما` : arabic`اجعلها`) : arabic`اجعل ${isolated(first.name)}`) : `Make ${second ? "them" : isolated(first.name)}`;
  return (
    <button type="button" className="cc-quiet-btn cc-like-others" onClick={onPress}>
      {which} {ar ? arabic`كالبقية` : "like the others"}
    </button>
  );
}
