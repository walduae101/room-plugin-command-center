import { useEffect, useMemo, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import {
  AUTONOMY_MODES,
  resolveTextDir,
  type AutonomyMode,
  type ProjectProfile,
} from "../shared/ui-model";
import { applySnapshot } from "./store";

export type ProjectManagerModalMode = "create" | "import_github" | "edit" | "delete";

type ProjectManagerModalProps = {
  mode: ProjectManagerModalMode;
  project: ProjectProfile | null;
  locale: "ar" | "en";
  onClose: () => void;
  onCreated?: (projectId: string) => void;
  onDeleted?: (projectId: string) => void;
};

type HostOption = {
  id: string;
  name: string;
  status: string;
  platform: string | null;
};

type GithubAccountInfo = {
  ghInstalled: boolean;
  gitInstalled: boolean;
  authenticated: boolean;
  login: string | null;
  name: string | null;
  error: string | null;
};

type GithubRepoItem = {
  fullName: string;
  owner: string;
  name: string;
  description: string;
  cloneUrl: string;
  htmlUrl: string;
  private: boolean;
  archived: boolean;
  fork: boolean;
  isOrg: boolean;
  language: string | null;
  defaultBranch: string;
  updatedAt: string;
  alreadyImportedProjectId: string | null;
};

type GithubImportResult = {
  fullName: string;
  name: string;
  targetPath: string;
  status: "imported" | "linked_existing" | "skipped" | "failed";
  projectId: string | null;
  message: string;
};

const MODE_LABELS_AR: Record<AutonomyMode, string> = {
  supervised: "إشراف كامل",
  autopilot_gated: "طيار آلي + بوابات",
  full_autonomous: "استقلالية كاملة",
};

const MODE_LABELS_EN: Record<AutonomyMode, string> = {
  supervised: "Supervised",
  autopilot_gated: "Autopilot + Gates",
  full_autonomous: "Full Autonomous",
};

function joinPreviewPath(baseDir: string, childName: string): string {
  const cleanBase = baseDir.trim().replace(/[\\/]+$/, "");
  if (!cleanBase) return childName;
  const sep = cleanBase.includes("\\") ? "\\" : "/";
  return `${cleanBase}${sep}${childName}`;
}

export function ProjectManagerModal({
  mode,
  project,
  locale,
  onClose,
  onCreated,
  onDeleted,
}: ProjectManagerModalProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const dir = ar ? "rtl" : "ltr";
  const modeLabels = ar ? MODE_LABELS_AR : MODE_LABELS_EN;

  const [activeMode, setActiveMode] = useState<ProjectManagerModalMode>(mode);
  const [name, setName] = useState(mode === "edit" && project ? project.name : "");
  const [directoryPath, setDirectoryPath] = useState(
    mode === "edit" && project ? project.sourcePath ?? "" : "",
  );
  const [gitRemoteUrl, setGitRemoteUrl] = useState(
    mode === "edit" && project ? project.gitRemoteUrl ?? "" : "",
  );
  const [createDirIfMissing, setCreateDirIfMissing] = useState(true);
  const [ultimateGoal, setUltimateGoal] = useState("");
  const [autonomyMode, setAutonomyMode] = useState<AutonomyMode>("supervised");
  const [hosts, setHosts] = useState<HostOption[]>([]);
  const [selectedHostId, setSelectedHostId] = useState("");
  const [confirmName, setConfirmName] = useState("");
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);

  // GitHub import state
  const [ghSubMode, setGhSubMode] = useState<"scan" | "url">("scan");
  const [ghStatus, setGhStatus] = useState<GithubAccountInfo | null>(null);
  const [ghParentDir, setGhParentDir] = useState("");
  const [ghScanning, setGhScanning] = useState(false);
  const [ghRepos, setGhRepos] = useState<GithubRepoItem[]>([]);
  const [ghQuery, setGhQuery] = useState("");
  const [ghOwnerFilter, setGhOwnerFilter] = useState<"all" | "personal" | "org">("all");
  const [ghHideImported, setGhHideImported] = useState(true);
  const [ghHideArchived, setGhHideArchived] = useState(true);
  const [ghSelected, setGhSelected] = useState<string[]>([]);
  const [ghDirectUrl, setGhDirectUrl] = useState("");
  const [ghDirectName, setGhDirectName] = useState("");
  const [ghResults, setGhResults] = useState<GithubImportResult[] | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    if (activeMode === "delete") return;
    let cancelled = false;
    void rpc
      .call("listProjectHosts", null)
      .then((res) => {
        if (cancelled) return;
        setHosts(res.hosts);
        const preferred =
          res.hosts.find((h) => h.status === "connected")?.id ??
          res.hosts[0]?.id ??
          "";
        setSelectedHostId(preferred);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [rpc, activeMode]);

  useEffect(() => {
    if (activeMode !== "import_github") return;
    let cancelled = false;
    void rpc
      .call("getGithubImportStatus", null)
      .then((res) => {
        if (!cancelled) setGhStatus(res);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [rpc, activeMode]);

  const filteredGhRepos = useMemo(() => {
    const q = ghQuery.trim().toLowerCase();
    return ghRepos.filter((r) => {
      if (ghHideImported && r.alreadyImportedProjectId) return false;
      if (ghHideArchived && r.archived) return false;
      if (ghOwnerFilter === "personal" && r.isOrg) return false;
      if (ghOwnerFilter === "org" && !r.isOrg) return false;
      if (
        q &&
        !r.fullName.toLowerCase().includes(q) &&
        !r.description.toLowerCase().includes(q) &&
        !(r.language ?? "").toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [ghRepos, ghQuery, ghOwnerFilter, ghHideImported, ghHideArchived]);

  const handleBrowseFolder = async (target: "project" | "github_parent") => {
    setPicking(true);
    try {
      const res = await rpc.call("pickProjectFolder", {
        hostId: selectedHostId || undefined,
      });
      if (res.path) {
        if (target === "github_parent") {
          setGhParentDir(res.path);
        } else {
          setDirectoryPath(res.path);
          if (!name.trim() && activeMode === "create") {
            const base = res.path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
            if (base) setName(base);
          }
        }
      }
    } catch (err) {
      toast.error(String(err).slice(0, 140));
    } finally {
      setPicking(false);
    }
  };

  const handleScanGithub = async () => {
    setGhScanning(true);
    setGhResults(null);
    try {
      const res = await rpc.call("scanGithubRepos", null);
      setGhStatus(res.account);
      setGhRepos(res.repos);
      if (!res.account.authenticated) {
        toast.error(
          ar
            ? "حساب GitHub غير مسجّل الدخول في gh CLI"
            : "GitHub CLI is not authenticated",
        );
      } else {
        toast.success(
          ar
            ? `تم العثور على ${res.repos.length} مستودع في حساب ${res.account.login}`
            : `Found ${res.repos.length} repositories for ${res.account.login}`,
        );
      }
    } catch (err) {
      toast.error(String(err).slice(0, 160));
    } finally {
      setGhScanning(false);
    }
  };

  const runGithubImport = async (
    reposToImport: Array<{ fullName: string; cloneUrl?: string; name?: string }>,
  ) => {
    if (!ghParentDir.trim()) {
      toast.error(
        ar
          ? "اختر أولاً المجلد الأب الذي ستُحفظ داخله مجلدات المستودعات"
          : "Choose a parent directory where repo folders will be saved",
      );
      return;
    }
    if (reposToImport.length === 0) return;
    setBusy(true);
    try {
      const res = await rpc.call("importGithubProjects", {
        parentDirectory: ghParentDir.trim(),
        hostId: selectedHostId || undefined,
        autonomyMode,
        repos: reposToImport,
      });
      applySnapshot(res.snapshot);
      setGhResults(res.results);
      setGhSelected([]);
      const okCount = res.importedCount + res.linkedCount;
      toast.success(
        ar
          ? `تم استيراد/ربط ${okCount} مشروع (تخطي: ${res.skippedCount}، فشل: ${res.failedCount})`
          : `Imported/linked ${okCount} project(s) (skipped: ${res.skippedCount}, failed: ${res.failedCount})`,
      );
      if (reposToImport.length === 1 && res.results[0]?.projectId) {
        onCreated?.(res.results[0].projectId);
      }
    } catch (err) {
      toast.error(String(err).slice(0, 160));
    } finally {
      setBusy(false);
    }
  };

  const handleDirectGithubImport = async (e: React.FormEvent) => {
    e.preventDefault();
    const spec = ghDirectUrl.trim();
    if (!spec) return;
    await runGithubImport([
      {
        fullName: spec,
        cloneUrl: spec,
        ...(ghDirectName.trim() ? { name: ghDirectName.trim() } : {}),
      },
    ]);
  };

  const handleSubmitCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !directoryPath.trim()) return;
    setBusy(true);
    try {
      const res = await rpc.call("createCloudroomProject", {
        name: name.trim(),
        path: directoryPath.trim(),
        hostId: selectedHostId || undefined,
        createDirectoryIfMissing: createDirIfMissing,
        ultimateGoal: ultimateGoal.trim() || undefined,
        autonomyMode,
      });
      applySnapshot(res.snapshot);
      toast.success(
        ar ? `تم إنشاء المشروع: ${name.trim()}` : `Created project: ${name.trim()}`,
      );
      onCreated?.(res.projectId);
      onClose();
    } catch (err) {
      toast.error(String(err).slice(0, 160));
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!project || !name.trim()) return;
    setBusy(true);
    try {
      const res = await rpc.call("manageCloudroomProject", {
        projectId: project.projectId,
        name: name.trim(),
        gitRemoteUrl: gitRemoteUrl.trim() || null,
        directoryPath: directoryPath.trim() || undefined,
        hostId: selectedHostId || undefined,
      });
      applySnapshot(res.snapshot);
      toast.success(ar ? "تم تحديث إعدادات المشروع" : "Project updated");
      onClose();
    } catch (err) {
      toast.error(String(err).slice(0, 160));
    } finally {
      setBusy(false);
    }
  };

  const handleHideInstead = async () => {
    if (!project) return;
    setBusy(true);
    try {
      const res = await rpc.call("manageCloudroomProject", {
        projectId: project.projectId,
        hidden: true,
      });
      applySnapshot(res.snapshot);
      toast.success(
        ar
          ? "تم إخفاء المشروع مع حفظ جميع محادثاته وبياناته"
          : "Project hidden (all threads preserved)",
      );
      onClose();
    } catch (err) {
      toast.error(String(err).slice(0, 160));
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitDelete = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!project || confirmName.trim() !== project.name.trim()) return;
    setBusy(true);
    try {
      const res = await rpc.call("deleteCloudroomProject", {
        projectId: project.projectId,
        confirmName: confirmName.trim(),
      });
      applySnapshot(res.snapshot);
      toast.success(
        ar
          ? `تم حذف المشروع نهائياً: ${project.name}`
          : `Permanently deleted: ${project.name}`,
      );
      onDeleted?.(project.projectId);
      onClose();
    } catch (err) {
      toast.error(String(err).slice(0, 160));
    } finally {
      setBusy(false);
    }
  };

  const isCreateOrImport = activeMode === "create" || activeMode === "import_github";
  const titleText =
    activeMode === "import_github"
      ? ar ? "استيراد مشاريع من GitHub" : "Import projects from GitHub"
      : activeMode === "create"
        ? ar ? "إضافة مشروع جديد" : "Add new project"
        : activeMode === "edit"
          ? ar ? "تعديل المشروع" : "Edit project"
          : ar ? "حذف المشروع نهائياً" : "Delete project permanently";

  const selectedRepoObjects = filteredGhRepos.filter((r) =>
    ghSelected.includes(r.fullName),
  );
  const directPreviewName = (() => {
    const custom = ghDirectName.trim();
    if (custom) return custom;
    const match = ghDirectUrl.trim().replace(/\.git$/i, "").replace(/\/+$/, "").match(/([^/:]+)\/([^/]+)$/);
    return match?.[2] ?? "repo";
  })();

  return (
    <div
      className="cc-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={titleText}
      dir={dir}
      onClick={onClose}
    >
      <div
        className={
          activeMode === "import_github"
            ? "cc-modal-dialog cc-modal-dialog-wide"
            : "cc-modal-dialog"
        }
        onClick={(e) => e.stopPropagation()}
      >
        <div className="cc-row-between">
          <h3 className="cc-section-title">{titleText}</h3>
          <button
            type="button"
            className="cc-btn cc-btn-sm cc-lightbox-close"
            onClick={onClose}
          >
            {ar ? "إغلاق" : "Close"}
          </button>
        </div>

        {isCreateOrImport ? (
          <div className="cc-chip-row" role="tablist" aria-label={ar ? "طريقة إضافة المشروع" : "Add project method"}>
            <button
              type="button"
              role="tab"
              className="cc-btn cc-btn-sm"
              aria-selected={activeMode === "create"}
              aria-pressed={activeMode === "create"}
              onClick={() => setActiveMode("create")}
            >
              {ar ? "مجلد محلي" : "Local folder"}
            </button>
            <button
              type="button"
              role="tab"
              className="cc-btn cc-btn-sm"
              aria-selected={activeMode === "import_github"}
              aria-pressed={activeMode === "import_github"}
              onClick={() => setActiveMode("import_github")}
            >
              {ar ? "استيراد من GitHub" : "Import from GitHub"}
            </button>
          </div>
        ) : null}

        {activeMode === "delete" && project ? (
          <form className="cc-modal-form" onSubmit={(e) => void handleSubmitDelete(e)}>
            <p className="cc-modal-danger-note" dir={dir}>
              {ar ? (
                <>
                  تحذير: سيحذف Cloudroom مشروع <bdi>{project.name}</bdi> وجميع محادثاته (بما فيها المؤرشفة) نهائياً ولا يمكن التراجع. للحفاظ على المحادثات يمكنك إخفاء المشروع فقط.
                </>
              ) : (
                `Warning: Cloudroom will permanently delete "${project.name}" and all its threads (including archived ones). Use Hide instead to keep all history.`
              )}
            </p>

            <div className="cc-field-group">
              <label htmlFor="cc-del-confirm" className="cc-label">
                {ar ? (
                  <>
                    اكتب اسم المشروع (<bdi>{project.name}</bdi>) للتأكيد:
                  </>
                ) : (
                  `Type "${project.name}" to confirm deletion:`
                )}
              </label>
              <input
                id="cc-del-confirm"
                type="text"
                className="cc-input"
                dir="auto"
                value={confirmName}
                onChange={(e) => setConfirmName(e.target.value)}
                placeholder={project.name}
              />
            </div>

            <div className="cc-modal-actions">
              <button
                type="button"
                className="cc-btn"
                disabled={busy}
                onClick={() => void handleHideInstead()}
              >
                {ar ? "إخفاء المشروع بدلاً من الحذف" : "Hide instead (safe)"}
              </button>
              <button
                type="submit"
                className="cc-btn cc-btn-danger"
                disabled={busy || confirmName.trim() !== project.name.trim()}
              >
                {busy
                  ? ar ? "جاري الحذف..." : "Deleting..."
                  : ar ? "حذف المشروع نهائياً" : "Delete permanently"}
              </button>
            </div>
          </form>
        ) : activeMode === "import_github" ? (
          <div className="cc-modal-form">
            <div className="cc-row-between">
              <div className="cc-chip-row">
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  aria-pressed={ghSubMode === "scan"}
                  onClick={() => {
                    setGhSubMode("scan");
                    setGhResults(null);
                  }}
                >
                  {ar ? "فحص حساب GitHub" : "Scan account"}
                </button>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  aria-pressed={ghSubMode === "url"}
                  onClick={() => {
                    setGhSubMode("url");
                    setGhResults(null);
                  }}
                >
                  {ar ? "رابط مستودع مباشر" : "Direct repo URL"}
                </button>
              </div>
              {ghStatus?.authenticated && ghStatus.login ? (
                <span className="cc-meta-chip">
                  <bdi dir="ltr">GitHub: {ghStatus.login}</bdi>
                </span>
              ) : ghStatus && !ghStatus.authenticated ? (
                <span className="cc-pill cc-stage-blocked">
                  {ar ? "يتطلب تسجيل دخول gh CLI" : "gh CLI login needed"}
                </span>
              ) : null}
            </div>

            <div className="cc-field-group">
              <label htmlFor="cc-gh-parent-dir" className="cc-label">
                {ar
                  ? "مجلد حفظ المشاريع (سيُنشأ مجلد مستقل لكل مستودع داخله)"
                  : "Parent directory (one subfolder per repo)"}
              </label>
              <div className="cc-inline-form">
                <input
                  id="cc-gh-parent-dir"
                  type="text"
                  className="cc-input cc-grow"
                  dir="ltr"
                  value={ghParentDir}
                  onChange={(e) => setGhParentDir(e.target.value)}
                  placeholder="C:\projects"
                />
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-browse-btn"
                  disabled={picking}
                  onClick={() => void handleBrowseFolder("github_parent")}
                >
                  {picking
                    ? ar ? "يفتح..." : "Opening..."
                    : ar ? "اختيار مجلد..." : "Browse..."}
                </button>
              </div>
            </div>

            {ghResults ? (
              <div className="cc-section-block">
                <span className="cc-label">
                  {ar ? "نتيجة الاستيراد:" : "Import results:"}
                </span>
                <div className="cc-gh-results-list">
                  {ghResults.map((res) => (
                    <div key={res.fullName} className="cc-ref-file-card">
                      <div className="cc-ref-file-text">
                        <strong className="cc-card-title" dir="ltr">{res.fullName}</strong>
                        <span className="cc-item-notes cc-ltr-num" dir="ltr">
                          {res.targetPath}
                        </span>
                        <span className="cc-item-notes" dir="auto">{res.message}</span>
                      </div>
                      <span
                        className={
                          res.status === "failed"
                            ? "cc-pill cc-stage-blocked"
                            : res.status === "skipped"
                              ? "cc-meta-chip"
                              : "cc-pill cc-stage-doing"
                        }
                      >
                        {res.status === "imported"
                          ? ar ? "تم الاستيراد" : "Imported"
                          : res.status === "linked_existing"
                            ? ar ? "تم الربط" : "Linked"
                            : res.status === "skipped"
                              ? ar ? "تم التخطي" : "Skipped"
                              : ar ? "فشل" : "Failed"}
                      </span>
                    </div>
                  ))}
                </div>
                <div className="cc-modal-actions">
                  <button type="button" className="cc-btn cc-btn-primary" onClick={onClose}>
                    {ar ? "تم" : "Done"}
                  </button>
                </div>
              </div>
            ) : ghSubMode === "url" ? (
              <form className="cc-modal-form" onSubmit={(e) => void handleDirectGithubImport(e)}>
                <div className="cc-field-group">
                  <label htmlFor="cc-gh-url" className="cc-label">
                    {ar ? "رابط المستودع أو owner/repo" : "Repository URL or owner/repo"}
                  </label>
                  <input
                    id="cc-gh-url"
                    type="text"
                    className="cc-input"
                    dir="ltr"
                    required
                    value={ghDirectUrl}
                    onChange={(e) => setGhDirectUrl(e.target.value)}
                    placeholder="https://github.com/org/my-repo"
                  />
                </div>
                <div className="cc-field-group">
                  <label htmlFor="cc-gh-name" className="cc-label">
                    {ar ? "اسم المشروع (اختياري)" : "Project name (optional)"}
                  </label>
                  <input
                    id="cc-gh-name"
                    type="text"
                    className="cc-input"
                    dir="auto"
                    value={ghDirectName}
                    onChange={(e) => setGhDirectName(e.target.value)}
                    placeholder={directPreviewName}
                  />
                </div>
                {ghParentDir.trim() && ghDirectUrl.trim() ? (
                  <p className="cc-item-notes" dir={dir}>
                    {ar ? "سيُحفظ في: " : "Target path: "}
                    <code className="cc-ltr-num" dir="ltr">
                      {joinPreviewPath(ghParentDir, directPreviewName)}
                    </code>
                  </p>
                ) : null}
                <div className="cc-modal-actions">
                  <button type="button" className="cc-btn" onClick={onClose}>
                    {ar ? "إلغاء" : "Cancel"}
                  </button>
                  <button
                    type="submit"
                    className="cc-btn cc-btn-primary"
                    disabled={busy || !ghDirectUrl.trim() || !ghParentDir.trim()}
                  >
                    {busy
                      ? ar ? "جاري الاستنساخ..." : "Cloning..."
                      : ar ? "استنساخ وإضافة المشروع" : "Clone & add project"}
                  </button>
                </div>
              </form>
            ) : (
              <div className="cc-section-block">
                <div className="cc-inline-form">
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-primary"
                    disabled={ghScanning}
                    onClick={() => void handleScanGithub()}
                  >
                    {ghScanning
                      ? ar ? "جاري الفحص..." : "Scanning..."
                      : ghRepos.length > 0
                        ? ar ? "إعادة فحص الحساب" : "Re-scan account"
                        : ar ? "فحص مستودعات GitHub" : "Scan GitHub repos"}
                  </button>
                  {ghRepos.length > 0 ? (
                    <input
                      type="search"
                      className="cc-input cc-grow"
                      dir={resolveTextDir(ghQuery, locale)}
                      placeholder={ar ? "ابحث باسم المستودع أو اللغة..." : "Search repo or language..."}
                      value={ghQuery}
                      onChange={(e) => setGhQuery(e.target.value)}
                    />
                  ) : null}
                </div>

                {ghRepos.length > 0 ? (
                  <>
                    <div className="cc-row-between">
                      <div className="cc-chip-row">
                        {(
                          [
                            ["all", ar ? "الكل" : "All"],
                            ["personal", ar ? "الشخصية" : "Personal"],
                            ["org", ar ? "المؤسسات" : "Orgs"],
                          ] as const
                        ).map(([val, lbl]) => (
                          <button
                            key={val}
                            type="button"
                            className="cc-btn cc-btn-sm"
                            aria-pressed={ghOwnerFilter === val}
                            onClick={() => setGhOwnerFilter(val)}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                      <div className="cc-chip-row">
                        <label className="cc-checkbox-row">
                          <input
                            type="checkbox"
                            checked={ghHideImported}
                            onChange={(e) => setGhHideImported(e.target.checked)}
                          />
                          <span>{ar ? "إخفاء المستوردة" : "Hide imported"}</span>
                        </label>
                        <label className="cc-checkbox-row">
                          <input
                            type="checkbox"
                            checked={ghHideArchived}
                            onChange={(e) => setGhHideArchived(e.target.checked)}
                          />
                          <span>{ar ? "إخفاء المؤرشفة" : "Hide archived"}</span>
                        </label>
                      </div>
                    </div>

                    <div className="cc-row-between">
                      <span className="cc-item-notes cc-ltr-num">
                        {ar
                          ? `الظاهر: ${filteredGhRepos.length} · المحدد: ${selectedRepoObjects.length}`
                          : `Showing: ${filteredGhRepos.length} · Selected: ${selectedRepoObjects.length}`}
                      </span>
                      <div className="cc-chip-row">
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm"
                          onClick={() =>
                            setGhSelected(filteredGhRepos.map((r) => r.fullName))
                          }
                        >
                          {ar ? "تحديد الكل" : "Select all"}
                        </button>
                        {ghSelected.length > 0 ? (
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm"
                            onClick={() => setGhSelected([])}
                          >
                            {ar ? "إلغاء التحديد" : "Clear"}
                          </button>
                        ) : null}
                      </div>
                    </div>

                    <div className="cc-gh-repo-list">
                      {filteredGhRepos.length === 0 ? (
                        <p className="cc-item-notes">
                          {ar ? "لا توجد مستودعات مطابقة للتصفية الحالية." : "No repositories match the current filter."}
                        </p>
                      ) : (
                        filteredGhRepos.map((repo) => {
                          const checked = ghSelected.includes(repo.fullName);
                          return (
                            <label key={repo.fullName} className="cc-gh-repo-row">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  setGhSelected((prev) =>
                                    prev.includes(repo.fullName)
                                      ? prev.filter((x) => x !== repo.fullName)
                                      : [...prev, repo.fullName],
                                  )
                                }
                              />
                              <div className="cc-ref-file-text">
                                <div className="cc-chip-row">
                                  <strong className="cc-card-title" dir="ltr">{repo.fullName}</strong>
                                  {repo.private ? (
                                    <span className="cc-meta-chip">{ar ? "خاص" : "Private"}</span>
                                  ) : null}
                                  {repo.language ? (
                                    <span className="cc-meta-chip">{repo.language}</span>
                                  ) : null}
                                  {repo.archived ? (
                                    <span className="cc-meta-chip">{ar ? "مؤرشف" : "Archived"}</span>
                                  ) : null}
                                  {repo.alreadyImportedProjectId ? (
                                    <span className="cc-pill cc-stage-doing">
                                      {ar ? "مستورد" : "Imported"}
                                    </span>
                                  ) : null}
                                </div>
                                {repo.description ? (
                                  <span className="cc-item-notes" dir="auto">{repo.description}</span>
                                ) : null}
                                {ghParentDir.trim() ? (
                                  <span className="cc-item-notes cc-ltr-num" dir="ltr">
                                    {joinPreviewPath(ghParentDir, repo.name)}
                                  </span>
                                ) : null}
                              </div>
                            </label>
                          );
                        })
                      )}
                    </div>
                  </>
                ) : (
                  <p className="cc-item-notes">
                    {ar
                      ? "اضغط «فحص مستودعات GitHub» لجلب مستودعات حسابك وتحديد ما تريد استيراده."
                      : "Click \"Scan GitHub repos\" to list your repositories and select which ones to import."}
                  </p>
                )}

                <div className="cc-modal-actions">
                  <button type="button" className="cc-btn" onClick={onClose}>
                    {ar ? "إلغاء" : "Cancel"}
                  </button>
                  {filteredGhRepos.length > 0 ? (
                    <button
                      type="button"
                      className="cc-btn"
                      disabled={busy || !ghParentDir.trim()}
                      onClick={() =>
                        void runGithubImport(
                          filteredGhRepos.map((r) => ({
                            fullName: r.fullName,
                            cloneUrl: r.cloneUrl,
                            name: r.name,
                          })),
                        )
                      }
                    >
                      {ar
                        ? `استيراد الكل (${filteredGhRepos.length})`
                        : `Import all (${filteredGhRepos.length})`}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="cc-btn cc-btn-primary"
                    disabled={busy || !ghParentDir.trim() || selectedRepoObjects.length === 0}
                    onClick={() =>
                      void runGithubImport(
                        selectedRepoObjects.map((r) => ({
                          fullName: r.fullName,
                          cloneUrl: r.cloneUrl,
                          name: r.name,
                        })),
                      )
                    }
                  >
                    {busy
                      ? ar ? "جاري الاستيراد..." : "Importing..."
                      : ar
                        ? `استيراد المحدد (${selectedRepoObjects.length})`
                        : `Import selected (${selectedRepoObjects.length})`}
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : (
          <form
            className="cc-modal-form"
            onSubmit={(e) =>
              activeMode === "create" ? void handleSubmitCreate(e) : void handleSubmitEdit(e)
            }
          >
            <div className="cc-field-group">
              <label htmlFor="cc-proj-name" className="cc-label">
                {ar ? "اسم المشروع" : "Project name"}
              </label>
              <input
                id="cc-proj-name"
                type="text"
                className="cc-input"
                dir="auto"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={ar ? "مثال: تطبيق جديد" : "e.g. Atlas App"}
              />
            </div>

            <div className="cc-field-group">
              <label htmlFor="cc-proj-dir" className="cc-label">
                {ar ? "مجلد المشروع (Directory)" : "Project directory"}
              </label>
              <div className="cc-inline-form">
                <input
                  id="cc-proj-dir"
                  type="text"
                  className="cc-input cc-grow"
                  dir="ltr"
                  required={activeMode === "create"}
                  value={directoryPath}
                  onChange={(e) => setDirectoryPath(e.target.value)}
                  placeholder="C:\projects\my-app"
                />
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-browse-btn"
                  disabled={picking}
                  onClick={() => void handleBrowseFolder("project")}
                >
                  {picking
                    ? ar ? "يفتح..." : "Opening..."
                    : ar ? "تصفّح مجلد..." : "Browse..."}
                </button>
              </div>
              {activeMode === "create" ? (
                <label className="cc-checkbox-row">
                  <input
                    type="checkbox"
                    checked={createDirIfMissing}
                    onChange={(e) => setCreateDirIfMissing(e.target.checked)}
                  />
                  <span>
                    {ar
                      ? "إنشاء المجلد تلقائياً إذا لم يكن موجوداً"
                      : "Create directory if missing"}
                  </span>
                </label>
              ) : null}
            </div>

            {hosts.length > 1 ? (
              <div className="cc-field-group">
                <label htmlFor="cc-proj-host" className="cc-label">
                  {ar ? "الجهاز" : "Host machine"}
                </label>
                <select
                  id="cc-proj-host"
                  className="cc-select"
                  value={selectedHostId}
                  onChange={(e) => setSelectedHostId(e.target.value)}
                >
                  {hosts.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.name} ({h.status})
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            {activeMode === "edit" ? (
              <div className="cc-field-group">
                <label htmlFor="cc-proj-git" className="cc-label">
                  {ar ? "رابط Git (اختياري)" : "Git remote URL (optional)"}
                </label>
                <input
                  id="cc-proj-git"
                  type="text"
                  className="cc-input"
                  dir="ltr"
                  value={gitRemoteUrl}
                  onChange={(e) => setGitRemoteUrl(e.target.value)}
                  placeholder="https://github.com/org/repo.git"
                />
              </div>
            ) : (
              <>
                <div className="cc-field-group">
                  <label htmlFor="cc-proj-goal" className="cc-label">
                    {ar ? "الهدف المبدئي (اختياري)" : "Initial goal (optional)"}
                  </label>
                  <textarea
                    id="cc-proj-goal"
                    className="cc-textarea"
                    rows={3}
                    dir="auto"
                    value={ultimateGoal}
                    onChange={(e) => setUltimateGoal(e.target.value)}
                    placeholder={
                      ar
                        ? "اكتب الهدف العام للمشروع ويمكنك تحسينه وتقسيمه تلقائياً لاحقاً..."
                        : "Optional multiline goal — can be auto-enhanced and broken down..."
                    }
                  />
                </div>
                <div className="cc-field-group">
                  <label htmlFor="cc-proj-mode" className="cc-label">
                    {ar ? "وضع الاستقلالية" : "Autonomy mode"}
                  </label>
                  <select
                    id="cc-proj-mode"
                    className="cc-select"
                    value={autonomyMode}
                    onChange={(e) => setAutonomyMode(e.target.value as AutonomyMode)}
                  >
                    {AUTONOMY_MODES.map((m) => (
                      <option key={m} value={m}>
                        {modeLabels[m]}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            )}

            <div className="cc-modal-actions">
              <button type="button" className="cc-btn" onClick={onClose}>
                {ar ? "إلغاء" : "Cancel"}
              </button>
              <button
                type="submit"
                className="cc-btn cc-btn-primary"
                disabled={busy || !name.trim() || (activeMode === "create" && !directoryPath.trim())}
              >
                {busy
                  ? ar ? "جاري الحفظ..." : "Saving..."
                  : activeMode === "create"
                    ? ar ? "إنشاء المشروع" : "Create project"
                    : ar ? "حفظ التغييرات" : "Save changes"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
