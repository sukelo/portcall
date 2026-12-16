import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { openTools, seoulToday } from './kis-fixture.js';

describe('KIS date defaults', () => {
  test('a default end date is the Korean business date, not the host date', async () => {
    // KIS works in KST. This host runs at UTC+7, so for two hours after
    // midnight in Korea the local date is still yesterday — and that window
    // is the middle of the US session.
    const tools = await openTools();
    try {
      await tools.call('overseas_executions', {});
      const call = tools.calls.at(-1);
      assert.equal(call?.params['ORD_END_DT'], seoulToday());
    } finally {
      await tools.close();
    }
  });

  test('a period query starts on 1 January of the Korean year', async () => {
    const tools = await openTools();
    try {
      await tools.call('overseas_realized_pnl', {});
      const call = tools.calls.at(-1);
      assert.equal(call?.params['INQR_STRT_DT'], `${seoulToday().slice(0, 4)}0101`);
      assert.equal(call?.params['INQR_END_DT'], seoulToday());
    } finally {
      await tools.close();
    }
  });

  test('a rolling window ends today and starts thirty days back', async () => {
    const tools = await openTools();
    try {
      await tools.call('fx_rate', { currency: 'KRW' });
      const call = tools.calls.at(-1);
      assert.equal(call?.params['FID_INPUT_DATE_2'], seoulToday());

      const from = call?.params['FID_INPUT_DATE_1'] ?? '';
      assert.match(from, /^\d{8}$/);
      assert.ok(from < seoulToday(), 'the window starts before it ends');
    } finally {
      await tools.close();
    }
  });
});

describe('what the KIS mount exposes', () => {
  test('eleven tools, every one of them read-only', async () => {
    const tools = await openTools();
    try {
      const listed = await tools.listed();
      assert.equal(listed.length, 11);
      for (const tool of listed) {
        assert.equal(tool['annotations']?.readOnlyHint, true, `${tool['name']} is not marked read-only`);
      }
    } finally {
      await tools.close();
    }
  });

  test('nothing that could move money is registered', async () => {
    const tools = await openTools();
    try {
      // Pinned by name rather than by pattern: a fuzzy check once matched
      // `overseas_orderbook`, which is a quotation.
      assert.deepEqual((await tools.names()).sort(), [
        'fx_rate',
        'overseas_balance',
        'overseas_daily_prices',
        'overseas_dividends',
        'overseas_executions',
        'overseas_holdings',
        'overseas_index',
        'overseas_orderbook',
        'overseas_quote',
        'overseas_quote_detail',
        'overseas_realized_pnl',
      ]);
    } finally {
      await tools.close();
    }
  });

  test('the account number KIS echoes back does not travel with the answer', async () => {
    // Every account call sends the account number and gets it handed straight
    // back, on rows and on totals alike. Whoever configured the mount already
    // knows it and the answer goes on to a transcript, so it is dropped on the
    // way out. Pinned across all four tools and both shapes: the drop was
    // wired into the two position lists and nowhere else, which reads from the
    // outside exactly like a measure that is in place.
    const echoed = { cano: '12345678', acnt_prdt_cd: '01' };
    const tools = await openTools({
      rt_cd: '0',
      output: [{ ...echoed, pdno: 'SOXL' }],
      output1: [{ ...echoed, ovrs_pdno: 'SOXL' }],
      output2: [{ ...echoed, tot_pftrt: '1.0' }],
      output3: [{ ...echoed, tot_asst_amt: '100' }],
    });
    try {
      for (const name of ['overseas_holdings', 'overseas_balance', 'overseas_executions', 'overseas_realized_pnl']) {
        const answer = JSON.stringify((await tools.call(name))['result']);
        assert.ok(!answer.includes('"cano"'), `${name} passes the account number through`);
        assert.ok(!answer.includes('"acnt_prdt_cd"'), `${name} passes the product code through`);
      }
    } finally {
      await tools.close();
    }
  });

  test('the account tools stay away without an account', async () => {
    const tools = await openTools({}, { account: false });
    try {
      const names = await tools.names();
      assert.ok(names.includes('overseas_quote'), 'quotations need no account');
      for (const account of ['overseas_balance', 'overseas_holdings', 'overseas_executions', 'overseas_realized_pnl']) {
        assert.ok(!names.includes(account), account + ' must not be served without an account');
      }
    } finally {
      await tools.close();
    }
  });

  test('mixed-case account identifiers are removed while unknown data survives', async () => {
    const tools = await openTools({ output1: [{ CANO: '12345678', Acnt_Prdt_Cd: '01', new_field: 'extra' }] });
    try {
      const answer = (await tools.call('overseas_holdings'))['result'];
      assert.deepEqual(answer.structuredContent.positions, [{ new_field: 'extra' }]);
      assert.doesNotMatch(JSON.stringify(answer), /12345678|acnt_prdt_cd/i);
    } finally {
      await tools.close();
    }
  });
});
