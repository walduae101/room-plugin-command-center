import { readFileSync } from "node:fs";
import path from "node:path";
import { vi } from "vitest";
import { roomCli } from "../src/server/site-publisher";

type Page = { visibility: "public" | "private"; html: string };

/** Cloudroom's hosting the way `room-cli deploy` shows it. The real program is never started. */
export function stubHosting(pages: Record<string, Page> = {}) {
  const hosting = {
    pages: new Map(Object.entries(pages)),
    calls: [] as string[],
    /** By command: the words with which Cloudroom refuses it. */
    refuse: {} as Record<string, string>,
    /** Commands that answer "done" and change nothing. */
    idle: new Set<string>(),
    /** Commands that are carried out, but answer later than the plugin waits. */
    slow: new Set<string>(),
    afterUpload: null as null | (() => void),
    uploads: () => hosting.calls.filter((call) => call.startsWith("upload")),
  };
  const site = (slug: string) => ({
    slug,
    url: `https://${slug}.cloudroom.page`,
    visibility: hosting.pages.get(slug)!.visibility,
    status: "active",
    deployBytes: 2048,
  });

  const answer = (args: string[]): { json: unknown } | { refused: string } => {
    const command = path.isAbsolute(args[0]!) ? "upload" : args[0]!;
    const isPublic = args.includes("--public");
    const name = command === "upload" ? args[args.indexOf("--name") + 1]! : args[1]!;
    if (command === "list") {
      hosting.calls.push("list");
      return hosting.refuse.list ? { refused: hosting.refuse.list } : { json: { sites: [...hosting.pages.keys()].map(site) } };
    }
    hosting.calls.push([command, name, command === "rename" ? args[2] : "", isPublic ? "--public" : ""].filter(Boolean).join(" "));
    if (hosting.refuse[command]) return { refused: hosting.refuse[command]! };
    const page = hosting.pages.get(name);
    if (command === "upload") {
      // From Cloudroom's guide: new sites are private by default, existing sites keep their visibility on redeploy.
      hosting.pages.set(name, {
        visibility: page?.visibility ?? (isPublic ? "public" : "private"),
        html: readFileSync(path.join(args[0]!, "index.html"), "utf8"),
      });
      hosting.afterUpload?.();
      return { json: { site: site(name), files: 1 } };
    }
    if (!page) return { refused: `Site "${name}" was not found.` };
    if (hosting.idle.has(command)) return { json: { site: site(name), deleted: name } };
    if (command === "delete") {
      hosting.pages.delete(name);
      return { json: { deleted: name } };
    }
    if (command === "rename") {
      hosting.pages.delete(name);
      hosting.pages.set(args[2]!, page);
      return { json: { site: site(args[2]!) } };
    }
    if (command !== "public" && command !== "private") return { refused: `unknown command ${command}` };
    page.visibility = command;
    return { json: { site: site(name) } };
  };

  vi.spyOn(roomCli, "run").mockImplementation(async ([group, ...args]) => {
    if (group !== "deploy" || args.at(-1) !== "--json") throw new Error(`unexpected call: ${group} ${args.join(" ")}`);
    const result = answer(args.slice(0, -1));
    if (hosting.slow.has(path.isAbsolute(args[0]!) ? "upload" : args[0]!)) return { ok: false, stdout: "", stderr: "", timedOut: true };
    return "refused" in result
      ? { ok: false, stdout: "", stderr: `Error: ${result.refused}\n`, timedOut: false }
      : { ok: true, stdout: JSON.stringify(result.json, null, 2), stderr: "", timedOut: false };
  });
  return hosting;
}
