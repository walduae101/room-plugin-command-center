// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { installTestPluginRuntime, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { isolated } from "../src/shared/isolated";
import { emptyBoardSnapshot, type ProjectProfile } from "../src/shared/ui-model";
import { makeProject, makeTask } from "./shell-fixture";
import { RTL } from "./toast-fixture";

installTestPluginRuntime();
const { ProjectManagerModal } = await import("../src/app/ProjectManagerModal");
const { applySnapshot, resetUiStateForTest, SETTLE_MS } = await import("../src/app/store");
const { keptState } = await import("../src/app/ui");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetUiStateForTest();
  keptState.clear();
});

type Locale = "ar" | "en";
type Rpc = Record<string, (input: never) => unknown>;
const mine = [makeProject("a", "A", { sourcePath: "C:\\projects\\a" }), makeProject("b", "B", { sourcePath: "C:\\projects\\b" })];
const boardOf = (projects: ProjectProfile[]) => ({ ...emptyBoardSnapshot(), projects });
/** What the server says in its own words. Without a code nothing came back at all. */
const refusal = (text: string, code = "handler_error") => Object.assign(new Error(text), { code });
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 10))));

/** One of the windows about a project, on a stand-in of the server. */
function open(mode: "import_github" | "edit" | "delete", { project = null as ProjectProfile | null, projects = mine, locale = "en" as Locale, rpc = {} as Rpc } = {}) {
  const [onClose, onAdded, onPasteLink, onWhenAsked, onGone] = [vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn()];
  const props = { mode, project, projects, locale, onClose, onAdded, onPasteLink, onWhenAsked, onGone };
  const slot = renderSlot({ component: ProjectManagerModal } as never, props as never, { pluginId: "executive-center", rpc: rpc as never });
  const view = within(document.body);
  const button = (name: string | RegExp) => view.getByRole<HTMLButtonElement>("button", { name });
  const field = (name: string | RegExp) => view.getByRole<HTMLInputElement>("textbox", { name });
  const write = (name: string | RegExp, value: string) => fireEvent.change(field(name), { target: { value } });
  const press = async (name: string | RegExp) => {
    fireEvent.click(button(name));
    await settle();
  };
  const calls = (method: string) => slot.inspection.rpcCalls.filter((c) => c.method === method).map((c) => c.input);
  const problem = () => view.queryByRole("alert")?.textContent ?? null;
  const window = () => view.getByRole("dialog");
  const show = (isOpen: boolean) => slot.rerender(isOpen ? <ProjectManagerModal {...props} /> : <></>);
  return { view, button, field, write, press, calls, problem, window, show, onClose, onAdded, onPasteLink, onGone };
}

describe("projects from his GitHub account", () => {
  type Asked = { fullName: string; name?: string; customDirName?: string };
  type Answer = { status: string; projectId: string | null; message: string };
  const repo = (fullName: string, more = {}) => {
    const [owner, name] = fullName.split("/") as [string, string];
    return { fullName, owner, name, description: "", cloneUrl: `https://github.com/${fullName}.git`, archived: false, alreadyImportedProjectId: null, ...more };
  };
  const signedIn = { ghInstalled: true, gitInstalled: true, authenticated: true, login: "acme", name: null, error: null };

  /** `copy`: what the server does with one of them. Without it, it becomes a project. */
  async function fromAccount({
    repos = [] as Array<string | ReturnType<typeof repo>>,
    account = {},
    copy = (_: Asked) => ({}) as Partial<Answer> | Promise<Partial<Answer>>,
    projects = mine,
    ...options
  }) {
    const asked: Array<{ parentDirectory?: string; repos: Asked[] }> = [];
    let board = projects;
    const w = open("import_github", {
      ...options,
      projects,
      rpc: {
        scanGithubRepos: () => ({ account: { ...signedIn, ...account }, repos: repos.map((r) => (typeof r === "string" ? repo(r) : r)) }),
        importGithubProjects: async (input: (typeof asked)[number]) => {
          asked.push(input);
          // The server refuses more than this in one call.
          if (input.repos.length > 25) throw refusal("At most 25 repositories");
          const results = [];
          for (const r of input.repos) {
            const made = { fullName: r.fullName, name: r.name, targetPath: "", status: "imported", projectId: `proj_${r.fullName}`, message: "Copied and added as a project.", ...(await copy(r)) };
            if (made.projectId && !board.some((p) => p.projectId === made.projectId)) board = [...board, makeProject(made.projectId, made.name ?? "")];
            results.push(made);
          }
          return { results, importedCount: 0, linkedCount: 0, skippedCount: 0, failedCount: 0, snapshot: boardOf(board) };
        },
        holdOwnerAction: () => ({ outcome: "held", snapshot: boardOf(board) }),
        ...options.rpc,
      },
    });
    await settle();
    const box = (name: string | RegExp) => w.view.getByRole("checkbox", { name });
    const boxes = () => w.view.queryAllByRole("checkbox").map((b) => b.textContent);
    const chosen = () => w.view.queryAllByRole("checkbox", { checked: true }).map((b) => b.textContent);
    return { ...w, asked, box, boxes, chosen, repos: () => asked.flatMap((c) => c.repos) };
  }
  type Options = { locale?: Locale; rpc?: Rpc };

  it("takes a list of any length, says which one it copies, goes on after a failure and tries only that one again", async () => {
    const names = [...Array.from({ length: 38 }, (_, i) => `acme/repo-${i + 1}`), "acme/shared", "beta/shared"];
    let copyFirst = () => {};
    const firstCopy = new Promise<void>((done) => (copyFirst = done));
    let isDown = true;
    const w = await fromAccount({
      repos: names,
      copy: async ({ fullName }) => {
        if (fullName === "acme/repo-1") await firstCopy;
        if (fullName === "acme/repo-7" && isDown) throw new TypeError("Failed to fetch");
        return {};
      },
    });
    await w.press("Choose all");
    await w.press("Add 40 projects");
    expect(w.view.getByRole("status").textContent).toBe("Copying 1 of 40: repo-1");
    copyFirst();
    await waitFor(() => expect(w.view.getByRole("listitem")).toBeTruthy(), { timeout: 20_000 });

    expect(w.repos().map((r) => r.fullName)).toEqual(names);
    // The screen offers no choice of mode, so it must not send one.
    expect(w.asked.some((c) => "autonomyMode" in c)).toBe(false);
    expect(new Set(w.asked.map((c) => c.parentDirectory))).toEqual(new Set(["C:\\projects"]));
    // Same name, two owners: each gets its own folder and a name the owner can tell apart.
    expect(w.repos().slice(-2)).toMatchObject([
      { name: "acme-shared", customDirName: "acme-shared" },
      { name: "beta-shared", customDirName: "beta-shared" },
    ]);
    // Only what did not work is left, without the browser's own error text.
    expect(w.view.getByRole("listitem").textContent).toMatch(/^acme\/repo-7The connection dropped .*may still be running/);
    expect(w.window().textContent).not.toMatch(/fetch/i);
    expect(w.onAdded).not.toHaveBeenCalled();

    isDown = false;
    await w.press("Try again");
    await waitFor(() => expect(w.onAdded).toHaveBeenCalledTimes(1));
    expect(w.repos().map((r) => r.fullName)).toEqual([...names, "acme/repo-7"]);
  });

  it("stops at a problem that would hit every project, and keeps the list and his choice", async () => {
    const copy = vi.fn(async () => {
      throw refusal("Git is not installed on this computer.");
    });
    const w = await fromAccount({ repos: ["acme/one", "acme/two", "acme/three"], copy });
    fireEvent.click(w.box("one"));
    fireEvent.click(w.box("three"));
    await w.press("Add 2 projects");
    expect(w.problem()).toBe("Git is not installed on this computer.");
    expect(copy).toHaveBeenCalledTimes(1);
    expect(w.boxes()).toEqual(["one", "two", "three"]);
    expect(w.chosen()).toEqual(["one", "three"]);
    expect(w.button("Add 2 projects").disabled).toBe(false);
  });

  it.each([
    ["the GitHub program is missing", "en", false, /because the GitHub program is not installed on your computer/],
    ["the GitHub program is missing", "ar", false, /لأن برنامج GitHub غير مثبّت على الكمبيوتر/],
    // The server says by itself when there is no connection, so nobody is sent to look for one here.
    ["nobody is signed in to GitHub", "en", true, /^Your GitHub account could not be opened\. Sign in to GitHub on your computer\.$/],
    ["nobody is signed in to GitHub", "ar", true, /^تعذّر فتح حسابك في GitHub\. سجّل الدخول إليه على الكمبيوتر\.$/],
  ] as const)("says what to do when %s, and a link still works (%s)", async (_label, locale, ghInstalled, text) => {
    const w = await fromAccount({ locale, account: { ghInstalled, authenticated: false, login: null } });
    const ar = locale === "ar";
    expect(w.problem()).toMatch(text);
    fireEvent.click(w.button(ar ? "الصق رابطاً" : "Paste a link"));
    expect(w.onPasteLink).toHaveBeenCalledTimes(1);
    // He has signed in meanwhile.
    await w.press(ar ? "حاول مرة أخرى" : "Try again");
    expect(w.calls("scanGithubRepos")).toHaveLength(2);
  });

  it("no answer at all is told in plain words, and the next try shows the list", async () => {
    let isDown = true;
    const w = await fromAccount({
      rpc: {
        scanGithubRepos: () => {
          if (isDown) throw new TypeError("Failed to fetch");
          return { account: signedIn, repos: [repo("acme/one")] };
        },
      },
    } as Options);
    expect(w.problem()).toBe("No answer from Cloudroom. Check the connection and try again.");
    isDown = false;
    await w.press("Try again");
    expect(w.problem()).toBeNull();
    expect(w.boxes()).toEqual(["one"]);
  });

  it("one alone is a new project like any other: he can take it back, and the team reads what it is for", async () => {
    const w = await fromAccount({ repos: ["acme/nova", "acme/shared", "beta/shared"] });
    expect(w.button("Choose at least one").disabled).toBe(true);
    fireEvent.click(w.box("nova"));
    await w.press("Add 1 project");
    expect(w.calls("holdOwnerAction")).toMatchObject([{ kind: "new_project", text: "https://github.com/acme/nova" }]);
    expect(w.onAdded).toHaveBeenCalledTimes(1);
    expect(w.asked).toEqual([]);
  });

  it("one whose name another owner uses as well gets a name of its own, and the folder he chose", async () => {
    const w = await fromAccount({ repos: ["acme/shared", "beta/shared"] });
    fireEvent.click(w.box("beta/shared"));
    await w.press("Change");
    w.write("Folder to save them in", "E:\\mine");
    await w.press("Add 1 project");
    expect(w.calls("holdOwnerAction")).toMatchObject([{ kind: "new_project", text: "https://github.com/beta/shared", name: "beta-shared", parentFolder: "E:\\mine" }]);
  });

  it("what is refused for one alone is said in the window, and his choice stays", async () => {
    const w = await fromAccount({
      repos: ["acme/nova"],
      rpc: {
        holdOwnerAction: () => {
          throw refusal("Git is not installed on this computer.");
        },
      },
    });
    fireEvent.click(w.box("nova"));
    await w.press("Add 1 project");
    expect(w.problem()).toBe("Git is not installed on this computer.");
    expect(w.chosen()).toEqual(["nova"]);
    expect(w.onAdded).not.toHaveBeenCalled();
  });

  it("names what he has already, a hidden one too, and offers only the rest", async () => {
    const w = await fromAccount({
      projects: [...mine, makeProject("n", "Nova"), makeProject("t", "Atlas", { hidden: true })],
      repos: [repo("acme/nova", { alreadyImportedProjectId: "n" }), repo("acme/atlas", { alreadyImportedProjectId: "t" }), "acme/shop", repo("acme/old", { archived: true })],
    });
    expect(w.boxes()).toEqual(["shop", "old"]);
    expect(within(w.view.getByRole("group", { name: "Archived" })).getAllByRole("checkbox")).toHaveLength(1);
    expect(w.window().textContent).toContain("You already have: nova, atlas (hidden)");
  });

  it("a project that stays hidden is not called added", async () => {
    const w = await fromAccount({
      projects: [...mine, makeProject("t", "Atlas", { hidden: true })],
      repos: ["acme/nova", "acme/atlas"],
      copy: ({ fullName }) => (fullName === "acme/atlas" ? { status: "linked_existing", projectId: "t", message: "This project is hidden." } : {}),
    });
    fireEvent.click(w.box("nova"));
    fireEvent.click(w.box("atlas"));
    await w.press("Add 2 projects");
    expect(w.view.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["acme/atlasThis project is hidden."]);
    expect(w.onAdded).not.toHaveBeenCalled();
  });

  it("asks for no folder when no project of his says where they are kept: the server knows a place", async () => {
    const w = await fromAccount({ projects: [], repos: ["acme/one", "acme/two"] });
    fireEvent.click(w.box("one"));
    fireEvent.click(w.box("two"));
    expect(w.window().textContent).toContain("Saved in the Projects folder on your computer");
    await w.press("Add 2 projects");
    expect(w.asked).toHaveLength(2);
    expect(w.asked.some((c) => "parentDirectory" in c)).toBe(false);
    expect(w.onAdded).toHaveBeenCalledTimes(1);
  });

  it("saves them in the folder that he chooses", async () => {
    const w = await fromAccount({ projects: [], repos: ["acme/one", "acme/two"], rpc: { pickProjectFolder: () => ({ path: "E:\\mine", hostId: "h" }) } });
    fireEvent.click(w.box("one"));
    fireEvent.click(w.box("two"));
    await w.press("Change");
    expect(document.activeElement).toBe(w.field("Folder to save them in"));
    await w.press("Choose a folder");
    await w.press("Add 2 projects");
    expect(w.asked.map((c) => c.parentDirectory)).toEqual(["E:\\mine", "E:\\mine"]);
    expect(w.onAdded).toHaveBeenCalledTimes(1);
  });

  it("goes on while the window is closed, and shows where it is when he opens it again", async () => {
    const said = vi.spyOn(toast, "error").mockReturnValue(1);
    const copies: Array<(result: Partial<Answer>) => void> = [];
    const w = await fromAccount({ repos: ["acme/one", "acme/two", "acme/three"], copy: () => new Promise((done) => copies.push(done)) });
    for (const name of ["one", "two", "three"]) fireEvent.click(w.box(name));
    await w.press("Add 3 projects");
    w.show(false);
    copies[0]!({ status: "failed", projectId: null, message: "This folder is in use." });
    await settle();
    w.show(true);
    await settle();
    expect(w.view.getByRole("status").textContent).toBe("Copying 2 of 3: two");
    // Nothing starts twice while it goes on.
    fireEvent.submit(document.querySelector("form")!);
    await settle();
    expect(w.asked).toHaveLength(2);

    w.show(false);
    copies[1]!({});
    await settle();
    copies[2]!({});
    await settle();
    // It ends while he does something else, so he hears of it, and the reason waits in the window.
    expect(said.mock.calls).toEqual([['Not all projects were added. Open "Choose from your GitHub account" to see why.']]);
    w.show(true);
    await settle();
    expect(w.view.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["acme/oneThis folder is in use."]);

    // He has read it: the next time he sees the list again.
    fireEvent.click(w.button("Close"));
    w.show(false);
    w.show(true);
    await settle();
    expect(w.boxes()).toEqual(["one", "two", "three"]);
  });

  it("a long list is searched while he writes, and what he chose stays chosen", async () => {
    const w = await fromAccount({
      repos: [repo("acme/shop", { description: "متجر أحذية" }), ...["b", "c", "d", "e", "f", "g"].map((n) => `acme/${n}`)],
    });
    fireEvent.click(w.box("c"));
    const search = w.view.getByRole("searchbox", { name: "Search by name" });
    fireEvent.change(search, { target: { value: "احذيه" } });
    expect(w.boxes()).toEqual(["shopمتجر أحذية"]);
    // This key searches on a phone. It adds nothing.
    expect(fireEvent.keyDown(search, { key: "Enter" })).toBe(false);
    fireEvent.click(w.box(/^shop/));
    fireEvent.change(search, { target: { value: "nothing like this" } });
    expect(w.boxes()).toEqual([]);
    expect(w.view.getByRole("status").textContent).toBe("Nothing found. Try another word.");
    fireEvent.change(search, { target: { value: "" } });
    expect(w.chosen()).toEqual(["shopمتجر أحذية", "c"]);
    expect(w.button("Add 2 projects")).toBeTruthy();
  });

  it("a short list has no search, and one press takes or leaves all of a long one", async () => {
    const short = await fromAccount({ repos: ["acme/a", "acme/b"] });
    expect(short.view.queryByRole("searchbox")).toBeNull();
    expect(short.view.queryByRole("button", { name: "Choose all" })).toBeNull();
    cleanup();
    const long = await fromAccount({ repos: [...["a", "b", "c", "d", "e", "f"].map((n) => `acme/${n}`), repo("acme/old", { archived: true })] });
    await long.press("Choose all");
    // What he has put away on GitHub he takes one by one.
    expect(long.chosen()).toEqual(["a", "b", "c", "d", "e", "f"]);
    await long.press("Choose none");
    expect(long.chosen()).toEqual([]);
  });

  it.each([
    ["is empty", "en", [], "There are no projects in your GitHub account."],
    ["is empty", "ar", [], "لا مشاريع في حسابك على GitHub."],
    ["is here already", "en", [repo("acme/a", { alreadyImportedProjectId: "a" })], "Everything in your GitHub account is here already."],
    ["is here already", "ar", [repo("acme/a", { alreadyImportedProjectId: "a" })], "كل ما في حسابك على GitHub موجود هنا."],
  ] as const)("an account that %s leads to a link (%s)", async (_label, locale, repos, text) => {
    const w = await fromAccount({ locale, repos: [...repos] });
    expect(w.view.getByRole("status").textContent).toBe(text);
    fireEvent.click(w.button(locale === "ar" ? "الصق رابطاً" : "Paste a link"));
    expect(w.onPasteLink).toHaveBeenCalledTimes(1);
  });

  it("stays one window from the first moment to the last, so his place in it is never lost", async () => {
    let read = (_: object) => {};
    const w = await fromAccount({ rpc: { scanGithubRepos: () => new Promise((done) => (read = done)) } } as Options);
    const window = w.window();
    expect(w.view.getByRole("status").textContent).toBe("Reading your GitHub account…");
    expect(window.contains(document.activeElement)).toBe(true);
    read({ account: signedIn, repos: [repo("acme/one"), repo("acme/two")] });
    await settle();
    for (const name of ["one", "two"]) {
      w.box(name).focus();
      fireEvent.click(w.box(name));
    }
    expect(document.activeElement).toBe(w.box("two"));
    expect(w.window()).toBe(window);
  });

  it("asks before it throws away what he chose, and closes at once when he chose nothing", async () => {
    const w = await fromAccount({ repos: ["acme/one", "acme/two"] });
    fireEvent.click(w.box("one"));
    fireEvent.click(w.button("Close"));
    expect(w.onClose).not.toHaveBeenCalled();
    // What he has chosen stays with the bright button of the question.
    expect(w.button("Keep editing").className).toContain("cc-answer-main");
    fireEvent.click(w.button("Keep editing"));
    fireEvent.click(w.box("one"));
    fireEvent.click(w.button("Close"));
    expect(w.onClose).toHaveBeenCalledTimes(1);
  });
});

describe("changing a project", () => {
  const project = makeProject("p", "Nova", { sourcePath: "C:\\projects\\nova" });
  const edit = (rpc: Rpc = {}, more: Partial<ProjectProfile> = {}, locale: Locale = "en") =>
    open("edit", { project: { ...project, ...more }, locale, rpc: { manageCloudroomProject: () => ({ snapshot: boardOf(mine) }), ...rpc } });

  it("sends only what he changed", async () => {
    const w = edit();
    w.write("Name", "  Nova 2 ");
    await w.press("Save");
    expect(w.calls("manageCloudroomProject")).toEqual([{ projectId: "p", name: "Nova 2" }]);
    expect(w.onClose).toHaveBeenCalledTimes(1);
  });

  it("folder and link are his to change, and a link can be taken away", async () => {
    const w = edit({ pickProjectFolder: () => ({ path: "E:\\nova", hostId: "h" }) }, { gitRemoteUrl: "https://github.com/acme/nova" });
    await w.press("Choose a folder");
    expect(w.field("Its folder on your computer").value).toBe("E:\\nova");
    w.write("GitHub link (optional)", "");
    await w.press("Save");
    expect(w.calls("manageCloudroomProject")).toEqual([{ projectId: "p", directoryPath: "E:\\nova", gitRemoteUrl: "" }]);
  });

  it("closes without a word when he changed nothing", async () => {
    const w = edit();
    w.write("Name", "Nova ");
    await w.press("Save");
    expect(w.calls("manageCloudroomProject")).toEqual([]);
    expect(w.onClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["en", "Name", "Write the name of the project."],
    ["en", "Its folder on your computer", "Write the folder of the project."],
    ["ar", "الاسم", "اكتب اسم المشروع."],
    ["ar", "مجلده على الكمبيوتر", "اكتب مجلد المشروع."],
  ] as const)("asks for what is missing instead of leaving it out in silence (%s: %s)", async (locale, name, text) => {
    const w = edit({}, {}, locale);
    w.write(name, "  ");
    await w.press(locale === "ar" ? "احفظ" : "Save");
    expect(w.problem()).toBe(text);
    expect(w.calls("manageCloudroomProject")).toEqual([]);
    expect(w.onClose).not.toHaveBeenCalled();
    w.write(name, "x");
    expect(w.problem()).toBeNull();
  });

  it("a project that has no folder yet can still get a new name", async () => {
    const w = edit({}, { sourcePath: null });
    w.write("Name", "Nova 2");
    await w.press("Save");
    expect(w.calls("manageCloudroomProject")).toEqual([{ projectId: "p", name: "Nova 2" }]);
  });

  it("says in the window what did not work, and his words stay", async () => {
    const w = edit({
      manageCloudroomProject: () => {
        throw refusal('This folder already belongs to the project "Atlas".');
      },
    });
    w.write("Its folder on your computer", "C:\\projects\\atlas");
    await w.press("Save");
    expect(w.problem()).toBe('This folder already belongs to the project "Atlas".');
    expect(w.field("Its folder on your computer").value).toBe("C:\\projects\\atlas");
    expect(w.onClose).not.toHaveBeenCalled();
  });

  it("paths and links read from the left, also in Arabic", () => {
    const w = edit({}, { name: "متجر" }, "ar");
    expect(w.field("الاسم").dir).toBe("rtl");
    expect(w.field("مجلده على الكمبيوتر").dir).toBe("ltr");
    expect(w.field("رابط GitHub (اختياري)").dir).toBe("ltr");
  });
});

describe("deleting a project", () => {
  const project = makeProject("p", "Nova", { sourcePath: "C:\\projects\\nova", gitRemoteUrl: "https://github.com/acme/nova" });
  const remove = (more: Partial<ProjectProfile> = {}, locale: Locale = "en", rpc: Rpc = {}) =>
    open("delete", { project: { ...project, ...more }, locale, rpc: { deleteCloudroomProject: () => ({ snapshot: boardOf(mine) }), ...rpc } });
  /** Each line of the text on its own. */
  const paragraphs = (w: ReturnType<typeof open>) => {
    for (const br of w.window().querySelectorAll("br")) br.replaceWith("\n");
    return [...w.window().querySelectorAll("p")].flatMap((p) => p.textContent!.split("\n"));
  };

  it("says exactly what goes and what stays", () => {
    expect(paragraphs(remove())).toEqual([
      "Deleted for good: all chats of Nova in Cloudroom, its goal, tasks and results, what the team learned about it, the files you attached to it, and the safety copies kept here.",
      "The files in its folder stay on your computer, and its copy on GitHub stays.",
      "C:\\projects\\nova",
    ]);
    cleanup();
    expect(paragraphs(remove({}, "ar"))).toEqual([
      "يُحذف ولا يعود: محادثات Nova كلها في Cloudroom، وهدفه ومهامه ونتائجه وما تعلّمه الفريق عنه، والملفات التي أرفقتها به، ونسخ الأمان المحفوظة هنا.",
      "وتبقى ملفات مجلده على الكمبيوتر، ونسخته على GitHub.",
      "C:\\projects\\nova",
    ]);
    expect(document.querySelector("bdi[dir=ltr]")!.textContent).toBe("C:\\projects\\nova");
  });

  it.each([
    ["no copy anywhere", null, "The files in its folder stay on your computer."],
    ["a copy that is not on GitHub", "https://example.org/nova.git", "The files in its folder stay on your computer, and its copy online stays."],
  ])("promises no copy that he does not have: %s", (_label, gitRemoteUrl, text) => {
    expect(paragraphs(remove({ gitRemoteUrl }))[1]).toBe(text);
  });

  it("only the name of the project deletes it, and Enter is not enough", async () => {
    const w = remove();
    const confirm = /^To confirm, type the name of the project/;
    for (const wrong of ["", "nova", "Nov", "Nova 2"]) {
      w.write(confirm, wrong);
      expect(w.button("Delete permanently").disabled).toBe(true);
      fireEvent.submit(document.querySelector("form")!);
    }
    expect(w.calls("deleteCloudroomProject")).toEqual([]);
    w.write(confirm, " Nova ");
    await w.press("Delete permanently");
    expect(w.calls("deleteCloudroomProject")).toEqual([{ projectId: "p", confirmName: "Nova" }]);
    expect(w.onGone).toHaveBeenCalledWith("p");
  });

  it.each([
    ["en", `${isolated("Nova")} is deleted`, "Done"],
    ["ar", `حُذف ${isolated("Nova")}`, "تم"],
  ] as const)("says that it is deleted, and closes when he has read it (%s)", async (locale, heading, done) => {
    const w = remove({}, locale);
    w.write(/^To confirm|^للتأكيد/, "Nova");
    await w.press(locale === "ar" ? "حذف المشروع نهائياً" : "Delete permanently");
    expect(within(w.window()).getByRole("heading").textContent).toBe(heading);
    expect(w.view.queryByRole("textbox")).toBeNull();
    expect(w.onClose).not.toHaveBeenCalled();
    await w.press(done);
    expect(w.onClose).toHaveBeenCalledTimes(1);
  });

  describe("a project in which nothing was finished and nothing waits", () => {
    const board = (stage: "backlog" | "doing" | "review" | "done" | null, more = {}) =>
      applySnapshot({ ...boardOf([project, ...mine]), tasks: stage ? [makeTask("t", "p", "The map", { stage, ...more })] : [] });

    it.each([null, "backlog", "doing"] as const)("is deleted with one press, without its name (%s)", async (stage) => {
      board(stage);
      const w = remove();
      expect(w.view.queryByRole("textbox")).toBeNull();
      await w.press("Delete permanently");
      expect(w.calls("deleteCloudroomProject")).toEqual([{ projectId: "p", confirmName: "Nova" }]);
      expect(w.view.getByRole("heading").textContent).toContain("is deleted");
    });

    it.each([
      ["work is finished", "done", {}],
      ["the manager looks at work that the team has finished", "review", { reviewLane: "gm" }],
      ["finished work waits for him", "review", { reviewLane: "owner" }],
      ["a step that only he can do waits", "backlog", { ownerKind: "human" }],
    ] as const)("keeps its name for the others: %s", (_label, stage, more) => {
      board(stage, more);
      const w = remove();
      expect(w.field(/^To confirm/)).toBeTruthy();
      expect(w.button("Delete permanently").disabled).toBe(true);
    });

    it("the second click of a double click on the menu deletes nothing", async () => {
      board(null);
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
      const w = remove();
      fireEvent.click(w.button("Delete permanently"), { detail: 2 });
      await settle();
      expect(w.calls("deleteCloudroomProject")).toEqual([]);
      now.mockReturnValue(1_000 + SETTLE_MS);
      fireEvent.click(w.button("Delete permanently"), { detail: 1 });
      await settle();
      expect(w.calls("deleteCloudroomProject")).toHaveLength(1);
    });
  });

  it("says in the window what did not work, and the project is not called deleted", async () => {
    const w = remove({}, "ar", {
      deleteCloudroomProject: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    w.write(/^للتأكيد، اكتب اسم المشروع/, "Nova");
    await w.press("حذف المشروع نهائياً");
    expect(w.problem()).toBe("لم يصل رد من Cloudroom. تأكد من الاتصال ثم حاول مرة أخرى.");
    expect(w.onGone).not.toHaveBeenCalled();
    expect(w.onClose).not.toHaveBeenCalled();
    expect(w.button("حذف المشروع نهائياً").disabled).toBe(false);
  });

  it("hiding it instead leaves its page like deleting does, and deletes nothing", async () => {
    const said = vi.spyOn(toast, "success").mockReturnValue("id");
    const w = remove({}, "ar", { manageCloudroomProject: () => ({ snapshot: boardOf(mine), stoppedAgents: 2 }) });
    await w.press("إخفاء المشروع بدلاً من الحذف");
    expect(w.calls("manageCloudroomProject")).toEqual([{ projectId: "p", hidden: true }]);
    expect(w.calls("deleteCloudroomProject")).toEqual([]);
    expect(said.mock.calls).toEqual([["أُخفي «Nova» وتوقف عمله مؤقتاً. محادثاته وبياناته محفوظة. عدد الوكلاء الذين أُوقفوا: 2.", RTL]]);
    expect(w.onGone).toHaveBeenCalledWith("p");
    expect(w.onClose).toHaveBeenCalledTimes(1);
  });

  it("a project that could not be hidden stays open, and he reads why in the window", async () => {
    const w = remove({}, "en", {
      manageCloudroomProject: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    await w.press("Hide instead (safe)");
    expect(w.problem()).toBe("No answer from Cloudroom. Check the connection and try again.");
    expect(w.onGone).not.toHaveBeenCalled();
    expect(w.onClose).not.toHaveBeenCalled();
  });

  it("the way out is not beside the button that deletes", () => {
    const w = remove();
    const [gone, hidden] = [w.button("Delete permanently"), w.button("Hide instead (safe)")];
    expect(gone.compareDocumentPosition(hidden) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(hidden.parentElement!.className).toBe("cc-project-instead");
    expect(hidden.parentElement!.contains(gone)).toBe(false);
  });

  it.each([
    ["en", "Nova no longer exists in Cloudroom. What is left of it here is deleted for good: its goal, tasks", "Hide instead (safe)"],
    ["ar", "لم يعد Nova موجوداً في Cloudroom. يُحذف ما بقي منه هنا ولا يعود: هدفه ومهامه", "إخفاء المشروع بدلاً من الحذف"],
  ] as const)("a project that is gone from Cloudroom has no chats to lose and nothing to hide (%s)", (locale, text, hide) => {
    const w = remove({ pausedByOwner: true, pauseReason: "removed" }, locale);
    expect(paragraphs(w)[0]).toContain(text);
    expect(w.view.queryByRole("button", { name: hide })).toBeNull();
  });
});

describe("a phone with an open keyboard", () => {
  /** What a phone tells the page about the part that is still seen. */
  function phone() {
    const view = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0, scale: 1 });
    vi.stubGlobal("visualViewport", view);
    return (part: Partial<{ height: number; offsetTop: number; scale: number }>, event = "resize") =>
      act(() => {
        Object.assign(view, part);
        view.dispatchEvent(new Event(event));
      });
  }
  afterEach(() => vi.unstubAllGlobals());
  const room = () => document.querySelector<HTMLElement>(".cc-modal-backdrop")!.style.paddingBlock;

  it("the window stands above the keyboard, and comes down with it", () => {
    const sees = phone();
    open("edit", { project: mine[0]! });
    expect(room()).toBe("");
    sees({ height: window.innerHeight - 300 });
    expect(room()).toBe("0px 300px");
    // The phone has pushed the page up to show the field.
    sees({ offsetTop: 40 }, "scroll");
    expect(room()).toBe("40px 260px");
    sees({ height: window.innerHeight, offsetTop: 0 });
    expect(room()).toBe("");
  });

  it("the field that he touched comes back into sight when the keyboard is there, and later scrolling is his own", () => {
    const shown: string[] = [];
    Element.prototype.scrollIntoView = function () {
      shown.push(this.id);
    };
    onTestFinished(() => void delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView);
    const sees = phone();
    const w = open("edit", { project: mine[0]! });
    act(() => w.field("GitHub link (optional)").focus());
    expect(shown).toEqual([]);
    sees({ height: window.innerHeight - 300 });
    expect(shown).toEqual(["cc-project-link"]);
    sees({ offsetTop: 40 }, "scroll");
    sees({ height: window.innerHeight, offsetTop: 0 });
    expect(shown).toEqual(["cc-project-link"]);
  });

  it("a page that he made larger with his fingers is not a keyboard", () => {
    const sees = phone();
    open("edit", { project: mine[0]! });
    sees({ height: window.innerHeight / 2, offsetTop: 100, scale: 2 });
    expect(room()).toBe("");
  });

  it("nothing listens any more once the window is closed", () => {
    const sees = phone();
    const w = open("edit", { project: mine[0]! });
    const stopped = vi.spyOn(window.visualViewport!, "removeEventListener");
    w.show(false);
    expect(stopped.mock.calls.map(([event]) => event).sort()).toEqual(["resize", "scroll"]);
    sees({ height: 100 });
  });
});
