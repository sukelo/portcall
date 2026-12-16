import type { McpServer } from '@modelcontextprotocol/server';
import type { KisClient } from './client.js';
import type { HistoryStore } from './history.js';
import { registerAccountTools, type KisAccount } from './account.js';
import { registerQuotationTools } from './quotation.js';
import { registerOrderBookTools } from './orderbook.js';
import { registerMarketTools } from './market.js';
import { registerDividendTools } from './dividends.js';
import { registerHistoryTool } from './history-tool.js';

/**
 * Read-only tools over KIS.
 *
 * Quotation tools need no account. The account tools are registered only when
 * an account number is configured, so a credentials-only host exposes prices
 * and nothing about a portfolio.
 *
 * None of them place, amend or cancel an order, and the client they call
 * rejects both non-allowlisted paths and non-inquiry tr_ids.
 */
export function registerTools(
  server: McpServer,
  client: KisClient,
  account?: KisAccount,
  history?: HistoryStore,
): void {
  registerQuotationTools(server, client);
  registerOrderBookTools(server, client);
  registerMarketTools(server, client);
  registerDividendTools(server, client);
  if (history !== undefined) registerHistoryTool(server, history);
  if (account !== undefined) registerAccountTools(server, client, account);
}
