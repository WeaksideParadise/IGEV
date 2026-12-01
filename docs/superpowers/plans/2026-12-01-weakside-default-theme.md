# Weakside Default Theme Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a new `weakside` (`◆ Weakside`) theme as IGEV's default first-install theme, enforcing WeaksideParadise `DESIGN_SPEC.md` v4.2 colors, typography, and structural shapes while keeping all 5 existing themes unchanged.

**Architecture:** Define `[data-theme="weakside"]` CSS tokens and scope all structural geometry overrides (`border-radius: 0`, L-bracket corner ticks, `45°` chamfered notches, `#9D6BFF` focus rings, subtle scanline atmosphere) strictly under `[data-theme="weakside"]` in `index.html` and `datenschutz.html`. Update all default fallbacks (`<html data-theme>`, early `localStorage` script, `getCurrentTheme`, `setTheme`, `clearSavedState`, `#themeSelector`) from `light` to `weakside`, and update `tests/theme_default_test.js` and `README.md`.

**Tech Stack:** Single-file HTML/CSS/JS, dhtmlx-gantt v8.0.6, Node.js `assert` + `vm` test suite.

**Spec:** [docs/superpowers/specs/2026-12-01-weakside-default-theme-design.md](../specs/2026-12-01-weakside-default-theme-design.md)

## Global Constraints
- Void `#07060A`, Chrome `#0C0B12`, Panel `#121119`, Control `#1B1926`, Control Hover `#262334`, Border `#2C283C`, Border-Hi `#4F496B`, Divider `#322F40`, Ink `#F3F1F8`, Dim `#B2ADC4`, Faint `#8A84A0`.
- Brand Accents: Briar `#9D6BFF`, Tangerine `#F28C18`, Emerald `#34D399`, Close-Red `#EF4444`, Selection `rgba(157, 107, 255, 0.30)`.
- IGEV Child System Accent (`--acc`): `#3B82F6` (tasks/primary active accents).
- Existing themes (`light`, `void`, `dark-studio`, `amber`, `matrix`) and `assets/favicon.svg` must remain unchanged.
- No runtime CSS `filter: blur()` glow and no CPU/IC box graphics.

## Review Focus
- `localStorage` already has `igev_theme` set to `'light'` or `'dark-studio'` -> early script and `getCurrentTheme()` must preserve the user's saved theme rather than overwriting it with `'weakside'`.
- `localStorage` is empty or `igev_theme` is invalid/unknown -> `setTheme()` and early script must fall back to `'weakside'`.
- Dropdown menus (`.dropdown-menu`) inside `.controls` or `.toolbar-group` -> `clip-path` must only be applied to leaf buttons/badges (`.primary-btn`, `.badge-version`), never to parent containers that would clip open dropdowns.
- Close buttons (`.modal-close`, `.search-clear`, `.gantt_btn_set.gantt_delete_btn_set`) -> must use `.is-close-red` (`#EF4444`) hover/active styling in `weakside`.
- `prefers-reduced-motion: reduce` -> subtle scanline overlay must be disabled when reduced motion is preferred.

---

### Task 1: Update `tests/theme_default_test.js` for `weakside` Default

**Files:**
- Modify: `tests/theme_default_test.js:1-151`

- [ ] **Step 1: Update static and VM assertions in `tests/theme_default_test.js` to expect `weakside` as default**

Update `tests/theme_default_test.js` to:
- Assert `<html lang="en" data-theme="weakside">` in `index.html` and `<html lang="de" data-theme="weakside">` in `datenschutz.html`.
- Assert early script fallback `|| 'weakside'` in both `index.html` and `datenschutz.html`.
- Assert `getCurrentTheme` and `setTheme` fallback `'weakside'`, and `<option value="weakside" selected>◆ Weakside</option>` in `#themeSelector`.
- Assert `[data-theme="weakside"]` CSS rules in both `index.html` and `datenschutz.html`, including `#07060a` / `#9d6bff` / `#3b82f6` / `border-radius: 0` / `clip-path` geometry rules, and `weakside` documented in `datenschutz.html`.
- Assert VM tests: empty `localStorage` -> `'weakside'`, `getCurrentTheme()` -> `'weakside'`, `getThemeColor('task')` -> `'#3b82f6'`, `setTheme('nonexistent')` -> `'weakside'`, `THEME_DEFAULTS['weakside']` has `{ task: '#3b82f6', project: '#34d399', milestone: '#f28c18', link: '#9d6bff', text: '#f3f1f8' }`, and existing themes (`light`, `void`, `dark-studio`, `amber`, `matrix`) still work identically.

- [ ] **Step 2: Run `node tests/theme_default_test.js` to verify it fails before implementation**

Run: `node tests/theme_default_test.js`
Expected: FAIL with assertion error on `data-theme="weakside"`.

---

### Task 2: Implement `[data-theme="weakside"]` & Scoped Shapes in `index.html`

**Files:**
- Modify: `index.html:2,34,44-262,1588-1597,1836-1855,2073`

- [ ] **Step 1: Set `weakside` as default in `index.html` HTML, early script, `#themeSelector`, `THEME_DEFAULTS`, `getCurrentTheme`, `setTheme`, and `clearSavedState`**

- Line 2: `<html lang="en" data-theme="weakside">`
- Line 34: `var t = localStorage.getItem('igev_theme') || 'weakside';`
- After `[data-theme="dark-studio"]` (around line 262): add `[data-theme="weakside"]` token block:
  - Surfaces: `--wp-void: #07060a; --wp-abyss: #0c0b12; --wp-panel: #121119; --wp-raise: #1b1926; --wp-control-hover: #262334; --wp-line: #2c283c; --wp-line2: #4f496b; --wp-divider: #322f40;`
  - Ink: `--wp-ink: #f3f1f8; --wp-dim: #b2adc4; --wp-faint: #8a84a0;`
  - Brand & Child Accents: `--ws-briar: #9d6bff; --ws-tangerine: #f28c18; --ws-emerald: #34d399; --ws-red: #ef4444; --ws-acc: #3b82f6;`
  - Mapped vars: `--bg: var(--wp-void); --bg-surface: var(--wp-abyss); --bg-raised: var(--wp-raise); --bg-panel: var(--wp-panel); --border: var(--wp-line); --border-strong: var(--wp-line2); --text: var(--wp-ink); --text-dim: var(--wp-dim); --text-faint: var(--wp-faint); --accent: var(--ws-acc); --accent-2: var(--ws-tangerine); --accent-3: var(--ws-briar); --accent-4: var(--ws-emerald);`
  - Gantt vars: `--task-default: #3b82f6; --task-project: #34d399; --task-milestone: #f28c18; --link-default: #9d6bff; --weekend-bg: rgba(157, 107, 255, 0.04); --selected-bg: rgba(59, 130, 246, 0.14);`
  - `color-scheme: dark;`
- Scoped `[data-theme="weakside"]` structural geometry & atmosphere rules (never touching other themes):
  - `::selection` -> `background: rgba(157, 107, 255, 0.30); color: #f3f1f8;`
  - `:focus-visible` -> `outline: 2px solid #9d6bff; outline-offset: 2px;`
  - Zero-radius enforcement (`border-radius: 0 !important;` or `0`) on `.controls`, `button`, `a.toolbar-btn`, `.badge-version`, `.search-input`, `.dropdown-menu`, `.dropdown-item`, `.theme-select`, `.modal-box`, `.gantt_cal_light`, `.gantt_task_line`, `.gantt_btn_set`, `.app-footer`, scrollbars (`10px` `#07060a` track, `#2c283c` thumb, `#4f496b` hover).
  - L-bracket corner ticks (`6×6px` -> `9×9px` in `#9d6bff` / `#4f496b`) via pseudo-elements on `.controls`, `.modal-box`, `.dropdown-menu`, and `button.secondary` / `.dropdown-btn` (with `position: relative`).
  - `45°` `clip-path` chamfered notches (`12px`) on `button.primary-btn`, `a.toolbar-btn.primary-btn`, and slanted status pill (`10px`) on `.badge-version`.
  - `.is-close-red` styling (`#ef4444`) on `.modal-close:hover`, `.search-clear:hover`.
  - Subtle scanline overlay on `body::after` (`pointer-events: none; repeating-linear-gradient(to bottom, rgba(243,241,248,0.025) 0 1px, transparent 1px 3px)`) disabled under `@media (prefers-reduced-motion: reduce)`.
- `#themeSelector`: add `<option value="weakside" selected>◆ Weakside</option>` as first option, remove `selected` from `light`.
- `THEME_DEFAULTS`: add `weakside: { task: '#3b82f6', project: '#34d399', milestone: '#f28c18', link: '#9d6bff', text: '#f3f1f8' }`.
- `getCurrentTheme()`, `setTheme()`, `clearSavedState()`: change `'light'` fallback/reset to `'weakside'`.

- [ ] **Step 2: Run `node tests/theme_default_test.js` (partial check) & `node tests/branding_and_favicon_test.js`**

Run: `node tests/branding_and_favicon_test.js`
Expected: PASS (confirming favicon & branding tests are unaffected).

---

### Task 3: Update `datenschutz.html` & `README.md`

**Files:**
- Modify: `datenschutz.html:2,20,163-350,556`
- Modify: `README.md:85-92`

- [ ] **Step 1: Add `[data-theme="weakside"]`, scoped shapes, default `weakside` fallback, and privacy table entry to `datenschutz.html`**

- Line 2: `<html lang="de" data-theme="weakside">`
- Line 20: `var t = localStorage.getItem('igev_theme') || 'weakside';`
- Add `[data-theme="weakside"]` CSS tokens and scoped zero-radius / L-bracket / `#9d6bff` focus-visible / `::selection` / scanline rules matching `index.html`.
- Update `igev_theme` row in privacy table to include `<em>weakside</em>`.

- [ ] **Step 2: Update `README.md` Themes & Aesthetics list**

Document **Weakside (Default)** alongside Light, Dark-Studio, Void, Amber, and Matrix.

---

### Task 4: Full Verification

**Files:**
- Test: `tests/full_verification_suite.js`

- [ ] **Step 1: Run `npm test`**

Run: `npm test`
Expected: All test suites in `tests/full_verification_suite.js` PASS with exit code 0.

- [ ] **Step 2: Verify git status / diff**

Run: `git status -s`
Expected: Only `index.html`, `datenschutz.html`, `tests/theme_default_test.js`, `README.md`, and the new `docs/superpowers/...` files are modified/added.
