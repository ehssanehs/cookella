/**
 * Rendered-output tests for the interactive cooking-mode surface.
 *
 * The HTML renderer (`src/server/domain/cooking/render.ts`) produces the
 * document asserted here and mirrors the React client component markup. The
 * tests check:
 *  - one step at a time with clamped next/previous navigation,
 *  - accessible names on every control,
 *  - all action controls are native `<button type="button">` elements and all
 *    checklist controls are labelled native checkboxes (keyboard reachable),
 *  - the progress indicator exposes `aria-valuenow` reflecting completion,
 *  - RTL Persian output,
 *  - a source scan proving the cooking surface references no remote assets.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  escapeCookingHtml,
  renderCookingModeView,
} from '../src/server/domain/cooking/render.ts';
import {
  cookingSessionReducer,
  createCookingSession,
  getStepTimerId,
} from '../src/server/domain/cooking/session.ts';
import { COOKING_STRINGS } from '../src/server/domain/cooking/strings.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, '..');

const RECIPE = Object.freeze({
  recipeId: 'ghormeh-sabzi',
  slug: 'ghormeh-sabzi',
  locale: 'en',
  direction: 'ltr',
  title: 'Ghormeh Sabzi',
  description: 'A slow-simmered Persian herb stew.',
  servings: 4,
  steps: Object.freeze([
    {
      id: 'step-1',
      position: 1,
      instruction: 'Chop the onion and fry it until golden.',
      durationMinutes: 8,
      tip: 'A heavy pot stops the herbs from scorching later.',
      safetyNote: null,
    },
    {
      id: 'step-2',
      position: 2,
      instruction: 'Sear the lamb cubes on all sides.',
      durationMinutes: 10,
      tip: null,
      safetyNote: 'Cook until no pink remains.',
    },
    {
      id: 'step-3',
      position: 3,
      instruction: 'Add the herbs and simmer gently.',
      durationMinutes: 90,
      tip: null,
      safetyNote: null,
    },
    {
      id: 'step-4',
      position: 4,
      instruction: 'Rest off the heat and serve.',
      durationMinutes: null,
      tip: null,
      safetyNote: null,
    },
  ]),
  ingredients: Object.freeze([
    { id: 'ing-1', name: 'onion', quantity: 2, unit: 'count', category: 'produce', optional: false, note: null },
    { id: 'ing-2', name: 'lamb shoulder', quantity: 600, unit: 'g', category: 'protein', optional: false, note: null },
    { id: 'ing-3', name: 'saffron', quantity: 1, unit: 'pinch', category: 'spices', optional: true, note: 'for garnish' },
  ]),
});

const FA_RECIPE = Object.freeze({
  ...RECIPE,
  locale: 'fa',
  direction: 'rtl',
  title: 'قورمه‌سبزی',
  steps: Object.freeze(
    RECIPE.steps.map((step) => ({
      ...step,
      instruction: `دستور مرحله ${step.position}`,
    })),
  ),
  ingredients: Object.freeze(
    RECIPE.ingredients.map((ingredient) => ({
      ...ingredient,
      name: `ماده ${ingredient.id}`,
    })),
  ),
});

function makeState(totalSteps = RECIPE.steps.length) {
  return createCookingSession({
    recipeId: RECIPE.recipeId,
    locale: 'en',
    title: RECIPE.title,
    totalSteps,
    servings: 4,
    now: '2026-12-29T10:00:00.000Z',
  });
}

function parseAttrs(source) {
  const attrs = {};
  const re = /([a-zA-Z_:][a-zA-Z0-9_:.-]*)(?:\s*=\s*"([^"]*)")?/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    attrs[match[1].toLowerCase()] = match[2] === undefined ? '' : match[2];
  }
  return attrs;
}

function parseButtons(html) {
  const buttons = [];
  const re = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    const attrs = parseAttrs(match[1]);
    const text = match[2].replace(/<[^>]*>/g, '').trim();
    buttons.push({ attrs, text, raw: match[0] });
  }
  return buttons;
}

function parseCheckboxes(html) {
  const inputs = [];
  const re = /<input\b([^>]*)>/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    const attrs = parseAttrs(match[1]);
    if ((attrs.type ?? '').toLowerCase() === 'checkbox') {
      inputs.push({ attrs, raw: match[0] });
    }
  }
  return inputs;
}

function decode(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/* -------------------------------------------------------------------------- */
/* One step at a time and progress                                            */
/* -------------------------------------------------------------------------- */

test('renders one step at a time and the progress bar reflects completion', () => {
  let state = makeState();
  let html = renderCookingModeView(RECIPE, state);

  assert.match(html, /<html lang="en" dir="ltr">/);
  assert.match(html, /data-cooking-surface="true"/);
  assert.ok(html.includes(RECIPE.steps[0].instruction));
  assert.ok(!html.includes(RECIPE.steps[1].instruction), 'only the current step is shown');

  const progress = (source) => {
    const match = /<div\b([^>]*role="progressbar"[^>]*)>/.exec(source);
    assert.ok(match, 'progress bar must be rendered');
    return parseAttrs(match[1]);
  };

  let bar = progress(html);
  assert.equal(bar.role, 'progressbar');
  assert.equal(bar['aria-valuemin'], '0');
  assert.equal(bar['aria-valuemax'], '100');
  assert.equal(bar['aria-valuenow'], '25');
  assert.equal(bar['aria-label'], 'Recipe progress');
  assert.match(bar['aria-valuetext'], /25% complete/);
  assert.ok(html.includes('Step 1 of 4'));

  // Move to step 2: half complete, step 2 instructions visible.
  state = cookingSessionReducer(state, { type: 'NEXT_STEP' });
  html = renderCookingModeView(RECIPE, state);
  assert.equal(progress(html)['aria-valuenow'], '50');
  assert.ok(html.includes(RECIPE.steps[1].instruction));
  assert.ok(!html.includes(RECIPE.steps[0].instruction));

  // Last step: 100%.
  state = cookingSessionReducer(state, { type: 'NEXT_STEP' });
  state = cookingSessionReducer(state, { type: 'NEXT_STEP' });
  html = renderCookingModeView(RECIPE, state);
  assert.equal(progress(html)['aria-valuenow'], '100');
  assert.ok(html.includes(RECIPE.steps[3].instruction));
  assert.ok(html.includes('Step 4 of 4'));
});

test('navigation buttons are labelled, enabled for clamping, and use native buttons', () => {
  const html = renderCookingModeView(RECIPE, makeState());
  const buttons = parseButtons(html);
  const previous = buttons.find((button) => button.attrs['data-action'] === 'previous');
  const next = buttons.find((button) => button.attrs['data-action'] === 'next');
  assert.ok(previous && next, 'previous and next controls must exist');
  assert.equal(previous.attrs['aria-label'], 'Previous step');
  assert.equal(next.attrs['aria-label'], 'Next step');
  assert.equal(previous.attrs['aria-disabled'], 'true');
  assert.equal(next.attrs['aria-disabled'], undefined);
  assert.equal(previous.attrs.disabled, undefined, 'boundary controls stay focusable');
});

/* -------------------------------------------------------------------------- */
/* Accessible names and keyboard reachability                                 */
/* -------------------------------------------------------------------------- */

test('every control has an accessible name and is a native keyboard-reachable element', () => {
  // Idle, running, paused and done timer states all render cleanly.
  const states = [];
  let state = makeState();
  states.push(state);
  state = cookingSessionReducer(state, {
    type: 'START_TIMER',
    timer: { id: getStepTimerId('step-1'), label: 'Timer for step 1', durationSeconds: 480 },
  });
  states.push(state);
  state = cookingSessionReducer(state, { type: 'PAUSE_TIMER', timerId: getStepTimerId('step-1') });
  states.push(state);
  state = cookingSessionReducer(state, { type: 'RESET_TIMER', timerId: getStepTimerId('step-1') });
  states.push(state);

  const expectedTimerActions = [
    ['timer-start'],
    ['timer-pause', 'timer-reset'],
    ['timer-resume', 'timer-reset'],
    ['timer-resume', 'timer-reset'],
  ];

  states.forEach((current, index) => {
    for (const localeRecipe of [RECIPE, FA_RECIPE]) {
      const session =
        localeRecipe === FA_RECIPE ? { ...current, locale: 'fa' } : current;
      const html = renderCookingModeView(localeRecipe, session);
      const buttons = parseButtons(html);
      assert.ok(buttons.length >= 3);

      for (const button of buttons) {
        const where = `button ${button.attrs['data-action']} in ${localeRecipe.locale}`;
        assert.equal(button.attrs.type, 'button', `${where} must be type=button`);
        assert.ok(
          (button.attrs['aria-label'] ?? '').trim().length > 0 || button.text.length > 0,
          `${where} must have an accessible name`,
        );
        assert.ok((button.text ?? '').length > 0, `${where} should also carry visible text`);
        assert.equal(button.attrs.disabled, undefined, `${where} must not use native disabled`);
        assert.equal(button.attrs.tabindex, undefined, `${where} must stay in tab order`);
        assert.ok(!/onclick=/i.test(button.raw), `${where} must not use inline handlers`);
      }

      const actions = buttons.map((button) => button.attrs['data-action']);
      assert.ok(actions.includes('previous'));
      assert.ok(actions.includes('next'));
      assert.deepEqual(
        actions.filter((action) => action.startsWith('timer-')),
        expectedTimerActions[index],
      );
      for (const action of actions) {
        assert.ok(action !== undefined && action !== '', 'every button has a data-action');
      }

      // Checkboxes are labelled native inputs with a matching <label for>.
      const checkboxes = parseCheckboxes(html);
      assert.equal(checkboxes.length, localeRecipe.ingredients.length);
      for (const checkbox of checkboxes) {
        const id = checkbox.attrs.id;
        assert.ok(id, 'checkbox needs an id');
        assert.ok((checkbox.attrs['aria-label'] ?? '').trim().length > 0, 'checkbox needs an accessible name');
        assert.equal(checkbox.attrs.disabled, undefined);
        assert.equal(checkbox.attrs.tabindex, undefined);
        const labelPattern = new RegExp(`<label\\b[^>]*\\bfor="${id}"`);
        assert.match(html, labelPattern, `checkbox ${id} must have a matching label`);
      }

      // No pseudo-buttons: every element carrying data-action is a <button>.
      const actionTags = [...html.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*\bdata-action=/g)].map(
        (match) => match[1].toLowerCase(),
      );
      assert.ok(actionTags.length >= 3);
      assert.ok(actionTags.every((tag) => tag === 'button'), 'all action controls must be <button>');
      assert.ok(!/role="button"/i.test(html), 'no ARIA pseudo-buttons are used');
      assert.ok(!/\bonclick=/i.test(html), 'no inline click handlers on non-interactive elements');
    }
  });
});

test('timer controls expose explicit accessible names per step', () => {
  let state = makeState();
  state = cookingSessionReducer(state, {
    type: 'START_TIMER',
    timer: { id: getStepTimerId('step-1'), label: 'Timer for step 1', durationSeconds: 480 },
  });
  let html = renderCookingModeView(RECIPE, state);
  let pause = parseButtons(html).find((button) => button.attrs['data-action'] === 'timer-pause');
  assert.equal(pause.attrs['aria-label'], 'Pause timer for step 1');
  assert.match(html, /role="timer"[^>]*aria-label="Timer for step 1"[^>]*>08:00</);
  assert.ok(html.includes('role="timer"'));

  state = cookingSessionReducer(state, { type: 'PAUSE_TIMER', timerId: getStepTimerId('step-1') });
  html = renderCookingModeView(RECIPE, state);
  let resume = parseButtons(html).find((button) => button.attrs['data-action'] === 'timer-resume');
  assert.equal(resume.attrs['aria-label'], 'Resume timer for step 1');
  resume = parseButtons(html).find((button) => button.attrs['data-action'] === 'timer-reset');
  assert.equal(resume.attrs['aria-label'], 'Reset timer for step 1');

  // Done timers announce completion.
  state = cookingSessionReducer(state, { type: 'RESUME_TIMER', timerId: getStepTimerId('step-1') });
  state = cookingSessionReducer(state, { type: 'TICK_TIMER', timerId: getStepTimerId('step-1'), elapsedSeconds: 480 });
  html = renderCookingModeView(RECIPE, state);
  assert.ok(html.includes('Timer finished for step 1'));
  assert.equal(parseButtons(html).filter((button) => button.attrs['data-action'] === 'timer-reset').length, 1);
  assert.ok(!parseButtons(html).some((button) => button.attrs['data-action'] === 'timer-resume'));
});

test('checklist checkboxes reflect checked state and escaping prevents markup injection', () => {
  let state = makeState();
  state = cookingSessionReducer(state, { type: 'TOGGLE_INGREDIENT', ingredientId: 'ing-2' });
  const html = renderCookingModeView(RECIPE, state);
  const checkboxes = parseCheckboxes(html);
  const lamb = checkboxes.find((checkbox) => checkbox.attrs.value === 'ing-2');
  assert.ok(lamb);
  assert.equal(lamb.attrs.checked, '');
  assert.equal(lamb.attrs['aria-label'], 'lamb shoulder');
  const onion = checkboxes.find((checkbox) => checkbox.attrs.value === 'ing-1');
  assert.equal(onion.attrs.checked, undefined);

  // Optional ingredients and notes are shown.
  assert.ok(html.includes('(optional)'));
  assert.ok(html.includes('for garnish'));

  const hostile = {
    ...RECIPE,
    title: '<img src=x onerror=alert(1)>',
    steps: [
      { ...RECIPE.steps[0], instruction: '<script>alert(1)</script> stir' },
    ],
    ingredients: [
      { ...RECIPE.ingredients[0], name: 'onion "quoted" <b>' },
    ],
  };
  const escaped = renderCookingModeView(hostile, makeState(1));
  assert.ok(!escaped.includes('<script>alert(1)</script>'));
  assert.ok(!escaped.includes('<img src=x'));
  assert.ok(escaped.includes('&lt;script&gt;alert(1)&lt;/script&gt; stir'));
  assert.equal(escapeCookingHtml('a & b "c" <d>'), 'a &amp; b &quot;c&quot; &lt;d&gt;');
});

test('empty recipes render the empty state with 0% progress and no timer', () => {
  const empty = { ...RECIPE, steps: [], ingredients: [] };
  const html = renderCookingModeView(empty, makeState(0));
  assert.match(html, /aria-valuenow="0"/);
  assert.ok(html.includes('This recipe has no cooking steps yet.'));
  assert.equal(parseCheckboxes(html).length, 0);
  const actions = parseButtons(html).map((button) => button.attrs['data-action']);
  assert.deepEqual(actions, ['previous', 'next']);
});

/* -------------------------------------------------------------------------- */
/* Persian / RTL                                                              */
/* -------------------------------------------------------------------------- */

test('Persian cooking mode renders right-to-left with fully localized controls', () => {
  const state = { ...makeState(), locale: 'fa' };
  const html = renderCookingModeView(FA_RECIPE, state);
  assert.match(html, /<html lang="fa" dir="rtl">/);
  assert.ok(html.includes('lang="fa"'));
  assert.ok(html.includes(COOKING_STRINGS.fa.documentTitle));
  assert.ok(html.includes(COOKING_STRINGS.fa.previousStep));
  assert.ok(html.includes(COOKING_STRINGS.fa.nextStep));
  assert.ok(html.includes(COOKING_STRINGS.fa.timerStartLabel.replace('{number}', '1')));

  const buttons = parseButtons(html);
  for (const button of buttons) {
    assert.ok((button.attrs['aria-label'] ?? '').trim().length > 0);
    assert.equal(button.attrs.type, 'button');
  }
  const previous = buttons.find((button) => button.attrs['data-action'] === 'previous');
  assert.equal(decode(previous.attrs['aria-label']), COOKING_STRINGS.fa.previousStep);
  assert.ok(html.includes('مرحله 1 از 4'));
});

/* -------------------------------------------------------------------------- */
/* Source scan: no remote asset URLs                                          */
/* -------------------------------------------------------------------------- */

const REMOTE_URL_PATTERN = /(?:https?:)?\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?/i;

function collectFiles(target) {
  if (!existsSync(target)) return [];
  if (statSync(target).isFile()) return [target];
  const files = [];
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) files.push(...collectFiles(full));
    else files.push(full);
  }
  return files;
}

const COOKING_SURFACE_TARGETS = [
  path.join(ROOT, 'src', 'app', '[locale]', 'cook'),
  path.join(ROOT, 'src', 'components', 'cooking'),
  path.join(ROOT, 'src', 'server', 'domain', 'cooking'),
  path.join(ROOT, 'public', 'scripts', 'cooking-mode.js'),
  path.join(ROOT, 'public', 'styles', 'cooking-mode.css'),
];

test('the cooking surface references no remote asset URLs', () => {
  const files = COOKING_SURFACE_TARGETS.flatMap(collectFiles);
  assert.ok(files.length >= 8, 'expected cooking source, component, domain and asset files');

  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const relative = path.relative(ROOT, file);
    assert.ok(
      !REMOTE_URL_PATTERN.test(source),
      `${relative} must not reference remote URLs`,
    );
    assert.ok(!/@import\s+/i.test(source), `${relative} must not import remote stylesheets`);
    assert.ok(
      !/(?:src|href)\s*=\s*["']\s*\/\//i.test(source),
      `${relative} must not use protocol-relative asset URLs`,
    );
  }
});

test('the route and client surface are wired to the session model and local persistence', () => {
  const pageFile = path.join(ROOT, 'src', 'app', '[locale]', 'cook', '[recipeSlug]', 'page.tsx');
  const componentFile = path.join(ROOT, 'src', 'components', 'cooking', 'CookingMode.tsx');
  assert.ok(existsSync(pageFile), 'route page src/app/[locale]/cook/[recipeSlug]/page.tsx must exist');
  assert.ok(existsSync(componentFile), 'client component must exist');

  const page = readFileSync(pageFile, 'utf8');
  assert.match(page, /loadCookingRecipe/);
  assert.match(page, /<CookingMode\b/);
  assert.match(page, /notFound\(\)/);
  assert.match(page, /\/styles\/cooking-mode\.css/);
  assert.ok(!/https?:/i.test(page));

  const component = readFileSync(componentFile, 'utf8');
  assert.match(component, /^'use client';/);
  assert.match(component, /cookingSessionReducer/);
  assert.match(component, /createCookingSessionStore/);
  assert.match(component, /resolveLocalStorage/);
  assert.match(component, /role="progressbar"/);
  assert.match(component, /aria-valuenow=/);
  assert.match(component, /<button\b[\s\S]*?type="button"/);
  assert.ok(!/https?:/i.test(component));
});
