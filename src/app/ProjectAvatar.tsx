import { useEffect, useState } from "react";
import {
  buildProjectIconUrl,
  projectAccentHex,
  projectMonogramColor,
  projectMonogramLetter,
} from "../shared/project-identity";

export type ProjectAvatarSize = "xs" | "sm" | "md" | "lg";

const artworkCache = new Map<string, "image" | "fallback">();

/** Clear cached artwork status (used in tests). */
export function resetProjectAvatarCache(): void {
  artworkCache.clear();
}

type ProjectAvatarProps = {
  projectId: string;
  name: string;
  size?: ProjectAvatarSize;
  className?: string;
};

/**
 * Renders the project's real discovered icon from `/project-icon`, falling back cleanly
 * to the exact same FNV-1a colored letter monogram used by `Homepage`.
 */
export function ProjectAvatar({
  projectId,
  name,
  size = "md",
  className = "",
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
        className={`cc-proj-avatar cc-proj-monogram cc-proj-mono-${colorIdx} ${sizeClass} ${className}`.trim()}
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      className={`cc-proj-avatar cc-proj-avatar-img-wrap ${sizeClass} ${className}`.trim()}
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

/** Compact colored badge pairing a project's real icon/monogram with its name. */
export function ProjectBadge({
  projectId,
  name,
}: {
  projectId: string;
  name: string;
}) {
  const accent = projectAccentHex(name);
  return (
    <span
      className="cc-proj-badge"
      style={{ "--cc-proj-accent": accent } as React.CSSProperties}
    >
      <ProjectAvatar projectId={projectId} name={name} size="xs" />
      <span className="cc-proj-badge-name" dir="auto">{name}</span>
    </span>
  );
}
