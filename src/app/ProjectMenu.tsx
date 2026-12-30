import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { BoardLocale, ProjectProfile } from "../shared/ui-model";
import { boardAction } from "./board-action";
import { DotsMenu, MenuRow } from "./DotsMenu";
import { FOLDER_NOT_OPENED } from "./owner-errors";
import { arabic } from "../shared/arabic";

/** What is seldom done with a project. Deleting it stands apart from the rest. */
export function ProjectMenu({
  project,
  place,
  locale,
  onPin,
  onMove,
  onEdit,
  onSettings,
  onMerge,
  onHide,
  onDelete,
}: {
  project: ProjectProfile;
  /** Where it stands among the pinned projects, or null when it is not pinned. */
  place: { at: number; of: number } | null;
  locale: BoardLocale;
  onPin: (pinned: boolean) => void;
  onMove: (step: -1 | 1) => void;
  onEdit: () => void;
  onSettings: () => void;
  onMerge: () => void;
  onHide: () => void;
  onDelete: () => void;
}) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const openFolder = () =>
    void act(() => rpc.call("openProjectDirectory", { projectId: project.projectId }), { failed: FOLDER_NOT_OPENED });
  return (
    <DotsMenu label={ar ? arabic`خيارات المشروع ${project.name}` : `Project options for ${project.name}`} locale={locale}>
      <MenuRow onPress={() => onPin(!place)}>
        {place ? (ar ? arabic`ألغِ تثبيته في الأعلى` : "Unpin it") : ar ? arabic`ثبّته في الأعلى` : "Pin it to the top"}
      </MenuRow>
      {place && place.of > 1 ? (
        <>
          <p className="cc-menu-note" role="status">
            {ar ? arabic`مكانه بين المشاريع المثبّتة: ${place.at + 1} من ${place.of}` : `Its place among the pinned projects: ${place.at + 1} of ${place.of}`}
          </p>
          <MenuRow stays disabled={place.at === 0} onPress={() => onMove(-1)}>
            {ar ? arabic`انقله إلى أعلى` : "Move it up"}
          </MenuRow>
          <MenuRow stays disabled={place.at === place.of - 1} onPress={() => onMove(1)}>
            {ar ? arabic`انقله إلى أسفل` : "Move it down"}
          </MenuRow>
        </>
      ) : null}
      <MenuRow onPress={onEdit}>{ar ? arabic`الاسم والمجلد` : "Name and folder"}</MenuRow>
      {project.sourcePath ? <MenuRow onPress={openFolder}>{ar ? arabic`افتح المجلد على الكمبيوتر` : "Open the folder on the computer"}</MenuRow> : null}
      <MenuRow onPress={onSettings}>{ar ? arabic`إعدادات المشروع` : "Project settings"}</MenuRow>
      <MenuRow onPress={onMerge}>{ar ? arabic`ادمجه مع مشروع آخر` : "Merge it with another project"}</MenuRow>
      <MenuRow onPress={onHide}>{ar ? arabic`أخفِه` : "Hide it"}</MenuRow>
      <div className="cc-menu-apart">
        <MenuRow danger onPress={onDelete}>
          {ar ? arabic`احذفه نهائياً` : "Delete it for good"}
        </MenuRow>
      </div>
    </DotsMenu>
  );
}
