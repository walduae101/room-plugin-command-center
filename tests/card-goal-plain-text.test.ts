import { describe, expect, it } from "vitest";
import { markdownToPlainText } from "../src/shared/ui-model";

describe("markdownToPlainText (project card goal, display only)", () => {
  it("strips ATX headings", () => {
    expect(markdownToPlainText("## Meridian (`proj_live_demo1`) الهدف")).toBe("Meridian (proj_live_demo1) الهدف");
    expect(markdownToPlainText("# Title #")).toBe("Title");
  });

  it("strips bold and italic markers", () => {
    expect(markdownToPlainText("**bold** and __strong__")).toBe("bold and strong");
    expect(markdownToPlainText("an *italic* and _soft_ word")).toBe("an italic and soft word");
    expect(markdownToPlainText("هدف **مهم** جدًا")).toBe("هدف مهم جدًا");
  });

  it("strips inline code backticks", () => {
    expect(markdownToPlainText("run `npm test` now")).toBe("run npm test now");
  });

  it("keeps link text and drops the url", () => {
    expect(markdownToPlainText("see [the docs](https://example.com/a?b=1) here")).toBe("see the docs here");
  });

  it("strips blockquote markers", () => {
    expect(markdownToPlainText("> quoted line\n> > nested")).toBe("quoted line nested");
  });

  it("strips list markers for -, *, + and numbered lists", () => {
    expect(markdownToPlainText("- one\n* two\n+ three\n1. four\n2) five")).toBe("one two three four five");
  });

  it("joins lines with a single space and drops blank lines and rules", () => {
    expect(markdownToPlainText("first line\n\n\n  second   line  \n---\nthird")).toBe("first line second line third");
    expect(markdownToPlainText("a\r\nb")).toBe("a b");
  });

  it("leaves # and * inside words untouched", () => {
    expect(markdownToPlainText("Build in C# today")).toBe("Build in C# today");
    expect(markdownToPlainText("5*3 = 15")).toBe("5*3 = 15");
    expect(markdownToPlainText("2*3*4")).toBe("2*3*4");
    expect(markdownToPlainText("snake_case_name stays")).toBe("snake_case_name stays");
    expect(markdownToPlainText("issue #42 is open")).toBe("issue #42 is open");
  });

  it("returns an empty string for empty or markup-only input", () => {
    expect(markdownToPlainText("")).toBe("");
    expect(markdownToPlainText("  \n\n  ")).toBe("");
  });
});
