import { toast as hostToast, type ExternalToast } from "sonner";
import { shownTextDir } from "../shared/text-dir";

type Kind = "success" | "error" | "info" | "warning";

/**
 * The short messages stand in the area of Cloudroom, which runs from left to right in every language: one in
 * Arabic brings its own direction, else its full stop stands in front of it.
 */
const say =
  (kind: Kind) =>
  (text: string, more?: ExternalToast): string | number => {
    if (shownTextDir(text, "ltr") === "rtl") return hostToast[kind](text, { ...more, style: { ...more?.style, direction: "rtl" } });
    return more ? hostToast[kind](text, more) : hostToast[kind](text);
  };

export const toast = { success: say("success"), error: say("error"), info: say("info"), warning: say("warning") };
