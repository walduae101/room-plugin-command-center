import { useRoomNavigate, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";

type FoundFile = { resolvedPath: string; line: number | null; previewHostId?: string };

/**
 * Shows a file in Cloudroom's own preview beside the board. False when that is not possible and
 * the caller has to show the file itself.
 */
export function openFilePreview(
  navigate: ReturnType<typeof useRoomNavigate>,
  file: FoundFile,
): boolean {
  if (!file.previewHostId) return false;
  // Still experimental in the SDK: another version of Cloudroom may not have it.
  return (
    navigate.experimental_openFilePreview?.({
      target: { kind: "host", hostId: file.previewHostId, path: file.resolvedPath },
      location: file.line ? { kind: "line", line: file.line, column: null } : null,
    }) ?? false
  );
}

/** The same for a file that is known by its path only, such as evidence and references. */
export function useFilePreview(projectId: string): (filePath: string) => Promise<boolean> {
  const navigate = useRoomNavigate();
  const rpc = useRpc<typeof rpcContract>();
  return async (filePath) => {
    try {
      const file = await rpc.call("resolveAndPreviewChatFile", {
        projectId,
        // A path, not a link: `%20` or `#L1` in a file name must not be read as a part of a link.
        href: encodeURIComponent(filePath),
        inspectOnly: true,
      });
      return file.ok && openFilePreview(navigate, file);
    } catch {
      return false;
    }
  };
}
