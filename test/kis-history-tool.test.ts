import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import type { Bar, HistoryStore } from '../src/plugins/kis/history.js';
import { openTools } from './kis-fixture.js';

describe('the history tool', () => {
  /** A store that answers from a fixed series, so only the rendering is under test. */
  function stubHistory(count: number): HistoryStore {
    const bars: Bar[] = [...Array(count)].map((_, i) => {
      const day = new Date(Date.UTC(2010, 0, 4) + i * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '');
      return [day, '10.00', '11.00', '9.00', String(10 + i) + '.00', '1000'];
    });
    return {
      get: async () => ({
        symbol: 'SOXL',
        exchange: 'AMS',
        period: 'day',
        bars,
        cachedFrom: bars[0]![0],
        cachedTo: bars.at(-1)![0],
        complete: true,
        fetched: 0,
      }),
    };
  }

  async function openWithHistory(count: number) {
    const tools = await openTools({}, { account: false, history: stubHistory(count) });
    return {
      call: (args: Record<string, unknown>) => tools.call('overseas_history', args),
      close: tools.close,
    };
  }

  test('bars come back as CSV, not as a JSON object per bar', async () => {
    // Fourteen fields of JSON per bar is 284 bytes; six columns of CSV is 65.
    // Over four thousand bars that is the difference between 1.3 MB and 300 kB.
    const tools = await openWithHistory(5);
    try {
      const text = (await tools.call({ symbol: 'SOXL' }))['result'].content[0].text as string;
      const lines = text.split('\n');
      assert.equal(lines[2], 'date,open,high,low,close,volume', 'a header row names the columns');
      assert.equal(lines[3], '20100104,10.00,11.00,9.00,10.00,1000');
      assert.equal(lines.length, 3 + 5, 'one line per bar, nothing else');
    } finally {
      await tools.close();
    }
  });

  test('the bars are not also repeated in the structured payload', async () => {
    // `result` renders structuredContent into the same text block, so carrying
    // the series in both would put every byte on the wire twice.
    const tools = await openWithHistory(5);
    try {
      const data = (await tools.call({ symbol: 'SOXL' }))['result'].structuredContent;
      assert.equal('bars' in data, false);
      assert.equal(data.count, 5);
      assert.equal(data.columns, 'date,open,high,low,close,volume');
    } finally {
      await tools.close();
    }
  });

  test('more bars than asked for are clipped to the newest, and said so', async () => {
    const tools = await openWithHistory(300);
    try {
      const response = await tools.call({ symbol: 'SOXL', maxBars: 100 });
      const data = response['result'].structuredContent;
      assert.equal(data.truncated, true);
      assert.equal(data.count, 100);
      assert.equal(data.matched, 300, 'and how many there really were');
      assert.equal(data.cachedFrom, '20100104', 'the cache still holds the rest');
      assert.match(response['result'].content[0].text as string, /clipped from 300 to the newest 100/);

      const lines = (response['result'].content[0].text as string).split('\n');
      assert.equal(lines.at(-1)!.startsWith(data.to), true, 'the newest bar is the last line');
    } finally {
      await tools.close();
    }
  });

  test('a series that fits is not flagged', async () => {
    const tools = await openWithHistory(50);
    try {
      const data = (await tools.call({ symbol: 'SOXL' }))['result'].structuredContent;
      assert.equal(data.truncated, false);
      assert.equal('matched' in data, false);
    } finally {
      await tools.close();
    }
  });
});
