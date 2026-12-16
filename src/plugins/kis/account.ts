import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { result } from '../../shared/tools.js';
import { ENDPOINTS, type KisClient } from './client.js';
import { today, startOfYear } from './dates.js';
import { yyyymmdd, READ_ONLY, labelled } from './schema.js';
import { rename, asRows, collect, lastObject } from './response.js';

export interface KisAccount {
  /** The eight-digit account number (`CANO`). */
  cano: string;
  /** The two-digit product code that follows it (`ACNT_PRDT_CD`). */
  productCode: string;
}

/**
 * Exchange codes the account APIs accept for `OVRS_EXCG_CD`.
 *
 * A different code set from the quotation one — `NAS` quotes Nasdaq, `NASD`
 * covers the whole US market on a real-money account. Mixing them up produces
 * an empty result rather than an error, so the two are kept apart here.
 */
const ACCOUNT_EXCHANGES = {
  NASD: '미국 전체',
  NYSE: '뉴욕',
  AMEX: '아멕스',
  SEHK: '홍콩',
  SHAA: '상해',
  SZAA: '심천',
  TKSE: '도쿄',
  HASE: '하노이',
  VNSE: '호치민',
} as const;

/** The settlement currency each account exchange trades in. */
const EXCHANGE_CURRENCY: Record<keyof typeof ACCOUNT_EXCHANGES, string> = {
  NASD: 'USD',
  NYSE: 'USD',
  AMEX: 'USD',
  SEHK: 'HKD',
  SHAA: 'CNY',
  SZAA: 'CNY',
  TKSE: 'JPY',
  HASE: 'VND',
  VNSE: 'VND',
};

const accountExchange = z
  .enum(Object.keys(ACCOUNT_EXCHANGES) as [string, ...string[]])
  .describe(`Account exchange code: ${labelled(ACCOUNT_EXCHANGES)}`);

const BALANCE_POSITION_FIELDS = {
  pdno: 'symbol',
  prdt_name: 'name',
  ovrs_excg_cd: 'exchange',
  tr_mket_name: 'market',
  natn_kor_name: 'country',
  cblc_qty13: 'quantity',
  ord_psbl_qty1: 'sellableQuantity',
  avg_unpr3: 'averageCost',
  ovrs_now_pric1: 'last',
  frcr_pchs_amt: 'costAmount',
  frcr_evlu_amt2: 'marketValue',
  evlu_pfls_amt2: 'unrealizedPnl',
  evlu_pfls_rt1: 'unrealizedPnlPercent',
  buy_crcy_cd: 'currency',
  bass_exrt: 'fxRate',
  pchs_rmnd_wcrc_amt: 'costAmountKrw',
  thdt_buy_ccld_qty1: 'boughtToday',
  thdt_sll_ccld_qty1: 'soldToday',
  thdt_buy_ccld_frcr_amt: 'boughtTodayAmount',
  thdt_sll_ccld_frcr_amt: 'soldTodayAmount',
  ccld_qty_smtl1: 'filledQuantityTotal',
  loan_dt: 'loanDate',
  loan_expd_dt: 'loanMaturityDate',
  loan_rmnd: 'loanBalance',
  unit_amt: 'unitAmount',
  prdt_type_cd: 'productTypeCode',
  prdt_dvsn: 'productDivision',
  scts_dvsn_name: 'securityType',
  std_pdno: 'standardCode',
  item_lnkg_excg_cd: 'linkedExchange',
} as const;

const BALANCE_CURRENCY_FIELDS = {
  crcy_cd: 'currency',
  crcy_cd_name: 'currencyName',
  frcr_dncl_amt_2: 'cash',
  frcr_drwg_psbl_amt_1: 'withdrawable',
  nxdy_frcr_drwg_psbl_amt: 'withdrawableNextDay',
  frcr_evlu_amt2: 'marketValue',
  frcr_buy_amt_smtl: 'boughtTotal',
  frcr_sll_amt_smtl: 'soldTotal',
  frcr_buy_mgn_amt: 'buyMargin',
  frcr_etc_mgna: 'otherMargin',
  frst_bltn_exrt: 'fxRate',
  acpl_cstd_crcy_yn: 'localCustody',
} as const;

const BALANCE_TOTAL_FIELDS = {
  tot_asst_amt: 'totalAssets',
  dncl_amt: 'cash',
  tot_dncl_amt: 'cashTotal',
  wdrw_psbl_tot_amt: 'withdrawableTotal',
  frcr_use_psbl_amt: 'foreignCashAvailable',
  evlu_amt_smtl: 'marketValueTotal',
  evlu_amt_smtl_amt: 'marketValueTotalAmount',
  pchs_amt_smtl: 'costTotal',
  pchs_amt_smtl_amt: 'costTotalAmount',
  tot_evlu_pfls_amt: 'unrealizedPnl',
  evlu_pfls_amt_smtl: 'unrealizedPnlSum',
  evlu_erng_rt1: 'returnPercent',
  frcr_evlu_tota: 'foreignMarketValueTotal',
  tot_frcr_cblc_smtl: 'foreignBalanceTotal',
  buy_mgn_amt: 'buyMargin',
  etc_mgna: 'otherMargin',
  mgna_tota: 'marginTotal',
  cma_evlu_amt: 'cmaValue',
  tot_loan_amt: 'loanTotal',
  ustl_buy_amt_smtl: 'unsettledBuyTotal',
  ustl_sll_amt_smtl: 'unsettledSellTotal',
} as const;

const HOLDING_FIELDS = {
  ovrs_pdno: 'symbol',
  ovrs_item_name: 'name',
  ovrs_cblc_qty: 'quantity',
  ord_psbl_qty: 'sellableQuantity',
  pchs_avg_pric: 'averageCost',
  now_pric2: 'last',
  frcr_pchs_amt1: 'costAmount',
  ovrs_stck_evlu_amt: 'marketValue',
  frcr_evlu_pfls_amt: 'unrealizedPnl',
  evlu_pfls_rt: 'unrealizedPnlPercent',
  tr_crcy_cd: 'currency',
  ovrs_excg_cd: 'exchange',
  loan_type_cd: 'loanTypeCode',
  loan_dt: 'loanDate',
  expd_dt: 'maturityDate',
  prdt_type_cd: 'productTypeCode',
} as const;

const HOLDING_TOTAL_FIELDS = {
  frcr_pchs_amt1: 'costAmount',
  frcr_buy_amt_smtl1: 'buyAmountTotal',
  frcr_buy_amt_smtl2: 'buyAmountTotal2',
  ovrs_rlzt_pfls_amt: 'realizedPnl',
  ovrs_rlzt_pfls_amt2: 'realizedPnl2',
  ovrs_tot_pfls: 'totalPnl',
  rlzt_erng_rt: 'realizedReturnPercent',
  tot_evlu_pfls_amt: 'unrealizedPnl',
  tot_pftrt: 'totalReturnPercent',
} as const;

const EXECUTION_FIELDS = {
  ord_dt: 'orderDate',
  ord_tmd: 'orderTime',
  odno: 'orderNo',
  orgn_odno: 'originalOrderNo',
  pdno: 'symbol',
  prdt_name: 'name',
  sll_buy_dvsn_cd: 'sideCode',
  sll_buy_dvsn_cd_name: 'side',
  rvse_cncl_dvsn_name: 'amendOrCancel',
  ft_ord_qty: 'orderQuantity',
  ft_ord_unpr3: 'orderPrice',
  ft_ccld_qty: 'filledQuantity',
  ft_ccld_unpr3: 'filledPrice',
  ft_ccld_amt3: 'filledAmount',
  nccs_qty: 'unfilledQuantity',
  prcs_stat_name: 'status',
  rjct_rson_name: 'rejectReason',
  tr_mket_name: 'market',
  tr_crcy_cd: 'currency',
  tr_natn: 'countryCode',
  tr_natn_name: 'country',
  ovrs_excg_cd: 'exchange',
  ord_gno_brno: 'orderBranchNo',
  rjct_rson: 'rejectReasonCode',
  dmst_ord_dt: 'domesticOrderDate',
  thco_ord_tmd: 'firmOrderTime',
  mdia_dvsn_name: 'channel',
  splt_buy_attr_name: 'splitAttribute',
  usa_amk_exts_rqst_yn: 'usAfterMarketExtension',
  loan_type_cd: 'loanTypeCode',
  loan_dt: 'loanDate',
  rvse_cncl_dvsn: 'amendOrCancelCode',
} as const;

const PNL_ROW_FIELDS = {
  trad_day: 'tradeDate',
  ovrs_pdno: 'symbol',
  ovrs_item_name: 'name',
  slcl_qty: 'soldQuantity',
  pchs_avg_pric: 'averageCost',
  frcr_pchs_amt1: 'costAmount',
  avg_sll_unpr: 'averageSellPrice',
  frcr_sll_amt_smtl1: 'proceeds',
  stck_sll_tlex: 'sellCosts',
  ovrs_rlzt_pfls_amt: 'realizedPnl',
  pftrt: 'returnPercent',
  exrt: 'fxRate',
  // Arrives on the row as well as on the period totals, and was the one key
  // left untranslated in a payload where everything else had a plain name.
  frst_bltn_exrt: 'firstQuotedFxRate',
  ovrs_excg_cd: 'exchange',
} as const;

const PNL_TOTAL_FIELDS = {
  stck_sll_amt_smtl: 'proceedsTotal',
  stck_buy_amt_smtl: 'costTotal',
  smtl_fee1: 'feesTotal',
  excc_dfrm_amt: 'settledAmount',
  // Two spellings of the same period total. The published sample names only
  // the first; the live API sends the second, which is how the second was
  // found. Both map to one name deliberately — only one ever arrives, and if
  // that ever changes they carry the same figure.
  ovrs_rlzt_pfls_amt: 'realizedPnl',
  ovrs_rlzt_pfls_tot_amt: 'realizedPnl',
  tot_pftrt: 'totalReturnPercent',
  bass_dt: 'baseDate',
  frst_bltn_exrt: 'firstQuotedFxRate',
  exrt: 'fxRate',
} as const;

export function accountParams(account: KisAccount) {
  return { CANO: account.cano, ACNT_PRDT_CD: account.productCode };
}

export async function balance(
  client: KisClient,
  account: KisAccount,
  report: 'krw' | 'foreign',
  country: 'all' | 'us' | 'hk' | 'cn' | 'jp' | 'vn',
) {
  const identity = accountParams(account);
  const body = await client.get(ENDPOINTS.balance, {
    ...identity,
    // Note the flag is the other way round here than in
    // `overseas_realized_pnl`: this endpoint reads 01 as won, that one
    // reads 02 as won. Confirmed against the live API, not the docs.
    WCRC_FRCR_DVSN_CD: report === 'krw' ? '01' : '02',
    NATN_CD: { all: '000', us: '840', hk: '344', cn: '156', jp: '392', vn: '704' }[country],
    TR_MKET_CD: '00',
    INQR_DVSN_CD: '00',
  });

  const totalsSource = Array.isArray(body['output3']) ? body['output3'][0] : body['output3'];
  return {
    reportedIn: report,
    country,
    positions: asRows(body['output1'], BALANCE_POSITION_FIELDS),
    currencies: asRows(body['output2'], BALANCE_CURRENCY_FIELDS),
    totals: rename(totalsSource, BALANCE_TOTAL_FIELDS),
  };
}

export async function realized(
  client: KisClient,
  account: KisAccount,
  from: string,
  to: string,
  report: 'krw' | 'foreign',
  exchange?: string,
  symb?: string,
) {
  const pages = await client.getAll(ENDPOINTS.realizedPnl, {
    ...accountParams(account),
    OVRS_EXCG_CD: exchange ?? '',
    NATN_CD: '',
    CRCY_CD: '',
    PDNO: symb ?? '',
    INQR_STRT_DT: from,
    INQR_END_DT: to,
    WCRC_FRCR_DVSN_CD: report === 'krw' ? '02' : '01',
  });
  return {
    from,
    to,
    reportedIn: report,
    disposals: collect(pages, 'output1', PNL_ROW_FIELDS),
    totals: lastObject(pages, 'output2', PNL_TOTAL_FIELDS),
  };
}

export function registerAccountTools(server: McpServer, client: KisClient, account: KisAccount): void {
  const identity = accountParams(account);

  server.registerTool(
    'overseas_holdings',
    {
      title: 'Overseas holdings',
      description:
        'Positions held in the configured overseas account on one exchange, with average cost, market value and unrealised P&L per position, plus account totals. One exchange per call: `NASD` covers the whole US market on a real-money account, so holdings elsewhere need their own call.',
      inputSchema: z.object({
        exchange: accountExchange.default('NASD'),
        currency: z
          .string()
          .optional()
          .describe('Settlement currency override, e.g. USD. Defaults to the currency of the exchange.'),
      }),
      annotations: READ_ONLY,
    },
    async ({ exchange, currency }) => {
      const pages = await client.getAll(ENDPOINTS.holdings, {
        ...identity,
        OVRS_EXCG_CD: exchange,
        TR_CRCY_CD: currency ?? EXCHANGE_CURRENCY[exchange as keyof typeof ACCOUNT_EXCHANGES] ?? 'USD',
      });
      const data = {
        exchange,
        positions: pages.flatMap((page) => asRows(page['output1'], HOLDING_FIELDS)),
        totals: lastObject(pages, 'output2', HOLDING_TOTAL_FIELDS),
      };
      return result(`${data.positions.length} positions on ${exchange}`, data);
    },
  );

  server.registerTool(
    'overseas_balance',
    {
      title: 'Overseas account balance',
      description:
        'The whole overseas account in one call: every position across every market, a cash and margin breakdown per currency, and account totals including cash, withdrawable cash and total assets. Amounts can be reported converted to won or in the traded currency. Use this for "what do I hold" and "how much cash is there"; `overseas_holdings` covers one exchange at a time and is only worth it for its per-exchange totals.',
      inputSchema: z.object({
        report: z
          .enum(['krw', 'foreign'])
          .default('krw')
          .describe('Report amounts converted to won, or in the traded currency'),
        country: z.enum(['all', 'us', 'hk', 'cn', 'jp', 'vn']).default('all').describe('Limit to one country'),
      }),
      annotations: READ_ONLY,
    },
    async ({ report, country }) => {
      const data = await balance(client, account, report, country);
      return result(
        `${data.positions.length} positions, ${data.currencies.length} currencies, total assets ${String(data.totals['totalAssets'] ?? '?')}`,
        data,
      );
    },
  );

  server.registerTool(
    'overseas_executions',
    {
      title: 'Overseas executions',
      description:
        'Order and execution history for the configured overseas account over a date range, defaulting to this year so far. Dates are local to the market. Continuation pages are followed automatically.',
      inputSchema: z.object({
        startDate: yyyymmdd.optional().describe('First order date, YYYYMMDD. Defaults to 1 January this year.'),
        endDate: yyyymmdd.optional().describe('Last order date, YYYYMMDD. Defaults to today.'),
        symbol: z.string().optional().describe('One ticker. Every holding when omitted.'),
        exchange: accountExchange.optional().describe('One exchange. Every exchange when omitted.'),
        side: z.enum(['all', 'buy', 'sell']).default('all'),
        status: z.enum(['filled', 'unfilled', 'all']).default('filled'),
      }),
      annotations: READ_ONLY,
    },
    async ({ startDate, endDate, symbol: symb, exchange, side, status }) => {
      const from = startDate ?? startOfYear();
      const to = endDate ?? today();
      const pages = await client.getAll(ENDPOINTS.executions, {
        ...identity,
        PDNO: symb ?? '%',
        ORD_STRT_DT: from,
        ORD_END_DT: to,
        SLL_BUY_DVSN: { all: '00', sell: '01', buy: '02' }[side],
        CCLD_NCCS_DVSN: { all: '00', filled: '01', unfilled: '02' }[status],
        OVRS_EXCG_CD: exchange ?? '%',
        SORT_SQN: 'DS',
        ORD_DT: '',
        ORD_GNO_BRNO: '',
        ODNO: '',
      });
      const data = { from, to, executions: collect(pages, 'output', EXECUTION_FIELDS) };
      return result(`${data.executions.length} records between ${from} and ${to}`, data);
    },
  );

  server.registerTool(
    'overseas_realized_pnl',
    {
      title: 'Overseas realised P&L',
      description:
        'Realised profit and loss on closed overseas positions over a date range, defaulting to this year so far: per disposal (sold quantity, average cost, proceeds, costs, FX rate) plus totals. This is the trade-level record that a capital gains filing is built from, not a tax calculation — KIS exposes no tax API, and the filing figures come from its own year-end statement.',
      inputSchema: z.object({
        startDate: yyyymmdd.optional().describe('First trade date, YYYYMMDD. Defaults to 1 January this year.'),
        endDate: yyyymmdd.optional().describe('Last trade date, YYYYMMDD. Defaults to today.'),
        exchange: accountExchange.optional().describe('One exchange. Every exchange when omitted.'),
        symbol: z.string().optional().describe('One ticker. Every holding when omitted.'),
        report: z
          .enum(['krw', 'foreign'])
          .default('krw')
          .describe('Report amounts converted to won, or in the traded currency'),
      }),
      annotations: READ_ONLY,
    },
    async ({ startDate, endDate, exchange, symbol: symb, report }) => {
      const from = startDate ?? startOfYear();
      const to = endDate ?? today();
      const data = await realized(client, account, from, to, report, exchange, symb);
      return result(
        `${data.disposals.length} disposals between ${from} and ${to}, realised ${String(data.totals['realizedPnl'] ?? '?')}`,
        data,
      );
    },
  );
}
