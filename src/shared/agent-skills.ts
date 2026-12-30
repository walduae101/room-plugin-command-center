/** Skills in the folder `skills/` of this plugin. The agents of a project have them; other chats do not. */
export const OWN_SKILLS = ["free-assets-first", "ui-anti-slop", "workspace-hygiene"] as const;

const EMIL = "emilkowalski/skills";
/** Public skills for design, motion and wording. They stay with their authors and are installed only when he presses. */
export const PUBLIC_SKILLS = [
  `${EMIL}/animate-expo`,
  `${EMIL}/animation-vocabulary`,
  `${EMIL}/ask-emil`,
  `${EMIL}/ask-sonner`,
  `${EMIL}/break-ui`,
  `${EMIL}/choreograph`,
  `${EMIL}/emil-design-eng`,
  `${EMIL}/fix-layout-shift`,
  `${EMIL}/gestures`,
  `${EMIL}/improve-animations`,
  `${EMIL}/learn-taste`,
  `${EMIL}/mobile-native`,
  `${EMIL}/pick-ui-library`,
  `${EMIL}/prototype`,
  `${EMIL}/write-swift`,
  "pbakaus/impeccable/impeccable",
  "nextlevelbuilder/ui-ux-pro-max-skill/ui-ux-pro-max",
  "blader/humanizer/humanizer",
] as const;

export type PublicSkill = (typeof PUBLIC_SKILLS)[number];

/** "blader/humanizer/humanizer" is called "humanizer", and its page is github.com/blader/humanizer. */
export const skillName = (id: string): string => id.slice(id.lastIndexOf("/") + 1);
export const skillSource = (id: string): string => id.slice(0, id.lastIndexOf("/"));
