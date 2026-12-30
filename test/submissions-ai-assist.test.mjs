import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  AI_ASSIST_PROVIDER,
  SubmissionAssistError,
  analyzeSubmission,
  applyAcceptedHunks,
  applySubmissionHunks,
  fingerprintSubmission,
  generateSubmissionSuggestions,
  isSubmissionAssistError,
} from '../src/server/domain/submissions/ai-assist.ts';

function baseDraft() {
  return {
    title: '  Herb   Stew ',
    description: '  A   rich  herb stew ',
    culturalContext: '  Cooked  for  generations ',
    ingredients: [
      { name: 'Rice', quantity: 200, unit: 'g', category: 'pantry' },
      { name: 'Tomatoes', quantity: 2, unit: 'piece' },
    ],
    steps: [
      { text: '  Rinse  the  rice  and  simmer  for 20 minutes  until  tender ' },
      { text: 'Stir in the salt and drizzle with olive oil.' },
    ],
    tips: ['Refrigerate leftovers within 2 hours.', ' Serve  warm '],
    safetyNotes: [],
    tags: ['stew'],
    sources: [{ title: 'Family notebook', url: 'https://example.invalid/notebook' }],
  };
}

function expectAssistError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof SubmissionAssistError);
    assert.equal(isSubmissionAssistError(error), true);
    assert.equal(error.code, code);
    return true;
  });
}

test('suggestions are discrete pending hunks and leave the draft completely unchanged', () => {
  const draft = baseDraft();
  const snapshot = structuredClone(draft);

  const proposal = generateSubmissionSuggestions(draft);

  assert.equal(proposal.provider, AI_ASSIST_PROVIDER);
  assert.equal(proposal.requiresHumanApproval, true);
  assert.equal(proposal.disposition, 'proposed');
  assert.equal(proposal.baseFingerprint, fingerprintSubmission(snapshot));
  assert.deepEqual(proposal.baseContent, snapshot);

  // The caller's draft is untouched.
  assert.deepEqual(draft, snapshot);

  // Hunks are discrete, uniquely identified and never auto-applied.
  assert.ok(proposal.hunks.length > 0);
  const ids = proposal.hunks.map((hunk) => hunk.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const hunk of proposal.hunks) {
    assert.equal(hunk.autoApply, false);
    assert.equal(hunk.requiresHumanReview, true);
    assert.equal(typeof hunk.summary, 'string');
    assert.equal(typeof hunk.rationale, 'string');
    assert.ok(hunk.summary.length > 0);
  }

  // Wording, structure and missing-ingredient suggestions are all present.
  const byKind = (kind) => proposal.hunks.filter((hunk) => hunk.kind === kind);
  assert.equal(byKind('wording').length, 5); // title, description, cultural context, step 1, tip 2
  assert.ok(proposal.hunks.some((hunk) => hunk.id === 'wording:title'));
  assert.ok(proposal.hunks.some((hunk) => hunk.id === 'wording:description'));

  const durationHunk = proposal.hunks.find(
    (hunk) => hunk.id === 'structure:steps:0:duration',
  );
  assert.ok(durationHunk);
  assert.equal(durationHunk.kind, 'structure');
  assert.equal(durationHunk.after, 20);
  assert.equal(proposal.baseContent.steps[0].text, snapshot.steps[0].text);

  const safetyHunk = proposal.hunks.find(
    (hunk) => hunk.id === 'structure:tips:0:safety',
  );
  assert.ok(safetyHunk);
  assert.equal(safetyHunk.before, 'Refrigerate leftovers within 2 hours.');
  assert.equal(safetyHunk.after.addedToSafetyNotes, safetyHunk.before);

  // Missing ingredients mentioned in the method are flagged only.
  const missing = byKind('missing-ingredient');
  assert.deepEqual(
    missing.map((hunk) => hunk.after.name).sort(),
    ['Olive oil', 'Salt'],
  );
  for (const hunk of missing) {
    assert.equal(hunk.preservesCulinaryMeaning, false);
    assert.equal(hunk.before, null);
    assert.equal(hunk.autoApply, false);
  }
  // ...and the ingredient list is still exactly the two submitted rows.
  assert.equal(proposal.baseContent.ingredients.length, 2);

  assert.deepEqual(proposal.counts, {
    wording: 5,
    structure: 2,
    missingIngredient: 2,
    total: 9,
  });

  // Deterministic: the same draft always yields the same proposal.
  const again = analyzeSubmission(draft);
  assert.deepEqual(again, proposal);
});

test('accepting no hunks returns the original content intact (culinary meaning preserved)', () => {
  const draft = baseDraft();
  const snapshot = structuredClone(draft);
  const proposal = generateSubmissionSuggestions(draft);

  const result = applyAcceptedHunks(proposal, []);

  assert.deepEqual(result.content, snapshot);
  assert.equal(result.contentChanged, false);
  assert.equal(result.appliedHunks.length, 0);
  assert.equal(result.discardedHunks.length, proposal.hunks.length);
  assert.deepEqual(result.discardedHunkIds, proposal.hunks.map((hunk) => hunk.id));
  assert.equal(result.contentFingerprint, proposal.baseFingerprint);
  assert.deepEqual(result.originalContent, snapshot);

  // Every instruction, quantity and safety note is byte-for-byte intact.
  assert.equal(result.content.steps[0].text, snapshot.steps[0].text);
  assert.equal(result.content.steps[1].text, snapshot.steps[1].text);
  assert.equal(result.content.description, snapshot.description);
  assert.deepEqual(result.content.ingredients, snapshot.ingredients);
  assert.deepEqual(result.content.tips, snapshot.tips);
  assert.deepEqual(result.content.safetyNotes, snapshot.safetyNotes);
  assert.deepEqual(result.content.sources, snapshot.sources);

  // The result is an independent copy: editing it cannot change the proposal.
  result.content.title = 'Changed elsewhere';
  assert.equal(proposal.baseContent.title, draft.title);
  assert.equal(draft.title, snapshot.title);
});

test('accepting a subset of hunks applies only those hunks and discards the rest', () => {
  const draft = baseDraft();
  const snapshot = structuredClone(draft);
  const proposal = generateSubmissionSuggestions(draft);

  const acceptedIds = ['wording:title', 'missing-ingredient:salt'];
  const result = applySubmissionHunks(proposal, acceptedIds);

  assert.deepEqual(result.appliedHunkIds, ['wording:title', 'missing-ingredient:salt']);
  assert.equal(result.contentChanged, true);

  // Accepted hunk 1: title cleaned.
  assert.equal(result.content.title, 'Herb Stew');

  // Accepted hunk 2: missing salt is appended once, explicitly.
  assert.equal(result.content.ingredients.length, 3);
  assert.deepEqual(result.content.ingredients[2], {
    name: 'Salt',
    quantity: null,
    unit: null,
  });

  // Everything not accepted is discarded and left exactly as submitted.
  assert.equal(result.content.description, snapshot.description);
  assert.equal(result.content.culturalContext, snapshot.culturalContext);
  assert.equal(result.content.steps[0].text, snapshot.steps[0].text);
  assert.equal(result.content.steps[0].durationMinutes, undefined);
  assert.equal(result.content.steps[1].text, snapshot.steps[1].text);
  assert.deepEqual(result.content.tips, snapshot.tips);
  assert.deepEqual(result.content.safetyNotes, snapshot.safetyNotes);

  const discardedIds = proposal.hunks
    .map((hunk) => hunk.id)
    .filter((id) => !acceptedIds.includes(id));
  assert.deepEqual(result.discardedHunkIds, discardedIds);
  assert.equal(
    result.appliedHunks.length + result.discardedHunks.length,
    proposal.hunks.length,
  );
  for (const discarded of result.discardedHunks) {
    assert.equal(acceptedIds.includes(discarded.id), false);
  }

  // Discarded suggestions did not leak into the derived fingerprint.
  assert.notEqual(result.contentFingerprint, proposal.baseFingerprint);
  // The proposal remains untouched after applying.
  assert.deepEqual(proposal.baseContent, snapshot);
});

test('structure hunks record a stated duration and relocate safety tips verbatim', () => {
  const draft = baseDraft();
  const proposal = generateSubmissionSuggestions(draft);

  const result = applyAcceptedHunks(proposal, [
    'structure:steps:0:duration',
    'structure:tips:0:safety',
  ]);

  assert.deepEqual(result.appliedHunkIds, [
    'structure:steps:0:duration',
    'structure:tips:0:safety',
  ]);
  assert.equal(result.content.steps[0].durationMinutes, 20);
  // The step's original wording is untouched by accepting the duration hunk.
  assert.equal(result.content.steps[0].text, draft.steps[0].text);
  // The tip moved verbatim into safety notes and is gone from tips.
  assert.deepEqual(result.content.safetyNotes, ['Refrigerate leftovers within 2 hours.']);
  assert.deepEqual(result.content.tips, [' Serve  warm ']);
  // Wording hunk for the tip was not applied, and no ingredient was added.
  assert.equal(result.content.ingredients.length, 2);
});

test('missing-ingredient flags are surfaced only and never silently added', () => {
  const draft = baseDraft();
  const proposal = generateSubmissionSuggestions(draft);

  // Fresh proposal: ingredient list still has only the submitted rows.
  assert.deepEqual(
    proposal.baseContent.ingredients.map((ingredient) => ingredient.name),
    ['Rice', 'Tomatoes'],
  );

  // Accepting unrelated wording hunks does not add the flagged ingredients.
  const wordingOnly = applyAcceptedHunks(proposal, ['wording:description']);
  assert.equal(wordingOnly.content.ingredients.length, 2);
  assert.equal(
    wordingOnly.discardedHunkIds.includes('missing-ingredient:salt'),
    true,
  );

  // Accepting one missing-ingredient hunk adds only that one, once.
  const oneAdded = applyAcceptedHunks(proposal, ['missing-ingredient:salt']);
  assert.deepEqual(
    oneAdded.content.ingredients.map((ingredient) => ingredient.name),
    ['Rice', 'Tomatoes', 'Salt'],
  );
  assert.equal(
    oneAdded.content.ingredients.some((item) => item.name === 'Olive oil'),
    false,
  );

  // A draft that already lists the ingredient gets no flag for it.
  const complete = generateSubmissionSuggestions({
    title: 'Complete',
    ingredients: [
      { name: 'salt' },
      { name: 'Olive Oil' },
      { name: 'Rice' },
    ],
    steps: [{ text: 'Season with salt and finish with olive oil.' }],
  });
  assert.equal(
    complete.hunks.some((hunk) => hunk.kind === 'missing-ingredient'),
    false,
  );
});

test('unknown hunk ids and invalid inputs are rejected instead of guessed', () => {
  const proposal = generateSubmissionSuggestions(baseDraft());

  expectAssistError(() => applyAcceptedHunks(proposal, ['nope']), 'UNKNOWN_HUNK');
  expectAssistError(() => applyAcceptedHunks(proposal, 'wording:title'), 'INVALID_INPUT');
  expectAssistError(
    () => generateSubmissionSuggestions(null),
    'INVALID_INPUT',
  );
  expectAssistError(
    () => generateSubmissionSuggestions({ title: 5 }),
    'INVALID_INPUT',
  );
  expectAssistError(
    () => generateSubmissionSuggestions({ title: 'x', steps: 'not-an-array' }),
    'INVALID_INPUT',
  );
});
