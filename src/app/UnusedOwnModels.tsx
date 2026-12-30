import { useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import {
  getEnabledAutoModelPlan,
  getModelExclusionReason,
  isSeatActive,
  type BoardLocale,
  type SmartHarnessPolicy,
} from "../shared/ui-model";
import { managerEntries, seatEntries } from "./model-settings";
import { Setting, useSavedSetting } from "./saved-setting";
import { useBoardUi } from "./store";
import { arabic } from "../shared/arabic";

/**
 * Agents and managers whose own models are all out of use, and one press that lets them follow his list.
 * That changes nothing about what runs: they already work with the list.
 */
export function UnusedOwnModels({ policy, locale }: { policy: SmartHarnessPolicy; locale: BoardLocale }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const { snapshot } = useBoardUi();
  const { save } = useSavedSetting(locale);
  const [busy, setBusy] = useState(false);

  const unused = (own: ReadonlyArray<{ providerId: string; model: string }>) =>
    own.length > 0 && own.every((m) => getModelExclusionReason(policy, m.providerId, m.model) !== null);
  if (getEnabledAutoModelPlan(policy).length === 0) return null;
  const { projects, projectSeatOverrides, allProjectsGmDefault: allGms } = snapshot;
  const seats = snapshot.seats.filter(isSeatActive);
  const toHisList = {
    seats: seats.filter((s) => unused(seatEntries(s))).map((s) => s.id),
    overrides: projectSeatOverrides
      .filter((o) => o.modelMode === "custom" && unused(o.modelPool) && seats.some((s) => s.id === o.seatId) && projects.some((p) => p.projectId === o.projectId))
      .map(({ projectId, seatId }) => ({ projectId, seatId })),
    managers: projects.filter((p) => unused(managerEntries(p))).map((p) => p.projectId),
    projects: projects.filter((p) => p.ownModels?.on && unused(p.ownModels.pool)).map((p) => p.projectId),
    allManagers: allGms?.mode === "custom" && unused(allGms.modelPool),
  };
  const count = toHisList.seats.length + toHisList.overrides.length + toHisList.managers.length + toHisList.projects.length + Number(toHisList.allManagers);
  if (count === 0) return null;

  const setThemToAuto = async () => {
    setBusy(true);
    await save("own models", (press) => rpc.call("changeModels", { toHisList, press }), ({ change }, press) => rpc.call("changeModels", { back: change, press }), {
      touches: ["models"],
    });
    setBusy(false);
  };

  return (
    <Setting at="own models">
      <div className="cc-setting-row">
        <span className="cc-answer-text">
          <span className="cc-answer-title">
            {ar ? arabic`وكلاء ومديرون ومشاريع نموذجها الخاص غير مستخدم: ${count}.` : `Agents, managers and projects whose own model is not used: ${count}.`}
          </span>
          <span className="cc-answer-note">{ar ? arabic`يعملون بقائمتك.` : "They work with your list."}</span>
        </span>
        <button type="button" className="cc-quiet-btn" disabled={busy} onClick={() => void setThemToAuto()}>
          {ar ? arabic`اجعلهم بقائمتك` : "Give them your list"}
        </button>
      </div>
    </Setting>
  );
}
