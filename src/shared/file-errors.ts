/**
 * Why a local file or a link could not be opened or read. The server puts the code in front of its
 * own words ("FILE_NOT_FOUND: File not found on disk."); `src/app/owner-errors.ts` explains each
 * code to the owner in his language.
 */
export type FileErrorCode =
  | "FILE_PATH_INVALID"
  | "FILE_OUTSIDE_PROJECTS"
  | "FILE_PROTECTED"
  | "FILE_NOT_FOUND"
  | "FILE_TYPE_NOT_SHOWN"
  | "FILE_UNREADABLE"
  | "LINK_NOT_A_WEB_PAGE"
  | "LINK_TARGET_UNKNOWN";

export function fileError(code: FileErrorCode, detail: string): string {
  return `${code}: ${detail}`;
}
