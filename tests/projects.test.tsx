// @vitest-environment jsdom
import Database from "better-sqlite3";
import { act, cleanup, configure, fireEvent, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { ProjectManagerModal } from "../src/app/ProjectManagerModal";
import { ProjectMergeModal } from "../src/app/ProjectMergeModal";
import { applySnapshot, resetUiStateForTest, setActiveTab, setSelectedProjectId } from "../src/app/store";
import { ExecutiveCenterDb } from "../src/server/db";
import { executeMergeProjects, previewMergeProjects } from "../src/server/project-merge";
import { RTL } from "./toast-fixture";

// The whole board is loaded and drawn here; a busy computer needs more than the default times.
vi.setConfig({ testTimeout: 90_000 });
configure({ asyncUtilTimeout: 15_000 });
// The windows are drawn into the page itself: one that a failed test left open would confuse the next.
afterEach(cleanup);

type Chat = { id: string; projectId: string; status?: string; archivedAt?: number | null };

function projectsDb(...names: string[]) {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects(names.map((name) => ({ id: `proj_${name.toLowerCase()}`, name })));
  return db;
}

/** A small Cloudroom: chats that can be listed in pages, moved, stopped and archived. */
function fakeRoom(chats: Chat[] = []) {
  return {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: {
      threads: {
        list: vi.fn(async (a: { projectId?: string; archived?: boolean; limit?: number; offset?: number }) =>
          chats
            .filter((c) => c.projectId === a.projectId && Boolean(c.archivedAt) === Boolean(a.archived))
            .slice(a.offset ?? 0, (a.offset ?? 0) + (a.limit ?? 100)),
        ),
        get: vi.fn(async ({ threadId }: { threadId: string }) =>
          chats.find((c) => c.id === threadId) ?? null,
        ),
        move: vi.fn(async ({ threadId, projectId }: { threadId: string; projectId: string }) => {
          const chat = chats.find((c) => c.id === threadId)!;
          if (chat.archivedAt) throw new Error("HTTP 409: Unarchive the thread, then move it.");
          chat.projectId = projectId;
          return { moved: true, previousPath: null };
        }),
        stop: vi.fn(async ({ threadId }: { threadId: string }) => {
          const chat = chats.find((c) => c.id === threadId);
          if (chat) chat.status = "idle";
          return { ok: true };
        }),
        archive: vi.fn(async () => ({ ok: true })),
      },
      projects: {
        update: vi.fn(async () => ({ ok: true })),
        delete: vi.fn(async () => ({ ok: true })),
      },
    },
  };
}

describe("Merge dialog", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("asks for the project's name before it merges and deletes, then says what happened", async () => {
    const db = projectsDb("Atlas", "Nova");
    const room = fakeRoom([{ id: "thr_a", projectId: "proj_nova", status: "idle" }]);
    const merge = vi.fn(async (input: unknown) => ({
      result: await executeMergeProjects(room as never, db, input as never),
      snapshot: db.getSnapshot(),
    }));
    const slot = renderSlot(
      { component: ProjectMergeModal },
      {
        projects: db.getSnapshot().projects,
        initialSourceProjectId: "proj_nova",
        locale: "en" as const,
        onClose: () => undefined,
      },
      {
        rpc: {
          previewMergeProjects: async (input: unknown) => ({
            preview: await previewMergeProjects(room as never, db, input as never),
          }),
          mergeCloudroomProjects: merge,
        },
      },
    );
    const view = within(document.body);

    // One question, and nothing is chosen for him.
    expect(view.getByRole("heading").textContent).toBe("Which project do you merge \u2068Nova\u2069 with?");
    expect(view.getAllByRole("button").map((button) => button.textContent?.replace(/^A(?=Atlas)/, ""))).toEqual(["×", "Atlas"]);
    fireEvent.click(view.getByRole("button", { name: /Atlas/ }));
    expect(await view.findByText(/The chats, the work and the goal of .Nova. move to .Atlas/)).toBeTruthy();
    expect(document.body.textContent).toMatch(/After that .Nova. leaves your list\./);
    expect(view.getAllByRole("button").map((button) => button.textContent)).toEqual(["×", "More choices and notes", "Yes, merge", "Back"]);

    fireEvent.click(view.getByRole("button", { name: "More choices and notes" }));
    fireEvent.click(view.getByRole("radio", { name: /It is deleted for good/ }));
    expect(document.body.textContent).toMatch(/After that .Nova. is deleted from Cloudroom for good\./);

    const confirm = view.getByRole("button", { name: "Merge, then delete" }) as HTMLButtonElement;
    const nameField = view.getByLabelText(/type its name: .Nova/);
    expect(confirm.disabled).toBe(true);
    fireEvent.change(nameField, { target: { value: "Atlas" } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(nameField, { target: { value: "Nova " } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);

    await waitFor(() => expect(room.sdk.projects.delete).toHaveBeenCalledTimes(1));
    expect(merge.mock.calls[0]![0]).toMatchObject({
      fileMode: "subfolder",
      excludeHeavyDirs: true,
      mergeGoals: true,
      afterMergeSourceAction: "delete",
      confirmSourceNames: { proj_nova: "Nova " },
    });
    await waitFor(() => expect(view.getByRole("heading").textContent).toBe("\u2068Nova\u2069 is part of \u2068Atlas\u2069 now"));
    expect(document.body.textContent).toContain("\u2068Nova\u2069 is deleted.");
    expect(document.body.textContent).toContain("Chats moved: 1. Work moved: 0. Files copied: 0.");
    slot.lifecycle.unmount();
  });

  it.each([
    ["is only hidden", null],
    ["has archived chats and can only be hidden", /لا ينقل Cloudroom المحادثات المؤرشفة/],
    ["has unfinished changes and can only be hidden", /فلن يُحذف «Nova» حتى لا تضيع هذه التعديلات/],
  ])("does not ask for a name when the source %s", async (label, warning) => {
    const db = projectsDb("Atlas", "Nova");
    db.setLocale("ar");
    const room = fakeRoom(
      label.includes("archived chats")
        ? [{ id: "thr_old", projectId: "proj_nova", status: "idle", archivedAt: 5 }]
        : [],
    );
    if (label.includes("unfinished changes")) {
      const task = db.createTask({ projectId: "proj_nova", title: "Build login" });
      db.updateTask(task.id, { stage: "review", branchName: "cc/build-login" }, "owner");
    }
    const slot = renderSlot(
      { component: ProjectMergeModal },
      {
        projects: db.getSnapshot().projects,
        initialSourceProjectId: "proj_nova",
        locale: "ar" as const,
        onClose: () => undefined,
      },
      {
        rpc: {
          previewMergeProjects: async (input: unknown) => ({
            preview: await previewMergeProjects(room as never, db, input as never),
          }),
          mergeCloudroomProjects: async (input: unknown) => ({
            result: await executeMergeProjects(room as never, db, input as never),
            snapshot: db.getSnapshot(),
          }),
        },
      },
    );
    const view = within(document.body);
    fireEvent.click(view.getByRole("button", { name: /Atlas/ }));
    await view.findByText(/بعدها يختفي .Nova. من قائمتك/);
    const confirm = view.getByRole("button", { name: "نعم، ادمجه" }) as HTMLButtonElement;
    fireEvent.click(view.getByRole("button", { name: warning ? "خيارات أخرى وملاحظات (1)" : "خيارات أخرى وملاحظات" }));
    if (warning) {
      expect(view.getAllByText(warning)).toHaveLength(1);
      const deletes = view.getByRole("radio", { name: /يُحذف ولا يعود/ }) as HTMLButtonElement;
      expect(deletes.disabled).toBe(true);
      expect(deletes.textContent).toContain("لا يمكن الآن، والسبب في الملاحظات.");
    }
    expect(confirm.disabled).toBe(false);
    expect(document.body.querySelector("input[type='text']")).toBeNull();
    fireEvent.click(confirm);
    await waitFor(() => expect(document.body.textContent).toContain("خرج \u2068Nova\u2069 من قائمتك وتوقف عمله، وتجده في المشاريع المخفية."));
    expect(room.sdk.projects.delete).not.toHaveBeenCalled();
    slot.lifecycle.unmount();
  });

  it("goes back to the question, and an answer about a project that he has left does not count", async () => {
    const db = projectsDb("Atlas", "Nova", "Sable");
    let atlas = (): void => undefined;
    const merge = vi.fn(async (input: unknown) => ({ result: await executeMergeProjects(fakeRoom() as never, db, input as never), snapshot: db.getSnapshot() }));
    const slot = renderSlot(
      { component: ProjectMergeModal },
      { projects: db.getSnapshot().projects, initialSourceProjectId: "proj_nova", locale: "en" as const, onClose: () => undefined },
      {
        rpc: {
          previewMergeProjects: async (input: { targetProjectId: string }) => {
            if (input.targetProjectId === "proj_atlas") await new Promise<void>((resolve) => void (atlas = resolve));
            return { preview: await previewMergeProjects(fakeRoom() as never, db, input as never) };
          },
          mergeCloudroomProjects: merge,
        } as never,
      },
    );
    const view = within(document.body);
    fireEvent.click(view.getByRole("button", { name: /Atlas/ }));
    expect(view.getByRole("status").textContent).toBe("Looking at what is in \u2068Nova\u2069…");
    expect((view.getByRole("button", { name: "Yes, merge" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "Back" }));
    fireEvent.click(view.getByRole("button", { name: /Sable/ }));
    await view.findByText(/move to .Sable/);
    await act(async () => atlas());
    expect(document.body.textContent).toMatch(/move to .Sable/);
    fireEvent.click(view.getByRole("button", { name: "Yes, merge" }));
    await waitFor(() => expect(merge).toHaveBeenCalledTimes(1));
    expect(merge.mock.calls[0]![0]).toMatchObject({ targetProjectId: "proj_sable", sourceProjectIds: ["proj_nova"], afterMergeSourceAction: "hide" });
    slot.lifecycle.unmount();
  });

  it("says that a merge may go on when its answer gets lost", async () => {
    const error = vi.spyOn(toast, "error").mockReturnValue("id");
    const db = projectsDb("Atlas", "Nova");
    const slot = renderSlot(
      { component: ProjectMergeModal },
      {
        projects: db.getSnapshot().projects,
        initialSourceProjectId: "proj_nova",
        locale: "en" as const,
        onClose: () => undefined,
      },
      {
        rpc: {
          previewMergeProjects: async (input: unknown) => ({
            preview: await previewMergeProjects(fakeRoom() as never, db, input as never),
          }),
          mergeCloudroomProjects: async () => {
            throw new TypeError("Failed to fetch");
          },
        },
      },
    );
    const view = within(document.body);
    fireEvent.click(view.getByRole("button", { name: /Atlas/ }));
    await view.findByText(/The chats, the work and the goal/);
    fireEvent.click(view.getByRole("button", { name: "Yes, merge" }));
    expect((await view.findByRole("alert")).textContent).toMatch(/the merge may still be running/);
    expect(error).not.toHaveBeenCalled();
    slot.lifecycle.unmount();
  });
});

describe("Projects on the board", () => {
  beforeAll(async () => {
    await loadPluginApp(() => import("../app"));
  }, 180_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The whole board over a real database, so a click changes what the owner sees next. */
  async function openBoard(db: ExecutiveCenterDb, rpc: Record<string, unknown> = {}) {
    const app = await loadPluginApp(() => import("../app"));
    resetUiStateForTest();
    applySnapshot(db.getSnapshot());
    setSelectedProjectId(null);
    setActiveTab("projects");
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: db.getSnapshot() }),
        focusGmProject: () => ({ snapshot: db.getSnapshot() }),
        getLiveDeskSnapshot: () => ({
          activeSwarms: [],
          providerHealth: [],
          latestBrief: null,
          lastWatchdogRunAt: null,
        }),
        ...rpc,
      } as never,
    });
    const view = within(slot.container);
    /** Opens the page of a project and the menu on it. */
    const menuOf = async (name: string) => {
      fireEvent.click(await view.findByRole("button", { name: new RegExp(`^${name}`) }));
      fireEvent.click(await view.findByRole("button", { name: new RegExp(`(Project options for|خيارات المشروع) ${name}`) }));
      return within(await slot.findByRole("dialog"));
    };
    return { slot, view, menuOf };
  }

  it("says that hiding pauses the work, in the project menu and in the delete dialog", async () => {
    const said = vi.spyOn(toast, "success").mockReturnValue("id");
    const db = projectsDb("Nova");
    db.setLocale("ar");
    const manage = () => {
      db.updateProjectProfile({
        projectId: "proj_nova",
        hidden: true,
        pausedByOwner: true,
        pauseReason: "hidden",
      });
      return { snapshot: db.getSnapshot(), stoppedAgents: 2 };
    };
    const expected =
      "أُخفي «Nova» وتوقف عمله مؤقتاً. محادثاته وبياناته محفوظة. عدد الوكلاء الذين أُوقفوا: 2.";

    const { slot, menuOf } = await openBoard(db, { manageCloudroomProject: manage });
    fireEvent.click((await menuOf("Nova")).getByRole("button", { name: "أخفِه" }));
    await waitFor(() => expect(said).toHaveBeenCalledWith(expected, RTL));
    slot.lifecycle.unmount();

    said.mockClear();
    const dialog = renderSlot(
      { component: ProjectManagerModal },
      {
        mode: "delete" as const,
        project: db.getProject("proj_nova"),
        locale: "ar" as const,
        onClose: () => undefined,
      } as never,
      { rpc: { manageCloudroomProject: manage } },
    );
    fireEvent.click(dialog.getByRole("button", { name: "إخفاء المشروع بدلاً من الحذف" }));
    await waitFor(() => expect(said).toHaveBeenCalledWith(expected, RTL));
    dialog.lifecycle.unmount();
  });

  it("says that the work rests in a project that is shown again after it was hidden, and one press takes it up", async () => {
    vi.spyOn(toast, "success").mockReturnValue("id");
    const db = projectsDb("Nova", "Atlas");
    db.createTask({ projectId: "proj_nova", title: "Order the paint" });
    db.updateProjectProfile({ projectId: "proj_nova", ultimateGoal: "Ship it", pausedByOwner: true, pauseReason: "hidden" });
    const pause = vi.fn((input: unknown) => {
      const { projectId, paused } = input as { projectId: string; paused: boolean };
      db.updateProjectProfile({ projectId, pausedByOwner: paused });
      return { snapshot: db.getSnapshot() };
    });
    const { slot, view } = await openBoard(db, { pauseOrResumeProject: pause });

    const row = await view.findByRole("button", { name: /^Nova/ });
    expect(row.querySelector(".cc-project-row-now")!.textContent).toBe("Paused");
    fireEvent.click(row);
    fireEvent.click(await view.findByRole("button", { name: "Resume" }));
    await waitFor(() => expect(pause).toHaveBeenCalledWith(expect.objectContaining({ projectId: "proj_nova", paused: false })));
    expect(await view.findByRole("button", { name: "Stop" })).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it.each([
    [
      "en",
      {
        box: "1 project deleted in Cloudroom",
        open: "Delete what is left of Nova",
        dialog: "Delete project permanently",
        text: /no longer exists in Cloudroom.*files in its folder stay/,
        hide: /Hide instead/,
        submit: "Delete permanently",
      },
    ],
    [
      "ar",
      {
        box: "مشروع حُذف من Cloudroom",
        open: "احذف ما بقي من Nova",
        dialog: "حذف المشروع نهائياً",
        text: /لم يعد .*Nova.* موجوداً في Cloudroom.*وتبقى ملفات مجلده/,
        hide: /إخفاء المشروع/,
        submit: "حذف المشروع نهائياً",
      },
    ],
  ] as const)("shows a project that was deleted in Cloudroom and lets the owner delete the rest (%s)", async (locale, words) => {
    vi.spyOn(toast, "success").mockReturnValue("id");
    const db = projectsDb("Nova", "Atlas");
    db.setLocale(locale);
    db.updateProjectProfile({
      projectId: "proj_nova",
      hidden: true,
      pausedByOwner: true,
      pauseReason: "removed",
    });
    const remove = vi.fn((input: unknown) => {
      db.deleteProjectCascade((input as { projectId: string }).projectId);
      return { ok: true, snapshot: db.getSnapshot() };
    });
    const { slot, view } = await openBoard(db, { deleteCloudroomProject: remove });

    // It is no project he can open any more.
    fireEvent.click(await view.findByRole("button", { name: words.box }));
    expect(view.queryByRole("button", { name: /^Nova/ })).toBeNull();
    fireEvent.click(view.getByRole("button", { name: words.open }));
    const opened = await slot.findByRole("dialog", { name: words.dialog });
    expect(opened.textContent).toMatch(words.text);
    const dialog = within(opened);
    // It cannot be hidden instead: there is nothing left in Cloudroom to hide.
    expect(dialog.queryByRole("button", { name: words.hide })).toBeNull();
    // Nothing was finished in it, so his press is enough.
    expect(dialog.queryByRole("textbox")).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: words.submit }));
    await waitFor(() =>
      expect(remove).toHaveBeenCalledWith({ projectId: "proj_nova", confirmName: "Nova" }),
    );
    await waitFor(() => expect(view.queryByRole("button", { name: words.box })).toBeNull());
    slot.lifecycle.unmount();
  });

  it.each([
    ["en", { completed: "All work is finished", startAgain: "Start again", stop: "Stop" }],
    ["ar", { completed: "اكتملت كل الأعمال", startAgain: "ابدأ من جديد", stop: "إيقاف" }],
  ] as const)("shows that a project is completed and starts it again with one click (%s)", async (locale, words) => {
    const db = projectsDb("Nova");
    db.setLocale(locale);
    db.updateTask(db.createTask({ projectId: "proj_nova", title: "Order the paint" }).id, { stage: "done" }, "owner");
    db.updateProjectProfile({ projectId: "proj_nova", ultimateGoal: "Ship the booking app", status: "completed" });
    const update = vi.fn((input: unknown) => {
      db.updateProjectProfile(input as { projectId: string });
      return { snapshot: db.getSnapshot() };
    });
    const { slot, view } = await openBoard(db, { updateProjectProfile: update });

    const row = await view.findByRole("button", { name: /^Nova/ });
    expect(row.querySelector(".cc-project-row-now")!.textContent).toBe(words.completed);
    fireEvent.click(row);
    const startAgain = await view.findByRole("button", { name: words.startAgain });
    expect(view.queryByRole("button", { name: words.stop })).toBeNull();
    fireEvent.click(startAgain);
    await waitFor(() => expect(update).toHaveBeenCalledWith({ projectId: "proj_nova", status: "active" }));
    expect(await view.findByRole("button", { name: words.stop })).toBeTruthy();
    expect(view.queryByRole("button", { name: words.startAgain })).toBeNull();
    slot.lifecycle.unmount();
  });

  it("offers to resume a project that its manager paused", async () => {
    const db = projectsDb("Nova");
    db.createTask({ projectId: "proj_nova", title: "Order the paint" });
    db.updateProjectProfile({
      projectId: "proj_nova",
      ultimateGoal: "Ship the booking app",
      status: "paused",
    });
    const resume = vi.fn(() => {
      db.updateProjectProfile({ projectId: "proj_nova", status: "active" });
      return { snapshot: db.getSnapshot() };
    });
    const { slot, view } = await openBoard(db, { pauseOrResumeProject: resume });
    const row = await view.findByRole("button", { name: /^Nova/ });
    expect(row.querySelector(".cc-project-row-now")!.textContent).toBe("Paused");
    fireEvent.click(row);
    fireEvent.click(await view.findByRole("button", { name: "Resume" }));
    await waitFor(() => expect(resume).toHaveBeenCalledWith({ projectId: "proj_nova", paused: false, stopActive: false }));
    expect(await view.findByRole("button", { name: "Stop" })).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it.each([
    { locale: "en", resume: "Resume", stop: "Stop", warning: /^It spends more than its limit of the day/, yes: "Yes, go on" },
    { locale: "ar", resume: "استئناف", stop: "إيقاف", warning: /^يصرف المشروع أكثر من حدّه اليومي/, yes: "نعم، استأنف" },
  ] as const)("says before he resumes that it spends more than the limit of the day, and only when that held the project ($locale)", async (words) => {
    const db = projectsDb("Nova");
    db.setLocale(words.locale);
    db.createTask({ projectId: "proj_nova", title: "Order the paint" });
    const resume = vi.fn(() => {
      db.updateProjectProfile({ projectId: "proj_nova", pausedByOwner: false });
      return { snapshot: db.getSnapshot() };
    });
    for (const pauseReason of ["budget", "owner"] as const) {
      db.updateProjectProfile({ projectId: "proj_nova", ultimateGoal: "Ship the booking app", pausedByOwner: true, pauseReason });
      const { slot, view } = await openBoard(db, { pauseOrResumeProject: resume });
      fireEvent.click(await view.findByRole("button", { name: /^Nova/ }));
      fireEvent.click(await view.findByRole("button", { name: words.resume }));
      if (pauseReason === "budget") {
        expect(resume).not.toHaveBeenCalled();
        expect(view.getByText(words.warning)).toBeTruthy();
        // A second tap of the same finger was not meant for this answer.
        await act(async () => void (await new Promise((done) => setTimeout(done, 700))));
        fireEvent.click(view.getByRole("button", { name: words.yes }));
      }
      expect(await view.findByRole("button", { name: words.stop })).toBeTruthy();
      expect(resume).toHaveBeenLastCalledWith({ projectId: "proj_nova", paused: false, stopActive: false });
      slot.lifecycle.unmount();
      resume.mockClear();
    }
  });

  it("says once that a completed project is active again, whoever gave it work", async () => {
    const said = vi.spyOn(toast, "success").mockReturnValue("id");
    const db = projectsDb("Nova", "Atlas");
    for (const projectId of ["proj_nova", "proj_atlas"]) {
      db.updateProjectProfile({ projectId, status: "completed" });
    }
    applySnapshot(db.getSnapshot());
    const app = await loadPluginApp(() => import("../app"));
    const bridge = renderSlot(app.appOverlays[0]!, {}, {
      rpc: { getBoardSnapshot: () => ({ snapshot: db.getSnapshot() }) } as never,
    });
    db.createTask({ projectId: "proj_nova", title: "Second release" });
    act(() => applySnapshot(db.getSnapshot()));
    await waitFor(() =>
      expect(said).toHaveBeenCalledWith('"Nova" was completed and is active again.'),
    );

    db.setLocale("ar");
    db.updateProjectProfile({ projectId: "proj_atlas", ultimateGoal: "Add payments", pausedByOwner: true });
    act(() => applySnapshot(db.getSnapshot()));
    await waitFor(() =>
      expect(said).toHaveBeenCalledWith(
        "كان «Atlas» مكتملاً وعاد إلى العمل. يبقى متوقفاً مؤقتاً حتى تستأنفه.",
        RTL,
      ),
    );
    db.createTask({ projectId: "proj_nova", title: "Third release" });
    act(() => applySnapshot(db.getSnapshot()));
    expect(said).toHaveBeenCalledTimes(2);
    bridge.lifecycle.unmount();
  });

  it.each([
    [
      "en",
      {
        title: "No projects yet",
        create: "New project",
        fromGithub: "Choose from your GitHub account",
        allHidden: "All your projects are hidden",
        restore: "Show Nova again",
      },
    ],
    [
      "ar",
      {
        title: "لا مشاريع بعد",
        create: "مشروع جديد",
        fromGithub: "اختر من حسابك في GitHub",
        allHidden: "كل مشاريعك مخفية",
        restore: "أظهر Nova",
      },
    ],
  ] as const)("offers the first project on an empty page instead of a sync that finds nothing (%s)", async (locale, words) => {
    const db = projectsDb();
    db.setLocale(locale);
    const { slot, view } = await openBoard(db, {
      scanGithubRepos: () => ({ account: { ghInstalled: true, authenticated: true }, repos: [] }),
      listHiddenCloudroomProjects: () => ({
        projects: [{ id: "proj_nova", name: "Nova", sourcePath: null }],
      }),
    });
    await view.findByRole("heading", { name: words.title });
    const close = async (dialog: HTMLElement) => {
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(dialog.isConnected).toBe(false));
    };
    const create = () => {
      fireEvent.click(view.getByRole("button", { name: words.create }));
      return slot.getByRole("dialog", { name: words.create });
    };
    await close(create());
    fireEvent.click(within(create()).getByRole("button", { name: words.fromGithub }));
    await close(slot.getByRole("dialog", { name: words.fromGithub }));

    db.syncProjects([{ id: "proj_nova", name: "Nova" }]);
    db.updateProjectProfile({ projectId: "proj_nova", hidden: true });
    act(() => applySnapshot(db.getSnapshot()));
    // He comes to the page while all of them are hidden: the list of those stands open.
    act(() => setActiveTab("focus"));
    act(() => setActiveTab("projects"));
    await view.findByRole("heading", { name: words.allHidden });
    await view.findByRole("button", { name: words.restore });
    slot.lifecycle.unmount();
  });

  it("asks the owner nothing about a hidden project until it is shown again", async () => {
    const db = projectsDb("Nova", "Atlas");
    for (const name of ["Nova", "Atlas"]) {
      const projectId = `proj_${name.toLowerCase()}`;
      db.updateProjectProfile({ projectId, ultimateGoal: "Ship it" });
      const task = db.createTask({ projectId, title: `Sign the ${name} contract`, ownerKind: "human" });
      db.createEscalation({
        projectId,
        taskId: db.createTask({ projectId, title: `Publish ${name}`, ownerKind: "agent" }).id,
        level: "human",
        obstacleSummary: `${name} needs a decision`,
      });
      db.createSubtask({ taskId: task.id, title: `Read the ${name} terms`, ownerKind: "human" });
    }
    const { slot, view } = await openBoard(db);
    act(() => setActiveTab("focus"));
    await waitFor(() => expect(document.title).toBe("(4) Executive Center"));
    /** Goes through all cards as he does: the obstacle, his own work, its steps. */
    const asked = (name: string) => {
      const card = view.getByRole("region", { name: "Needs you" });
      const press = (button: string) => {
        const found = within(card).queryByRole("button", { name: button }) as HTMLButtonElement | null;
        if (!found || found.disabled) return false;
        fireEvent.click(found);
        return true;
      };
      while (press("Previous"));
      let texts = "";
      do texts += card.textContent;
      while (press("Next"));
      return [`Publish ${name}`, `${name} needs a decision`, `Sign the ${name} contract`, `Read the ${name} terms`].map(
        (text) => texts.includes(text),
      );
    };
    const status = () => slot.container.querySelector("h1")!.textContent;
    const rows = () => within(view.getByRole("region", { name: "Your projects" })).getAllByRole("listitem");
    expect(status()).toContain("4 things wait for you.");
    expect(asked("Nova")).toEqual([true, true, true, true]);
    expect(asked("Atlas")).toEqual([true, true, true, true]);

    db.updateProjectProfile({ projectId: "proj_nova", hidden: true });
    act(() => applySnapshot(db.getSnapshot()));
    await waitFor(() => expect(document.title).toBe("(2) Executive Center"));
    expect(status()).toContain("2 things wait for you.");
    expect(asked("Nova")).toEqual([false, false, false, false]);
    expect(asked("Atlas")).toEqual([true, true, true, true]);
    expect(rows().map((row) => row.dataset.projectId)).toEqual(["proj_atlas"]);

    db.updateProjectProfile({ projectId: "proj_nova", hidden: false });
    act(() => applySnapshot(db.getSnapshot()));
    await waitFor(() => expect(document.title).toBe("(4) Executive Center"));
    expect(asked("Nova")).toEqual([true, true, true, true]);
  });

  it.each([
    {
      locale: "en",
      projects: "Your projects",
      options: (name: string) => `Project options for ${name}`,
      hide: "Hide it",
      status: /^Nothing waits for you\. Your team is not working right now/,
      all: /^All projects \(/,
      hidden: "Hidden projects",
      restore: "Show Nova again",
      back: "Back to the home page",
      delete: "Delete it for good",
      done: "Done",
      dialog: "Delete project permanently",
      submit: "Delete permanently",
    },
    {
      locale: "ar",
      projects: "مشاريعك",
      options: (name: string) => `خيارات المشروع ${name}`,
      hide: "أخفِه",
      status: /^لا شيء ينتظرك\. لا يعمل فريقك الآن/,
      all: /^كل المشاريع \(/,
      hidden: "المشاريع المخفية",
      restore: "أظهر Nova",
      back: "رجوع إلى الرئيسية",
      delete: "احذفه نهائياً",
      done: "تم",
      dialog: "حذف المشروع نهائياً",
      submit: "حذف المشروع نهائياً",
    },
  ] as const)("hides, brings back and deletes a project, all from the first page ($locale)", async (words) => {
    vi.spyOn(toast, "success").mockReturnValue("id");
    const db = projectsDb("Nova", "Atlas");
    db.setLocale(words.locale);
    for (const projectId of ["proj_nova", "proj_atlas"]) db.updateProjectProfile({ projectId, ultimateGoal: "Ship it" });
    const manage = vi.fn((input: unknown) => {
      db.updateProjectProfile(input as { projectId: string; hidden: boolean });
      return { snapshot: db.getSnapshot() };
    });
    const remove = vi.fn((input: unknown) => {
      db.deleteProjectCascade((input as { projectId: string }).projectId);
      return { ok: true, snapshot: db.getSnapshot() };
    });
    const { slot, view } = await openBoard(db, {
      manageCloudroomProject: manage,
      deleteCloudroomProject: remove,
      listHiddenCloudroomProjects: () => ({
        projects: db
          .getSnapshot()
          .projects.filter((p) => p.hidden)
          .map((p) => ({ id: p.projectId, name: p.name, sourcePath: null })),
      }),
    });
    act(() => setActiveTab("focus"));
    const rows = () =>
      within(view.getByRole("region", { name: words.projects }))
        .getAllByRole("listitem")
        .map((row) => row.dataset.projectId!.slice(5))
        .sort();
    const page = () => slot.container.querySelector("h1")!.textContent;
    const open = (name: string) =>
      fireEvent.click(within(view.getByRole("region", { name: words.projects })).getByRole("button", { name: new RegExp(`^${name}`) }));
    const press = async (name: string) => fireEvent.click(await slot.findByRole("button", { name }));
    const count = () => Number(/\d+/.exec(view.getByRole("button", { name: words.all }).textContent!)![0]);
    expect(rows()).toEqual(["atlas", "nova"]);
    expect(count()).toBe(2);

    // Hiding closes the page of the project. Its message already says what happened, so nothing repeats it.
    open("Nova");
    expect(page()).toBe("Nova");
    await press(words.options("Nova"));
    await press(words.hide);
    await waitFor(() => expect(page()).toMatch(words.status));
    expect(manage).toHaveBeenLastCalledWith({ projectId: "proj_nova", hidden: true });
    expect(rows()).toEqual(["atlas"]);
    expect(slot.container.textContent).not.toContain("Nova");

    // The way back goes over the page of all projects.
    expect(count()).toBe(1);
    await act(async () => void fireEvent.click(view.getByRole("button", { name: words.all })));
    await press(words.hidden);
    await press(words.restore);
    await waitFor(() => expect(manage).toHaveBeenLastCalledWith({ projectId: "proj_nova", hidden: false }));
    await press(words.back);
    await waitFor(() => expect(rows()).toEqual(["atlas", "nova"]));
    expect(count()).toBe(2);

    open("Atlas");
    await press(words.options("Atlas"));
    await press(words.delete);
    const dialog = within(await slot.findByRole("dialog", { name: words.dialog }));
    fireEvent.click(dialog.getByRole("button", { name: words.submit }));
    await waitFor(() => expect(page()).toMatch(words.status));
    expect(remove).toHaveBeenCalledWith({ projectId: "proj_atlas", confirmName: "Atlas" });
    expect(rows()).toEqual(["nova"]);
    await press(words.done);
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    expect(slot.container.textContent).not.toContain("Atlas");
  });

  it.each([
    {
      locale: "en",
      projects: "Your projects",
      now: {
        atlas: "You stopped it",
        beta: "Paused until tomorrow: today's budget is used up",
        delta: "Working on: \u2068Paint the wall\u2069, and 1 more",
        epsilon: "Paused",
        gamma: "All work is finished",
        kappa: "All work is finished",
        lambda: "1 thing waits for you",
        mira: "No allowed model can run now",
        nova: "Waits for the manager to solve what stopped it",
        orion: "Next: \u2068Order the paint\u2069",
        rho: "1 thing waits for you",
        sigma: "Waits for the manager's review",
        tau: "The manager put the rest of the work on hold",
        theta: "Some work here could not be repaired. Worth a look when you have time",
        upsilon: "Finished work is not in the project yet",
        zeta: "It has no plan yet",
      },
    },
    {
      locale: "ar",
      projects: "مشاريعك",
      now: {
        atlas: "أوقفته أنت",
        beta: "متوقف حتى الغد: نفدت ميزانية اليوم",
        delta: "يعمل على: \u2068Paint the wall\u2069، وعمل آخر",
        epsilon: "متوقف مؤقتاً",
        gamma: "اكتملت كل الأعمال",
        kappa: "اكتملت كل الأعمال",
        lambda: "أمر واحد ينتظرك",
        mira: "لا يتوفر أي نموذج الآن",
        nova: "ينتظر أن يحلّ المدير ما أوقفه",
        orion: "التالي: \u2068Order the paint\u2069",
        rho: "أمر واحد ينتظرك",
        sigma: "ينتظر مراجعة المدير",
        tau: "أجّل المدير بقية الأعمال",
        theta: "لم ينجح إصلاح عمل هنا. ألقِ نظرة عندما يتاح لك",
        upsilon: "عمل مكتمل لم يصل إلى المشروع بعد",
        zeta: "لا خطة له بعد",
      },
    },
  ] as const)("says in one sentence what happens in each project ($locale)", async (words) => {
    const db = projectsDb(
      "Atlas", "Beta", "Delta", "Epsilon", "Gamma", "Kappa", "Lambda", "Mira", "Nova", "Orion", "Rho", "Sigma", "Tau", "Theta", "Upsilon", "Zeta",
    );
    db.setLocale(words.locale);
    for (const { projectId } of db.getSnapshot().projects) {
      db.updateProjectProfile({ projectId, ultimateGoal: "Open the shop", autonomyMode: "full_autonomous" });
    }
    const task = (name: string, title: string, stage: string, patch = {}) => {
      const { id } = db.createTask({ projectId: `proj_${name}`, title, ownerKind: "agent", useSwarm: false, ...patch });
      if (stage !== "backlog") db.updateTask(id, { stage } as never, "owner");
    };
    db.updateProjectProfile({ projectId: "proj_atlas", pausedByOwner: true });
    db.updateProjectProfile({ projectId: "proj_beta", pausedByOwner: true, pauseReason: "budget" });
    // By its manager.
    db.updateProjectProfile({ projectId: "proj_epsilon", status: "paused" });
    task("delta", "Buy brushes", "doing");
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
    task("delta", "Paint the wall", "doing");
    task("gamma", "Paint the wall", "done");
    // Accepted by him. There is no task in it any more, and it does not begin again by itself.
    db.updateProjectProfile({ projectId: "proj_kappa", status: "completed" });
    task("lambda", "Sign the lease", "backlog", { ownerKind: "human" });
    // It could start, but no model can run. The reason was on the first page before as well.
    db.setTaskStartWait(
      db.createTask({ projectId: "proj_mira", title: "Paint the wall", ownerKind: "agent", useSwarm: false }).id,
      {
        code: "provider_wait",
        ar: "لا يتوفر أي نموذج الآن. يستأنف العمل وحده.",
        en: "No allowed model can run now. Work resumes by itself.",
        taskIds: [],
        retryAt: Date.now() + 3_600_000,
        asked: false,
      },
    );
    task("nova", "Paint the wall", "blocked");
    task("nova", "Order the paint", "backlog");
    task("orion", "Order the paint", "backlog");
    // All its work is done, but he has not said yet what comes next.
    task("rho", "Paint the wall", "done");
    db.askDecision({ projectId: "proj_rho", prompt: "Which name goes on the door?", choices: ["Rho", "Lamps"] });
    db.updateTask(
      db.createTask({ projectId: "proj_sigma", title: "Paint the wall", ownerKind: "agent", useSwarm: false }).id,
      { stage: "review", reviewLane: "gm_review" } as never,
      "owner",
    );
    task("tau", "Paint the wall", "done");
    db.updateTask(
      db.createTask({ projectId: "proj_tau", title: "Hang the lamps", ownerKind: "agent", useSwarm: false }).id,
      { stage: "blocked", blockedKind: "gm_dependency_hold", blockedReason: "Waits until the wall is dry" } as never,
      "owner",
    );
    // Set aside after its repairs did not work. That is no hold of the manager, and nothing urgent for him.
    db.updateTask(
      db.createTask({ projectId: "proj_theta", title: "Paint the wall", ownerKind: "agent", useSwarm: false }).id,
      { stage: "blocked", blockedKind: "morning_quarantine", lastError: "The colour is wrong" } as never,
      "owner",
    );
    // Its merge met a conflict, so he would look for the work in his project and not find it.
    db.updateTask(
      db.createTask({ projectId: "proj_upsilon", title: "Paint the wall", ownerKind: "agent", useSwarm: false }).id,
      { stage: "done", mergeStatus: "conflict" },
      "owner",
    );
    const { view } = await openBoard(db);
    const board = db.getSnapshot();
    const now: Record<string, string | null> = {};
    // The first page shows 8 of them.
    for (const [i, projects] of [board.projects.slice(0, 8), board.projects.slice(8)].entries()) {
      act(() => {
        setActiveTab("focus");
        applySnapshot({ ...board, updatedAt: Date.now() + 1 + i, projects }, { source: "rpc" });
      });
      const rows = within(view.getByRole("region", { name: words.projects })).getAllByRole("listitem");
      expect(rows).toHaveLength(projects.length);
      for (const row of rows) now[row.dataset.projectId!.slice(5)] = row.querySelector(".cc-project-row-now, .cc-project-row-waits")!.textContent;
    }
    expect(now).toEqual(words.now);
  });

  it.each([
    { locale: "en", link: "All projects (2)", nothing: "Nothing found. Try another word." },
    { locale: "ar", link: "كل المشاريع (2)", nothing: "لا مشروع بهذا الاسم. جرّب كلمة أخرى." },
  ] as const)("the line under his projects leads to all of them, also to those without a goal ($locale)", async (words) => {
    const db = projectsDb("Atlas", "Zeta");
    db.setLocale(words.locale);
    db.updateProjectProfile({ projectId: "proj_zeta", ultimateGoal: "Sell lamps" });
    const { slot, view } = await openBoard(db);
    act(() => setActiveTab("focus"));
    fireEvent.click(view.getByRole("button", { name: words.link }));
    // Those without a goal come after the others.
    const rows = () => [...slot.container.querySelectorAll<HTMLElement>("[data-project-id]")].map((row) => row.dataset.projectId!.slice(5));
    expect(rows()).toEqual(["zeta", "atlas"]);
    // So few are read at a glance.
    expect(view.queryByRole("searchbox")).toBeNull();

    db.syncProjects(["Atlas", "Zeta", "Beta", "Delta", "Eta", "Gamma", "Iota", "Kappa"].map((name) => ({ id: `proj_${name.toLowerCase()}`, name })));
    act(() => applySnapshot(db.getSnapshot()));
    const search = () => view.getByRole("searchbox") as HTMLInputElement;
    fireEvent.change(search(), { target: { value: "ETA lamps" } });
    expect(rows()).toEqual(["zeta"]);
    // A phone makes a full stop of two spaces, and words are often copied with their marks.
    for (const value of ["lamps. ", "«lamps»", "Zeta، lamps؟"]) {
      fireEvent.change(search(), { target: { value } });
      expect(rows(), value).toEqual(["zeta"]);
    }
    fireEvent.change(search(), { target: { value: "nothing like it" } });
    expect(rows()).toEqual([]);
    expect(view.getByText(words.nothing)).toBeTruthy();
    // Whatever he looked for on his last visit.
    act(() => setActiveTab("focus"));
    act(() => setActiveTab("projects"));
    expect(search().value).toBe("");
    expect(rows()).toHaveLength(8);
  });

  it("keeps each project in its place, whatever is done in it or saved", async () => {
    const db = projectsDb("Atlas", "Nova", "Zeta");
    db.createTask({ projectId: "proj_nova", title: "Ship it", ownerKind: "human" });
    const [atlas, nova, zeta] = db.getSnapshot().projects;
    const { view } = await openBoard(db);
    const later = Date.now() + 60_000;
    // Atlas and Zeta were only saved in the settings, and later than the work on Nova.
    const saved = { ultimateGoal: "Sell lamps", updatedAt: later };
    act(() => {
      setActiveTab("focus");
      applySnapshot({
        ...db.getSnapshot(),
        updatedAt: later,
        projects: [{ ...atlas!, ...saved }, nova!, { ...zeta!, ...saved }],
      });
    });
    const rows = within(view.getByRole("region", { name: "Your projects" })).getAllByRole("listitem");
    expect(rows.map((r) => r.dataset.projectId)).toEqual(["proj_atlas", "proj_nova", "proj_zeta"]);
    expect(rows[0]!.textContent).toBe("AtlasIt has no plan yet");
  });

  it("puts pinned projects first among the cards too, in the owner's order", async () => {
    const db = projectsDb("Atlas", "Nova", "Orion", "Zeta", "Beta", "Gamma");
    for (const name of ["atlas", "nova", "orion", "zeta"]) {
      db.updateProjectProfile({ projectId: `proj_${name}`, ultimateGoal: "Ship it" });
    }
    // Nova needs the owner, and he finds it where it always stands.
    const stuck = db.createTask({ projectId: "proj_nova", title: "Sign in", useSwarm: false });
    db.updateTask(stuck.id, { stage: "blocked" }, "owner");
    for (const name of ["zeta", "orion", "gamma"]) {
      db.updateProjectPinOrder({ projectId: `proj_${name}`, pinned: true });
    }
    const { slot, view } = await openBoard(db);
    await view.findByRole("button", { name: /^Nova/ });
    const rows = [...slot.container.querySelectorAll<HTMLElement>("[data-project-id]")].map((row) => row.dataset.projectId!.slice(5));
    // Beta has no goal and no pin.
    expect(rows).toEqual(["zeta", "orion", "gamma", "atlas", "nova", "beta"]);
    slot.lifecycle.unmount();
  });

  it("pins a project and moves it by touch and by keyboard", async () => {
    vi.spyOn(toast, "success").mockReturnValue("id");
    const db = projectsDb("Atlas", "Nova", "Orion", "Zeta");
    for (const name of ["atlas", "nova", "orion"]) {
      db.updateProjectPinOrder({ projectId: `proj_${name}`, pinned: true });
    }
    const save = vi.fn((input: unknown) => {
      db.updateProjectPinOrder(input as never);
      return { snapshot: db.getSnapshot() };
    });
    const { slot, view } = await openBoard(db, { updateProjectPinOrder: save });
    act(() => setActiveTab("focus"));
    const row = (name: string) =>
      within(view.getByRole("region", { name: "Your projects" })).getByRole("button", { name: new RegExp(`^${name}`) });
    const pinned = () =>
      [...slot.container.querySelectorAll<HTMLElement>("[data-pinned='true']")].map(
        (li) => li.dataset.projectId!.slice(5),
      );
    const home = () => fireEvent.click(view.getByRole("button", { name: "Back to the home page" }));
    /** One page after the other, as he came. */
    const homeFromAll = () => {
      fireEvent.click(view.getByRole("button", { name: "Back to all projects" }));
      home();
    };
    const openMenu = async (name: string) => {
      fireEvent.click(view.getByRole("button", { name: `Project options for ${name}` }));
      return within(await slot.findByRole("dialog"));
    };
    const closeMenu = async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    };
    const button = (menu: ReturnType<typeof within>, name: string) =>
      menu.getByRole("button", { name }) as HTMLButtonElement;
    expect(pinned()).toEqual(["atlas", "nova", "orion"]);

    // From the menu of the project, which touch screens and phones have. It stays open for the next step.
    fireEvent.click(row("Orion"));
    let menu = await openMenu("Orion");
    expect(menu.getByRole("status").textContent).toBe("Its place among the pinned projects: 3 of 3");
    expect(button(menu, "Move it down").disabled).toBe(true);
    fireEvent.click(button(menu, "Move it up"));
    await waitFor(() =>
      expect(menu.getByRole("status").textContent).toBe("Its place among the pinned projects: 2 of 3"),
    );
    expect(save).toHaveBeenLastCalledWith({
      orderedPinnedIds: ["proj_atlas", "proj_orion", "proj_nova"],
    });
    fireEvent.click(button(menu, "Move it up"));
    await waitFor(() =>
      expect(menu.getByRole("status").textContent).toBe("Its place among the pinned projects: 1 of 3"),
    );
    expect(button(menu, "Move it up").disabled).toBe(true);
    await closeMenu();
    home();
    await waitFor(() => expect(pinned()).toEqual(["orion", "atlas", "nova"]));

    // The same on the page he opened from all projects.
    fireEvent.click(view.getByRole("button", { name: "All projects (4)" }));
    fireEvent.click(view.getByRole("button", { name: /^Nova/ }));
    menu = await openMenu("Nova");
    fireEvent.click(button(menu, "Move it up"));
    await waitFor(() =>
      expect(save).toHaveBeenLastCalledWith({
        orderedPinnedIds: ["proj_orion", "proj_nova", "proj_atlas"],
      }),
    );
    await closeMenu();
    homeFromAll();
    await waitFor(() => expect(pinned()).toEqual(["orion", "nova", "atlas"]));

    // With the keyboard on the row. The shortcut is announced and written on it.
    const nova = row("Nova");
    expect(nova.getAttribute("aria-keyshortcuts")).toBe("Alt+ArrowUp Alt+ArrowDown");
    expect(nova.getAttribute("title")).toMatch(/Alt/);
    nova.focus();
    fireEvent.keyDown(nova, { key: "ArrowDown", altKey: true });
    await waitFor(() => expect(pinned()).toEqual(["orion", "atlas", "nova"]));
    expect(document.activeElement).toBe(nova);
    fireEvent.keyDown(nova, { key: "ArrowUp", altKey: true });
    await waitFor(() => expect(pinned()).toEqual(["orion", "nova", "atlas"]));

    // The menu also pins. Zeta has no goal and no task, so only the page of all projects shows it.
    fireEvent.click(view.getByRole("button", { name: "All projects (4)" }));
    fireEvent.click(view.getByRole("button", { name: /^Zeta/ }));
    menu = await openMenu("Zeta");
    expect(menu.queryByRole("button", { name: "Move it up" })).toBeNull();
    fireEvent.click(button(menu, "Pin it to the top"));
    await waitFor(() => expect(db.getProject("proj_zeta")!.pinned).toBe(true));
    menu = await openMenu("Zeta");
    expect(menu.getByRole("status").textContent).toBe("Its place among the pinned projects: 4 of 4");
    await closeMenu();
    homeFromAll();
    expect(pinned()).toEqual(["orion", "nova", "atlas", "zeta"]);
    fireEvent.click(row("Zeta"));
    menu = await openMenu("Zeta");
    fireEvent.click(button(menu, "Unpin it"));
    await waitFor(() => expect(db.getProject("proj_zeta")!.pinned).toBe(false));
    home();
    expect(pinned()).toEqual(["orion", "nova", "atlas"]);
  });
});
