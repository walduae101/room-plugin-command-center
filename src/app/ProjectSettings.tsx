import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { Press } from "../shared/press-order";
import type { BoardLocale, BoardSnapshot, ProjectProfile } from "../shared/ui-model";
import { boardAction } from "./board-action";
import { SwitchRow } from "./Choice";
import { DailyBudget } from "./DailyBudget";
import { designsOf, rightsOf } from "./for-all";
import { ProjectMemoryPanel } from "./ProjectMemoryPanel";
import { ProjectModels } from "./ProjectModels";
import { ProjectReferencesPanel } from "./ProjectReferencesPanel";
import { Setting, useSavedSetting } from "./saved-setting";
import { TeamMayUse } from "./TeamMayUse";
import { countOf, Fold } from "./ui";
import { DesignsFirst, WHEN_ASKED, WhenAsked } from "./WhenAsked";
import { arabic } from "../shared/arabic";

/** Everything that can be set for one project, each part behind one line. */
export function ProjectSettings({ snapshot, project, locale }: { snapshot: BoardSnapshot; project: ProjectProfile; locale: BoardLocale }) {
  const ar = locale === "ar";
  const { projectId } = project;
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const { save } = useSavedSetting(locale);
  /** On or off: the way back from a press is always the other one. */
  const change = <T,>(at: string, call: (value: T, press: Press) => Promise<{ snapshot: BoardSnapshot }>, next: T, other: T) =>
    save(`${projectId} ${at}`, (press) => call(next, press), (_, press) => call(other, press));
  const setAsked = (autonomyMode: ProjectProfile["autonomyMode"]) =>
    save(
      `${projectId} asked`,
      (press) => rpc.call("setProjectAutonomy", { projectId, autonomyMode, press }),
      ({ before }, press) => rpc.call("setAllProjectsAutonomy", { back: before, press }),
      { touches: rightsOf(projectId) },
    );
  const setDesigns = (designAutopilot: boolean) =>
    save(
      `${projectId} designs`,
      (press) => rpc.call("updateProjectProfile", { projectId, designAutopilot, press }),
      ({ before }, press) => rpc.call("setAllProjectsAutonomy", { back: before, press }),
      { touches: designsOf(projectId) },
    );
  const setSwarm = (useSwarmByDefault: boolean, press: Press) => rpc.call("updateProjectProfile", { projectId, useSwarmByDefault, press });
  const setTwo = (bestOfTwoEnabled: boolean, press: Press) => rpc.call("updateProjectOrchestrationConfig", { projectId, bestOfTwoEnabled, press });
  const setMerge = (mergePolicy: "auto_local" | "branch_only") =>
    save(
      `${projectId} merge`,
      (press) => rpc.call("updateProjectOrchestrationConfig", { projectId, mergePolicy, press }),
      ({ before }, press) => rpc.call("setAllProjectsAutonomy", { back: before, press }),
    );
  const night = snapshot.overnightMission;
  /** What he chose himself, while the night lets this project work without him. */
  const afterNight =
    night?.active && project.autonomyMode === "full_autonomous"
      ? night.changed?.projects.find((p) => p.projectId === projectId)?.before.autonomyMode
      : undefined;
  const checks = project.verifyCommands ?? [];

  return (
    <main className="cc-home" aria-label={ar ? arabic`إعدادات ${project.name}` : `Settings of ${project.name}`}>
      <div className="cc-home-column cc-settings-stack">
        <Fold startOpen label={ar ? arabic`متى يسألك الفريق` : "When your team asks you"}>
          <Setting at={`${projectId} asked`}>
            <WhenAsked value={project.autonomyMode} save={setAsked} locale={locale} />
            {afterNight ? (
              <p className="cc-owner-card-note">
                {ar ? arabic`لهذه الليلة فقط. بعدها يعود اختيارك: ${WHEN_ASKED[afterNight].ar[0]}.` : `For this night only. After it your own choice is back: ${WHEN_ASKED[afterNight].en[0]}.`}
              </p>
            ) : null}
          </Setting>
          <Setting at={`${projectId} designs`}>
            <DesignsFirst value={!project.designAutopilot} save={(on) => setDesigns(!on)} locale={locale} />
          </Setting>
        </Fold>
        <Fold label={ar ? arabic`النماذج` : "Models"}>
          <ProjectModels snapshot={snapshot} project={project} locale={locale} />
        </Fold>
        <Fold label={ar ? arabic`صور وملفات يهتدي بها الفريق` : "Pictures and files the team goes by"}>
          <ProjectReferencesPanel projectId={projectId} references={snapshot.projectReferenceImages.filter((r) => r.projectId === projectId)} locale={locale} />
        </Fold>
        <Fold label={ar ? arabic`ما تعلّمه الفريق وقواعدك له` : "What the team learned, and your rules"}>
          <ProjectMemoryPanel
            projectId={projectId}
            memory={snapshot.projectMemories?.find((m) => m.projectId === projectId) ?? null}
            agentWorking={snapshot.tasks.some((t) => t.projectId === projectId && t.stage === "doing" && Boolean(t.activeThreadId))}
            lessons={(snapshot.projectLessons ?? []).filter((l) => l.projectId === projectId)}
            locale={locale}
          />
        </Fold>
        <Fold label={ar ? arabic`ما يُسمح للفريق باستعماله` : "What the team may use"}>
          <TeamMayUse project={project} locale={locale} />
        </Fold>
        <Fold label={ar ? arabic`الميزانية اليومية والفحص الدوري` : "Daily budget and regular checks"}>
          <DailyBudget project={project} locale={locale} />
        </Fold>
        <Fold label={ar ? arabic`متقدم` : "Advanced"}>
          <Setting at={`${projectId} several`}>
            <SwitchRow
              title={ar ? arabic`عدة وكلاء للعمل الواحد` : "Several agents on one task"}
              note={ar ? arabic`أسرع في الأعمال الكبيرة، ويستهلك أكثر.` : "Faster for large work, and uses more."}
              on={project.useSwarmByDefault}
              save={(on) => change("several", setSwarm, on, !on)}
            />
          </Setting>
          <Setting at={`${projectId} two`}>
            <SwitchRow
              title={ar ? arabic`حلّان لكل عمل حرج` : "Two solutions for critical work"}
              note={ar ? arabic`يبني فريقان الحل، ويبقى الأفضل. يستهلك الضعف.` : "Two agents build it and the better one stays. Uses twice as much."}
              on={Boolean(project.bestOfTwoEnabled)}
              save={(on) => change("two", setTwo, on, !on)}
            />
          </Setting>
          <Setting at={`${projectId} merge`}>
            <SwitchRow
              title={ar ? arabic`أضف العمل المقبول إلى المشروع تلقائياً` : "Add accepted work to the project by itself"}
              note={ar ? arabic`قبل كل إضافة تُحفظ نقطة رجوع. إن أوقفته يبقى كل عمل في فرع Git خاص به حتى تضيفه بنفسك.` : "A way back is saved before each addition. When off, every task stays in its own Git branch until you add it."}
              on={(project.mergePolicy ?? "auto_local") === "auto_local"}
              save={(on) => setMerge(on ? "auto_local" : "branch_only")}
            />
          </Setting>
          <div className="cc-setting-row">
            <span className="cc-answer-text">
              <span className="cc-answer-title">{ar ? arabic`فحوص المشروع` : "Checks of the project"}</span>
              {checks.length > 0 ? (
                <code className="cc-answer-note" dir="ltr">
                  {checks.join("\n")}
                </code>
              ) : (
                <span className="cc-answer-note">{ar ? arabic`لا فحوص بعد.` : "No checks yet."}</span>
              )}
            </span>
            <button
              type="button"
              className="cc-quiet-btn"
              onClick={() =>
                void act(() => rpc.call("detectProjectVerifyCommands", { projectId }), {
                  done: ({ commands }) =>
                    commands.length > 0
                      ? ar
                        ? arabic`وُجد ${countOf(commands.length, ar, { one: arabic`فحص واحد`, two: arabic`فحصان`, few: arabic`فحوص`, many: arabic`فحصاً`, hundred: arabic`فحص`, en: ["", ""] })}.`
                        : `Found ${commands.length} ${commands.length === 1 ? "check" : "checks"}.`
                      : ar
                        ? arabic`لم نجد فحوصاً في هذا المشروع.`
                        : "No checks were found in this project.",
                })
              }
            >
              {ar ? arabic`ابحث عنها` : "Look for them"}
            </button>
          </div>
        </Fold>
      </div>
    </main>
  );
}
