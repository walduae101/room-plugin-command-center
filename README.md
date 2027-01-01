# Executive Center

Executive Center is a plugin for Cloudroom. You describe a project in your own words, and a team of AI agents plans it, builds it and shows you the result. You see everything on one page and are asked only when a decision is really yours.

[العربية](#العربية)

## Your first quarter of an hour

1. **Install it.** In Cloudroom Desktop open **Plugins**, click the download icon (**Install plugin from a link**), paste this address and click **Install**:

   ```text
   https://github.com/walduae101/room-plugin-executive-center
   ```

   Cloudroom builds the plugin on your computer and asks you to approve it.
2. **Have one AI account ready.** The agents work with the AI programs that you are signed in to in Cloudroom, for example Codex or Claude Code.
3. **Open it.** Choose **Executive Center** in Cloudroom. A fresh install starts in English. For Arabic, open the gear and change **Language** under **Preferences and alerts**.
4. **Start a project with one sentence.** Press **New project** and answer "What should your team build?", for example "An online perfume shop that is easy to use on a phone". Press **Start**. The team chooses a name if you give none. You can also paste a GitHub link, choose from your GitHub account, or choose a folder on your computer.
5. **Answer what the team asks.** The manager of the project makes a plan and gives the work to agents. For something with a screen you are usually shown pictures of a few designs first, and you choose one.
6. **Look at the result.** Press a finished piece of work to see its pictures, what changed and how it was checked. Then approve it, ask for changes, or leave it to the manager.

Your computer has to stay on and awake, and Cloudroom has to stay open, while the team works.

**Good to know before you start:** a project that you start here works by itself. Its agents run commands and change files on your computer without asking you each time, and the window says so before you press Start. If you want to be asked first, change **When your team asks you** in the settings. Projects that you already have in Cloudroom begin with **Before every task**.

## The page

There is one calm page. From top to bottom it shows:

- One sentence that says what waits for you and what is going on, with a button to stop all projects or resume them.
- **Needs you**: one card for each question.
- **Your projects**: what happens in each of them. Pinned projects stay in the order you give them.
- **Finished recently**: the newest results, with pictures where there are some.
- A box at the bottom. Write to the manager of all projects there. On the page of a project the box writes to the manager of that project.

A project has a page of its own: what needs you, what happens now, what is being reviewed, what comes next, the team, the results and the goal.

The search button, or `Ctrl+K` (`Cmd+K` on a Mac), finds projects, work, results and settings in everyday words.

You have 8 seconds to take back an answer, an approval, a deletion of work or a new project. Nothing reaches the team before that.

## When the team asks you

With **Only when it must be you**, the team decides everything else itself and tells you. It comes to you for five matters:

- money
- publishing to people
- your devices and keys
- the law
- the final launch

Before one of these five really happens, you are asked to confirm it once more.

Two things do not come to you. The team signs apps itself with the key that lies on your computer, and asks only if the key is missing or has to be replaced. It also settles by itself whether it may use a picture, sound, text or font. See [Honest limits](#honest-limits).

There is also a choice between designs with pictures. If you do not choose within two hours, the team starts with the one it recommends, and you can still change it. You can switch this choice off with **Show me designs first**.

The team does not ask twice about the same matter. Before a question reaches you, AI compares it with what you have said in this project during the last 7 days and with your fixed rules. If you have settled it, the manager gets your earlier answer instead. There are limits on purpose: a yes to a payment counts only for the work it was given for, the final launch is always asked, and when the comparison is not certain you are asked.

Most cards have other ways to answer: put it off for 2 hours or until tomorrow morning, answer in your own words, ask for the 3 best solutions, or press **I don't understand this** and the manager writes it more clearly.

A manager can also propose one larger order in the chat. Nothing starts until you press **Start the work**.

You can choose three ways of being asked, for all projects or for one: **Only when it must be you**, **For delicate work as well** and **Before every task**.

## How your agents work

Each project has a manager of its own, and one Executive GM looks after all of them. The manager turns your goal into tasks. Each task has a clear result and names the files it may touch. Most tasks go through four steps:

1. **Plan.** An architect reads the project, looks for risks and splits the work into steps that can be checked.
2. **Build.** A builder makes the change in a copy of its own, so that agents do not get in each other's way.
3. **Check.** A verifier runs the tests, tries the result and hands in what it found, with pictures for work you can see. Where the task has tests of its own, the board runs them once more itself.
4. **Review.** You approve it, or the manager does, depending on what you chose. An AI reviewer that did not do the work first compares the result with what the task has to fulfil. That is written down in two to four points before the work begins.

Small changes skip the plan. There are also a researcher and a code reviewer, and a manager can hire more agents for a while.

The same rules hold for all of them:

- They use only the models on your list, in your order. When one reaches its limit, the next one goes on.
- They say what they checked and what they could not check. A step that ends without a result or evidence is tried again.
- What went wrong is kept as a short rule for the project. Rules that came up more than once go to later tasks with their instructions.
- They ask you only about [matters that are yours](#when-the-team-asks-you).

### Skills

A skill is a page of rules that an agent reads when its work calls for it. Three come with the plugin for the agents of your projects:

- [ui-anti-slop](skills/ui-anti-slop/SKILL.md): checks an interface before it is handed over, from spacing and touch targets to text that runs from right to left.
- [free-assets-first](skills/free-assets-first/SKILL.md): looks for free pictures, sounds and fonts first, and notes where each file came from.
- [workspace-hygiene](skills/workspace-hygiene/SKILL.md): removes the temporary files of a task and nothing else.

A skill of your own with the same name comes first. Under **Settings**, **Advanced**, **Skills** you can install 18 public skills for design, motion and writing with one press. They come from the GitHub repositories of their authors, and all your chats in Cloudroom can use them.

## Night mode

Press **Night**, choose the hour at which it ends, and press **Start the night**. The team saves a copy of every project first, and then works until that hour. After it your own settings are back, and the work goes on with them. You can choose the projects and keep your phone quiet. Projects that usually ask before every task can join for this one night.

In the morning a card leads to the report: what was finished in each project, what was set aside, and the result of a last check. **Go back to before the night** undoes the night for a project. It shows you first what would go away, and it keeps a copy.

Keep the computer plugged in and awake. If it sleeps, the work stops, and the report says so.

## Settings

The settings are one page with four sections. Each change is saved when you press it and can be taken back.

- **Models**: which model works first (**Strongest first**, **Balanced**, **Free first** or **My own order**), the list of models you allow, less effort for easy work, Cloudroom credits, quotas and accounts.
- **Agents and projects**: when your team asks you, designs first or not, how much of your computer the agents may use, and the settings of each project.
- **Abilities and services**: what the team may use, and connected services.
- **Preferences and alerts**: alerts on your phone, the morning report, quiet hours, sounds and language.

Below them is **Advanced**, with things you rarely need, such as models for single agents, skills, your taste in designs, and the board as a web page.

A project has its own settings too: models, rules, pictures and files the team goes by, a daily limit, regular checks and safety points.

## Privacy and safety

**What is stored where**

- The board keeps its data in a database on your computer, in Cloudroom's data folder: `<dataDir>/plugins/executive-center/data.db`. Pictures and copies that it makes itself lie beside it, outside your project folders.
- The database is copied once a day into the folder `board-copies` beside it, and before an update that changes its tables. The newest seven daily copies stay. `README.txt` there says how to go back to one. On Windows `restore-board.cmd` does it for you.
- The plugin sends no usage statistics and uses no outside server of its own.
- The board becomes a web page only if you publish it. You choose whether it is private or open to anyone with the link. Hosting uses your Cloud Credits.

**What goes to AI providers**

- Agents read your goal, your messages and the files they need. That text goes to the provider of the model they work with, under your account and that provider's terms.
- The board also asks short questions of its own, for example to review work, to name tasks or to compare a question with your earlier answers. They go through Cloudroom to Codex, Claude Code or Antigravity, whichever your model list allows and is available.
- If you make a list of models, the team uses only the models on it. For work that other models refuse you can choose separate ones.

**Secrets**

- The board hides passwords, keys and tokens that it recognises before it stores or shows text, and it does not show or copy known secret files such as `.env` or key files. It works by patterns, so it can miss a secret in an unusual form. The agents themselves work in your project folder and can read what lies there. Keep secrets out of it where you can.

**Safety points**

- Executive Center saves the state of a project before big steps, such as the first start, a night, or new work that goes into the project. You can also save one by hand and restore one from the settings of the project.
- In a project with Git, safety points are kept in the project's own repository, outside your branches. For a folder without Git, a private copy is kept in the plugin's data folder.
- With Git, each agent normally works in a copy of its own, and accepted work is then added to the project.
- Secret files, locked files, files over 100 MB and whatever goes beyond 500 MB in all are left out of a safety point. It is no replacement for a backup of your own.
- A folder without Git and with more than 50,000 files is copied once a day instead: code, texts and settings first, then pictures and sounds while there is room. One copy takes at most a twentieth of the free disk space and never more than 40 GB. Secret files, results of checks and finished builds stay out, and the settings of the project name what is missing.

**Your computer**

- On Windows you can limit how much of the processor and memory all agents together may use. It starts at 50%, and you can change it or switch it off under **Share of your computer**. Android emulators and Gradle or Kotlin build services that run on by themselves count as well, also when you started them. At the memory limit new work waits, and running work goes on.
- A daily limit for a project stops its work for that day when it is used up, or only tells you, as you choose. There is no limit until you set one.

## Requirements

- Cloudroom 221 or newer (plugin SDK 0.6.65 or newer).
- At least one AI provider that you are signed in to in Cloudroom.
- Git, for separate copies for each agent, for safety points and for projects from GitHub.
- The GitHub program `gh`, signed in, only for **Choose from your GitHub account**.

## Install, update and remove from the command line

```sh
room-cli plugin install https://github.com/walduae101/room-plugin-executive-center --yes
```

To follow the 2.x versions:

```sh
room-cli plugin install git:https://github.com/walduae101/room-plugin-executive-center.git@semver:^2.0.0 --yes
```

To update, press **Update now** when the board says **Update ready**, or run:

```sh
room-cli plugin update executive-center
```

With the desktop app you still approve an install or an update in the app.

To remove it:

```sh
room-cli plugin remove executive-center
```

On Windows, first set **Share of your computer** to **No limit** and wait a minute. Otherwise programs that are already limited stay so until they end. Removing also deletes the plugin's settings in Cloudroom. Your project folders stay where they are. If you want to keep the history of the board, or the safety points of folders without Git, copy `<dataDir>/plugins/executive-center` first.

### If you used Command Center

Executive Center is the new name of Command Center from this address. Cloudroom knows a plugin by its id, so an update cannot change the name. Install Executive Center once with the address above. At its first start it does the rest:

1. It copies your projects, results, settings, safety points and the chats of the team.
2. It turns the old plugin off. The tools of both have the same names, so do not run them side by side.
3. It opens with your board. A large board needs up to a minute, and the page stays empty meanwhile. Work that is under way goes on.

Your old data stays where it was. When the new board looks right, you can remove the old plugin with `room-cli plugin remove command-center`. If the move fails, the old plugin is turned on again, and Cloudroom shows a note at Executive Center. The Command Center on Cloudroom's **Plugins** page belongs to another author, and Executive Center leaves it alone.

## Honest limits

- The agents use your own AI plans, quotas and credits. Large projects and nights use a lot of them. Cloudroom credits are not used for this work unless you allow it under **Models**.
- AI agents make mistakes. Checks and an automatic review find many of them, not all.
- The team does not ask you about rights to pictures, music, texts, fonts or names. It assumes that the material of a project is yours, notes where it comes from, and replaces what turns out to belong to somebody else. Check the rights yourself before you publish.
- The limit for processor and memory works on Windows only, on computers with up to 64 logical processors.
- The board has not been tested on iPhone or in Safari.
- A project with Git gets no safety point while more than 50,000 files are new or changed since the last commit. The work goes on without one, and the project says so. A folder that large without Git has one copy a day and none before single steps.
- This is a community plugin. Cloudroom has not reviewed it.

## For developers

### Build and test

```sh
npm install
npm run typecheck
npm test
npm run build
```

`npm run dev` rebuilds and reloads the plugin after every change. To install your own copy:

```sh
room-cli plugin install path:/absolute/path/to/room-plugin-executive-center --yes
```

### Where things are

- `server.ts` registers the tools, calls, routes and commands. The logic behind them is in `src/server`.
- `app.tsx` is the frame of the interface. The pages and cards are in `src/app`.
- `src/shared` holds what both sides use, such as the data model and the rules in `owner-gates.ts` that decide what is asked.
- `skills` holds the skills that come with the plugin.
- `tests` holds the tests (Vitest).

### Tools for agents

The plugin gives the agents 33 tools whose names begin with `hq_`, for example `hq_create_task`, `hq_ask_owner_decision`, `hq_propose_design_options`, `hq_propose_orders` and `hq_worker_submit_evidence`. Each one checks the role and the project of the agent that calls it.

### Commands

```sh
room-cli executive-center status
room-cli executive-center portfolio
room-cli executive-center tasks [projectId]
room-cli executive-center agents
room-cli executive-center decisions
room-cli executive-center gm
room-cli executive-center audit-human [projectId]
room-cli executive-center defaults
room-cli executive-center apply-defaults --file ./defaults.json
room-cli executive-center sweep [--unblock <projectId>]
room-cli executive-center overnight <status|start|stop|handover>
```

Every command works in a terminal that does not belong to a chat. A chat, and a terminal you open inside it, reads only its own project, with `status`, `portfolio`, `tasks`, `agents`, `decisions` and `audit-human`. The Executive GM's chat reads everything and may run `sweep` and `overnight handover`. No chat can run `apply-defaults`, `sweep --unblock`, `overnight start` or `overnight stop`. The activity log records each change made here with its caller.

### Security notes

- The routes for pictures, reports and icons accept local calls only. They stay inside allowed folders, refuse known secret files and network paths, and serve reports in a sandbox without outside content.
- Other plugins may only read the board. Calls that approve, answer, publish, delete or change something are refused to them.
- Cloudroom does not tell a plugin whether your window or an agent's shell made a local call. Approvals, and actions that go public or cannot be undone, are therefore recorded as made "through a local call".

Changes are listed in [CHANGELOG.md](CHANGELOG.md). Problems and questions: [GitHub issues](https://github.com/walduae101/room-plugin-executive-center/issues).

---

## العربية

<div dir="rtl">

مركز القيادة (Executive Center) إضافة لبرنامج Cloudroom. تصف مشروعك بكلماتك، فيخطط له فريق من وكلاء الذكاء الاصطناعي ويبنيه ويعرض عليك النتيجة. ترى كل شيء في صفحة واحدة، ولا تُسأل إلا حين يكون القرار لك أنت.

### أول ربع ساعة

1. **ثبّتها.** في Cloudroom Desktop افتح **Plugins**، ثم اضغط أيقونة التنزيل (**Install plugin from a link**)، والصق هذا العنوان واضغط **Install**:

   ```text
   https://github.com/walduae101/room-plugin-executive-center
   ```

   يبني Cloudroom الإضافة على جهازك ويطلب موافقتك عليها.
2. **جهّز حساباً واحداً للذكاء الاصطناعي.** يعمل الوكلاء ببرامج الذكاء الاصطناعي التي سجّلت الدخول إليها في Cloudroom، مثل Codex أو Claude Code.
3. **افتحها.** اختر **Executive Center** في Cloudroom. تبدأ الإضافة بالإنجليزية بعد التثبيت. للعربية افتح الترس وغيّر **Language** تحت **Preferences and alerts**.
4. **ابدأ مشروعاً بجملة واحدة.** اضغط **مشروع جديد** وأجب عن سؤال «ماذا تريد أن يبني فريقك؟»، مثل: «متجر عطور على الإنترنت، سهل على الهاتف». ثم اضغط **ابدأ**. إن لم تكتب اسماً اختاره الفريق. وتستطيع أيضاً أن تلصق رابط GitHub، أو تختار من حسابك في GitHub، أو تختار مجلداً من جهازك.
5. **أجب عما يسألك عنه الفريق.** يضع مدير المشروع خطة ويوزع العمل على الوكلاء. إن كان للعمل شاشة، تُعرض عليك غالباً صور عدة تصاميم أولاً لتختار واحداً.
6. **انظر إلى النتيجة.** اضغط العمل المنجز لترى صوره وما الذي تغيّر وكيف فُحص. ثم اعتمده، أو اطلب تعديلاً، أو اترك القرار للمدير.

يجب أن يبقى جهازك يعمل ولا ينام، وأن يبقى Cloudroom مفتوحاً، ما دام الفريق يعمل.

**اعرف هذا قبل أن تبدأ:** المشروع الذي تبدؤه هنا يعمل وحده. ينفّذ وكلاؤه الأوامر ويغيّرون الملفات على جهازك دون أن يسألوك كل مرة، وتقول النافذة ذلك قبل أن تضغط «ابدأ». إن أردت أن تُسأل أولاً فغيّر **متى يسألك الفريق** في الإعدادات. أما المشاريع الموجودة عندك في Cloudroom من قبل فتبدأ بخيار **قبل كل عمل**.

### الصفحة

هناك صفحة واحدة هادئة. ترى فيها من الأعلى إلى الأسفل:

- جملة واحدة تقول ما الذي ينتظرك وما الذي يجري، ومعها زر يوقف كل المشاريع أو يستأنفها.
- **يحتاجك**: بطاقة لكل سؤال.
- **مشاريعك**: ما يجري في كل منها. المشاريع المثبتة تبقى بالترتيب الذي تختاره.
- **أُنجز مؤخراً**: أحدث النتائج، ومعها صورها إن وُجدت.
- مربع كتابة في الأسفل تكتب فيه إلى مدير كل المشاريع. وفي صفحة المشروع يصل ما تكتبه إلى مدير ذلك المشروع.

ولكل مشروع صفحته: ما يحتاجك، وما يعمل الآن، وما هو قيد المراجعة، وما يأتي بعده، والفريق، والنتائج، والهدف.

زر البحث أو `Ctrl+K` (وعلى أجهزة Mac `Cmd+K`) يجد المشاريع والأعمال والنتائج والإعدادات بكلمات عادية.

لديك 8 ثوانٍ لتتراجع عن إجابة أو اعتماد أو حذف عمل أو مشروع جديد. لا يصل شيء إلى الفريق قبل ذلك.

### متى يسألك الفريق

مع خيار **عند الضرورة فقط** يقرر الفريق كل ما عدا ذلك بنفسه ويخبرك. ويرجع إليك في خمسة أمور:

- المال
- النشر للناس
- أجهزتك ومفاتيحك
- القانون
- الإطلاق النهائي

وقبل أن يحدث أحد هذه الأمور فعلاً نطلب منك تأكيده مرة ثانية.

وهناك أمران لا يصلان إليك. يوقّع الفريق التطبيقات بنفسه بالمفتاح الموجود على جهازك، ولا يسألك إلا إذا كان المفتاح مفقوداً أو يجب استبداله. ويقرر بنفسه أيضاً هل يجوز له استعمال صورة أو صوت أو نص أو خط. انظر [حدود يجب أن تعرفها](#حدود-يجب-أن-تعرفها).

ويُعرض عليك أيضاً الاختيار بين تصاميم بالصور. إن لم تختر خلال ساعتين بدأ الفريق بالتصميم الذي يوصي به، وتستطيع تغييره بعد ذلك. ويمكنك إيقاف هذا الاختيار من **أرني التصاميم قبل بنائها**.

لا يسألك الفريق مرتين عن الأمر نفسه. قبل أن يصل إليك سؤال، يقارنه الذكاء الاصطناعي بما قلته في هذا المشروع خلال آخر 7 أيام وبقواعدك الثابتة. فإن كنت قد حسمته وصلت إجابتك السابقة إلى المدير بدل السؤال. ولهذا حدود مقصودة: موافقتك على دفع مبلغ تسري على العمل الذي أُعطيت له فقط، والإطلاق النهائي نسألك عنه دائماً، وإن لم تكن المقارنة مؤكدة سألناك.

في معظم البطاقات طرق أخرى للرد: أجّلها ساعتين أو إلى صباح الغد، أو أجب بكلماتك، أو اطلب أفضل 3 حلول، أو اضغط **لم أفهم السؤال** فيكتبه المدير بوضوح أكبر.

وقد يقترح عليك المدير في المحادثة أمراً واحداً كبيراً. لا يبدأ شيء حتى تضغط **ابدأ التنفيذ**.

أمامك ثلاثة خيارات، لكل المشاريع أو لمشروع واحد: **عند الضرورة فقط**، **وعند الأعمال الحساسة أيضاً**، **قبل كل عمل**.

### كيف يعمل وكلاؤك

لكل مشروع مديره، وفوقهم مدير تنفيذي واحد يتابعها كلها. يحوّل المدير هدفك إلى مهام، لكل منها نتيجة واضحة والملفات التي يجوز لها أن تمسّها. تمر معظم المهام بأربع خطوات:

1. **التخطيط.** يقرأ مهندس المشروع، ويبحث عن المخاطر، ويقسّم العمل إلى خطوات يمكن فحصها.
2. **البناء.** ينفّذ وكيل آخر التغيير في نسخة تخصه، فلا يعطّل الوكلاء بعضهم.
3. **الفحص.** يشغّل فاحص الاختبارات ويجرّب النتيجة ويسلّم ما وجده، ومعه صور لكل عمل يُرى. وإن كانت للمهمة اختبارات تخصها شغّلتها اللوحة بنفسها مرة أخرى.
4. **المراجعة.** تعتمد أنت العمل أو يعتمده المدير، بحسب اختيارك. وقبل ذلك يقارن مراجع آلي لم يشارك في العمل النتيجةَ بالمطلوب من المهمة، وهو مكتوب في نقطتين إلى أربع نقاط قبل بدء العمل.

التغييرات الصغيرة تتجاوز التخطيط. وهناك أيضاً باحث ومراجع للشيفرة، ويستطيع المدير أن يستعين بوكلاء آخرين لفترة.

وتسري القواعد نفسها على الجميع:

- يستعملون النماذج التي في قائمتك فقط وبترتيبك. وإذا بلغ أحدها حدّه أكمل الذي بعده.
- يقولون ما الذي فحصوه وما الذي لم يستطيعوا فحصه. والخطوة التي تنتهي بلا نتيجة ولا دليل تُعاد.
- ما أخطؤوا فيه يُحفظ قاعدة قصيرة للمشروع. وما تكرر منها يصل إلى المهام اللاحقة مع تعليماتها.
- لا يسألونك إلا عما هو [قرارك أنت](#متى-يسألك-الفريق).

#### المهارات

المهارة صفحة قواعد يقرؤها الوكيل عندما يحتاج إليها عمله. تأتي 3 منها مع الإضافة لوكلاء مشاريعك:

- [ui-anti-slop](skills/ui-anti-slop/SKILL.md): تفحص الواجهة قبل تسليمها، من المسافات وأحجام الأزرار إلى النص من اليمين إلى اليسار.
- [free-assets-first](skills/free-assets-first/SKILL.md): تبحث أولاً عن صور وأصوات وخطوط مجانية، وتدوّن مصدر كل ملف.
- [workspace-hygiene](skills/workspace-hygiene/SKILL.md): تزيل الملفات المؤقتة للمهمة ولا شيء غيرها.

إن كانت عندك مهارة بالاسم نفسه فهي المقدّمة. ومن **الإعدادات** ثم **متقدم** ثم **المهارات** تثبّت بضغطة واحدة 18 مهارة عامة للتصميم والحركة والكتابة. تأتي من مستودعات أصحابها على GitHub، وتستطيع كل محادثاتك في Cloudroom أن تستعملها.

### الوضع الليلي

اضغط **الليل**، واختر الساعة التي ينتهي فيها، ثم اضغط **ابدأ الليل**. يحفظ الفريق نسخة من كل مشروع أولاً، ثم يعمل حتى تلك الساعة. بعدها تعود إعداداتك كما كانت ويستمر العمل بها. تستطيع أن تختار المشاريع وأن تُبقي هاتفك صامتاً. والمشاريع التي تسألك عادة قبل كل عمل تستطيع أن تنضم لهذه الليلة وحدها.

في الصباح تقودك بطاقة إلى التقرير: ما أُنجز في كل مشروع، وما تُرك جانباً، ونتيجة فحص أخير. وزر **ارجع إلى ما قبل الليل** يلغي ما حدث في الليل لمشروع. يعرض لك أولاً ما الذي سيزول، ويحتفظ بنسخة.

أبقِ الجهاز موصولاً بالكهرباء ولا تدعه ينام. إن نام توقف العمل، ويذكر التقرير ذلك.

### الإعدادات

الإعدادات صفحة واحدة فيها أربعة أقسام. يُحفظ كل تغيير بمجرد الضغط، وتستطيع التراجع عنه.

- **النماذج**: أي نموذج يعمل أولاً (**الأقوى أولاً** أو **المتوازن** أو **المجاني أولاً** أو **ترتيبي**)، وقائمة النماذج التي تسمح بها، وجهد أخف للعمل السهل، ورصيد Cloudroom، والحصص والحسابات.
- **الوكلاء والمشاريع**: متى يسألك الفريق، وهل تُعرض عليك التصاميم أولاً، وكم يستعمل الوكلاء من جهازك، وإعدادات كل مشروع.
- **القدرات والخدمات**: ما يُسمح للفريق باستعماله، والخدمات المتصلة.
- **التفضيلات والتنبيهات**: تنبيهات الهاتف، وتقرير الصباح، وساعات الهدوء، والأصوات، واللغة.

وتحتها **متقدم**، وفيه ما تحتاجه نادراً، مثل نماذج لوكيل بعينه، والمهارات، وذوقك في التصاميم، واللوحة كصفحة ويب.

ولكل مشروع إعداداته أيضاً: النماذج، والقواعد، والصور والملفات التي يهتدي بها الفريق، وحد يومي، وفحص دوري، ونقاط الأمان.

### الخصوصية والأمان

**ما الذي يُحفظ وأين**

- تحفظ اللوحة بياناتها في قاعدة بيانات على جهازك داخل مجلد بيانات Cloudroom: `<dataDir>/plugins/executive-center/data.db`. والصور والنسخ التي تصنعها بنفسها تبقى بجانبها خارج مجلدات مشاريعك.
- تُنسخ قاعدة البيانات مرة كل يوم إلى المجلد `board-copies` بجانبها، وقبل كل تحديث يغيّر بنيتها. وتبقى أحدث 7 نسخ يومية. يشرح `README.txt` هناك طريقة الرجوع إلى نسخة، وعلى Windows ينفذها عنك `restore-board.cmd`.
- لا ترسل الإضافة إحصاءات استعمال، ولا تستعمل خادماً خارجياً خاصاً بها.
- لا تصبح اللوحة صفحة ويب إلا إذا نشرتها أنت. وتختار هل تكون خاصة أم مفتوحة لكل من لديه الرابط. تستهلك الاستضافة من رصيد Cloud Credits لديك.

**ما الذي يصل إلى مزوّدي الذكاء الاصطناعي**

- يقرأ الوكلاء هدفك ورسائلك والملفات التي يحتاجونها. يصل هذا النص إلى مزوّد النموذج الذي يعملون به، بحسابك أنت وبشروط ذلك المزوّد.
- وتطرح اللوحة أسئلة قصيرة من عندها، مثلاً لمراجعة عمل أو تسمية الأعمال أو مقارنة سؤال بإجاباتك السابقة. تمر هذه الأسئلة عبر Cloudroom إلى Codex أو Claude Code أو Antigravity، بحسب ما تسمح به قائمتك وما هو متاح.
- إن وضعت قائمة نماذج فلا يستعمل الفريق غير ما فيها. ولما ترفضه النماذج الأخرى تستطيع أن تختار نماذج منفصلة.

**الأسرار**

- تُخفي اللوحة كلمات المرور والمفاتيح والرموز التي تتعرف عليها قبل أن تحفظ النص أو تعرضه، ولا تعرض ملفات الأسرار المعروفة مثل `.env` أو ملفات المفاتيح ولا تنسخها. تعتمد في ذلك على أنماط، فقد يفوتها سر مكتوب بشكل غير مألوف. أما الوكلاء أنفسهم فيعملون في مجلد مشروعك ويستطيعون قراءة ما فيه. فأبقِ الأسرار خارجه ما استطعت.

**نقاط الأمان**

- يحفظ Executive Center حالة المشروع قبل الخطوات الكبيرة، مثل البدء الأول، أو الليل، أو دخول عمل جديد إلى المشروع. وتستطيع أن تحفظ نقطة بنفسك وأن تسترجع نقطة من إعدادات المشروع.
- في المشروع الذي يستعمل Git تُحفظ النقاط في مستودع المشروع نفسه خارج فروعك. وللمجلد الذي لا يستعمل Git تُحفظ نسخة خاصة في مجلد بيانات الإضافة.
- مع Git يعمل كل وكيل عادة في نسخة خاصة به، ثم يُضاف العمل المقبول إلى المشروع.
- لا تشمل نقطة الأمان ملفات الأسرار، ولا الملفات المقفلة، ولا الملفات التي تزيد على 100 MB، ولا ما يتجاوز 500 MB في المجموع. وهي لا تغنيك عن نسخة احتياطية من عندك.
- المجلد الذي لا يستعمل Git ويزيد على 50,000 ملف يُنسخ مرة كل يوم بدلاً من ذلك: الشيفرة والنصوص والإعدادات أولاً، ثم الصور والأصوات ما دام المكان يتسع. لا تتجاوز النسخة جزءاً من 20 من المساحة الفارغة، ولا تزيد أبداً على 40 GB. تبقى خارجها ملفات الأسرار ونتائج الفحص والنسخ الجاهزة، وتذكر إعدادات المشروع ما ينقصها.

**جهازك**

- على Windows تستطيع أن تحدد كم يستعمل كل الوكلاء معاً من المعالج والذاكرة. يبدأ الحد عند 50%، وتستطيع تغييره أو إلغاءه في «كم يستهلك فريقك من جهازك». ويشمل أيضاً محاكيات Android وخدمات البناء Gradle وKotlin التي تبقى تعمل وحدها، حتى إن شغّلتها أنت. إن بلغت الذاكرة الحد انتظر العمل الجديد واستمر العمل الجاري.
- الحد اليومي للمشروع يوقف عمله لذلك اليوم عند بلوغه، أو يخبرك فقط، كما تختار. ولا حد إلى أن تضعه أنت.

### المتطلبات

- Cloudroom 221 أو أحدث (و Plugin SDK 0.6.65 أو أحدث).
- مزوّد واحد على الأقل للذكاء الاصطناعي سجّلت الدخول إليه في Cloudroom.
- برنامج Git، للنسخ المنفصلة لكل وكيل ولنقاط الأمان وللمشاريع من GitHub.
- برنامج GitHub `gh` مع تسجيل الدخول، فقط لخيار **اختر من حسابك في GitHub**.

### التثبيت والتحديث والإزالة من سطر الأوامر

```sh
room-cli plugin install https://github.com/walduae101/room-plugin-executive-center --yes
```

لمتابعة إصدارات 2.x:

```sh
room-cli plugin install git:https://github.com/walduae101/room-plugin-executive-center.git@semver:^2.0.0 --yes
```

للتحديث اضغط **تحديث الآن** حين تقول اللوحة **يتوفر تحديث**، أو نفّذ:

```sh
room-cli plugin update executive-center
```

مع تطبيق سطح المكتب تبقى الموافقة على التثبيت أو التحديث لك داخل التطبيق.

للإزالة:

```sh
room-cli plugin remove executive-center
```

على Windows اجعل «كم يستهلك فريقك من جهازك» على **بلا حد** أولاً وانتظر دقيقة، وإلا بقي الحد على البرامج العاملة حتى تنتهي. وتحذف الإزالة أيضاً إعدادات الإضافة في Cloudroom. وتبقى مجلدات مشاريعك في مكانها. إن أردت الاحتفاظ بسجل اللوحة، أو بنقاط الأمان للمجلدات التي لا تستعمل Git، فانسخ `<dataDir>/plugins/executive-center` أولاً.

### إن كنت تستعمل Command Center

‏Executive Center هو الاسم الجديد لإضافة Command Center من هذا العنوان. يعرف Cloudroom الإضافة بمعرّفها، فلا يستطيع التحديث أن يغيّر الاسم. ثبّت Executive Center مرة واحدة من العنوان أعلاه، وعند أول تشغيل يكمل الباقي وحده:

1. ينسخ مشاريعك ونتائجك وإعداداتك ونقاط الأمان ومحادثات الفريق.
2. يوقف الإضافة القديمة. أدوات الاثنتين بالأسماء نفسها، فلا تشغّلهما معاً.
3. يفتح لوحتك كما كانت. تحتاج اللوحة الكبيرة إلى دقيقة، وتبقى الصفحة فارغة أثناءها. ويستمر العمل الجاري.

تبقى بياناتك القديمة في مكانها. وحين تتأكد من اللوحة الجديدة احذف الإضافة القديمة بالأمر `room-cli plugin remove command-center`. وإن فشل النقل عادت القديمة إلى العمل وأظهر Cloudroom ملاحظة عند Executive Center. أما Command Center الموجودة في صفحة **Plugins** في Cloudroom فهي لمؤلف آخر، ولا يمسّها Executive Center.

### حدود يجب أن تعرفها

- يستعمل الوكلاء اشتراكاتك وحصصك ورصيدك أنت في خدمات الذكاء الاصطناعي. المشاريع الكبيرة والليالي تستهلك منها كثيراً. لا يُصرف رصيد Cloudroom على هذه الأعمال إلا إذا سمحت بذلك تحت **النماذج**.
- وكلاء الذكاء الاصطناعي يخطئون. الفحوص والمراجعة التلقائية تكشف كثيراً من الأخطاء، لا كلها.
- لا يسألك الفريق عن حقوق الصور والموسيقى والنصوص والخطوط والأسماء. يفترض أن مواد المشروع لك، ويدوّن مصدرها، ويستبدل ما يتبيّن أنه لغيرك. فتأكد من الحقوق بنفسك قبل أن تنشر.
- حد المعالج والذاكرة يعمل على Windows فقط، وعلى أجهزة فيها حتى 64 معالجاً منطقياً.
- لم تُجرَّب اللوحة على iPhone ولا في Safari.
- المشروع الذي يستعمل Git لا تُحفظ له نقطة أمان ما دامت الملفات الجديدة أو المتغيرة منذ آخر commit أكثر من 50,000. يستمر العمل دون نقطة، ويظهر ذلك في صفحة المشروع. والمجلد الكبير بهذا القدر دون Git له نسخة واحدة كل يوم، ولا تُحفظ له نسخة قبل كل خطوة.
- هذه إضافة من المجتمع، ولم يراجعها Cloudroom.

### للمطورين

- أوامر البناء والاختبار: `npm install` ثم `npm run typecheck` و`npm test` و`npm run build`. والأمر `npm run dev` يعيد البناء والتحميل بعد كل تغيير.
- لتثبيت نسختك أنت:

  ```sh
  room-cli plugin install path:/absolute/path/to/room-plugin-executive-center --yes
  ```

- يسجّل `server.ts` الأدوات والاستدعاءات والأوامر، ومنطقها في `src/server`. وفي `app.tsx` إطار الواجهة، وصفحاتها وبطاقاتها في `src/app`. وفي `src/shared` ما يستعمله الطرفان، ومنه القواعد في `owner-gates.ts` التي تحدد ما تُسأل عنه.
- تعطي الإضافة الوكلاء 33 أداة تبدأ أسماؤها بـ `hq_`. تتحقق كل أداة من دور الوكيل الذي يستدعيها ومن مشروعه.
- أوامر `room-cli executive-center` ومن يحق له كل أمر منها مذكورة في القسم الإنجليزي تحت [Commands](#commands)، وملاحظات الأمان تحت [Security notes](#security-notes).

التغييرات في [CHANGELOG.md](CHANGELOG.md). للمشكلات والأسئلة: [GitHub issues](https://github.com/walduae101/room-plugin-executive-center/issues).

</div>

## License

MIT
