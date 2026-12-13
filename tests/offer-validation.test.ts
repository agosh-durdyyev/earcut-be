import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { validateOfferTerms } from '../src/offerValidation.js';
test('new offers reject expired or impossible deadlines and invalid amounts on the server', () => {
  for (const date of ['2020-01-01', '2027-02-30']) assert.throws(() => validateOfferTerms(date, 50, '2026-12-13'));
  for (const amount of [-50, 0, NaN, 1.234, 10_000_001]) assert.throws(() => validateOfferTerms('', amount));
  assert.doesNotThrow(() => validateOfferTerms('2026-12-13', 50.25, '2026-12-13'));
  assert.doesNotThrow(() => validateOfferTerms('', null));
});
