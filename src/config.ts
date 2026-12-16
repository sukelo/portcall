import { execFileSync } from 'node:child_process';
import { log } from './log.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { TelegramConfig } from './telegram/bot.js';

/** Environment-derived settings. Nothing host-specific is baked into the source. */

export function optional(name: string): string | undefined {
  const value = process.env[name];
  return value !== undefined && value.trim() !== '' ? value.trim() : undefined;
}

export function required(name: string): string {
  const value = optional(name);
  if (value === undefined) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function integer(name: string, fallback: number): number {
  const raw = optional(name);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer, got: ${raw}`);
  }
  return parsed;
}

export function boolean(name: string, fallback: boolean): boolean {
  const raw = optional(name)?.toLowerCase();
  if (raw === undefined) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  throw new Error(`${name} must be a boolean, got: ${raw}`);
}

function telegram(): TelegramConfig | undefined {
  let token = optional('PORTCALL_TELEGRAM_TOKEN');
  let userId = optional('PORTCALL_TELEGRAM_USER_ID');
  let chatId = optional('PORTCALL_TELEGRAM_CHAT_ID');
  if (!token && !userId && !chatId) {
    // Only the launchd service may consume the personal bot's updates.
    if (process.platform !== 'darwin' || process.ppid !== 1 ||
        process.env['XPC_SERVICE_NAME'] !== 'com.portcall.gateway') return undefined;
    try {
      const secret = execFileSync('/usr/bin/security', [
        'find-generic-password', '-a', 'approval', '-s', 'com.portcall.gateway.telegram', '-w',
      ], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      [token, userId, chatId] = secret.trim().split('|');
    } catch {
      log.warn('Telegram keychain item unavailable. Approval requests disabled.');
      return undefined;
    }
  }
  const user = Number(userId);
  const chat = Number(chatId);
  if (
    !token ||
    !/^\d+:[\w-]+$/.test(token) ||
    !Number.isSafeInteger(user) ||
    user <= 0 ||
    !Number.isSafeInteger(chat) ||
    chat <= 0
  )
    throw new Error('Invalid Telegram configuration');
  return { token, user, chat };
}

export const config = {
  dbPath: optional('PORTCALL_DB_PATH') ?? join(homedir(), '.local', 'share', 'portcall', 'portcall.db'),
  telegram: telegram(),
  approvalMs: integer('PORTCALL_APPROVAL_MS', 60_000),
  /** TCP port to listen on. */
  port: integer('PORTCALL_PORT', 7100),
  /** Interface to bind. Defaults to loopback — put a tunnel or proxy in front to expose it. */
  host: optional('PORTCALL_HOST') ?? '127.0.0.1',

  /**
   * Static bearer token. When set, every MCP request must carry
   * `Authorization: Bearer <token>`. Unset means no authentication — only safe
   * when something in front of Portcall is doing the gating.
   */
  token: optional('PORTCALL_TOKEN'),

  /**
   * Mount the plugin with this `path` at `/mcp` as well as `/<path>/mcp`.
   * Useful when migrating clients that are already pointed at `/mcp`.
   *
   * `*` serves every plugin at `/mcp` instead, so one connector reaches all.
   */
  aliasRootMcp: optional('PORTCALL_ALIAS_ROOT_MCP'),

  /**
   * Secret path segment to serve every mount under, turning `/vault/mcp` into
   * `/<prefix>/vault/mcp`. Unset serves the mounts at their bare paths.
   *
   * For clients that cannot send an `Authorization` header, the URL is the only
   * channel left that can carry a secret. Treat it as one: it reaches proxy
   * logs, so it raises the bar rather than replacing authentication.
   */
  pathPrefix: optional('PORTCALL_PATH_PREFIX'),

  /**
   * SSE comment-frame keepalive interval, in milliseconds. `0` disables it.
   * Some reverse proxies withhold response headers until the first body byte
   * arrives; a shorter interval makes streams surface faster behind those.
   */
  keepAliveMs: integer('PORTCALL_KEEPALIVE_MS', 15_000),

  /** Reject 2025-era (pre-`2026-07-28`) requests instead of serving them statelessly. */
  modernOnly: boolean('PORTCALL_MODERN_ONLY', false),

  /**
   * Failed authentications from one client within `guardWindowMs` before it is
   * blocked. `0` disables the lockout.
   *
   * Cloudflare can cap request volume, but only this process knows whether a
   * token was right, so credential guessing is caught here rather than at the
   * edge.
   */
  guardFailureLimit: integer('PORTCALL_GUARD_FAILURES', 5),
  /** How far back failures are counted. */
  guardWindowMs: integer('PORTCALL_GUARD_WINDOW_MS', 5 * 60_000),
  /** How long a blocked client stays blocked. */
  guardBlockMs: integer('PORTCALL_GUARD_BLOCK_MS', 15 * 60_000),
  /** Requests per client per `guardRateWindowMs`. `0` disables the cap. */
  guardRateLimit: integer('PORTCALL_GUARD_RATE', 600),
  guardRateWindowMs: integer('PORTCALL_GUARD_RATE_WINDOW_MS', 60_000),

  /**
   * Log every request header, with sensitive values reduced to a digest.
   *
   * Off by default: it is a diagnostic for bringing up a new client, not
   * something to leave running against a log file that grows unattended.
   */
  logHeaders: boolean('PORTCALL_LOG_HEADERS', false),
};

export type Config = typeof config;
