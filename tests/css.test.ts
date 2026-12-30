/* The rules of the look, checked on app.css itself. A message names the line and the way out. */
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { contrast, looks, parseCss, splitList, type Rule, type Vars } from "./css-look";

const css = readFileSync(path.resolve(__dirname, "../app.css"), "utf-8");
const rules = parseCss(css);
const LOOKS = looks(rules);

/** The last value a rule gives to one of these properties. */
const given = (rule: Rule, ...props: string[]) => rule.decls.filter((d) => props.includes(d.prop)).at(-1)?.value;
const at = (rule: Rule) => `${rule.line} ${rule.selector}`;

/** Every colour of a gradient, or the colour itself. */
const paints = (value: string) => (value.includes("gradient(") ? (value.match(/#[0-9a-f]{6}|var\(--cc-[a-z-]+\)/gi) ?? []) : [value]);

/** The lowest contrast of a colour over every look and every ground it can lie on. */
function lowest(value: string, grounds: string[][], own: Vars = {}, only: string[] = Object.keys(LOOKS)): number {
  return Math.min(...only.flatMap((look) => grounds.map((layers) => contrast(value, layers, { ...LOOKS[look as keyof typeof LOOKS], ...own }))));
}

const BOARD = [["var(--canvas)"], ["var(--canvas)", "var(--card)"]];

describe("colours that can be read in every look", () => {
  it.each(["success", "warn", "danger", "info", "review", "gold"])("a word in --cc-%s-fg reaches 4.5 on the board and on a tint of its colour", (tone) => {
    const tints = [0, 8, 12, 18].map((share) => ["var(--canvas)", "var(--card)", `color-mix(in srgb, var(--cc-${tone}) ${share}%, transparent)`]);
    expect(lowest(`var(--cc-${tone}-fg)`, tints)).toBeGreaterThanOrEqual(4.5);
  });

  /** Words whose ground is painted by the box around them. */
  const INSIDE: [RegExp, string[]][] = [
    [/^\.cc-update-/, ["#161922"]],
    [/btn-overnight\S* \.cc-overnight-icon-svg/, ["#1c284f", "#233362", "#243159"]],
  ];

  it("every rule with a text colour reaches 4.5 on its own ground", () => {
    const low = rules.flatMap((rule) => {
      const text = given(rule, "color");
      if (!text || text === "inherit" || /::(?!before|after)/.test(rule.selector)) return [];
      const own = Object.fromEntries(rule.decls.filter((d) => d.prop.startsWith("--")).map((d) => [d.prop, d.value]));
      const box = INSIDE.find(([selector]) => selector.test(rule.selector))?.[1].map((ground) => [ground]) ?? BOARD;
      const ground = paints(given(rule, "background", "background-color") ?? "transparent");
      const night = /overnight/.test(rule.selector) && !/btn|chip|icon/.test(rule.selector) ? ["night", "night on light"] : undefined;
      const ratio = lowest(text, box.flatMap((layers) => ground.map((paint) => [...layers, paint])), own, night);
      return ratio >= 4.5 ? [] : [`${at(rule)}: ${text} has ${ratio.toFixed(2)}. Use a -fg colour.`];
    });
    expect(low).toEqual([]);
  });

  it("the ring of the keyboard, and with it every chosen thing, reaches 3", () => {
    expect(lowest("var(--ring)", BOARD)).toBeGreaterThanOrEqual(3);
  });

  /** Here a word says the state too, or the box around it shows it. */
  const SAID = /^\.cc-(swarm-on|swarm-switch-on|(ring|bar|step-seg)-active)$/;

  it("what is chosen shows it with a line or a ground of at least 3", () => {
    const low = rules.flatMap((rule) => {
      if (!/(\[aria-(pressed|selected|checked)="true"\]|\.is-active|-(active|selected|on|over)(?![a-z-]))[^ ,]*$|:checked \+ \S+$/.test(rule.selector) || SAID.test(rule.selector) || /:hover/.test(rule.selector)) return [];
      const shown = rule.decls.filter((d) => /^(border(-color)?|outline(-color)?|stroke|fill|background(-color)?)$/.test(d.prop)).flatMap((d) => paints(d.value.replace(/^\d+px (solid|dashed) /, "")));
      if (shown.length === 0) return [];
      const night = /^\[data-cc-overnight/.test(rule.selector) ? ["night", "night on light"] : Object.keys(LOOKS);
      const worst = Math.min(...night.map((look) => Math.max(...shown.map((value) => lowest(value, [["var(--canvas)"]], {}, [look]) || 0))));
      return worst >= 3 ? [] : [`${at(rule)}: ${worst.toFixed(2)}. Draw the border in var(--ring).`];
    });
    expect(low).toEqual([]);
  });

  it("a dot, a bar or a ring that stands without words reaches 3", () => {
    const low = rules.flatMap((rule) => {
      if (!/((?<!-skel|-status)-line|-dot|-spinner|-seg-(active|done)|-bar-(active|verified|fill\S*)|-ring-(active|verified)|-budget-(normal|warn|danger)|switch-on \.cc-switch-track)$/.test(rule.selector)) return [];
      const paint = given(rule, "stroke", "fill", "background-color", "background", "border-top-color");
      if (!paint || paint === "none") return [];
      const ratio = lowest(paint, [["var(--canvas)"]]);
      return ratio >= 3 ? [] : [`${at(rule)}: ${paint} has ${ratio.toFixed(2)}. Use a -fg colour or var(--ring).`];
    });
    expect(low).toEqual([]);
  });

  it("follows Cloudroom, not the colours of Windows", () => {
    expect(css).not.toContain("prefers-color-scheme");
  });
});

describe("what stands in a list", () => {
  const rule = (selector: string) => rules.filter((r) => r.selector === selector);

  it("finished work has a sign of its own, not the dot of work that has not begun", () => {
    // Drawn, so that no screen reader names it: the word stands beside it.
    expect(rule(".cc-state-done::before").flatMap((r) => r.decls.map((d) => d.prop))).toEqual(expect.arrayContaining(["border-color", "border-width", "transform"]));
  });

  it("nothing of a project is hidden where its name is long: how far it is goes into the next line", () => {
    const [far] = rule(".cc-project-row-far");
    expect(far!.decls.map((d) => d.prop)).not.toContain("overflow");
    expect(given(rule(".cc-project-row-head")[0]!, "flex-wrap")).toBe("wrap");
    // Two names can differ only in their last word.
    const [name] = rule(".cc-project-row-name");
    expect(given(name!, "white-space")).toBeUndefined();
    expect(given(name!, "-webkit-line-clamp")).toBe("3");
  });
});

describe("the letters of his pages", () => {
  const sizes = rules.find((rule) => given(rule, "--cc-small"))!;

  it("have the size of the text that he has set for the whole app", () => {
    // 16px is what a browser starts with.
    expect(["--cc-small", "--cc-body", "--cc-title", "--cc-large"].map((name) => given(sizes, name))).toEqual(
      [13, 15, 18, 24].map((px) => `${px / 16}rem`),
    );
    // On every page, also the older ones: nothing stays small beside words that have doubled.
    const fixed = rules.filter((rule) => /^[\d.]+px$/.test(given(rule, "font-size") ?? ""));
    expect(fixed.map(at)).toEqual([]);
  });

  it("the buttons in a line about the board grow with the line", () => {
    expect(rules.filter((r) => r.selector === ".cc-status-line > .cc-btn").map((r) => given(r, "font-size"))).toContain("inherit");
  });

  it("the signs beside them grow with them, and stay inside the place of a finger", () => {
    const signs = ["--cc-icon", "--cc-face"].map((name) => given(sizes, name));
    expect(signs).toEqual(["min(1.25rem, 32px)", "min(2rem, 48px)"]);
    const widthOf = (selector: string) => rules.filter((rule) => rule.selector.split(", ").includes(selector)).map((rule) => given(rule, "width")).filter(Boolean).at(-1);
    for (const sign of [".cc-onward", ".cc-chevron", ".cc-proj-avatar-xs", ".cc-proj-avatar-md", ".cc-state::before"]) {
      expect(widthOf(sign), sign).toMatch(/var\(--cc-(icon|face)\)|rem$/);
    }
  });

  it("grow in the boxes of a card as well, which he reads before he agrees", () => {
    // Parts of the older pages have smaller letters. On a card they have those of the card.
    const onCard = rules.filter((rule) => given(rule, "font-size") === "var(--cc-small)").map((rule) => rule.selector).join(" ");
    for (const part of ["cc-label", "cc-meta-chip", "cc-rec-badge", "cc-item-notes", "cc-btn", "cc-input"]) {
      expect(onCard, part).toMatch(new RegExp(`\\.cc-owner-card [^{]*\\.${part}(?![\\w-])`));
    }
  });
});

describe("windows, fields and buttons", () => {
  /** The value that counts for exactly this selector outside of an at-rule. */
  const of = (selector: string, prop: string) => rules.filter((r) => !r.at && splitList(r.selector).includes(selector)).map((r) => given(r, prop)).filter(Boolean).at(0);

  it("the name of a window and its × stay in sight while the rest scrolls below them", () => {
    expect(of(".cc-sheet-head", "position")).toBe("sticky");
    expect(of(".cc-sheet-head", "background-color")).toBe("var(--card)");
    // The window has this distance to its edges, and what scrolls by must not show above the name.
    expect([of(".cc-sheet", "padding"), of(".cc-sheet-head", "inset-block-start")]).toEqual(["var(--cc-m)", "calc(-1 * var(--cc-m))"]);
    expect(of(".cc-sheet:has(.cc-sheet-head)", "scroll-padding-block")).toMatch(/var\(--cc-touch\)/);
  });

  it("what he chose in a list of values is never cut off: the field goes below its name instead", () => {
    expect(of(".cc-select-row", "flex-wrap")).toBe("wrap");
    expect(of(".cc-select-row > select.cc-field", "flex")).toBe("1 0 auto");
    // With large letters even the whole width is too little for some: then it takes a second line.
    expect(of("select.cc-field", "white-space")).toBe("normal");
  });

  it("no word on a short choice is broken: what has no room goes to the next line", () => {
    expect([of(".cc-answers-short", "flex-flow"), of(".cc-answers-short > .cc-answer-btn.cc-tick-btn", "min-width")]).toEqual(["row wrap", "min-content"]);
    expect(of(".cc-answers-short :is(.cc-answer-title, .cc-answer-note)", "overflow-wrap")).toBe("normal");
  });

  it("with large letters the state of a chat stands below the name and not under the buttons", () => {
    expect(of(".cc-chat-who", "flex-wrap")).toBe("wrap");
  });

  it("nor is what he chose for the night or for a model, also in the letters of a phone at 200 %", () => {
    expect(of(".cc-night-until", "flex-wrap")).toBe("wrap");
    expect([of(".cc-night-until > .cc-field", "flex"), of(".cc-night-until > .cc-field", "max-width")]).toEqual(["1 0 auto", "100%"]);
    // Without a width of its own a field in a line is as wide as its longest value.
    const effort = rules.filter((r) => r.selector === ".cc-model-effort");
    expect(effort.map((r) => given(r, "min-width") ?? "auto")).toEqual(effort.map(() => "auto"));
    expect(of(".cc-model-effort", "max-width")).toBe("100%");
  });

  it("no word of the name of a model is broken while there is a whole line for it", () => {
    expect([of(".cc-model-about", "min-width"), of(".cc-model-about", "max-width")]).toEqual([undefined, "100%"]);
    expect(of(".cc-model-about > *", "overflow-wrap")).toBe("break-word");
    expect(of(".cc-model-notes", "overflow-wrap")).toBeUndefined();
    // The size of the letters decides, not the width of the screen alone.
    const large = rules.filter((r) => /max-width: 17\.4375rem/.test(r.at));
    expect(large.filter((r) => r.selector === ".cc-model-about").map((r) => given(r, "flex-basis"))).toEqual(["100%"]);
    expect(large.filter((r) => r.selector === ".cc-model-acts").map((r) => given(r, "padding-inline-start"))).toEqual(["0"]);
  });

  it("two answers beside each other go below each other before a word on them breaks, in a window as well", () => {
    // A window stands outside of the page, so a rule for the width of the page does not reach it.
    expect(rules.filter((r) => r.selector.endsWith(".cc-answers-even")).map((r) => r.at)).toEqual([""]);
    expect(of(".cc-answers-even", "grid-template-columns")).toMatch(/^repeat\(auto-fit, minmax\(min\(100%, max\([\d.]+rem,/);
  });

  it("the two ways to a project that he has already stay inside the window and apart from each other", () => {
    expect(["flex-wrap", "gap"].map((prop) => of(".cc-new-project-account", prop))).toEqual(["wrap", "var(--cc-s)"]);
    // Every other quiet button keeps its width, and these words are longer than a phone at 200 %.
    expect(of(".cc-new-project-account > .cc-quiet-btn", "flex-shrink")).toBe("1");
  });

  it("a window over another one is seen alone, and a question about a window is seen with it", () => {
    const hides = rules.filter((r) => r.selector.startsWith(".cc-window-layer") && given(r, "visibility") === "hidden").map((r) => r.selector);
    expect(hides).toHaveLength(1);
    const layer = (role: string) => `<div class="cc-window-layer"><div><section role="${role}"></section></div></div>`;
    const hidden = (...roles: string[]) => {
      document.body.innerHTML = roles.map(layer).join("");
      return [...document.body.children].map((el) => el.matches(hides[0]!));
    };
    expect(hidden("dialog")).toEqual([false]);
    expect(hidden("dialog", "dialog")).toEqual([true, false]);
    expect(hidden("dialog", "alertdialog")).toEqual([false, false]);
    expect(hidden("dialog", "dialog", "alertdialog")).toEqual([true, false, false]);
    document.body.innerHTML = "";
    // Without a layout it would lose its place, and with it the way back for the keyboard.
    expect(rules.filter((r) => r.selector === hides[0]).flatMap((r) => r.decls.map((d) => d.prop))).toEqual(["visibility"]);
  });

  it("between a phone and a wide page whole pictures fill the column, and none ends beside the cards", () => {
    const between = rules.filter((r) => /min-width: 480px\) and \(max-width: 767px\)/.test(r.at ?? ""));
    const row = between.find((r) => r.selector.endsWith(".cc-results-row"))!;
    // As far out as the space inside it, so a picture begins and ends where a card does.
    expect(given(row, "margin-inline")).toBe("calc(-1 * var(--cc-s))");
    expect([given(row, "padding-inline"), given(row, "scroll-padding-inline")]).toEqual(["var(--cc-s)", "var(--cc-s)"]);
    expect(given(between.find((r) => r.selector.endsWith(".cc-results-item"))!, "flex-basis")).toBe("calc((100% - var(--cc-m)) / 2)");
  });

  it("all of these fields have one arrow, which grows with the words", () => {
    const arrows = rules.filter((r) => /select|effort/.test(r.selector) && given(r, "background-image", "background-size", "appearance"));
    expect(arrows.map((r) => r.selector)).toEqual(["select.cc-field"]);
    expect(given(arrows[0]!, "background-size")).toBe("0.375rem 0.375rem");
  });

  it("a main button that cannot be pressed yet is grey on every page", () => {
    const [off] = rules.filter((r) => r.selector.startsWith(".cc-answer-main:disabled"));
    expect([given(off!, "background-color"), given(off!, "opacity")]).toEqual(["var(--muted)", "1"]);
    // The one that he has pressed keeps its colour while the server works.
    expect(off!.selector).toContain(':not([aria-busy="true"])');
  });

  it("the hint of a field that does not grow for it ends with … in one line", () => {
    expect(["overflow", "text-overflow", "white-space"].map((prop) => of(".cc-ask-field::placeholder", prop))).toEqual(["hidden", "ellipsis", "nowrap"]);
  });

  it("words that go on in the next line begin at the edge where they began", () => {
    expect([of(".cc-quiet-btn", "text-align"), of(".cc-quiet-btn", "justify-content")]).toEqual(["start", "flex-start"]);
    // Both links under a card, whichever of them stands first in its line.
    expect(of(".cc-other-row", "margin-inline")).toBe("calc(-1 * var(--cc-s))");
    expect(of(".cc-other-row > .cc-fold-btn", "margin-inline-start")).toBe("0");
    expect(of(".cc-service > .cc-quiet-btn", "margin-inline")).toBe("calc(-1 * var(--cc-s))");
    expect(of(".cc-sheet-list + .cc-quiet-btn", "align-self")).toBe("flex-start");
    expect(of(".cc-found-row", "align-items")).toBe("flex-start");
  });

  it("8 px stay between a target and the next one", () => {
    expect(of(".cc-model-row", "gap")).toBe("var(--cc-s)");
    // A line that opens gives its own margin back where another target follows it or stands before it.
    expect(of(".cc-fold", "margin-block")).toBe("calc(-1 * var(--cc-s))");
    expect(of(".cc-fold + .cc-fold", "margin-block-start")).toBe("0");
    expect(of(":is(.cc-home-column, .cc-setting) > .cc-fold", "margin-block")).toBe("0");
    expect(of(".cc-new-project-line + .cc-new-project-account", "margin-block-start")).toBe("calc(-1 * var(--cc-s))");
    expect(of(".cc-matter-list", "margin")).toBe("var(--cc-s) 0 0");
  });

  it("with large letters a button goes under the words before one of them breaks", () => {
    for (const row of [".cc-order-acts", ".cc-night-resting > li", ".cc-service.cc-service", ":is(.cc-setting-row, .cc-new-project-line):has(> .cc-quiet-btn)"]) {
      expect(of(row, "flex-wrap"), row).toBe("wrap");
    }
    // What the words need at least grows with them.
    for (const words of [".cc-service > .cc-answer-text", ".cc-setting-row:has(> .cc-quiet-btn) > .cc-answer-text", ".cc-new-project-line > .cc-owner-card-note"]) {
      expect(of(words, "flex"), words).toBe("1 1 7.5rem");
    }
    expect(of(".cc-team", "grid-template-columns")).toContain("5rem");
  });

  it("a service that does not work has the corners of the rows it stands between in the settings", () => {
    expect(of('.cc-home-list[data-setting="services"]', "border-radius")).toBe(of(".cc-toggle-row", "border-radius"));
  });

  it("a long name without spaces goes to the next line: it pushes neither the × of a window nor the page aside", () => {
    // The lines of what waits, of the results, and the heading of a window that names a project.
    const cut = [".cc-matter-from", ".cc-matter-about", ".cc-result-meta", ".cc-sheet-head h2", ".cc-owner-card-title"].filter((name) => of(name, "overflow-wrap") !== "anywhere");
    expect(cut).toEqual([]);
  });

  it("on a low screen the answers under a result become lower before its name and the way out leave the window", () => {
    // The details above them keep at least their padding, and 75 % of the window comes on top of that.
    expect([of(".cc-review-foot", "flex"), of(".cc-review-foot", "overflow-y"), of(".cc-work-head", "flex")]).toEqual(["0 1 auto", "auto", "none"]);
  });

  it("on a laptop the buttons under the pictures of a design stand above the row where he writes", () => {
    const [phone, wide] = rules.filter((r) => r.selector === ".cc-design-choice .cc-design-preview-img").map((r) => given(r, "max-height")!);
    const high = (value: string, screen: number) =>
      new Function(`const min = Math.min, max = Math.max; return ${value.replace(/([\d.]+)vh/g, (_, part) => `${(Number(part) * screen) / 100}`).replaceAll("px", "")}`)() as number;
    // Measured on the page of a project: a question of two lines ends at 387, the button and its gap take 58, the row where he writes 65.
    for (const screen of [720, 768, 800, 900, 1080]) expect(387 + high(wide!, screen) + 58, `a screen of ${screen}`).toBeLessThanOrEqual(screen - 65);
    // There is always something to see, and on a phone nothing changes.
    expect(high(wide!, 720)).toBeGreaterThanOrEqual(200);
    expect(phone).toBe("36vh");
  });

  it("a sentence of the page on the web does not stick to the button below it", () => {
    expect(of(".cc-board-page", "gap")).toBe("var(--cc-m)");
  });
});

describe("a phone with its keyboard open", () => {
  /** What counts for an element there: the rule that names more, and of two alike the later one. */
  const there = (el: Element, screen: RegExp, prop: string) =>
    rules
      .filter((r) => screen.test(r.at) && given(r, prop) && el.matches(r.selector))
      .sort((a, b) => a.selector.split(/[.:]/).length - b.selector.split(/[.:]/).length)
      .map((r) => given(r, prop))
      .at(-1);

  it("the page stays where he reads when he touches the writing row, also where the whole board scrolls", () => {
    const place = (line = "") => {
      document.body.innerHTML = `<div class="cc-shell"><main class="cc-home"><button></button></main><div class="cc-foot">${line}<textarea></textarea></div></div>`;
      return (focus?: string) => {
        document.querySelector<HTMLElement>(focus ?? "button")!.focus();
        return there(document.querySelector(".cc-shell")!, /max-height: 479px/, "scroll-padding-block-end");
      };
    };
    // What he goes to on the page does not hide behind the row, nor behind the line above it.
    expect([place()(), place('<div class="cc-held-row"></div>')()]).toEqual(["80px", "128px"]);
    expect([place()("textarea"), place('<div class="cc-held-row"></div>')("textarea")]).toEqual(["0", "0"]);
    document.body.innerHTML = "";
  });

  it("a window with a field has all the room that is left sideways, and nothing in it lies over what he writes", () => {
    const low = /max-height: 239px/;
    const show = (inside: string) => {
      document.body.innerHTML = `<div class="cc-modal-backdrop"><div class="cc-sheet"><div class="cc-sheet-head"><h2>1</h2></div><input>${inside}</div></div>`;
      return (selector: string, prop: string) => there(document.querySelector(selector)!, low, prop);
    };
    const search = show('<div class="cc-sheet-rows"></div>');
    expect([search(".cc-modal-backdrop", "padding"), search(".cc-sheet", "max-height"), search(".cc-sheet", "height")]).toEqual(["0", "100%", "100%"]);
    // The name and the results scroll with the field, so he reaches both.
    expect([search(".cc-sheet-head", "position"), search(".cc-sheet", "overflow-y"), search(".cc-sheet-rows", "overflow")]).toEqual(["static", "auto", "visible"]);
    const start = show('<div class="cc-new-project-start"></div>');
    expect([start(".cc-new-project-start", "position"), start(".cc-sheet", "scroll-padding-block")]).toEqual(["static", "var(--cc-s)"]);
    // The details of a result and the chat are a window as well.
    document.body.innerHTML =
      '<div class="cc-modal-backdrop"><div class="cc-chat-window"><div class="cc-work-sheet"><div class="cc-inspector-scroll"></div><section class="cc-review-foot"><textarea></textarea><div class="cc-answers"></div></section></div></div></div>';
    const of = (selector: string, prop: string) => there(document.querySelector(selector)!, low, prop);
    expect([of(".cc-modal-backdrop", "padding"), of(".cc-chat-window", "height"), of(".cc-chat-window", "overflow-y")]).toEqual(["0", "100%", "auto"]);
    expect([of(".cc-inspector-scroll", "overflow"), of(".cc-review-foot", "overflow"), of(".cc-answers", "position")]).toEqual(["visible", "visible", "static"]);
    // On any higher screen both stay in sight.
    expect(rules.filter((r) => /\.cc-(sheet-head|new-project-start)(?![\w-])/.test(r.selector) && given(r, "position") === "static").map((r) => r.at)).toEqual([expect.stringMatching(low)]);
    document.body.innerHTML = "";
  });

  it("the card of the order is away while he writes in the chat, and back when he has finished", () => {
    document.body.innerHTML =
      '<div class="cc-chat-room"><div class="cc-chat-head"><button></button></div><div class="cc-fixed-chat"><textarea></textarea><button></button></div><div class="cc-order-room"><button></button></div></div>';
    const card = document.querySelector(".cc-order-room")!;
    const whileIn = (selector: string) => {
      document.querySelector<HTMLElement>(selector)!.focus();
      return there(card, /pointer: coarse\) and \(max-height: 640px/, "display");
    };
    expect(whileIn("textarea")).toBe("none");
    // The button that sends must not move away under his finger.
    expect(whileIn(".cc-fixed-chat button")).toBe("none");
    expect([whileIn(".cc-chat-head button"), whileIn(".cc-order-room button")]).toEqual([undefined, undefined]);
    document.body.innerHTML = "";
  });
});

describe("what nobody draws any more", () => {
  const source = (file: string) => readFileSync(path.resolve(__dirname, "..", file), "utf-8").replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");

  /** Names that a file puts together: the file, how they begin, and what it can put behind that. */
  const COMPOSED = [
    ["src/app/ApprovalEvidenceView.tsx", "cc-asset-kind-", "file report"],
    ["src/app/ApprovalEvidenceView.tsx", "cc-ev-media-grid-", "card drawer"],
    ["src/app/ApprovalEvidenceView.tsx", "cc-ev-pkg-", "drawer"],
    ["src/app/GenerativeInteractionRenderer.tsx", "cc-genui-metric-", "danger good warn"],
    ["src/app/GenerativeInteractionRenderer.tsx", "cc-genui-outcome-", "escalated failed passed"],
    ["src/app/GenerativeInteractionRenderer.tsx", "cc-genui-tone-", "danger info success warn"],
    ["src/app/LatestResults.tsx", "cc-result-", "done review"],
    ["src/app/ProjectAvatar.tsx", "cc-proj-avatar-", "lg md sm xs"],
    ["src/app/ProjectAvatar.tsx", "cc-proj-mono-", "0 1 2 3 4 5 6 7"],
    ["src/app/TaskSheet.tsx", "cc-state-", "asks done running stuck"],
    ["src/app/TaskSheet.tsx", "cc-work-step-", "now"],
  ] as const;

  it("has no rule: every class is written in a source file, or put together where the list says", () => {
    const files = ["app.tsx", ...globSync("src/{app,shared}/**/*.{ts,tsx}", { cwd: path.resolve(__dirname, "..") })];
    const drawn = new Set(files.flatMap((file) => source(file).match(/(?<![\w-])cc-[\w-]+/g) ?? []));
    const gone = COMPOSED.filter(([file, begins]) => !source(file).includes(`${begins}\${`));
    expect(gone, "These names are not put together there any more.").toEqual([]);
    for (const [, begins, ends] of COMPOSED) for (const end of ends.split(" ")) drawn.add(begins + end);
    const left = rules.filter((rule) => (rule.selector.match(/\.cc-[\w-]+/g) ?? []).some((name) => !drawn.has(name.slice(1))));
    expect(left.map(at), "Take these rules out of app.css.").toEqual([]);
  });

  it("has no value: no later rule of the same selector says something else", () => {
    const said = new Map<string, Rule>();
    const twice = rules.flatMap((rule) =>
      rule.decls.flatMap(({ prop }) => {
        const key = `${rule.at} ${rule.selector} { ${prop}`;
        const before = said.get(key);
        said.set(key, rule);
        return before && before !== rule ? [`${at(before)} { ${prop} } is said again in line ${rule.line}`] : [];
      }),
    );
    expect(twice).toEqual([]);
  });
});

it("a line that he has to read to its end is cut by no rule before it", () => {
  const last = (selector: string) => rules.map((rule) => rule.selector.split(/,\s*/).includes(selector) && given(rule, "display") !== undefined).lastIndexOf(true);
  expect(given(rules[last(".cc-row-whole")]!, "display")).toBe("block");
  for (const cut of [".cc-project-row-now", ".cc-matter-about"]) expect(last(".cc-row-whole"), cut).toBeGreaterThan(last(cut));
});
