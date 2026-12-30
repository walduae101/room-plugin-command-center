// @vitest-environment node
import { describe, expect, it } from "vitest";
import { formatVisibleWork, goalHasScreens, isLookOfScreens, missingPictureNote, roleOfStep, visibleWorkOf } from "../src/server/visible-work";

const kindOf = (title: string, description = "", targetOutcome = "", ownedPaths: string[] = []) => {
  const { screen, media } = visibleWorkOf({ title, description, targetOutcome, ownedPaths });
  return `${screen ? `${screen.job} ${screen.kinds.join("+")}` : "-"} ${media ?? "-"}`;
};

const screenOf = (title: string, description = "", targetOutcome = "") => visibleWorkOf({ title, description, targetOutcome }).screen;

describe("which kind of work a task is", () => {
  it.each([
    ["new work -", "صمّم تطبيقًا لإدارة مواعيد عيادة", "Design an app for managing clinic appointments"],
    ["new public -", "صمم موقعًا لعيادة أسنان", "Build a website for a dental clinic"],
    ["follow form -", "أضف صفحة تعديل موعد", "Add a page to edit an appointment"],
    ["follow public -", "حسّن صفحة تعريف عامة", "Improve a public about page"],
    ["review form -", "راجع نموذج التسجيل فقط", "Review the signup form only"],
    ["repair work -", "أصلح قصّ اسم عربي في صف واحد", "Fix a clipped Arabic name in one row"],
    ["- -", "تصميم مخطط قاعدة البيانات", "Design the database schema"],
    ["- -", "تعديل API الترقيم", "Change the pagination API"],
    ["- -", "تعديل حجم الصفحة في API الفواتير", "Change the page size of the invoices API"],
    ["- -", "جدول المواعيد: مخطط لشاشة الحجز", "API for the bookings screen"],
    ["- sound", "إضافة صوت عند الفوز", "Add a sound when someone wins"],
    ["- visual", "مؤثر الفوز في اللعبة", "Win effect of the game"],
    ["- visual", "صمم شعارًا للتطبيق", "Design a logo for the app"],
    ["- visual", "تصميم شخصية الزعيم", "Design the boss character"],
    ["new work -", "نبي نسوي تطبيق حجز ملاعب", "I want an app that books playing fields"],
    ["follow form -", "إضافة شاشة إعدادات للتطبيق", "Create an app settings screen"],
    ["repair form -", "زر الحفظ لا يعمل في صفحة الإعدادات", "The save button does nothing on the settings page"],
    ["repair work -", "اسم العميل يظهر مقصوصًا في القائمة", "Customer names are cut in the list"],
  ])("%s", (kind, ar, en) => {
    expect([kindOf(ar), kindOf(en)]).toEqual([kind, kind]);
  });

  it("a mixed task keeps its screen, and its sound", () => {
    expect(kindOf("Design the database schema and the booking screen")).toMatch(/^follow/);
    expect(kindOf("تصميم قاعدة البيانات وشاشة الحجز")).toMatch(/^follow/);
    expect(kindOf("Booking API", "Also build the booking screen.")).toMatch(/^follow/);
    expect(kindOf("Settings page with a switch for sounds")).toBe("follow form sound");
  });

  it("a screen that a server task only mentions is no work on a screen", () => {
    expect(kindOf("Booking API", "It feeds the booking screen.")).toBe("- -");
    expect(kindOf("Rotate the API key", "", "The settings screen still opens")).toBe("- -");
    expect(kindOf("منع إشعارات الموقع المتأخرة", "تصل إحداثيات الموقع من الهاتف")).toBe("- -");
    for (const title of ["Speed up the import of invoices", "نقل قاعدة البيانات", "بناء محرك بحث للمنتجات", "Build a release APK of the app", "Create an application log rotation job", "Create an app password for SMTP", "Add page and limit parameters to the list endpoint", "Update the website's SSL certificate", "Upgrade the theme parser dependency", "Return 50 rows per page from the API", "إرجاع 50 صفًا في كل صفحة من الـAPI", "نحتاج تطبيق الترحيل على البيانات"]) {
      expect(kindOf(title), title).toBe("- -");
    }
  });

  it("how many rows a page has is no screen, what stands on every page is one", () => {
    for (const title of ["Show 50 rows per page on the orders screen", "Show the company name on every page", "اعرض اسم الشركة في كل صفحة"]) {
      expect(kindOf(title), title).toMatch(/^follow/);
    }
  });

  it("a page whose name starts with a review word is a page to build", () => {
    for (const title of [
      "Audit log page", "Audit log page, read-only", "Audit trail screen for admins", "Review screen for drivers after each trip", "Review page for customers to rate a product",
      "Review form for teachers", "Review summary page before payment", "Review and approve screen for managers", "Check-in screen for staff only", "Test results page only for doctors",
      "Design review page for clients", "Full audit history screen", "Quick review screen for flash cards", "Test the read-only mode of the settings page",
      "Review pages for customers only", "Audit log page only", "Check out page only", "Review the order: summary page before payment",
      "راجع طلبي: شاشة متابعة الطلب للعميل", "قيّم رحلتك: شاشة تقييم السائق", "شاشة مراجعة الطلبات للمشرفين فقط",
    ]) {
      expect(kindOf(title), title).toMatch(/^follow/);
    }
    expect(kindOf("Audit log page", "Entries are read-only. No changes to old entries.", "Admins see who changed what.")).toMatch(/^follow/);
    expect(kindOf("Review page for customers", "If the network fails, change nothing on the server.")).toMatch(/^follow/);
  });

  it("a ban on one place, or faults that are to be settled, leave the rest open to change", () => {
    for (const [title, description, outcome] of [
      ["Test the checkout page on small phones", "Handle every error you find, without changing the server."],
      ["افحص شاشة الإعدادات على الهاتف", "عالج أي خلل تجده دون تعديل ملفات الخادم."],
      ["فحص صفحة الدفع", "معالجة أي أخطاء فعلية دون تعديل مجلد الخادم."],
      ["راجع شاشة الدخول", "", "سلّم الشاشة بعد تصحيح العيوب"],
      ["Review the signup form", "Do not change the server.", "A list of errors, then fix them."],
      ["راجع الشاشة", "لا تعدّل شيئًا في الخادم، وأصلح ما تجده في الشاشة."],
      ["Review the dashboard for accessibility", "", "The dashboard passes WCAG AA."],
    ] as const) {
      expect(kindOf(title, description, outcome), title).not.toMatch(/^review/);
    }
  });

  it("a review stays one when it also asks how to repair what it finds", () => {
    for (const [title, description, outcome] of [
      ["راجع نموذج التسجيل فقط", "", "قائمة عيوب مع اقتراح إصلاح لكل عيب"],
      ["Review the signup form only", "", "A proposed fix for each fault"],
      ["Review the signup form", "Report only.", "A proposed fix for each fault"],
      ["راجع نموذج التسجيل فقط", "", "تقرير عن المشاكل"], ["Review the login screen only", "Findings and suggested improvements"], ["Review the signup form only", "", "A list of faults and a report"],
      ["Audit dashboard", "Do not change any files. Report what you find.", "Findings, the worst first"],
      ["فحص صفحة الدفع", "للقراءة فقط.", "تقرير بالملاحظات"],
      ["Review the checkout page", "Report only.", "Findings with severity and a proposed fix"],
      ["T7.1 · مراجعة مختص لواجهة البداية", "راجع فقط دون تعديل التطبيق أو الوثائق المشتركة.", ""],
      ["A3.1 · فحص إتاحة الواجهة على الهاتف: تكبير النص (تقرير فقط)", "لكل عيب: لقطة، وخطورته، وإصلاح مقترح في سطر واحد.", ""],
    ] as const) {
      expect(kindOf(title, description, outcome), title).toMatch(/^review/);
    }
  });

  it("an order to look at a screen without a clear ban is left to its reader, whatever else it asks for", () => {
    for (const [title, outcome = ""] of [
      ["راجع شاشة الدخول وخلّها أسهل", "يدخل المستخدم بخطوتين، مع تقرير قصير بما تغيّر"], ["راجع صفحة البلاغات", "تظهر حالة كل بلاغ مع تقرير الجهة المختصة"],
      ["Review the report details page", "Each report shows its photo, place and status, and the citizen can edit it."],
      ["Review the settings page and tidy it up", "A short report says what was moved."],
      ["راجع شاشة الدخول وسوّها أحلى"], ["راجع شاشة الدخول ورتبها"], ["راجع شاشة الدخول وارفع مستواها"], ["Review the login screen and make it modern"],
      ["Review the login screen and move the logout button to the top"], ["Review all screens, make them consistent"], ["راجع شاشة الدخول فقط وخلّها أسهل"],
      ["Review the login screen only, and tidy it up"], ["Daily review of memorized verses on the home screen"], ["Review the answers screen after each round"],
      // "Only" is about the screen, and what comes beside it may be a second order in words no list has.
      ["Review the login screen only. Make it easier."], ["Review only the login screen and make it easier"], ["Review the settings page only: tidy it up"],
      ["راجع شاشة الدخول فقط. خلّها أسهل"], ["راجع شاشة الدخول فقط، خلّها أسهل"], ["راجع شاشة الدخول فقط", "خلّها أسهل"], ["Review the signup form only", "A list of faults and make it easier"], ["Review the orders page only", "List view on the phone"],
      ["راجع صفحة تعديل موعد"], ["UX audit of the checkout page"], ["Review the checkout page", "Findings with severity"],
    ]) {
      expect(visibleWorkOf({ title: title!, description: "", targetOutcome: outcome }).screen, title).toMatchObject({ job: "follow", mayBeReview: true });
    }
    for (const title of ["Add a page for payments", "أصلح زر الحفظ", "Fix the login screen"]) {
      expect(screenOf(title, "Review the form for typing errors. Check the main path."), title).toMatchObject({ mayBeReview: false });
    }
  });

  it("a ban in words that no list knows still leaves it open, so the agent and the reviewer read it", () => {
    for (const [title, text] of [
      ["راجع صفحة البلاغات", "اكتب ما وجدته ولا تصلح شيئًا هنا، فالإصلاح في مهمة أخرى"], ["راجع شاشة الدخول", "لا تغيّر أي شيء في المشروع"], ["راجع شاشة الدخول", "لا تعدّل الشاشة"],
      ["راجع شاشة الدخول", "دون لمس الملفات"], ["Review the login screen without touching the files", ""], ["Review the login screen", "Do not change anything here."],
      ["Review the login screen", "Do not edit the screen."], ["Review the login screen", "You must not change files."], ["مراجعة مستقلة لشاشة الدخول", "ممنوع تعديل الملفات"],
      ["مراجعة مستقلة لشاشة الدخول", "يمنع أي تعديل على الملفات."], ["Independent review of the login screen", "Must not touch files."], ["Verify the login screen, change nothing", ""],
      ["تأكد من شاشة الدخول دون تعديل أي شيء", ""], ["صفحة البلاغات", "راجع الصفحة واكتب ما وجدته، فالإصلاح في مهمة أخرى"], ["Audit log page", ""],
    ] as const) {
      const screen = screenOf(title, text);
      expect(screen!.job === "review" || screen!.mayBeReview, `${title} | ${text}`).toBe(true);
    }
  });

  it("the file of an app as a result does not hide that the app is new", () => {
    for (const [title, outcome] of [
      ["صمّم تطبيق بلاغات مجتمعية", "نسخة APK موقّعة تعمل على الهاتف ويرسل المواطن بلاغًا مع صورة."], ["Build a community reports app", "A signed APK installs on the phone."],
      ["أنشئ تطبيق أسئلة للعائلة", "ملف AAB جاهز للمتجر"], ["Design an app for managing clinic appointments", "Installable release build for Android."],
      ["Design an app for contracts that are signed on the phone", ""], ["Build an online shop with bundle offers", ""], ["ابن تطبيق بلاغات وسلّم نسخة APK موقعة", ""],
      ["Build a community reports app for citizens and hand over a signed APK", ""],
    ] as const) {
      expect(kindOf(title, "", outcome), title).toMatch(/^new/);
    }
    for (const title of ["Build the app as a signed APK", "بناء نسخة APK موقعة من التطبيق"]) expect(kindOf(title), title).toBe("- -");
    expect(kindOf("Sign the release", "", "Build the app as an AAB for the store")).toBe("- -");
  });

  it("where the file of an app may be all that is wanted, the agent hears both cases", () => {
    for (const [title, outcome = ""] of [
      ["بناء تطبيق مريديان", "ملف AAB موقّع للمتجر"], ["Build the app", "A signed APK that installs on the phone."], ["ابن تطبيق أندرويد", "ملف APK موقّع"], ["Create our app for Android", "Signed AAB"],
      ["ابن تطبيق مريديان بصيغة APK"], ["Build an APK app for testers"], ["Build an Android app for the store as AAB"], ["Build a signed app for testers"], ["ابن تطبيق APK موقّعًا"],
      ["Create the application", "Release build in the folder"], ["Build our website", "A bundle for the server"], ["صمّم تطبيق بلاغات مجتمعية", "نسخة APK موقّعة تعمل على الهاتف"],
    ]) {
      expect(screenOf(title!, "", outcome), title).toMatchObject({ job: "new", mayBeFile: true });
    }
    expect(screenOf("Design an app for managing clinic appointments")).toMatchObject({ job: "new", mayBeFile: false });
    expect(screenOf("Add a page for payments", "", "A signed APK")).toMatchObject({ mayBeFile: false });
  });

  it("where a title can name a screen or order a repair, the agent hears both cases", () => {
    for (const title of [
      "شاشة الإبلاغ عن عطل في الطريق", "شاشة تصحيح التلاوة", "صفحة الإبلاغ عن خلل في الإنارة", "Correct answer screen after each question", "Repair requests page for citizens", "Bug report form for players",
      "طلب إصلاح زر الدخول", "بلاغ عن خلل في زر الحفظ", "شاشة عطل الدفع", "قائمة إصلاحات الواجهة", "Repair page header on phones", "Repair form validation", "Repair status badge on the orders page",
      "Correct words on the login screen", "Bug screen: login button dead", "Bug list screen shows nothing",
    ]) {
      expect(screenOf(title), title).toMatchObject({ job: "follow", mayBeRepair: true });
    }
    for (const title of ["أصلح صفحة الإبلاغ عن خلل", "Fix the bug report form", "خلل في شاشة الدخول", "شاشة الدخول: إصلاح الزر", "Bug in the login form", "Correct the spelling on the settings page", "تصحيح شاشة الدخول"]) {
      expect(screenOf(title), title).toMatchObject({ job: "repair", mayBeRepair: false });
    }
    expect(screenOf("أضف شاشة الإبلاغ عن عطل في الطريق")).toMatchObject({ job: "follow", mayBeRepair: false });
  });

  it("the number a manager gives a task, and a polite opening, change nothing", () => {
    for (const title of ["A3.1 · Review the signup form only", "A3.1 · راجع نموذج التسجيل فقط", "2) Review checkout page only", "أريد مراجعة شاشة الدخول فقط دون تعديل", "Can you review the login screen without changing anything?"]) {
      expect(kindOf(title), title).toMatch(/^review/);
    }
    expect(kindOf("A3.1 · Audit log page")).toMatch(/^follow/);
    expect(kindOf("T2 - Fix the login page")).toMatch(/^repair/);
    expect(kindOf("3D viewer page")).toBe("follow work visual");
    for (const number of ["T3.2 ", "A3.1 · ", "3) ", "Step 2: ", "خطوة 2: ", "المهمة 4 - ", "QA-7: ", "2.0 - "]) {
      expect(kindOf(`${number}Review the signup form only`), number).toBe(number === "T3.2 " ? "follow form -" : "review form -");
    }
  });

  it("a new app may have a dot in its name", () => {
    for (const title of ["Build a Next.js website for a dental clinic", "Create a Vue.js app for bookings", "Build a booking.com style app for villas"]) expect(kindOf(title), title).toMatch(/^new/);
  });

  it("the number of a screen belongs to its name", () => {
    for (const title of ["Screen 2: Orders", "Page 2 · Payments", "Page 3 - Profile", "Screen 1: Login", "Form 2: address", "Menu 1: main", "شاشة 2: الطلبات", "UI 2.0: buttons"]) {
      expect(kindOf(title), title).toMatch(/^follow/);
    }
    expect(kindOf("Game 2: enemies")).toBe("- visual");
  });

  it("files of a screen say it where the words do not, and tests of it do not", () => {
    expect(kindOf("Show the balance", "", "", ["src/Balance.tsx"])).toMatch(/^follow/);
    expect(kindOf("Show the balance", "", "", ["tests/Balance.test.tsx"])).toBe("- -");
  });

  it("a new identity replaces the look on purpose, a new page or a repair does not", () => {
    const replaces = (title: string) => visibleWorkOf({ title, description: "", targetOutcome: "" }).screen?.replacesLook;
    expect(["أعد تصميم التطبيق بالكامل", "هوية بصرية جديدة للموقع", "Redesign the whole app", "A new visual identity for the clinic app"].map(replaces)).toEqual([true, true, true, true]);
    expect(["صمّم تطبيقًا لإدارة مواعيد عيادة", "Add a page to edit an appointment", "Fix the new visual identity on the login page"].map(replaces)).toEqual([false, false, false]);
  });

  it("only a review that asks for no change is one", () => {
    for (const title of ["Check the login screen, read-only", "افحص شاشة الدخول فقط", "Read-only review of the signup form", "اكتب ملاحظاتك على صفحة الدفع دون تعديلها", "Look at the login screen only, change nothing", "Review checkout page only", "Audit settings screen only", "Review login form only.", "Check login screen only", "Review only: signup form", "أعطني رأيك في تصميم لوحة المتابعة دون أن تعدّل شيئًا"]) {
      expect(kindOf(title), title).toMatch(/^review/);
    }
    expect(kindOf("راجع الشاشة", "لا تعدل شيئًا. اقترح إصلاح الأخطاء.")).toMatch(/^review/);
    for (const title of ["Review and improve the settings page", "راجع نموذج التسجيل وأصلح الأخطاء", "Check the login screen on the phone", "Add a read-only mode to the settings page", "Speed up the settings page without changing the look", "أضف زر حذف في شاشة المواعيد دون تغيير الترتيب"]) {
      expect(kindOf(title), title).not.toMatch(/^review/);
    }
    expect(kindOf("راجع نموذج التسجيل", "ثم أصلح ما تجده")).not.toMatch(/^review/);
  });

  it("a choice of a sound, an effect or a logo is no look of the screens", () => {
    const isLook = (prompt: string, title?: string) => isLookOfScreens(prompt, title ? { title } : null);
    for (const prompt of ["How shall the first screen look?", "كيف تريد شكل التطبيق؟", "How shall the game look?", "Which one do you like?", "Which layout for the music player?", "أي تصميم تفضل لتطبيق الموسيقى؟", "أي شكل تختار للتطبيق والشعار؟", "Which look for the app, with its logo and icons?", "How shall the sound settings screen look?", "Which music app do you like?", "How shall the map screen look?", "Which template for the app?", "أي شكل لتطبيق البريد؟", "أي شكل للخريطة تفضّل؟", "How shall the map of reports look?"]) {
      expect(isLook(prompt), prompt).toBe(true);
    }
    for (const prompt of ["Which sound for a win?", "أي صوت للفوز؟", "Which music for the start screen?", "How shall the app icon look?", "أي شعار للتطبيق؟", "أي شعار لتطبيق Beta؟", "كيف يبدو الشعار؟", "أي شكل للشعار؟", "أي من الأصوات تفضل؟", "أي مؤثر صوتي للفوز؟", "الصوت الأول أم الثاني؟", "Which design for the logo of the app?", "Which button sound do you like?", "How shall the boss character look?", "Which hero for our game?", "Which e-mail template for the invoices?", "Which character design for the game?", "أي تصميم للعدو الأول؟", "Which map for level 1 of the game?", "Which weapon looks best in the game?", "Which intro video for the app?"]) {
      expect(isLook(prompt), prompt).toBe(false);
    }
    expect(isLook("Which one do you like?", "Win effect of the game")).toBe(false);
    for (const title of ["Build the login screen", "Design a domino game", "Design a music app", "صمم تطبيق موسيقى", "أعد تصميم التطبيق بهوية بصرية جديدة", "Design a music player"]) {
      expect(isLook("Which one do you like?", title), title).toBe(true);
      expect(isLook("How shall the new identity look?", title), title).toBe(true);
    }
    expect(isLook("How shall the music player look?", "Design a music app")).toBe(true);
    expect(isLook("أي شكل يناسب مشغل الصوت؟", "صمم تطبيق كتب صوتية")).toBe(true);
    expect(isLook("كيف يبدأ التسجيل الصوتي؟", "صمم تطبيقًا لتسجيل الملاحظات الصوتية")).toBe(true);
    expect(isLook("أي تسجيل صوتي تفضل؟", "إضافة صوت عند الفوز")).toBe(false);
  });

  it("a goal with screens is told from one without", () => {
    expect(["Ship a booking app for my aunt", "تطبيق لإدارة مواعيد عيادة"].map(goalHasScreens)).toEqual([true, true]);
    expect(["Make the nightly import twice as fast", "تسريع استيراد الفواتير ليلًا"].map(goalHasScreens)).toEqual([false, false]);
  });

  it("a long text takes no time", () => {
    const start = performance.now();
    kindOf("Update", `${"names of the clinic app and the pages for ".repeat(900)}؛ ${"راجع الصفحة ثم ".repeat(900)}`);
    expect(performance.now() - start).toBeLessThan(1500);
  });
});

describe("what each step is told", () => {
  it("one sentence for each doubt, and none without it", () => {
    const start = (title: string, targetOutcome = "") => formatVisibleWork({ work: visibleWorkOf({ title, description: "", targetOutcome }), role: "build", looks: [] });
    const [review, repair, file] = ["This task may be a review.", "This may be a repair.", "This may be about the file of an app that is there"];
    expect(start("راجع شاشة الدخول وخلّها أسهل")).toContain(review);
    expect(start("Repair page header on phones")).toContain(repair);
    expect(start("بناء تطبيق مريديان", "ملف AAB موقّع للمتجر")).toContain(file);
    for (const text of [start("Add a page for payments"), start("Fix the login screen"), start("Design an app for managing clinic appointments")]) {
      for (const doubt of [review, repair, file]) expect(text).not.toContain(doubt);
    }
  });

  const work = visibleWorkOf({ title: "Add a page to edit an appointment", description: "", targetOutcome: "" });
  const told = (role: "plan" | "build" | "verify", more = {}) => formatVisibleWork({ work, role, looks: [], ...more });

  it("the planner settles the purpose, the builder gets measures and checks, the verifier tries it himself", () => {
    expect(told("plan")).toContain("put it into the handoffPacket for the builder");
    expect(told("plan")).not.toContain("touch targets");
    expect(told("build")).toContain("touch targets at least 48 high and 8 apart");
    expect(told("build")).toContain("never reported as passed");
    expect(told("verify")).toContain("Do not take the builder's word for it");
    expect(told("verify")).toContain("ui-anti-slop");
    for (const role of ["plan", "build", "verify"] as const) {
      expect(told(role)).not.toContain("It is no dashboard");
      expect(told(role).length, role).toBeLessThan(3000);
    }
  });

  it("UberDesigner is named only where it is connected, and nothing leaves the project", () => {
    expect(told("build")).not.toContain("UberDesigner");
    expect(told("build", { hasUberDesigner: true })).toContain("get_template only after you have checked that its licence allows this use");
    expect(told("build")).toContain("send no code, pictures or customer data to an outside service");
  });

  it("knows the step by its seat, its name or its role", () => {
    const step = (seatId: string | null, name: string, roleHint = "") => roleOfStep({ seatId, name, roleHint });
    expect([step("seat_architect", "Plan"), step("seat_builder", "Implement"), step("seat_qa", "Verify"), step(null, "Final review"), roleOfStep(null)]).toEqual([
      "plan", "build", "verify", "verify", "build",
    ]);
  });

  it("asks for a picture when the interface changed and none was attached", () => {
    expect(missingPictureNote(["src/Login.tsx"], ["file"], false)).toMatch(/no picture.*If your caveats say that already, nothing is missing/);
    expect(missingPictureNote(["src/Login.tsx"], ["file"], true)).toBeNull();
    expect(missingPictureNote(["src/Login.tsx"], ["image"], false)).toBeNull();
    expect(missingPictureNote(["lib/home.dart"], ["video"], false)).toBeNull();
    expect(missingPictureNote(["src/db.ts", "tests/Login.test.tsx", "tests/page.html"], [], false)).toBeNull();
  });
});
