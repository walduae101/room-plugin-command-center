import { arabic } from "../shared/arabic";
/** Every setting by its place on the page, under the words he has for it. The words of both languages lead to it. */
export const SETTINGS_PLACES = [
  { id: "order", ar: arabic`أي نموذج يعمل أولاً`, en: "Which model works first", words: arabic`نموذج نماذج موديل غير ترتيب أقوى متوازن مجاني ذكاء model order models strongest balanced free first ai change` },
  { id: "balance", ar: arabic`وازن حسب صعوبة العمل`, en: "Balance by how hard the work is", words: arabic`نموذج توازن خفيف صعب model balance light hard` },
  { id: "effort", ar: arabic`أقصى جهد للكل`, en: "Full effort for all", words: arabic`جهد تفكير بطيء سرعة نموذج effort reasoning thinking slow fast model` },
  { id: "easy", ar: arabic`السهل أخف`, en: "Lighter for easy work", words: arabic`جهد سهل بسيط صغير خفيف وفر توفير حصة استهلاك نموذج effort easy small simple light save quota model` },
  { id: "list", ar: arabic`قائمة نماذجك`, en: "The list of your models", words: arabic`نموذج موديل أضف احذف رتب اختيار مزود model add remove sort choose provider claude gpt gemini` },
  { id: "credits", ar: arabic`رصيد Cloudroom`, en: "Cloudroom credits", words: arabic`كم رصيد مال فلوس نقود مصاريف مصروف دفع شحن صرف صرفت باقي بقي نموذج credit money balance pay spend cost model` },
  { id: "quotas", ar: arabic`الحصص والحسابات`, en: "Quotas and accounts", words: arabic`كم حصة حساب اشتراك استهلاك متبق باق باقي بقي quota account subscription usage left provider` },
  { id: "asked", ar: arabic`متى يسألك الفريق`, en: "When your team asks you", words: arabic`يسألني اسألني تسألني سؤال أسئلة موافقة إذن استقلال تلقائي قرار ask asks me question approve permission autonomy decide` },
  { id: "designs", ar: arabic`أرني التصاميم قبل بنائها`, en: "Show me designs first", words: arabic`تصميم صور شكل واجهة design picture look screen` },
  { id: "computer", ar: arabic`كم يستهلك فريقك من جهازك`, en: "Share of your computer", words: arabic`جهاز كمبيوتر حاسوب لابتوب بطيء ثقيل سرعة معالج ذاكرة computer laptop slow speed cpu processor memory` },
  { id: "projects", ar: arabic`إعدادات كل مشروع`, en: "The settings of each project", words: arabic`ميزانية مال فلوس نقود مصاريف مصروف صرف يصرف حد سقف أقصى يومي يوميا اليوم تكلفة صلاحيات إذن سماح أدوات متصفح budget money limit cap daily day cost permission allow tools browser` },
  { id: "may use", ar: arabic`ما يُسمح للفريق باستعماله`, en: "What the team may use", words: arabic`متصفح صلاحيات إذن سماح منع أدوات أوامر جهاز نشر browser permission allow forbid tools commands computer publish` },
  { id: "services", ar: arabic`الخدمات المتصلة`, en: "Connected services", words: arabic`خدمة ربط اتصال تسجيل دخول service connect sign in login mcp connector github figma` },
  { id: "new service", ar: arabic`أضف خدمة`, en: "Add a service", words: arabic`خدمة ربط اتصال إضافة service connect add mcp connector` },
  { id: "phone", ar: arabic`نبّهني على هاتفي`, en: "Alerts on my phone", words: arabic`إشعارات إشعار تنبيه نبهني ينبهني هاتف جوال موبايل تليفون أوقف طفي notification notifications alert phone mobile push stop turn off` },
  { id: "morning report", ar: arabic`تقرير الصباح`, en: "Morning report", words: arabic`صباح ليل تقرير ملخص إشعار morning night report summary notification` },
  { id: "quiet hours", ar: arabic`ساعات الهدوء`, en: "Quiet hours", words: arabic`هدوء ليل وقت نوم إزعاج لا تزعجني يزعجني اكتم كتم أسكت سكوت صامت إشعارات إشعار تنبيه هاتف جوال quiet night sleep silent silence mute disturb notification alert phone` },
  { id: "sounds", ar: arabic`الأصوات`, en: "Sounds", words: arabic`صوت رنين نغمة اكتم كتم أسكت صامت مستوى عالي أوقف طفي سكر sound volume mute silent ring tone loud stop turn off` },
  { id: "language", ar: arabic`اللغة`, en: "Language", words: arabic`لغة غير عربي إنجليزي language change arabic english` },
  { id: "agent models", ar: arabic`نماذج لكل وكيل`, en: "Models for each agent", words: arabic`مدير وكيل فريق موظف نموذج موديل manager agent team seat model` },
  { id: "new chats", ar: arabic`محادثاتك الجديدة تبدأ بأول نموذج في قائمتك`, en: "Your new chats start with the first model of your list", words: arabic`محادثة جديدة نموذج chat new default model` },
  { id: "taste", ar: arabic`ذوقك كما تعلّمه الفريق`, en: "Your taste as the team has learned it", words: arabic`ذوق تصميم ألوان خط أسلوب taste design color font style` },
  { id: "skills", ar: arabic`المهارات`, en: "Skills", words: arabic`مهارة مهارات قواعد خبرة تثبيت ثبت تصميم حركة كتابة skill skills rules install design motion writing` },
  { id: "web page", ar: arabic`اللوحة صفحةً على الإنترنت`, en: "The board as a page on the web", words: arabic`نشر صفحة رابط مشاركة إنترنت موقع publish page link share web site` },
  { id: "old folders", ar: arabic`مجلدات الأعمال المنتهية`, en: "Folders of finished work", words: arabic`مساحة قرص تخزين تنظيف مجلد ملفات space disk storage clean folder files` },
  { id: "usage", ar: arabic`الاستهلاك والجودة`, en: "Usage and quality", words: arabic`كم نسخة احتياطية أيام استهلاك صرف صرفت رموز كلمات جودة نجاح إحصاء backup copy days usage tokens quality success statistics` },
  { id: "read projects", ar: arabic`حدّث المشاريع من Cloudroom`, en: "Read the projects from Cloudroom again", words: arabic`تحديث مزامنة ناقص مشروع refresh sync reload missing project` },
] as const;

export type SettingsPlace = (typeof SETTINGS_PLACES)[number]["id"];

/** The words that lead to the settings of a project. */
export const PROJECT_WORDS = SETTINGS_PLACES.find((place) => place.id === "projects")!.words;

/** The words that a setting has on the page and in the quick search. */
export const placeName = (id: SettingsPlace, ar: boolean): string => SETTINGS_PLACES.find((place) => place.id === id)![ar ? "ar" : "en"];
