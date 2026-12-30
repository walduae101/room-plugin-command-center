import { vi } from "vitest";
import { OWN_SKILLS } from "../src/shared/agent-skills";

/** The host reads the folder `skills/` when it loads the plugin. The one for tests has to be told. */
vi.mock("@cloudroom-dev/plugin-sdk/testing", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cloudroom-dev/plugin-sdk/testing")>();
  const createFakePluginHost: typeof real.createFakePluginHost = (options) => real.createFakePluginHost({ agentSkillIds: OWN_SKILLS, ...options });
  return { ...real, createFakePluginHost };
});
