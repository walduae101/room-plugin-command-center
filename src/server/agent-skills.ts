import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { PUBLIC_SKILLS, skillName, type PublicSkill } from "../shared/agent-skills";

/** The public skills this computer does not have. One of the same name from another place counts. Null: not read. */
export async function missingSkills(room: RoomPluginApi): Promise<PublicSkill[] | null> {
  try {
    // Cloudroom lists skills for a project. The ones of the whole computer are the same in each.
    const projects = await room.sdk.projects.list({ includePersonal: true });
    const place = projects.find((p) => p.kind === "personal") ?? projects[0];
    if (!place) return null;
    const { skills } = await room.sdk.skills.list({ projectId: place.id, environmentId: null });
    const has = new Set(skills.map((skill) => skill.name));
    return PUBLIC_SKILLS.filter((id) => !has.has(skillName(id)));
  } catch {
    return null;
  }
}

export async function installSkill(room: RoomPluginApi, id: PublicSkill): Promise<boolean> {
  try {
    return (await room.sdk.skills.registry.install({ registrySkillId: id })).ok;
  } catch (error) {
    room.log.warn(`Skill ${id} was not installed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
