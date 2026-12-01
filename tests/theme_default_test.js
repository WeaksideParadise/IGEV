const fs = require('fs');
const assert = require('assert');
const vm = require('vm');

const indexHtml = fs.readFileSync('index.html', 'utf8');
const datenschutzHtml = fs.readFileSync('datenschutz.html', 'utf8');

// ===================================================================
// 1. Static HTML & Contract Assertions
// ===================================================================
// Check html data-theme default is weakside
assert(indexHtml.includes('<html lang="en" data-theme="weakside">'), 'index.html must default to data-theme="weakside"');
assert(datenschutzHtml.includes('<html lang="de" data-theme="weakside">'), 'datenschutz.html must default to data-theme="weakside"');

// Check early theme script tag fallback is weakside
assert(
  /var t = localStorage\.getItem\('igev_theme'\) \|\| 'weakside';\s*document\.documentElement\.setAttribute\('data-theme', t\);/.test(indexHtml),
  'index.html early script must fallback to weakside'
);
assert(
  /var t = localStorage\.getItem\('igev_theme'\) \|\| 'weakside';\s*document\.documentElement\.setAttribute\('data-theme', t\);/.test(datenschutzHtml),
  'datenschutz.html early script must fallback to weakside'
);

// Check getCurrentTheme default fallback
assert(indexHtml.includes("return document.documentElement.getAttribute('data-theme') || 'weakside';"), 'getCurrentTheme must fallback to weakside');

// Check setTheme fallback
assert(indexHtml.includes("if (!THEME_DEFAULTS[name]) name = 'weakside';"), 'setTheme must fallback to weakside');

// Check themeSelector default selected option
assert(indexHtml.includes('<option value="weakside" selected>◆ Weakside</option>'), 'themeSelector option weakside must be selected');
assert(!indexHtml.includes('<option value="light" selected>'), 'themeSelector option light must not be selected by default');

// Check weakside theme tokens & scoped geometry static presence
assert(indexHtml.includes('[data-theme="weakside"]'), 'index.html must include [data-theme="weakside"] styles');
assert(datenschutzHtml.includes('[data-theme="weakside"]'), 'datenschutz.html must include [data-theme="weakside"] styles');
assert(indexHtml.includes('#07060a') || indexHtml.includes('#07060A'), 'index.html must include Weakside void #07060A');
assert(indexHtml.includes('#9d6bff') || indexHtml.includes('#9D6BFF'), 'index.html must include Weakside Briar #9D6BFF');
assert(indexHtml.includes('#3b82f6') || indexHtml.includes('#3B82F6'), 'index.html must include IGEV child accent #3B82F6');
assert(indexHtml.includes('clip-path: polygon('), 'index.html must include 45-degree chamfer clip-path for Weakside');
assert(datenschutzHtml.includes('weakside'), 'datenschutz.html must document weakside in privacy table');

// Check dark-studio theme static presence (existing themes preserved)
assert(indexHtml.includes('[data-theme="dark-studio"]'), 'index.html must include [data-theme="dark-studio"] styles');
assert(datenschutzHtml.includes('[data-theme="dark-studio"]'), 'datenschutz.html must include [data-theme="dark-studio"] styles');
assert(indexHtml.includes('<option value="dark-studio">🎬 Dark-Studio</option>'), 'themeSelector must have dark-studio option');
assert(datenschutzHtml.includes('dark-studio'), 'datenschutz.html must document dark-studio in privacy table');

// ===================================================================
// 2. Behavioral Unit Tests via Built-in VM
// ===================================================================
function createMockEnv(initialStorage = {}) {
  const storage = { ...initialStorage };
  const attributes = {};
  const elements = {};

  const document = {
    documentElement: {
      getAttribute(k) { return attributes[k] || null; },
      setAttribute(k, v) { attributes[k] = String(v); }
    },
    getElementById(id) {
      if (!elements[id]) {
        elements[id] = { id, value: '', listeners: {}, addEventListener(e, fn) { this.listeners[e] = fn; } };
      }
      return elements[id];
    }
  };

  const localStorage = {
    getItem(k) { return k in storage ? storage[k] : null; },
    setItem(k, v) { storage[k] = String(v); },
    removeItem(k) { delete storage[k]; }
  };

  const context = {
    document,
    localStorage,
    console,
    setTimeout,
    clearTimeout
  };
  vm.createContext(context);
  return { context, attributes, storage, elements };
}

// Test early script behavior when localStorage is empty -> weakside
{
  const { context, attributes } = createMockEnv();
  const earlyScriptMatch = indexHtml.match(/<script>\s*(\(function\(\)[\s\S]*?localStorage[\s\S]*?\}\)\(\);)\s*<\/script>/);
  assert(earlyScriptMatch, 'Early theme script not found in index.html');
  vm.runInContext(earlyScriptMatch[1], context);
  assert.strictEqual(attributes['data-theme'], 'weakside', 'Early script must set data-theme to weakside when localStorage is empty');
}

// Test early script behavior when localStorage has 'light' -> preserved
{
  const { context, attributes } = createMockEnv({ igev_theme: 'light' });
  const earlyScriptMatch = indexHtml.match(/<script>\s*(\(function\(\)[\s\S]*?localStorage[\s\S]*?\}\)\(\);)\s*<\/script>/);
  vm.runInContext(earlyScriptMatch[1], context);
  assert.strictEqual(attributes['data-theme'], 'light', 'Early script must preserve saved light theme');
}

// Test early script behavior when localStorage has 'void' -> preserved
{
  const { context, attributes } = createMockEnv({ igev_theme: 'void' });
  const earlyScriptMatch = indexHtml.match(/<script>\s*(\(function\(\)[\s\S]*?localStorage[\s\S]*?\}\)\(\);)\s*<\/script>/);
  vm.runInContext(earlyScriptMatch[1], context);
  assert.strictEqual(attributes['data-theme'], 'void', 'Early script must preserve saved void theme');
}

// Test early script behavior when localStorage has 'dark-studio' -> preserved
{
  const { context, attributes } = createMockEnv({ igev_theme: 'dark-studio' });
  const earlyScriptMatch = indexHtml.match(/<script>\s*(\(function\(\)[\s\S]*?localStorage[\s\S]*?\}\)\(\);)\s*<\/script>/);
  vm.runInContext(earlyScriptMatch[1], context);
  assert.strictEqual(attributes['data-theme'], 'dark-studio', 'Early script must preserve saved dark-studio theme');
}

// Test THEME MANAGEMENT script functions
{
  const { context, attributes, storage } = createMockEnv();
  const themeBlockMatch = indexHtml.match(/\/\/ THEME MANAGEMENT[\s\S]*?\/\/ HISTORY/);
  assert(themeBlockMatch, 'THEME MANAGEMENT block not found');
  vm.runInContext(themeBlockMatch[0], context);

  // getCurrentTheme with no attribute should return 'weakside'
  assert.strictEqual(context.getCurrentTheme(), 'weakside', 'getCurrentTheme should return weakside when no data-theme attribute set');

  // getThemeColor should return weakside colors (IGEV child accent #3b82f6)
  const defaultTaskColor = context.getThemeColor('task');
  assert.strictEqual(defaultTaskColor, '#3b82f6', 'Default task color should be Weakside/IGEV child accent (#3b82f6)');

  // Check weakside in THEME_DEFAULTS
  const weaksideDefaults = vm.runInContext('THEME_DEFAULTS["weakside"]', context);
  assert(weaksideDefaults, 'THEME_DEFAULTS must contain weakside');
  assert.strictEqual(weaksideDefaults.task, '#3b82f6');
  assert.strictEqual(weaksideDefaults.project, '#34d399');
  assert.strictEqual(weaksideDefaults.milestone, '#f28c18');
  assert.strictEqual(weaksideDefaults.link, '#9d6bff');
  assert.strictEqual(weaksideDefaults.text, '#f3f1f8');

  // setTheme with invalid name should default to 'weakside'
  context.setTheme('nonexistent');
  assert.strictEqual(attributes['data-theme'], 'weakside', 'setTheme with invalid name must fall back to weakside');
  assert.strictEqual(storage['igev_theme'], 'weakside', 'localStorage should record weakside theme');

  // setTheme to 'light' still works
  context.setTheme('light');
  assert.strictEqual(attributes['data-theme'], 'light');
  assert.strictEqual(context.getThemeColor('task'), '#0284c7');

  // setTheme to 'amber'
  context.setTheme('amber');
  assert.strictEqual(attributes['data-theme'], 'amber');
  assert.strictEqual(storage['igev_theme'], 'amber');
  assert.strictEqual(context.getCurrentTheme(), 'amber');
  assert.strictEqual(context.getThemeColor('task'), '#ffaa00');

  // Check dark-studio theme in THEME_DEFAULTS
  const studioDefaults = vm.runInContext('THEME_DEFAULTS["dark-studio"]', context);
  assert(studioDefaults, 'THEME_DEFAULTS must contain dark-studio');
  assert.strictEqual(studioDefaults.task, '#3788ff');
  assert.strictEqual(studioDefaults.project, '#10b981');
  assert.strictEqual(studioDefaults.milestone, '#ff4d6d');
  assert.strictEqual(studioDefaults.link, '#f59e0b');
  assert.strictEqual(studioDefaults.text, '#ffffff');
}

console.log('Task 1 tests passed.');
