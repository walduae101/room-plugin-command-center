import { useEffect, useState } from "react";
import {
  buildProjectIconUrl,
  projectMonogramColor,
  projectMonogramLetter,
} from "../shared/project-identity";

type ProjectAvatarSize = "xs" | "sm" | "md" | "lg";

const artworkCache = new Map<string, "image" | "fallback">();

type ProjectAvatarProps = {
  projectId: string;
  name: string;
  size?: ProjectAvatarSize;
};

/**
 * Renders the project's real discovered icon from `/project-icon`, falling back cleanly
 * to the exact same FNV-1a colored letter monogram used by `Homepage`.
 */
export function ProjectAvatar({
  projectId,
  name,
  size = "md",
}: ProjectAvatarProps) {
  const [status, setStatus] = useState<"image" | "fallback">(
    () => artworkCache.get(projectId) ?? "image",
  );

  useEffect(() => {
    setStatus(artworkCache.get(projectId) ?? "image");
  }, [projectId]);

  const colorIdx = projectMonogramColor(name);
  const letter = projectMonogramLetter(name);
  const sizeClass = `cc-proj-avatar-${size}`;

  if (status === "fallback") {
    return (
      <span
        aria-hidden="true"
        data-project-monogram={colorIdx}
        data-letter={letter}
        className={`cc-proj-avatar cc-proj-monogram cc-proj-mono-${colorIdx} ${sizeClass}`}
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      className={`cc-proj-avatar cc-proj-avatar-img-wrap ${sizeClass}`}
    >
      <img
        alt=""
        src={buildProjectIconUrl(projectId)}
        className="cc-proj-avatar-img"
        loading="lazy"
        decoding="async"
        draggable={false}
        onLoad={() => {
          artworkCache.set(projectId, "image");
        }}
        onError={() => {
          artworkCache.set(projectId, "fallback");
          setStatus("fallback");
        }}
      />
    </span>
  );
}
