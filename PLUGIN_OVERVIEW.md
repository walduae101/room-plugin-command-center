# Command Center for Cloudroom

You describe a project in your own words. A team of AI agents plans it, builds it and shows you the result on one page.

## What it does

- **One page.** It shows what waits for you, what happens in each project and what was finished, with pictures. A box at the bottom writes to the manager.
- **A project from one sentence.** Or from a GitHub link, your GitHub account, or a folder on your computer.
- **Few questions.** In the mode for new projects the team asks you only about money, publishing to people, your devices and keys, the law, and the final launch. You confirm each of these once more before it happens. You can also choose to be asked more often.
- **Designs with pictures.** You choose how something new looks before it is built. After two hours without an answer the team takes the design it recommends, and you can still change it.
- **No second question about a settled matter.** AI compares a new question with your answers of the last 7 days in the project. When it is not certain, you are asked.
- **Undo.** You have 8 seconds to take back an answer or an approval before it reaches the team.
- **Night mode.** The team saves a copy of every project, works until the hour you choose, and has a report ready in the morning. You can take a project back to before the night.
- **Settings on one page.** Models, agents and projects, abilities and services, preferences and alerts.
- **English and Arabic**, with Western digits.

## Privacy and safety

- The board keeps its data on your computer in `<dataDir>/plugins/command-center/data.db`. It sends no usage statistics.
- The files and messages that agents work with go to the provider of the AI model they use, under your own account.
- The board hides passwords, keys and tokens that it recognises, and does not show or copy known secret files.
- Safety points save a project before big steps. On Windows you can limit how much of the processor and memory the agents may use.

## Good to know

- A project that you start here works by itself: its agents run commands and change files on your computer without asking each time. You can change that in the settings.
- The agents use your own AI plans, quotas and credits.
- The team does not ask you about rights to pictures, music, texts or fonts. Check them before you publish.
- Not tested on iPhone or in Safari. A project folder with more than 50,000 files gets no safety point.
- This is a community plugin. Cloudroom has not reviewed it.

## Install

It needs Cloudroom 221 or newer. Open **Plugins** in Cloudroom Desktop, choose **Install plugin from a link** and paste:

```text
https://github.com/walduae101/room-plugin-command-center
```

Or in a terminal:

```sh
room-cli plugin install https://github.com/walduae101/room-plugin-command-center --yes
```

## بالعربية

<div dir="rtl">

تصف مشروعك بكلماتك، فيخطط له فريق من وكلاء الذكاء الاصطناعي ويبنيه ويعرض عليك النتيجة في صفحة واحدة.

- **صفحة واحدة** فيها ما ينتظرك وما يجري في كل مشروع وما أُنجز مع صوره.
- **مشروع من جملة واحدة**، أو من رابط GitHub أو من حسابك فيه أو من مجلد على جهازك.
- **أسئلة قليلة.** في الوضع الذي تبدأ به المشاريع الجديدة لا يسألك الفريق إلا عن المال، والنشر للناس، وأجهزتك ومفاتيحك، والقانون، والإطلاق النهائي. وتستطيع أن تختار أن تُسأل أكثر.
- **تصاميم بالصور** تختار بينها قبل البناء.
- **8 ثوانٍ للتراجع** عن إجابة أو اعتماد قبل أن يصل إلى الفريق.
- **وضع ليلي** يحفظ نسخة من كل مشروع أولاً، ثم يعمل حتى الساعة التي تختارها، وينتظرك تقرير في الصباح.
- **تبقى بيانات اللوحة على جهازك.** أما الملفات والرسائل التي يعمل بها الوكلاء فتصل إلى مزوّد النموذج الذي يستعملونه.

اعرف أن المشروع الذي تبدؤه هنا يعمل وحده وينفّذ الأوامر على جهازك دون أن يسألك كل مرة، وأن الوكلاء يستعملون اشتراكاتك ورصيدك أنت، وأن الفريق لا يسألك عن حقوق الصور والموسيقى والخطوط فتأكد منها قبل النشر، وأن الإضافة لم تُجرَّب على iPhone ولا في Safari، ولم يراجعها Cloudroom. التفاصيل كلها في [README](README.md#العربية).

</div>

## Links

- [README](README.md)
- [Changelog](CHANGELOG.md)
- [Repository](https://github.com/walduae101/room-plugin-command-center)
- [Issues](https://github.com/walduae101/room-plugin-command-center/issues)

License: MIT
