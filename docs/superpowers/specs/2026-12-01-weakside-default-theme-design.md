# Weakside Default Theme Design

**Date:** 2026-12-01  
**Project:** IGEV (`index.html`, `datenschutz.html`, `tests/theme_default_test.js`, `README.md`)  
**Brand Spec:** WeaksideParadise / WPHub `DESIGN_SPEC.md` v4.2 & `BRAND.md`

## Intent & Why
Make IGEV's out-of-the-box first-install experience match the WeaksideParadise brand identity (`Obsidian Hardware Telemetry — Briar & Tangerine PCB Cybernetics`) with IGEV's registered child accent (`#3B82F6`), while keeping all 5 existing themes (`light`, `void`, `dark-studio`, `amber`, `matrix`) untouched.

## Goals & Non-Goals
- **Goals:**
  - Add `[data-theme="weakside"]` (`◆ Weakside`) and make `weakside` the default theme when `localStorage.getItem('igev_theme')` is unset, on `clearSavedState()`, and in `getCurrentTheme()` / `setTheme()` fallbacks.
  - Enforce `DESIGN_SPEC.md` colors: Void `#07060A`, Chrome `#0C0B12`, Panel `#121119`, Control `#1B1926`, Hover `#262334`, Border `#2C283C`, Border-Hi `#4F496B`, Ink `#F3F1F8`, Dim `#B2ADC4`, Faint `#8A84A0`, Briar `#9D6BFF`, Tangerine `#F28C18`, Emerald `#34D399`, Close-Red `#EF4444`, Selection `rgba(157, 107, 255, 0.30)`, and IGEV child accent `#3B82F6`.
  - Enforce `DESIGN_SPEC.md` structural shapes scoped strictly under `[data-theme="weakside"]`: `border-radius: 0` on panels, cards, modals, inputs, dropdowns, badges, and scrollbars; `6×6px`→`9×9px` L-bracket corner ticks on buttons/panels; `45°` `clip-path` chamfered notches (`12px`) on primary CTA buttons and slanted status/version badges (`10px`); `2px solid #9D6BFF` `:focus-visible` rings; subtle scanline atmosphere respecting `prefers-reduced-motion`.
  - Apply the same `[data-theme="weakside"]` tokens, shape overrides, and default fallback to `datenschutz.html`.
- **Non-Goals:**
  - Modifying any of the 5 existing themes (`light`, `void`, `dark-studio`, `amber`, `matrix`).
  - Replacing `assets/favicon.svg` (guarded by `tests/branding_and_favicon_test.js`).
  - Adding runtime CSS `filter: blur()` glow or CPU/IC box graphics.

## Approaches Considered
- **Approach A (Selected): Scoped `[data-theme="weakside"]` Token + Geometry Layer** — Add `[data-theme="weakside"]` tokens and scope all shape/bracket/chamfer rules under `[data-theme="weakside"] ...` in `index.html` and `datenschutz.html`. Zero regression risk for existing themes; `clip-path` is kept on leaf buttons/badges rather than dropdown parent containers.
- **Approach B (Rejected): Parameterize All Base CSS with Geometry Variables** — Refactor every hardcoded `border-radius` across `index.html` into CSS variables. Higher regression risk for existing themes without benefit here.

## Verification
- Update `tests/theme_default_test.js` to assert `weakside` as the default theme across `index.html`, `datenschutz.html`, early script, `getCurrentTheme()`, `setTheme()`, `clearSavedState()`, and `#themeSelector`.
- Run `npm test` (`tests/full_verification_suite.js`) to confirm all test suites pass.
