/**
 * AI-assisted preparation for user-submitted recipes (PRD sections 18-19).
 *
 * The helper in this module inspects a submission draft and returns a
 * *structured diff* made of discrete, individually reviewable hunks:
 *
 *   - `wording`          copy-editing of titles, descriptions, steps and tips
 *                        (whitespace cleanup, terminal punctuation),
 *   - `structure`        step durations that are stated in the text but not
 *                        recorded as data, and safety tips that should live in
 *                        the dedicated safety-notes field,
 *   - `missing-ingredient` ingredients mentioned in the method but absent from
 *                        the structured ingredient list.
 *
 * Hard guarantees (PRD section 19: "AI must not silently change the culinary
 * meaning, quantities, safety-critical instructions, or contributor intent"):
 *
 *   1. Generating suggestions never mutates or applies anything. The returned
 *      proposal carries its own frozen copy of the original draft and every
 *      hunk is marked `autoApply: false` and `requiresHumanReview: true`.
 *   2. Only `applyAcceptedHunks()` produces edited content, and it applies
 *      exactly the hunk ids the human explicitly accepts. Every other hunk is
 *      reported as discarded and has no effect.
 *   3. Missing ingredients are surfaced as suggestions only; they are appended
 *      to the ingredient list solely when their own hunk is accepted.
 *   4. Hunks are applied with a strict `before` guard, so two overlapping
 *      accepted hunks raise a conflict instead of silently overwriting text.
 *
 * The module is deterministic, synchronous, dependency-free and offline: no
 * network calls, no model provider and no clock or randomness are involved.
 */
import { createHash } from 'node:crypto';

/* -------------------------------------------------------------------------- */
/* Public data shapes                                                         */
/* -------------------------------------------------------------------------- */

export const AI_ASSIST_PROVIDER = 'local-deterministic' as const;

export type SuggestionKind = 'wording' | 'structure' | 'missing-ingredient';

export type SubmissionAssistErrorCode =
  | 'INVALID_INPUT'
  | 'UNKNOWN_HUNK'
  | 'HUNK_CONFLICT';

export class SubmissionAssistError extends Error {
  readonly code: SubmissionAssistErrorCode;

  constructor(code: SubmissionAssistErrorCode, message: string) {
    super(message);
    this.name = 'SubmissionAssistError';
    this.code = code;
  }
}

export function isSubmissionAssistError(
  value: unknown,
): value is SubmissionAssistError {
  return value instanceof SubmissionAssistError;
}

/** One ingredient row of a submission draft. */
export interface SubmissionIngredient {
  name: string;
  quantity?: number | null;
  unit?: string | null;
  note?: string | null;
  optional?: boolean;
}

/** One ordered instruction of a submission draft. */
export interface SubmissionStep {
  text: string;
  durationMinutes?: number | null;
  tip?: string | null;
}

/**
 * The editable submission payload. Unknown extra fields (images, sources,
 * attribution, nutrition estimates, locale metadata, ...) are preserved
 * untouched by every operation in this module.
 */
export interface SubmissionContent {
  title: string;
  description?: string | null;
  culturalContext?: string | null;
  ingredients?: readonly SubmissionIngredient[];
  steps?: readonly SubmissionStep[];
  tips?: readonly string[];
  safetyNotes?: readonly string[];
  tags?: readonly string[];
  equipment?: readonly string[];
  [key: string]: unknown;
}

interface HunkBase {
  readonly id: string;
  readonly kind: SuggestionKind;
  readonly operation: string;
  readonly target: string;
  readonly summary: string;
  readonly rationale: string;
  readonly before: unknown;
  readonly after: unknown;
  /** A human must accept this hunk explicitly; it is never applied on its own. */
  readonly requiresHumanReview: true;
  /** Literal `false`: the engine never auto-applies a hunk. */
  readonly autoApply: false;
  /**
   * `true` when accepting the hunk cannot change what the dish is, how much
   * of anything it uses, or how it is cooked (whitespace/punctuation edits and
   * recording an already-stated duration). `false` for suggestions that add
   * content (for example a missing ingredient), which therefore need explicit
   * human judgement about culinary meaning.
   */
  readonly preservesCulinaryMeaning: boolean;
}

/** Copy-edit hunk: replaces one text value with a cleaned version. */
export interface WordingHunk extends HunkBase {
  readonly kind: 'wording';
  readonly operation: 'replace-text';
  readonly before: string;
  readonly after: string;
}

/** Structure hunk: records a duration that the step text already states. */
export interface SetStepDurationHunk extends HunkBase {
  readonly kind: 'structure';
  readonly operation: 'set-step-duration';
  readonly target: `steps[${number}].durationMinutes`;
  readonly before: null;
  readonly after: number;
}

/** Structure hunk: moves a safety tip into the dedicated safety-notes list. */
export interface MoveTipToSafetyHunk extends HunkBase {
  readonly kind: 'structure';
  readonly operation: 'move-tip-to-safety';
  readonly target: `tips[${number}]`;
  readonly before: string;
  readonly after: {
    readonly removedFromTips: string;
    readonly addedToSafetyNotes: string;
  };
}

/** Missing-ingredient flag: suggests appending one ingredient, never does so. */
export interface AddIngredientHunk extends HunkBase {
  readonly kind: 'missing-ingredient';
  readonly operation: 'add-ingredient';
  readonly target: 'ingredients';
  readonly before: null;
  readonly after: SubmissionIngredient;
  /** Step numbers (1-based) whose text mentions the ingredient. */
  readonly mentionedInSteps: readonly number[];
}

export type SubmissionHunk =
  | WordingHunk
  | SetStepDurationHunk
  | MoveTipToSafetyHunk
  | AddIngredientHunk;

/** Result of analysing a draft: a frozen base plus discrete pending hunks. */
export interface SubmissionAssistProposal {
  readonly provider: typeof AI_ASSIST_PROVIDER;
  readonly requiresHumanApproval: true;
  /** Nothing has been applied; the draft still equals `baseContent`. */
  readonly disposition: 'proposed';
  /** Frosted copy of the draft as it was analysed. */
  readonly baseContent: SubmissionContent;
  /** SHA-256 of the canonical JSON of `baseContent`. */
  readonly baseFingerprint: string;
  readonly hunks: readonly SubmissionHunk[];
  readonly counts: {
    readonly wording: number;
    readonly structure: number;
    readonly missingIngredient: number;
    readonly total: number;
  };
}

/** Outcome of applying an explicit subset of hunks. */
export interface SubmissionAssistResult {
  /** New, independently editable content. Never the frozen base object. */
  readonly content: SubmissionContent;
  /** The untouched analysed draft. */
  readonly originalContent: SubmissionContent;
  readonly appliedHunks: readonly SubmissionHunk[];
  readonly discardedHunks: readonly SubmissionHunk[];
  readonly appliedHunkIds: readonly string[];
  readonly discardedHunkIds: readonly string[];
  readonly contentChanged: boolean;
  readonly contentFingerprint: string;
  readonly humanApproved: true;
  readonly provider: typeof AI_ASSIST_PROVIDER;
}

export interface AnalyzeOptions {
  /**
   * Extra ingredient keywords (`{ keyword, name }`) to look for in the method
   * text in addition to the built-in lexicon. Purely additive.
   */
  readonly ingredientLexicon?: readonly { keyword: string; name: string }[];
}

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Deterministic JSON with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  if (value === undefined) return 'undefined';
  return JSON.stringify(value) ?? 'null';
}

export function fingerprintSubmission(content: SubmissionContent): string {
  return createHash('sha256').update(canonicalJson(content)).digest('hex');
}

function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const entry of value) deepFreeze(entry);
    return Object.freeze(value);
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    return Object.freeze(value);
  }
  return value;
}

function cloneContent(content: SubmissionContent): SubmissionContent {
  return structuredClone(content);
}

/** Collapses runs of whitespace and trims, without touching wording. */
export function normalizeSubmissionWhitespace(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

function cleanSentence(value: string): string {
  const cleaned = normalizeSubmissionWhitespace(value);
  if (cleaned === '') return cleaned;
  return /[.!?…؟۔:;،,]$/.test(cleaned) ? cleaned : `${cleaned}.`;
}

function normalizeIngredientKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\u064A/g, '\u06CC')
    .replace(/\u0643/g, '\u06A9')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function keywordPattern(keyword: string): RegExp {
  return new RegExp(
    `(^|[^\\p{L}\\p{N}])${escapeRegExp(keyword)}(s|es)?(?=[^\\p{L}\\p{N}]|$)`,
    'u',
  );
}

function ingredientListed(keyword: string, ingredientKeys: readonly string[]): boolean {
  const pattern = keywordPattern(keyword);
  return ingredientKeys.some((key) => pattern.test(key));
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug === '' ? 'ingredient' : slug;
}

/* -------------------------------------------------------------------------- */
/* Ingredient lexicon for missing-ingredient flags                            */
/* -------------------------------------------------------------------------- */

/**
 * Conservative, common pantry/cooking terms. Multi-word terms are checked
 * before their shorter components so "olive oil" does not also flag "oil".
 * These are only ever *suggestions* — nothing is added to the draft.
 */
const BUILT_IN_LEXICON: readonly { keyword: string; name: string }[] = [
  { keyword: 'black pepper', name: 'Black pepper' },
  { keyword: 'white pepper', name: 'White pepper' },
  { keyword: 'olive oil', name: 'Olive oil' },
  { keyword: 'vegetable oil', name: 'Vegetable oil' },
  { keyword: 'sesame oil', name: 'Sesame oil' },
  { keyword: 'tomato paste', name: 'Tomato paste' },
  { keyword: 'soy sauce', name: 'Soy sauce' },
  { keyword: 'baking powder', name: 'Baking powder' },
  { keyword: 'baking soda', name: 'Baking soda' },
  { keyword: 'coconut milk', name: 'Coconut milk' },
  { keyword: 'chicken broth', name: 'Chicken broth' },
  { keyword: 'vegetable broth', name: 'Vegetable broth' },
  { keyword: 'brown sugar', name: 'Brown sugar' },
  { keyword: 'salt', name: 'Salt' },
  { keyword: 'pepper', name: 'Pepper' },
  { keyword: 'water', name: 'Water' },
  { keyword: 'oil', name: 'Oil' },
  { keyword: 'butter', name: 'Butter' },
  { keyword: 'garlic', name: 'Garlic' },
  { keyword: 'onion', name: 'Onion' },
  { keyword: 'tomato', name: 'Tomato' },
  { keyword: 'sugar', name: 'Sugar' },
  { keyword: 'flour', name: 'Flour' },
  { keyword: 'milk', name: 'Milk' },
  { keyword: 'egg', name: 'Egg' },
  { keyword: 'rice', name: 'Rice' },
  { keyword: 'chicken', name: 'Chicken' },
  { keyword: 'beef', name: 'Beef' },
  { keyword: 'lamb', name: 'Lamb' },
  { keyword: 'fish', name: 'Fish' },
  { keyword: 'shrimp', name: 'Shrimp' },
  { keyword: 'cumin', name: 'Cumin' },
  { keyword: 'turmeric', name: 'Turmeric' },
  { keyword: 'cinnamon', name: 'Cinnamon' },
  { keyword: 'paprika', name: 'Paprika' },
  { keyword: 'coriander', name: 'Coriander' },
  { keyword: 'cardamom', name: 'Cardamom' },
  { keyword: 'saffron', name: 'Saffron' },
  { keyword: 'parsley', name: 'Parsley' },
  { keyword: 'cilantro', name: 'Cilantro' },
  { keyword: 'mint', name: 'Mint' },
  { keyword: 'basil', name: 'Basil' },
  { keyword: 'dill', name: 'Dill' },
  { keyword: 'ginger', name: 'Ginger' },
  { keyword: 'chili', name: 'Chili' },
  { keyword: 'lemon', name: 'Lemon' },
  { keyword: 'lime', name: 'Lime' },
  { keyword: 'vinegar', name: 'Vinegar' },
  { keyword: 'honey', name: 'Honey' },
  { keyword: 'yogurt', name: 'Yogurt' },
  { keyword: 'cheese', name: 'Cheese' },
  { keyword: 'cream', name: 'Cream' },
  { keyword: 'potato', name: 'Potato' },
  { keyword: 'carrot', name: 'Carrot' },
  { keyword: 'cucumber', name: 'Cucumber' },
  { keyword: 'eggplant', name: 'Eggplant' },
  { keyword: 'spinach', name: 'Spinach' },
  { keyword: 'mushroom', name: 'Mushroom' },
  { keyword: 'chickpea', name: 'Chickpea' },
  { keyword: 'lentil', name: 'Lentil' },
  { keyword: 'bean', name: 'Bean' },
  { keyword: 'pasta', name: 'Pasta' },
  { keyword: 'noodle', name: 'Noodle' },
  { keyword: 'bread', name: 'Bread' },
  { keyword: 'broth', name: 'Broth' },
  { keyword: 'stock', name: 'Stock' },
  { keyword: 'sesame', name: 'Sesame' },
  { keyword: 'walnut', name: 'Walnut' },
  { keyword: 'almond', name: 'Almond' },
  { keyword: 'pistachio', name: 'Pistachio' },
  { keyword: 'vanilla', name: 'Vanilla' },
];

/* -------------------------------------------------------------------------- */
/* Suggestion rules                                                           */
/* -------------------------------------------------------------------------- */

const DURATION_RANGE =
  /(\d+(?:\.\d+)?)\s*(?:-|–|—|\bto\b)\s*(\d+(?:\.\d+)?)\s*(hours?|hrs?|minutes?|mins?)\b/i;
const DURATION_SINGLE = /(\d+(?:\.\d+)?)\s*(hours?|hrs?|minutes?|mins?)\b/i;

const SAFETY_TIP_PATTERN =
  /\b(refrigerat\w*|chill\w*|raw\b|undercooked|cross[- ]contaminat\w*|hot oil|scald\w*|burn\w*|allerg\w*|salmonella|food poisoning|safe temperature|internal temperature|piping hot|wash (?:your )?hands|separate board|discard\w*)\b/i;

function durationFromText(text: string): number | null {
  const range = DURATION_RANGE.exec(text);
  if (range !== null) {
    const upper = Number(range[2]);
    const unit = (range[3] ?? '').toLowerCase();
    if (!Number.isFinite(upper) || upper <= 0) return null;
    const minutes = unit.startsWith('h') ? upper * 60 : upper;
    return roundDuration(minutes);
  }
  const single = DURATION_SINGLE.exec(text);
  if (single !== null) {
    const value = Number(single[1]);
    const unit = (single[2] ?? '').toLowerCase();
    if (!Number.isFinite(value) || value <= 0) return null;
    const minutes = unit.startsWith('h') ? value * 60 : value;
    return roundDuration(minutes);
  }
  return null;
}

function roundDuration(value: number): number {
  return Number(value.toFixed(2));
}

function validateContent(input: unknown): SubmissionContent {
  if (!isPlainObject(input)) {
    throw new SubmissionAssistError(
      'INVALID_INPUT',
      'Submission content must be an object.',
    );
  }
  if (typeof input.title !== 'string') {
    throw new SubmissionAssistError(
      'INVALID_INPUT',
      'Submission content must have a string title.',
    );
  }
  if (input.ingredients !== undefined && !Array.isArray(input.ingredients)) {
    throw new SubmissionAssistError(
      'INVALID_INPUT',
      'ingredients must be an array when provided.',
    );
  }
  if (input.steps !== undefined && !Array.isArray(input.steps)) {
    throw new SubmissionAssistError(
      'INVALID_INPUT',
      'steps must be an array when provided.',
    );
  }
  for (const candidate of ['tips', 'safetyNotes'] as const) {
    if (input[candidate] !== undefined && !Array.isArray(input[candidate])) {
      throw new SubmissionAssistError(
        'INVALID_INPUT',
        `${candidate} must be an array when provided.`,
      );
    }
  }
  return input as SubmissionContent;
}

function stepsOf(content: SubmissionContent): readonly SubmissionStep[] {
  return Array.isArray(content.steps) ? content.steps : [];
}

function stringListOf(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/**
 * Builds a reviewable proposal from a submission draft.
 *
 * The input is never modified and the returned proposal contains no applied
 * edits: every suggestion is a pending hunk carrying a literal
 * `autoApply: false`.
 */
export function generateSubmissionSuggestions(
  input: SubmissionContent,
  options: AnalyzeOptions = {},
): SubmissionAssistProposal {
  const content = validateContent(input);
  const base = deepFreeze(cloneContent(content));
  const hunks: SubmissionHunk[] = [];

  const pushWording = (
    id: string,
    target: string,
    rawBefore: string,
    after: string,
    summary: string,
    rationale: string,
  ): void => {
    if (rawBefore === after) return;
    hunks.push(
      Object.freeze({
        id,
        kind: 'wording' as const,
        operation: 'replace-text' as const,
        target,
        summary,
        rationale,
        before: rawBefore,
        after,
        requiresHumanReview: true as const,
        autoApply: false as const,
        preservesCulinaryMeaning: true,
      }),
    );
  };

  /* ---------------------------- Wording hunks --------------------------- */

  pushWording(
    'wording:title',
    'title',
    base.title,
    normalizeSubmissionWhitespace(base.title),
    'Tidy the recipe title wording',
    'Trims stray whitespace without changing the title wording.',
  );

  if (typeof base.description === 'string') {
    pushWording(
      'wording:description',
      'description',
      base.description,
      cleanSentence(base.description),
      'Tidy the description wording',
      'Collapses repeated whitespace and ends the description with punctuation.',
    );
  }

  if (typeof base.culturalContext === 'string') {
    pushWording(
      'wording:cultural-context',
      'culturalContext',
      base.culturalContext,
      cleanSentence(base.culturalContext),
      'Tidy the cultural background wording',
      'Collapses repeated whitespace and ends the paragraph with punctuation.',
    );
  }

  const steps = stepsOf(base);

  steps.forEach((step, index) => {
    if (!isPlainObject(step) || typeof step.text !== 'string') return;
    pushWording(
      `wording:steps:${index}`,
      `steps[${index}].text`,
      step.text,
      normalizeSubmissionWhitespace(step.text),
      `Tidy the wording of step ${index + 1}`,
      'Collapses repeated whitespace without changing any instruction or quantity.',
    );
  });

  const tips = stringListOf(base.tips);
  tips.forEach((tip, index) => {
    const cleaned = normalizeSubmissionWhitespace(tip);
    // If this tip is also proposed for relocation, skip the overlapping text
    // edit so accepting both hunks cannot conflict. The move hunk keeps the
    // original text verbatim and the wording hunk is unnecessary.
    if (SAFETY_TIP_PATTERN.test(tip)) return;
    pushWording(
      `wording:tips:${index}`,
      `tips[${index}]`,
      tip,
      cleaned,
      `Tidy the wording of tip ${index + 1}`,
      'Collapses repeated whitespace without changing the advice.',
    );
  });

  stringListOf(base.safetyNotes).forEach((note, index) => {
    pushWording(
      `wording:safety-notes:${index}`,
      `safetyNotes[${index}]`,
      note,
      normalizeSubmissionWhitespace(note),
      `Tidy the wording of safety note ${index + 1}`,
      'Collapses repeated whitespace without changing the safety guidance.',
    );
  });

  /* --------------------------- Structure hunks -------------------------- */

  steps.forEach((step, index) => {
    if (!isPlainObject(step) || typeof step.text !== 'string') return;
    const existing = step.durationMinutes;
    if (typeof existing === 'number' && Number.isFinite(existing) && existing > 0) {
      return;
    }
    const parsed = durationFromText(step.text);
    if (parsed === null) return;
    hunks.push(
      Object.freeze({
        id: `structure:steps:${index}:duration`,
        kind: 'structure' as const,
        operation: 'set-step-duration' as const,
        target: `steps[${index}].durationMinutes` as const,
        summary: `Record a ${parsed}-minute duration for step ${index + 1}`,
        rationale:
          'The step text already states this duration; recording it enables the cooking-mode timers without changing the instruction.',
        before: null,
        after: parsed,
        requiresHumanReview: true as const,
        autoApply: false as const,
        preservesCulinaryMeaning: true,
      }),
    );
  });

  const existingSafety = new Set(
    stringListOf(base.safetyNotes).map((note) => normalizeSubmissionWhitespace(note)),
  );
  tips.forEach((tip, index) => {
    if (!SAFETY_TIP_PATTERN.test(tip)) return;
    const trimmed = normalizeSubmissionWhitespace(tip);
    if (existingSafety.has(trimmed)) return;
    existingSafety.add(trimmed);
    hunks.push(
      Object.freeze({
        id: `structure:tips:${index}:safety`,
        kind: 'structure' as const,
        operation: 'move-tip-to-safety' as const,
        target: `tips[${index}]` as const,
        summary: `Move the safety-related tip ${index + 1} to safety notes`,
        rationale:
          'The tip contains food-safety guidance that belongs in the dedicated safety-notes field. Its text is preserved verbatim.',
        before: tip,
        after: Object.freeze({
          removedFromTips: tip,
          addedToSafetyNotes: tip,
        }),
        requiresHumanReview: true as const,
        autoApply: false as const,
        preservesCulinaryMeaning: true,
      }),
    );
  });

  /* ----------------------- Missing-ingredient flags --------------------- */

  const ingredients = Array.isArray(base.ingredients) ? base.ingredients : [];
  const ingredientKeys = ingredients
    .filter(isPlainObject)
    .map((ingredient) =>
      typeof ingredient.name === 'string' ? normalizeIngredientKey(ingredient.name) : '',
    )
    .filter((key) => key !== '');

  const lexicons = [...(options.ingredientLexicon ?? []), ...BUILT_IN_LEXICON]
    .map((entry) => ({
      keyword: normalizeIngredientKey(entry.keyword),
      name: entry.name,
    }))
    .filter((entry) => entry.keyword !== '')
    .sort((a, b) => b.keyword.length - a.keyword.length);

  const stepTexts = steps
    .filter(isPlainObject)
    .map((step) => (typeof step.text === 'string' ? step.text : ''))
    .map((text) => normalizeSubmissionWhitespace(text).toLowerCase());
  const tipTexts = tips.map((tip) => tip.toLowerCase());
  const methodTexts = [...stepTexts, ...tipTexts];

  const flagged: { keyword: string; name: string; mentionedInSteps: number[] }[] = [];
  const seenSlugs = new Set<string>();

  for (const entry of lexicons) {
    if (ingredientListed(entry.keyword, ingredientKeys)) continue;
    // Skip a shorter term already covered by a flagged multi-word term, e.g.
    // "oil" after "olive oil" was flagged.
    const covered = flagged.some((prior) => {
      const pattern = keywordPattern(entry.keyword);
      return pattern.test(prior.name.toLowerCase());
    });
    if (covered) continue;

    const mentionedInSteps: number[] = [];
    stepTexts.forEach((text, index) => {
      if (keywordPattern(entry.keyword).test(text)) {
        mentionedInSteps.push(index + 1);
      }
    });
    const mentionedInTips = tipTexts.some((text) =>
      keywordPattern(entry.keyword).test(text),
    );
    if (mentionedInSteps.length === 0 && !mentionedInTips) continue;

    const slug = slugify(entry.name);
    let id = `missing-ingredient:${slug}`;
    let suffix = 2;
    while (seenSlugs.has(id)) {
      id = `missing-ingredient:${slug}-${suffix}`;
      suffix += 1;
    }
    seenSlugs.add(id);
    flagged.push({ keyword: entry.keyword, name: entry.name, mentionedInSteps });

    hunks.push(
      Object.freeze({
        id,
        kind: 'missing-ingredient' as const,
        operation: 'add-ingredient' as const,
        target: 'ingredients' as const,
        summary: `Possible missing ingredient: ${entry.name}`,
        rationale:
          mentionedInSteps.length > 0
            ? `The method mentions "${entry.name}" in step ${mentionedInSteps.join(', ')} but it is not in the ingredient list. Suggested for review; it is not added unless you accept this hunk.`
            : `A tip mentions "${entry.name}" but it is not in the ingredient list. Suggested for review; it is not added unless you accept this hunk.`,
        before: null,
        after: Object.freeze({
          name: entry.name,
          quantity: null,
          unit: null,
        }),
        mentionedInSteps: Object.freeze(mentionedInSteps),
        requiresHumanReview: true as const,
        autoApply: false as const,
        preservesCulinaryMeaning: false,
      }),
    );
  }

  const frozenHunks = Object.freeze(hunks);
  const wording = frozenHunks.filter((hunk) => hunk.kind === 'wording').length;
  const structure = frozenHunks.filter((hunk) => hunk.kind === 'structure').length;
  const missingIngredient = frozenHunks.filter(
    (hunk) => hunk.kind === 'missing-ingredient',
  ).length;

  return Object.freeze({
    provider: AI_ASSIST_PROVIDER,
    requiresHumanApproval: true as const,
    disposition: 'proposed' as const,
    baseContent: base,
    baseFingerprint: fingerprintSubmission(base),
    hunks: frozenHunks,
    counts: Object.freeze({
      wording,
      structure,
      missingIngredient,
      total: frozenHunks.length,
    }),
  });
}

/** Alias kept for callers that prefer the shorter analysis name. */
export const analyzeSubmission = generateSubmissionSuggestions;

/* -------------------------------------------------------------------------- */
/* Applying an explicit subset of hunks                                       */
/* -------------------------------------------------------------------------- */

function conflict(hunk: SubmissionHunk, detail: string): never {
  throw new SubmissionAssistError(
    'HUNK_CONFLICT',
    `Hunk "${hunk.id}" no longer matches the draft (${detail}).`,
  );
}

function applyReplaceText(doc: SubmissionContent, hunk: WordingHunk): void {
  const target = hunk.target;
  const stepMatch = /^steps\[(\d+)\]\.text$/.exec(target);
  if (stepMatch !== null) {
    const index = Number(stepMatch[1]);
    const steps = doc.steps;
    if (!Array.isArray(steps)) conflict(hunk, 'steps is missing');
    const step = steps[index];
    if (!isPlainObject(step)) conflict(hunk, 'step is missing');
    if (step.text !== hunk.before) conflict(hunk, 'step text changed');
    (step as { text: string }).text = hunk.after;
    return;
  }

  const tipMatch = /^tips\[(\d+)\]$/.exec(target);
  if (tipMatch !== null) {
    const index = Number(tipMatch[1]);
    const tips = doc.tips;
    if (!Array.isArray(tips)) conflict(hunk, 'tips is missing');
    if (tips[index] !== hunk.before) conflict(hunk, 'tip text changed');
    (tips as string[])[index] = hunk.after;
    return;
  }

  const safetyMatch = /^safetyNotes\[(\d+)\]$/.exec(target);
  if (safetyMatch !== null) {
    const index = Number(safetyMatch[1]);
    const notes = doc.safetyNotes;
    if (!Array.isArray(notes)) conflict(hunk, 'safetyNotes is missing');
    if (notes[index] !== hunk.before) conflict(hunk, 'safety note changed');
    (notes as string[])[index] = hunk.after;
    return;
  }

  if (target === 'title' || target === 'description' || target === 'culturalContext') {
    if (doc[target] !== hunk.before) conflict(hunk, `${target} changed`);
    doc[target] = hunk.after;
    return;
  }

  conflict(hunk, `unsupported target ${target}`);
}

function applySetStepDuration(doc: SubmissionContent, hunk: SetStepDurationHunk): void {
  const match = /^steps\[(\d+)\]\.durationMinutes$/.exec(hunk.target);
  if (match === null) conflict(hunk, 'unsupported target');
  const index = Number(match[1]);
  const steps = doc.steps;
  if (!Array.isArray(steps)) conflict(hunk, 'steps is missing');
  const step = steps[index];
  if (!isPlainObject(step)) conflict(hunk, 'step is missing');
  const current = step.durationMinutes;
  if (typeof current === 'number' && Number.isFinite(current) && current > 0) {
    conflict(hunk, 'step already has a duration');
  }
  (step as { durationMinutes?: number | null }).durationMinutes = hunk.after;
}

function applyMoveTipToSafety(doc: SubmissionContent, hunk: MoveTipToSafetyHunk): void {
  const match = /^tips\[(\d+)\]$/.exec(hunk.target);
  if (match === null) conflict(hunk, 'unsupported target');
  const index = Number(match[1]);
  const tips = doc.tips;
  if (!Array.isArray(tips)) conflict(hunk, 'tips is missing');

  // Prefer the recorded index, but fall back to locating the exact text so
  // that accepting two move hunks in one pass cannot shift each other.
  let position = tips[index] === hunk.before ? index : -1;
  if (position === -1) {
    position = (tips as string[]).indexOf(hunk.before);
  }
  if (position === -1) conflict(hunk, 'tip text not found');

  (tips as string[]).splice(position, 1);
  const notes = Array.isArray(doc.safetyNotes) ? [...(doc.safetyNotes as string[])] : [];
  if (!notes.includes(hunk.before)) notes.push(hunk.before);
  doc.safetyNotes = notes;
}

function applyAddIngredient(doc: SubmissionContent, hunk: AddIngredientHunk): void {
  const ingredients = Array.isArray(doc.ingredients)
    ? [...(doc.ingredients as SubmissionIngredient[])]
    : [];
  const candidate = normalizeIngredientKey(hunk.after.name);
  const alreadyPresent = ingredients.some(
    (ingredient) =>
      isPlainObject(ingredient) &&
      typeof ingredient.name === 'string' &&
      normalizeIngredientKey(ingredient.name) === candidate,
  );
  if (alreadyPresent) conflict(hunk, 'ingredient already exists');
  ingredients.push({ ...hunk.after });
  doc.ingredients = ingredients;
}

function applyHunk(doc: SubmissionContent, hunk: SubmissionHunk): void {
  switch (hunk.operation) {
    case 'replace-text':
      applyReplaceText(doc, hunk as WordingHunk);
      return;
    case 'set-step-duration':
      applySetStepDuration(doc, hunk as SetStepDurationHunk);
      return;
    case 'move-tip-to-safety':
      applyMoveTipToSafety(doc, hunk as MoveTipToSafetyHunk);
      return;
    case 'add-ingredient':
      applyAddIngredient(doc, hunk as AddIngredientHunk);
      return;
    default:
      throw new SubmissionAssistError(
        'INVALID_INPUT',
        `Unsupported hunk operation: ${String((hunk as { operation?: unknown }).operation)}`,
      );
  }
}

/**
 * Applies exactly the hunks whose ids are explicitly accepted.
 *
 * - The proposal and its base content are never mutated.
 * - Accepted hunks are applied in proposal order to a private clone; every
 *   other hunk is discarded and reported in `discardedHunkIds`/`discardedHunks`.
 * - Passing an empty list returns content deeply equal to the original draft,
 *   which is how "nothing changes without human approval" is guaranteed.
 * - Accepting an unknown id throws `UNKNOWN_HUNK`; an overlapping accepted
 *   hunk whose `before` no longer matches throws `HUNK_CONFLICT`.
 */
export function applyAcceptedHunks(
  proposal: SubmissionAssistProposal,
  acceptedHunkIds: Iterable<string> | null | undefined,
): SubmissionAssistResult {
  if (!isPlainObject(proposal) || !Array.isArray(proposal.hunks)) {
    throw new SubmissionAssistError('INVALID_INPUT', 'A proposal is required.');
  }
  if (
    acceptedHunkIds !== undefined &&
    acceptedHunkIds !== null &&
    (typeof acceptedHunkIds === 'string' ||
      typeof (acceptedHunkIds as { [Symbol.iterator]?: unknown })[Symbol.iterator] !==
        'function')
  ) {
    throw new SubmissionAssistError(
      'INVALID_INPUT',
      'acceptedHunkIds must be an iterable of hunk ids.',
    );
  }

  const accepted = new Set<string>();
  for (const id of acceptedHunkIds ?? []) {
    if (typeof id !== 'string' || id.trim() === '') {
      throw new SubmissionAssistError(
        'INVALID_INPUT',
        'Every accepted hunk id must be a non-empty string.',
      );
    }
    accepted.add(id);
  }

  const known = new Map(proposal.hunks.map((hunk) => [hunk.id, hunk]));
  for (const id of accepted) {
    if (!known.has(id)) {
      throw new SubmissionAssistError(
        'UNKNOWN_HUNK',
        `No hunk with id "${id}" exists in this proposal.`,
      );
    }
  }

  const doc = cloneContent(proposal.baseContent);
  const applied: SubmissionHunk[] = [];
  const discarded: SubmissionHunk[] = [];
  for (const hunk of proposal.hunks) {
    if (accepted.has(hunk.id)) {
      applyHunk(doc, hunk);
      applied.push(hunk);
    } else {
      discarded.push(hunk);
    }
  }

  const baseFingerprint = fingerprintSubmission(proposal.baseContent);
  const contentFingerprint = fingerprintSubmission(doc);

  return Object.freeze({
    content: doc,
    originalContent: proposal.baseContent,
    appliedHunks: Object.freeze(applied),
    discardedHunks: Object.freeze(discarded),
    appliedHunkIds: Object.freeze(applied.map((hunk) => hunk.id)),
    discardedHunkIds: Object.freeze(discarded.map((hunk) => hunk.id)),
    contentChanged: contentFingerprint !== baseFingerprint,
    contentFingerprint,
    humanApproved: true as const,
    provider: proposal.provider,
  });
}

/** Alias for callers that name the operation after the submission domain. */
export const applySubmissionHunks = applyAcceptedHunks;

/** Returns the hunks that have not been applied (all of them, for a fresh proposal). */
export function listPendingHunks(
  proposal: SubmissionAssistProposal,
): readonly SubmissionHunk[] {
  return proposal.hunks;
}
