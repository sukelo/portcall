/**
 * KIS reports `change` as an unsigned magnitude and puts the direction in a
 * separate one-character code, so the two have to be read together — a bare
 * `change: "0.87"` on a day the stock fell reads as a gain. This decodes it.
 */
const CHANGE_DIRECTION: Record<string, string> = {
  '1': 'upperLimit',
  '2': 'up',
  '3': 'flat',
  '4': 'lowerLimit',
  '5': 'down',
};

export function withDirection(data: Record<string, unknown>): Record<string, unknown> {
  const sign = data['changeSign'];
  if (typeof sign !== 'string') return data;
  const direction = CHANGE_DIRECTION[sign.trim()];
  return direction === undefined ? data : { ...data, changeDirection: direction };
}

/**
 * The account number KIS echoes back on an account answer — on the rows, on
 * the per-currency breakdown and on the totals alike. It is already known to
 * whoever configured the plugin, and repeating it in every response only
 * widens where it travels.
 */
const ACCOUNT_ECHO = new Set(['cano', 'acnt_prdt_cd']);

/** Rename the documented keys and pass anything else through untouched. */
export function rename(
  source: unknown,
  fields: Record<string, string>,
): Record<string, unknown> {
  if (typeof source !== 'object' || source === null) return {};
  const renamed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    if (ACCOUNT_ECHO.has(key.toLowerCase())) continue;
    renamed[fields[key] ?? key] = value;
  }
  return renamed;
}

export function asRows(
  source: unknown,
  fields: Record<string, string>,
): Record<string, unknown>[] {
  return Array.isArray(source) ? source.map((row) => rename(row, fields)) : [];
}

/** Flatten one output array across every continuation page. */
export function collect(
  pages: Record<string, unknown>[],
  key: string,
  fields: Record<string, string>,
) {
  return pages.flatMap((page) => asRows(page[key], fields));
}

/** The last page carries the running totals, so later pages win. */
export function lastObject(
  pages: Record<string, unknown>[],
  key: string,
  fields: Record<string, string>,
) {
  for (let i = pages.length - 1; i >= 0; i -= 1) {
    const value = pages[i]?.[key];
    const source = Array.isArray(value) ? value[0] : value;
    if (typeof source === 'object' && source !== null) return rename(source, fields);
  }
  return {};
}
