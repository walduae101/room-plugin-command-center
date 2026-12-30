---
name: ui-anti-slop
description: "Use before delivering any design, interface code or marketing text. Checks layout, spacing, touch targets, nested corners, right-to-left text, motion, states, wording and unsupported claims. Skip backend-only work and ordinary chat."
---

# Interfaces without slop

Read the project's own design system first. It wins over this file. An exception applies only where the user asked for it.

## Do not

Layout
1. Do not put three equal cards with an icon, a title and a sentence in a row.
2. Do not put everything in a card, and do not nest cards without a reason.
3. Do not put a pill with an announcement above the main heading.
4. Do not repeat small spaced capital labels above headings.
5. Do not decorate sections with 01, 02, 03. Number only steps whose order matters.
6. Do not put a thick coloured bar on the side of notes and quotes. In right-to-left layouts this includes the right side.

Style
7. Do not choose a cream background by default.
8. Do not choose Instrument Serif by default. Pick a font for its reading quality, language support and licence.
9. Do not set one word of a heading in italics, another colour or another font.
10. Do not put blurred colour blobs behind headings.
11. Do not use dot patterns or dithering as filler.

Controls and motion
12. Do not add an arrow to every button. Keep arrows for links that leave the page and for moving between pages.
13. Do not use sparkle icons.
14. Do not show a pulsing dot unless live data drives it. Check what it does when the connection drops.
15. Do not fade every section in on scroll. Use motion to explain a change.

Words
16. Do not chain phrases with middle dots.
17. Do not use "quiet" or "quietly" as filler.
18. Do not use "real" as filler.
19. Do not stack dramatic two-word sentences.
20. Do not invent numbers, ratings, quotes or results. Show only what the user supplied or what you checked. With no data, leave the section out or show an honest empty state.

## Spacing and touch

- Use 8, 16 and 24 px for layout spacing. Use 8 inside a group and 24 between groups.
- Give phones one outer margin of 16 px. Headings, fields, cards and full-width buttons share the same two edges.
- Give cards 16 px of padding on all four sides.
- Make every touch target at least 48 px high, with 8 px between neighbours. On Android use dp.
- Borders, font sizes, images, corners and safe areas are not part of this scale.

## Nested corners

`d` is the parent's border plus its padding. `outer` is the parent's radius. `own` is the radius the child would like, and it defaults to `outer`. `min` is the smaller of `outer / 2` and `own`.

| Distance | Radius of the child |
|---|---|
| `outer` is 0 | `own` |
| `d <= outer - min` | `outer - d` |
| `d <= 1.25 * outer` | `min` |
| `d < 2 * outer` | `min + (d - 1.25 * outer) / (0.75 * outer) * (own - min)` |
| `d >= 2 * outer` | `own` |

With `outer` and `own` at 16, the distances 4, 12, 26 and 32 give 12, 8, 12 and 16.

## Before you deliver

Open the result and look at it. A text search or a passing build does not show that a page looks right.

1. Check the narrowest and the widest supported size. Nothing scrolls sideways and nothing is cut off.
2. The main action is visible, easy to reach and not covered by a bar or the keyboard.
3. Check Arabic or another right-to-left language, mixed text, long names and text at 200 %.
4. Every number on screen uses the digits 0 to 9.
5. Contrast meets WCAG AA in light and dark. Every control has a name and works with the keyboard.
6. Reduced motion is respected and no information is lost with it.
7. Try loading, empty, error, success, and losing and regaining the connection.
8. Press the main action and the way back.

Fix what your own work broke, then check it again. Say what you tested and what you could not test.
