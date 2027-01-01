import fs, { promises as fsp } from "node:fs";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type Database from "better-sqlite3";

export const COPIES_FOLDER = "board-copies";
/** Under this name the board remembers when its newest daily copy was made. */
export const BOARD_COPY_AT = "board_copy_at";
const DAILY_MS = 23 * 3_600_000;
const RETRY_MS = 3_600_000;
const KEEP = { daily: 7, "before-update": 3 };
type Kind = keyof typeof KEEP;
const COPY_RE = /^board-(\d{8}-\d{6})-(daily|before-update)\.db$/;

type OpenCopy = new (file: string) => Database.Database;

function copiesFolder(database: Database.Database): string | null {
  return database.name && database.name !== ":memory:"
    ? path.join(path.dirname(path.resolve(database.name)), COPIES_FOLDER)
    : null;
}

const copyName = (kind: Kind, now: number) =>
  `board-${new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}-${kind}.db`;

/** Newest first. */
function copiesIn(folder: string, kind: Kind): string[] {
  const names = fs.existsSync(folder) ? fs.readdirSync(folder) : [];
  return names.filter((name) => COPY_RE.exec(name)?.[2] === kind).sort().reverse();
}

function copiedAt(name: string): number {
  const [, year, month, day, hour, minute, second] = /^board-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)/.exec(name)!.map(Number);
  return Date.UTC(year!, month! - 1, day, hour, minute, second);
}

/** Takes the finished copy in under its name when SQLite can read all of it, and lets the oldest ones go. */
function keepCopy(database: Database.Database, folder: string, draft: string, kind: Kind, now: number): string {
  const copy = new (database.constructor as OpenCopy)(draft);
  try {
    // The board writes to a file beside it first. A copy has to be one file.
    copy.pragma("journal_mode = DELETE");
    const result = copy.pragma("quick_check", { simple: true });
    if (result !== "ok") throw new Error(`the copy is damaged: ${String(result).slice(0, 200)}`);
  } finally {
    copy.close();
  }
  const file = path.join(folder, copyName(kind, now));
  fs.renameSync(draft, file);
  for (const old of copiesIn(folder, kind).slice(KEEP[kind])) fs.rmSync(path.join(folder, old), { force: true });
  return file;
}

const tablesOf = (database: Database.Database) =>
  database.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name").pluck().all().join("\n");

/** Runs `open`, which brings the tables up to date. When that changes them, the board as it was is kept as a copy. */
export function openWithCopy<T>(database: Database.Database, open: () => T, warn: (text: string) => void): T {
  const folder = copiesFolder(database);
  const before = folder ? tablesOf(database) : "";
  if (!folder || !before) return open();
  const asItWas = database.serialize();
  try {
    return open();
  } finally {
    try {
      if (tablesOf(database) !== before) {
        fs.mkdirSync(folder, { recursive: true });
        const draft = path.join(folder, "before-update.new");
        fs.writeFileSync(draft, asItWas);
        keepCopy(database, folder, draft, "before-update", Date.now());
      }
    } catch (err) {
      warn(`No copy of the board before its tables changed: ${String(err)}`);
    }
  }
}

/** Keeps one copy of the board a day. Never rejects; what went wrong is in the log, and an hour later it tries again. */
export function createBoardBackup(room: RoomPluginApi, database: Database.Database, onSaved: (at: number) => void) {
  let running: Promise<void> | null = null;
  let notBefore = 0;
  const save = async (folder: string, now: number): Promise<void> => {
    const draft = path.join(folder, "daily.new");
    try {
      const [newest] = copiesIn(folder, "daily");
      if (newest && now - copiedAt(newest) < DAILY_MS) {
        notBefore = copiedAt(newest) + DAILY_MS;
        return;
      }
      await fsp.mkdir(folder, { recursive: true });
      await fsp.rm(draft, { force: true });
      await database.backup(draft);
      keepCopy(database, folder, draft, "daily", now);
      await writeWayBack(folder, room.pluginId);
      onSaved(now);
    } catch (err) {
      notBefore = now + RETRY_MS;
      room.log.warn(`The board could not be copied: ${String(err)}`);
      await fsp.rm(draft, { force: true }).catch(() => undefined);
    }
  };
  return {
    async tick(now = Date.now()): Promise<void> {
      const folder = copiesFolder(database);
      if (!folder || running || now < notBefore) return;
      running = save(folder, now).finally(() => {
        running = null;
      });
      return running;
    },
  };
}

const README = `نسخ من بيانات اللوحة
=====================

الملفات التي ينتهي اسمها بـ daily نسخ يومية، وتبقى آخر ${KEEP.daily} منها.
الملفات التي ينتهي اسمها بـ before-update حُفظت قبل تحديث غيّر بنية البيانات، وتبقى آخر ${KEEP["before-update"]} منها.
التاريخ والوقت في اسم الملف بالتوقيت العالمي.

للرجوع إلى نسخة: اسحب ملفها وأفلته فوق restore-board.cmd.
إذا فتحت restore-board.cmd مباشرةً فسيستعمل أحدث نسخة يومية.
تُحفظ البيانات الحالية أولاً في مجلد جديد هنا يبدأ اسمه بـ before-restore.
يجب أن يكون Cloudroom مفتوحاً.


Copies of the board's data
==========================

Files that end in "daily" are daily copies; the newest ${KEEP.daily} stay.
Files that end in "before-update" were made before an update changed the tables; the newest ${KEEP["before-update"]} stay.
The date and time in the name are UTC.

To go back to a copy: drag its file onto restore-board.cmd.
Opened by itself, restore-board.cmd takes the newest daily copy.
The present data is first kept in a new folder here that starts with "before-restore".
Cloudroom has to be open.
`;

/** Turns the plugin off, puts the present data aside, brings the copy in and turns the plugin on again. */
const restoreCmd = (pluginId: string) => `@echo off
setlocal EnableExtensions
cd /d "%~dp0"
set "COPY=%~1"
if not defined COPY for /f "delims=" %%F in ('dir /b /o-n board-*-daily.db 2^>nul') do if not defined COPY set "COPY=%%~fF"
if not defined COPY echo No copy found. & goto end
if not exist "%COPY%" echo Not found: "%COPY%" & goto end
echo Going back to: "%COPY%"
if not defined RESTORE_WITHOUT_ASKING choice /c YN /m "Continue"
if errorlevel 2 goto end
call room-cli plugin disable ${pluginId}
if errorlevel 1 echo Cloudroom did not answer. Nothing was changed. & goto end
set /a N=1
:name
if exist "before-restore-%N%" set /a N+=1 & goto name
mkdir "before-restore-%N%"
set /a TRIES=0
:aside
move /y "..\\data.db" "before-restore-%N%\\" >nul 2>nul
if not exist "..\\data.db" goto bring
set /a TRIES+=1
if %TRIES% lss 10 ping -n 2 127.0.0.1 >nul & goto aside
echo The data is still in use. Nothing was changed.
goto on
:bring
if exist "..\\data.db-wal" move /y "..\\data.db-wal" "before-restore-%N%\\" >nul
if exist "..\\data.db-shm" move /y "..\\data.db-shm" "before-restore-%N%\\" >nul
copy /y "%COPY%" "..\\data.db" >nul
if errorlevel 1 echo The copy could not be brought in. The data from before is back. & del "..\\data.db" 2>nul & move /y "before-restore-%N%\\data.db*" "..\\" >nul & goto on
echo Done. The data from before is in "before-restore-%N%".
:on
call room-cli plugin enable ${pluginId}
:end
if not defined RESTORE_WITHOUT_ASKING pause
`;

async function writeWayBack(folder: string, pluginId: string): Promise<void> {
  await fsp.writeFile(path.join(folder, "README.txt"), `\uFEFF${README.replaceAll("\n", "\r\n")}`);
  if (process.platform === "win32") {
    await fsp.writeFile(path.join(folder, "restore-board.cmd"), restoreCmd(pluginId).replaceAll("\n", "\r\n"));
  }
}
