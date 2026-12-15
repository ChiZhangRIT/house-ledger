import test from 'node:test';
import assert from 'node:assert/strict';
import { manualDraft } from '../src/views/billForm.js';
import { billDays, covEnd } from '../src/core/analytics.js';

for (const [previousInclusive, nextInclusive] of [[true, true], [false, false], [true, false], [false, true]]) {
  test(`手动账单接续实际服务期且保留天数：旧含结束日 ${previousInclusive}，新含结束日 ${nextInclusive}`, () => {
    const provider = { id: 'p_test', name: 'Test', category: 'internet', periodConvention: nextInclusive ? 'inclusive' : 'shared' };
    const previous = { id: 'before', providerId: provider.id, periodStart: '2024-02-01', periodEnd: previousInclusive ? '2024-02-29' : '2024-03-01', endInclusive: previousInclusive, total: 100 };
    const ctx = { D: { today: '2024-03-05', providerList: [provider], bills: [previous] }, S: { data: { providers: { [provider.id]: provider } } } };
    const draft = manualDraft(ctx, provider.id);
    assert.equal(draft.periodStart, covEnd(previous));
    assert.equal(billDays({ ...draft, endInclusive: nextInclusive }), billDays(previous));
    assert.equal(draft.total, 100);
  });
}
