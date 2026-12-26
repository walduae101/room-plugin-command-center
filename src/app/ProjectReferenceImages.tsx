import type { ProjectReferenceImage } from "../shared/ui-model";
import { ProjectReferencesPanel } from "./ProjectReferencesPanel";

type ProjectReferenceImagesProps = {
  projectId: string;
  images: readonly ProjectReferenceImage[];
  locale: "ar" | "en";
};

export function ProjectReferenceImages({
  projectId,
  images,
  locale,
}: ProjectReferenceImagesProps) {
  return (
    <ProjectReferencesPanel
      projectId={projectId}
      references={images}
      locale={locale}
    />
  );
}
