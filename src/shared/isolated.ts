import { detectFirstWordDir, shownTextDir } from "./text-dir";

/** A name inside a sentence. Whatever language it is in, the words around it stay in their places. */
export const isolated = (name: string): string =>
  // By itself a browser goes by the first letter, and an Arabic title can begin with an English name.
  `${shownTextDir(name, "ltr") === detectFirstWordDir(name, "ltr") ? "\u2068" : "\u2067"}${name}\u2069`;
