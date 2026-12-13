# Frontend CSS audit and design-system consolidation

Scope: every piece of UI the project ships or demos: the `<explain-widget>` (launcher, chat, user mode,
developer mode and lenses, settings, quiz, voice, element picker, loading / error / empty states, the new
evidence panel), and the two demo sites. Goal: one maintainable stylesheet with design tokens, the same
visual identity, no redesign.

## 1. Findings (before)

### Files using inline / injected CSS

| File | What | Kind |
|---|---|---|
| `widget/explain-widget.js` | 45-line `const css = \`…\`` string injected as `<style>` into the shadow root | dynamically injected CSS |
| `widget/explain-widget.js` | `<input id="speak" type="checkbox" style="width:auto">` | inline style attribute |
| `widget/explain-widget.js` | element picker set `prev.style.outline = '2px solid #4f46e5'` on the **host page's own elements** and restored it afterwards | script-written style on someone else's DOM (could clobber or leak the host's inline outline if the page changed it meanwhile) |
| `demo/shop/public/style.css` | 2 rules (demo page body and product card) | proper stylesheet, demo only |
| `demo/index.html`, `demo/shop/public/*.html` | no `style=` attributes (`demo/index.html` has an inline `onclick`, which is JavaScript, not styling) | none |

No other frontend exists (the CLI and server have no UI; `templates/` are Markdown).

### Hardcoded values (widget, 41 rules)

| Category | Distinct literal values | Examples |
|---|---|---|
| Colours | 23 (`#4f46e5` written 4 times, incl. once in JS) | `#4f46e5 #fff #111 #555 #666 #444 #eee #ddd #ccc #fafafa #e0e7ff #f3f4f6 #fee2e2 #eef2ff #c7d2fe #3730a3 #111827 #e5e7eb #fecaca #ddd6fe #0004 #0005 #fff8` |
| Font sizes | 6 | 12, 12.5, 13, 14, 16, 18 px |
| Radii | 7 | 3, 6, 8, 10, 12, 999 px, 50% |
| Shadows | 2 | `0 4px 14px #0004`, `0 8px 30px #0005` |
| Z-index | 1, written twice | `2147483647` |
| Spacing | ~14 ad-hoc paddings/gaps | `3px 8px`, `3px 9px`, `4px 10px`, `6px 8px`, `8px 10px`… |
| Breakpoints | none | — |

### Duplicated styles

- `display: none` for `[hidden]` was repeated per element in **7** rules (`#panel[hidden]`, `#modes[hidden]`,
  `#lenses[hidden]`, `#target[hidden]`, `#settings[hidden]`, `#settings [hidden]`, `footer button[hidden]`).
- The monospace font stack `ui-monospace, Consolas, monospace` appeared twice.
- Three near-identical greys for borders (`#eee`, `#ddd`, `#ccc`) and three for secondary text (`#444`, `#555`, `#666`)
  with no rule for which to use.
- The max-int `z-index` was written twice.

### Unused styles

None: every selector in the injected CSS matched an element or class the widget creates (checked by matching
every `#id` and class against the markup and the `className` assignments in the script).

### Inconsistent tokens / gaps

- No dark theme: the panel was white on any page (unreadable next to dark host pages, and ignored OS settings).
- No visible keyboard focus style beyond browser defaults (which `all: initial` on the host partly removed);
  Escape did not close the panel; the launcher and settings toggle had no `aria-expanded`.
- No responsive rule: on a 375 px phone the panel was `calc(100vw - 40px)` wide, floating above the launcher.
- Host pages could not re-theme the widget without overriding shadow-DOM internals (impossible from outside).

## 2. Changes

**One stylesheet: `widget/explain-widget.css`**, loaded into the shadow root with a `<link>` resolved from the
module's own URL (works from npm, from `explain serve` at `/explain/widget/…`, and from a CDN). The server's
static allow-list now serves it as `text/css`. The launcher stays `hidden` until the stylesheet has loaded (or
failed), so there is no flash of unstyled content, and the widget still works if the CSS cannot load.

Structure: 1 tokens · 2 dark theme · 3 base · 4 launcher · 5 panel & header · 6 toolbars · 7 conversation ·
8 evidence panel · 9 settings · 10 composer · 11 picker overlay · 12 states · 13 responsive · 14 reduced motion.

**Design tokens** (CSS custom properties on `:host`, all prefixed `--eib-`), every former literal mapped 1:1 so
the light theme is pixel-identical:

| Group | Tokens |
|---|---|
| Colour | `accent`, `on-accent`, `bg`, `fg`, `fg-muted`, `fg-subtle`, `surface`, `border`, `border-soft`, `border-strong`, bubbles (`user`, `bot`, `error`), `chip-*`, `code-*`, `quiz`, `recording`, `focus`, and status pairs `verified-*`, `inferred-*`, `missing-*`, `neutral-*` |
| Typography | `font-sans`, `font-mono`, sizes `xs 12 · code 12.5 · sm 13 · md 14 · lg 16 · xl 18`, `line-height`, `font-weight-strong` |
| Spacing | `space-1…8` = 2, 4, 6, 8, 10, 12, 20 px |
| Shape | `radius-xs…xl` = 3, 6, 8, 10, 12 px, `radius-pill`, `border-width`, `focus-ring` |
| Elevation | `shadow-launcher`, `shadow-panel`, `z-picker`, `z-top` |
| Size | `launcher-size`, `launcher-icon`, `panel-width`, `panel-height`, `offset`, `motion` |
| Breakpoint | small screens = `max-width: 480px` (documented in the file header; custom properties cannot be used in media queries) |

Host pages theme it from outside: `explain-widget { --eib-color-accent: #0f766e; }`.

**Themes**: `theme="auto"` (default) follows `prefers-color-scheme`; `theme="dark"` / `theme="light"` force one.
Dark keeps the indigo identity with inverted surfaces; status colours keep AA-level contrast on their tints.

**Fixes**
- One global `[hidden] { display: none !important; }` replaces the 7 per-element rules.
- `style="width:auto"` → class `eib-check`.
- The picker no longer touches the host page: a `#pick-outline` overlay inside the widget follows the hovered
  element. The only script-set values are its geometry, written as custom properties (`--eib-pick-x/y/w/h`) that
  the stylesheet reads. This is the one intentional dynamic style, because geometry cannot be known in advance.
- Keyboard and accessibility: `:focus-visible` ring on every control, Escape closes the panel and returns focus to
  the launcher, `aria-expanded`/`aria-controls` on the launcher and settings toggle, evidence panel labelled,
  `prefers-reduced-motion` honoured.
- Responsive: under 480 px the panel becomes a full-width bottom sheet.
- New components use the same tokens: `.badge` with `--verified / --inferred / --missing / --not_applicable …`
  modifiers, `.evidence`, `.evidence-row`, `.evidence-actions`, `.chip`, the loading `.thinking` dots.

No CSS framework was introduced: a single shadow-scoped stylesheet with custom properties covers theming,
isolation and reuse with zero dependencies, which is what a drop-in widget needs.

## 3. Files modified

| File | Change |
|---|---|
| `widget/explain-widget.css` | **new**: the stylesheet and token system |
| `widget/explain-widget.js` | CSS string removed; `<link>` to the stylesheet; inline style removed; picker overlay; keyboard/ARIA; evidence panel |
| `server/explain-server.js` | serves `widget/explain-widget.css` (`text/css`) from the static allow-list |
| `test/e2e/knowledge.e2e.mjs` | **new**: checks token colours, dark theme, phone layout, Escape/focus, picker leaves the page untouched |

Not changed: `demo/shop/public/style.css` (the demo shop's own page styling, not part of the product; two rules,
no duplication).

## 4. Verification

- `npm run test:e2e`: the existing 13 widget scenarios pass unchanged (same ids/classes), plus 7 new ones.
- Computed styles in Chromium: launcher `rgb(79, 70, 229)` (= `#4f46e5`, the original brand colour); dark panel
  `rgb(17, 24, 39)`; phone panel spans the viewport.
- `grep "style=\|\.style\." widget/explain-widget.js`: only the picker geometry custom properties remain.

## 5. Visual redesign: "the trace notebook" (after user feedback)

Feedback: the first design (Tailwind-default indigo, solid purple header, a dozen pill buttons, pastel badges, chat
bubbles) read as generic, machine-made UI. The token system made a full re-skin a stylesheet change; the structure,
ids and classes stayed the same.

- **Direction:** a precise engineering tool (an editor's inspector crossed with a notebook), not a consumer chat bubble.
- **Palette:** neutral paper and ink (`#FFFFFF`, `#F5F6F8`, `#1C2127`, graphite `#5B6470`, rules `#DCE0E5`), one
  steel-blue accent `#2F5D8A`; status is coloured ink (green `#1F6F4A`, amber `#94580A`, red `#B42318`), never pastel
  pills. Dark: `#16191D` / `#1E2227` / `#E6E8EB`, accent `#8DB1D9`.
- **Type:** system UI at a dense 13.5px; monospace only for real code (paths, lines, the selected element). No web
  fonts: an embedded widget must not call a font server.
- **Structure:** neutral header with a segmented User/Dev switch and quiet icon buttons; lenses as editor tabs with an
  underline; tools as icon buttons with tooltips; questions as prompt lines (›), answers as document text; one composer
  field with an ink Send; a labelled launcher ("Explain").
- **The one expressive element:** the evidence trace, a rail through the flow's stages, each mark showing how it is
  known (filled = verified, half = inferred, hollow = missing).
- Host pages can still re-theme everything through the same `--eib-*` tokens (tested in `knowledge.e2e.mjs`).
