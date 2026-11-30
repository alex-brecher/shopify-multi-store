import { aesGcmOpen, aesGcmSeal, base64UrlToBytes, bytesToBase64Url, constantTimeEqual, randomToken } from "../platform/crypto.js";
import { shopifyHmacMessage, verifyShopifyHmacAsync } from "../shopify-hmac.js";
import type { StoreConfig } from "../config.js";
import type { ShopifyUserConnection, UserShopifyAccess } from "../runtime.js";
import { auditError } from "./audit.js";
import { isReadOnly } from "../read-only.js";
import { THEME_COOKIE, cookie, escapeHtml, htmlPage, readCookie, sameOrigin, themeFrom, themeSwitch, type Theme } from "./html.js";
import { PAGE_SIGN_IN_CLIENT, appendSetCookie, sha256, type AuthorizationServer, type PageSignInPurpose } from "./oauth.js";
import type { OAuthStore } from "./store.js";
import { OfflineTokenError, OfflineTokens, type OfflineTokenRecord } from "./offline-tokens.js";
import { asciiLower } from "./config.js";

/**
 * Shopify sign-in and per-user Shopify access for the hosted connector.
 *
 * People sign in with Shopify: they pick a configured store and log in to its admin, and the
 * server receives an online (per-user) access token through Shopify's authorization-code flow.
 * The token's associated_user is the verified Shopify staff identity, and the token itself is
 * kept as that person's connection to the store. Each further store is connected the same way
 * (one click reconnects every store). An online token carries only that person's Shopify
 * permissions, so Shopify decides what every tool call may do. Tokens are encrypted at rest
 * with AES-256-GCM (Web Crypto, the same on Node and Workers) and never leave the server. Shopify ends online tokens after 24 hours, or
 * when the person logs out of the Shopify admin.
 *
 * People on OFFLINE_TOKEN_USERS (by verified Shopify staff email) instead get Shopify's expiring
 * offline token on each store they connect, which the server renews itself (see
 * offline-tokens.ts). They still confirm who they are on every store with a per-user token
 * first, and may use a store only after they approved offline access on it themselves.
 * Everyone else keeps the per-user tokens described above, unchanged.
 */

const SESSION_COOKIE = "__Host-sms_stores";
const SESSION_TTL_MS = 30 * 60_000;
const STATE_TTL_MS = 10 * 60_000;
/** Keep an expired token record this long so /stores can say "Expired" rather than "Not connected". */
const EXPIRED_RECORD_GRACE_MS = 30 * 24 * 3600_000;
const TOKEN_FORMAT = "v2";
const SHOP_HOST = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
/** Connect forms post to this server, which redirects to the store's Shopify admin. */
// Shopify's authorize URL redirects through admin.shopify.com (logged in) or accounts.shopify.com (login), and
// CSP form-action applies to every hop of a form post's redirect chain.
const CONNECT_FORM_ACTION = "'self' https://*.myshopify.com https://admin.shopify.com https://accounts.shopify.com";
/** Shopify callbacks older than this (or this far in the future) are refused. */
export const CALLBACK_MAX_AGE_SECONDS = 300;

export interface ShopifyAssociatedUser {
  id: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  accountOwner?: boolean;
  collaborator?: boolean;
  emailVerified?: boolean;
}

/** Stored per (signed-in email, store alias). The token is stored only encrypted. */
export interface ShopifyTokenRecord {
  email: string;
  alias: string;
  shop: string;
  encryptedToken: string;
  scope: string;
  associatedUserScope: string;
  associatedUser: ShopifyAssociatedUser;
  connectedAt: number;
  expiresAt: number;
}

interface StateRecord {
  email: string;
  alias: string;
  shop: string;
  /** Hash of the /stores session cookie that started the connection. */
  sessionSha256: string;
  chain: boolean;
  /** Reconnect all: stores that failed earlier in this run and are skipped, so the run goes on. */
  skip?: string[];
  /** This leg asks Shopify for an expiring offline token (allowlisted people only). */
  offline?: true;
}

interface SessionRecord {
  email: string;
  purpose: "stores";
}

/** A Shopify online token response, checked. */
interface OnlineToken {
  accessToken: string;
  scope: string;
  associatedUserScope: string;
  associatedUser: ShopifyAssociatedUser;
  expiresIn: number;
}

interface Session {
  key: string;
  email: string;
  csrf: string;
  theme?: Theme;
}

/**
 * Reconnect all also renews connections with less than this left, so a daily or twice-daily
 * Reconnect all (by hand or a scheduled job) keeps every store connected without a gap.
 */
export const RENEW_WITHIN_MS = 12 * 60 * 60 * 1000;

/**
 * How long a per-user connection counts as a fresh check of who someone is on a store, so the
 * offline approval that follows it may be kept. Same as the connection state's lifetime.
 */
const VERIFIED_WITHIN_MS = 10 * 60_000;

/** The Shopify account an offline token acts as, for audit lines: the app, not a staff member. */
export const OFFLINE_ACCOUNT = "app:offline-token";

/**
 * due: Reconnect all should (re)connect it now: not connected, expired, missing access, or expiring within RENEW_WITHIN_MS.
 * offline: an allowlisted person's offline connection to this store (live or stopped); auto: it is live and renews itself.
 */
type StoreStatus = { store: StoreConfig; record?: ShopifyTokenRecord; live: boolean; outdated: boolean; due: boolean; offline?: OfflineTokenRecord; auto?: boolean };

export interface ShopifyConnectOptions {
  auth: AuthorizationServer;
  store: OAuthStore;
  /** AES-256-GCM keys, newest first. The first encrypts; all decrypt. */
  encryptionKeys: EncryptionKey[];
  /** Every configured store (unfiltered). */
  loadStores: () => Promise<StoreConfig[]>;
  /** The Shopify app client id for a store: its auth.clientId, else SHOPIFY_APP_CLIENT_ID. */
  clientId: (store: StoreConfig) => string | undefined;
  /** The Shopify app client secret for a store. */
  clientSecret: (store: StoreConfig) => string | undefined;
  /** Scopes to request, comma-separated handles. */
  scopes: string[];
  /** Alias of the store listed first (preselected) on the sign-in chooser. Defaults to the first configured store. */
  identityStore?: string;
  /**
   * Verified Shopify staff emails (lower case) that get expiring offline tokens renewed by the
   * server instead of 24-hour per-user tokens. Empty or unset: nobody, and nothing changes.
   */
  offlineTokenUsers?: string[];
  fetch?: typeof fetch;
  now?: () => number;
  /** Wait between checks while another request renews a store's offline token. Tests shorten it. */
  sleep?: (ms: number) => Promise<void>;
}

// ---------- Encryption ----------

/** One AES-256-GCM key with the id stored next to each ciphertext it produced. */
export interface EncryptionKey {
  id: string;
  /** 32 raw key bytes. */
  key: Uint8Array;
}

const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;

/** Parse one 32-byte key, base64 or base64url. */
export function parseEncryptionKey(value: string | undefined, name = "SHOPIFY_TOKEN_ENCRYPTION_KEY"): Buffer {
  const text = value?.trim() ?? "";
  const key = Buffer.from(text, text.includes("-") || text.includes("_") ? "base64url" : "base64");
  if (!text || key.length !== 32) {
    throw new Error(`${name} must be 32 random bytes, base64 encoded (for example: openssl rand -base64 32).`);
  }
  return key;
}

/**
 * The token encryption keys, newest first. SHOPIFY_TOKEN_ENCRYPTION_KEYS is a comma list of
 * id:base64key; the first key encrypts and every key decrypts, so a key can be rotated by
 * prepending a new one and dropping the old one once every token has been re-encrypted (tokens
 * are re-encrypted with the first key on use, and online tokens live about a day).
 * SHOPIFY_TOKEN_ENCRYPTION_KEY is the single-key form, with id "default".
 */
export function parseEncryptionKeys(env: { SHOPIFY_TOKEN_ENCRYPTION_KEYS?: string | undefined; SHOPIFY_TOKEN_ENCRYPTION_KEY?: string | undefined }): EncryptionKey[] {
  const list = env.SHOPIFY_TOKEN_ENCRYPTION_KEYS?.trim();
  if (!list) {
    if (!env.SHOPIFY_TOKEN_ENCRYPTION_KEY?.trim()) {
      throw new Error("SHOPIFY_TOKEN_ENCRYPTION_KEY (or SHOPIFY_TOKEN_ENCRYPTION_KEYS) is required in per-user mode: 32 random bytes, base64 encoded (for example: openssl rand -base64 32).");
    }
    return [{ id: "default", key: parseEncryptionKey(env.SHOPIFY_TOKEN_ENCRYPTION_KEY) }];
  }
  const keys: EncryptionKey[] = [];
  for (const entry of list.split(",").map((item) => item.trim()).filter(Boolean)) {
    const colon = entry.indexOf(":");
    const id = colon > 0 ? entry.slice(0, colon) : "";
    if (!KEY_ID.test(id)) throw new Error("SHOPIFY_TOKEN_ENCRYPTION_KEYS entries must be id:base64key, with ids of 1 to 32 letters, digits, - or _.");
    if (keys.some((key) => key.id === id)) throw new Error(`SHOPIFY_TOKEN_ENCRYPTION_KEYS repeats key id ${id}.`);
    keys.push({ id, key: parseEncryptionKey(entry.slice(colon + 1), `SHOPIFY_TOKEN_ENCRYPTION_KEYS key ${id}`) });
  }
  if (!keys.length) throw new Error("SHOPIFY_TOKEN_ENCRYPTION_KEYS is empty.");
  return keys;
}

type Binding = { email: string; alias: string; shop: string };

function tokenAad(format: string, keyId: string, { email, alias, shop }: Binding): Uint8Array {
  // Binds the ciphertext to its record and key id, so a token cannot be moved to another user or store.
  return new TextEncoder().encode(format === "v1" ? `v1\0${email}\0${alias.toLowerCase()}\0${shop}` : `${format}\0${keyId}\0${email}\0${alias.toLowerCase()}\0${shop}`);
}

/**
 * Encrypt with the given key: v2.<keyId>.<iv>.<tag>.<ciphertext>, each part base64url. AES-256-GCM
 * through Web Crypto. The format is the one written by earlier versions (Node's cipher API), so
 * existing records stay readable and no migration is needed.
 */
export async function encryptToken(key: EncryptionKey, token: string, binding: Binding): Promise<string> {
  const { iv, tag, ciphertext } = await aesGcmSeal(key.key, token, tokenAad(TOKEN_FORMAT, key.id, binding));
  return [TOKEN_FORMAT, key.id, bytesToBase64Url(iv), bytesToBase64Url(tag), bytesToBase64Url(ciphertext)].join(".");
}

function open(key: Uint8Array, aad: Uint8Array, iv: string, tag: string, ciphertext: string): Promise<string> {
  return aesGcmOpen(key, aad, base64UrlToBytes(iv), base64UrlToBytes(tag), base64UrlToBytes(ciphertext));
}

/** Decrypt with whichever configured key produced the value. keyId says which one. */
export async function decryptToken(keys: EncryptionKey[], value: string, binding: Binding): Promise<{ token: string; keyId: string }> {
  const parts = value.split(".");
  if (parts[0] === TOKEN_FORMAT && parts.length === 5) {
    const [, keyId, iv, tag, ciphertext] = parts as [string, string, string, string, string];
    const key = keys.find((candidate) => candidate.id === keyId);
    if (!key) throw new Error(`Encryption key ${keyId} is not configured.`);
    return { token: await open(key.key, tokenAad(TOKEN_FORMAT, keyId, binding), iv, tag, ciphertext), keyId };
  }
  if (parts[0] === "v1" && parts.length === 4) {
    // Written before key ids existed: try each key.
    const [, iv, tag, ciphertext] = parts as [string, string, string, string];
    for (const key of keys) {
      try {
        return { token: await open(key.key, tokenAad("v1", "", binding), iv, tag, ciphertext), keyId: `v1:${key.id}` };
      } catch {
        // Try the next key.
      }
    }
    throw new Error("No configured key decrypts this token.");
  }
  throw new Error("Unknown encrypted token format.");
}

/**
 * Last resort after decryptToken failed: try every configured key, whatever key id the value
 * names. Undefined when none of them can read it (the key was removed, or the value is damaged).
 */
export async function decryptWithAnyKey(keys: EncryptionKey[], value: string, binding: Binding): Promise<string | undefined> {
  const parts = value.split(".");
  const v2 = parts[0] === TOKEN_FORMAT && parts.length === 5;
  const v1 = parts[0] === "v1" && parts.length === 4;
  if (!v2 && !v1) return undefined;
  const [iv, tag, ciphertext] = (v2 ? parts.slice(2) : parts.slice(1)) as [string, string, string];
  const aad = v2 ? tokenAad(TOKEN_FORMAT, parts[1]!, binding) : tokenAad("v1", "", binding);
  for (const key of keys) {
    try {
      return await open(key.key, aad, iv, tag, ciphertext);
    } catch {
      // Not this key.
    }
  }
  return undefined;
}

// ---------- Shopify request signatures ----------

// One implementation for the connect script and the hosted connector: src/shopify-hmac.ts.
export { shopifyHmacMessage };

/**
 * Verify the hmac Shopify adds to OAuth redirects. With nowMs, also require a timestamp within
 * CALLBACK_MAX_AGE_SECONDS of it.
 */
export function verifyShopifyHmac(params: URLSearchParams, secret: string, nowMs?: number): Promise<boolean> {
  return verifyShopifyHmacAsync(params, secret, nowMs === undefined ? {} : { nowMs, maxAgeSeconds: CALLBACK_MAX_AGE_SECONDS });
}

function tokenKey(email: string, alias: string): string {
  return sha256(`shopify\0${email}\0${alias.toLowerCase()}`);
}

const safeEqual = constantTimeEqual;

/** "in 23 h 5 min" or "2 h ago": no time zone to get wrong. */
function relativeTime(ms: number, now: number): string {
  const minutes = Math.round(Math.abs(ms - now) / 60_000);
  const span = minutes < 1 ? "under a minute" : minutes < 60 ? `${minutes} min` : minutes < 48 * 60 ? `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}` : `${Math.round(minutes / 1440)} days`;
  return ms >= now ? `in ${span}` : `${span} ago`;
}

/** Validate a token response: only an online token with a verified staff email is accepted. */
function onlineToken(payload: Record<string, unknown>): OnlineToken | { error: string; offline?: boolean } {
  // Only an online token carries the person's own permissions. An offline token would act as the app.
  const rawUser = payload.associated_user as Record<string, unknown> | undefined;
  if (typeof payload.access_token !== "string" || !rawUser || (typeof rawUser.id !== "number" && typeof rawUser.id !== "string") || typeof payload.expires_in !== "number") {
    return { error: "Shopify returned an app-level token instead of a per-user token. It was discarded.", offline: true };
  }
  if (typeof rawUser.email !== "string" || !rawUser.email.includes("@") || rawUser.email_verified !== true) {
    return { error: "Shopify did not report a verified email address for your staff account. Verify your email in Shopify, then try again." };
  }
  const associatedUser: ShopifyAssociatedUser = {
    id: String(rawUser.id),
    // ASCII-only lower case: Unicode folding could turn a look-alike address (a Kelvin sign
    // "\u212A" folds to "k") into someone else's. Identical for ASCII addresses.
    email: asciiLower(rawUser.email.trim()),
    emailVerified: true,
    ...(typeof rawUser.first_name === "string" ? { firstName: rawUser.first_name } : {}),
    ...(typeof rawUser.last_name === "string" ? { lastName: rawUser.last_name } : {}),
    ...(typeof rawUser.account_owner === "boolean" ? { accountOwner: rawUser.account_owner } : {}),
    ...(typeof rawUser.collaborator === "boolean" ? { collaborator: rawUser.collaborator } : {})
  };
  return {
    accessToken: payload.access_token,
    scope: typeof payload.scope === "string" ? payload.scope : "",
    associatedUserScope: typeof payload.associated_user_scope === "string" ? payload.associated_user_scope : "",
    associatedUser,
    expiresIn: payload.expires_in
  };
}

function page(status: number, title: string, message: string): Response {
  return htmlPage({ status, title, body: `<div class="card"><h1>${escapeHtml(title)}</h1><p>${message}</p><p><a href="/stores">Back to your stores</a></p></div>` });
}

function redirect(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, { status: 303, headers: { location, "cache-control": "no-store", ...headers } });
}

/** Aliases in a ?skipped= list, kept only when they are configured stores. */
function skippedFrom(url: URL, stores: StoreConfig[]): string[] {
  const wanted = (url.searchParams.get("skipped") ?? "").slice(0, 2000).split(",").map((alias) => alias.trim().toLowerCase()).filter(Boolean);
  return stores.filter((store) => wanted.includes(store.alias.toLowerCase())).map((store) => store.alias);
}

/** Where a finished Reconnect all lands: the stores page, naming any store it had to skip. */
function storesLocation(skip: string[] = []): string {
  return skip.length ? `/stores?skipped=${encodeURIComponent(skip.join(","))}` : "/stores";
}

export class ShopifyConnections {
  private readonly now: () => number;
  private readonly fetcher: typeof fetch;
  private readonly offlineUsers: ReadonlySet<string>;
  private readonly offline: OfflineTokens;

  constructor(private readonly options: ShopifyConnectOptions) {
    this.now = options.now ?? Date.now;
    this.fetcher = options.fetch ?? ((input, init) => fetch(input, init));
    this.offlineUsers = new Set((options.offlineTokenUsers ?? []).map((email) => asciiLower(email.trim())).filter(Boolean));
    this.offline = new OfflineTokens({
      store: options.store,
      encryptionKeys: options.encryptionKeys,
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      audit: (entry) => options.auth.auditAuth(entry),
      fetch: this.fetcher,
      now: this.now,
      ...(options.sleep ? { sleep: options.sleep } : {})
    });
    options.auth.startLogin = (loginState) => this.startLogin(loginState);
  }

  /** True when OFFLINE_TOKEN_USERS names anyone. */
  get offlineEnabled(): boolean {
    return this.offlineUsers.size > 0;
  }

  /** This person gets self-renewing offline tokens. */
  private offlineFor(email: string): boolean {
    return this.offlineUsers.has(asciiLower(email));
  }

  /**
   * The scheduled job (Worker cron, or a timer in `serve`): renew every offline token approved
   * by someone still on the allowlist that is a day old, so unused stores stay connected.
   * Does nothing, and reads nothing, when the allowlist is empty.
   */
  async refreshOfflineTokens(): Promise<{ refreshed: string[]; failed: string[]; skipped: string[] }> {
    if (!this.offlineEnabled) return { refreshed: [], failed: [], skipped: [] };
    return this.offline.refreshAll(await this.options.loadStores(), (email) => this.offlineUsers.has(email));
  }

  get storesUrl(): string {
    return `${this.options.auth.issuer}/stores`;
  }

  /** One link that signs in if needed and reconnects every expired or unconnected store. */
  get reconnectUrl(): string {
    return `${this.options.auth.issuer}/stores/reconnect`;
  }

  // ---------- Per-request access ----------

  /**
   * The caller's Shopify access for one MCP request. Nothing is read until a tool call needs it
   * (load()), and a store's token is decrypted only when a call uses that store (token()), so
   * initialize and tools/list neither read nor decrypt, and a call to one store decrypts one.
   */
  accessFor(email: string): UserShopifyAccess {
    const tokens = new Map<string, ShopifyUserConnection>();
    const records = new Map<string, { store: StoreConfig; record: ShopifyTokenRecord }>();
    /** Allowlisted callers: stores they use through the store's offline token. */
    const offlineStores = new Map<string, StoreConfig>();
    const decrypted = new Map<string, Promise<string | undefined>>();
    const allowlisted = this.offlineFor(email);
    let loading: Promise<void> | undefined;
    const load = (): Promise<void> => {
      loading ??= (async () => {
        const stores = await this.options.loadStores();
        const found = await Promise.all(stores.map(async (store) => ({
          store,
          record: await this.options.store.get<ShopifyTokenRecord>("shopify_token", tokenKey(email, store.alias)),
          // Only a store this person approved offline access on themselves; never another person's approval.
          ...(allowlisted ? { offline: await this.offline.authorizedFor(email, store) } : {})
        })));
        for (const { store, record, offline } of found) {
          if (offline) {
            const alias = store.alias.toLowerCase();
            // A stopped offline connection reads as not connected (no fallback); an ended one as expired.
            if (offline.failure) continue;
            offlineStores.set(alias, store);
            tokens.set(alias, { expiresAt: offline.refreshExpiresAt, shopifyEmail: OFFLINE_ACCOUNT });
            continue;
          }
          if (!record || record.shop !== store.shop) continue;
          const alias = store.alias.toLowerCase();
          records.set(alias, { store, record });
          tokens.set(alias, { expiresAt: record.expiresAt, ...(record.associatedUser.email ? { shopifyEmail: record.associatedUser.email } : {}) });
        }
      })();
      // A failed read is retried by the next caller rather than cached.
      loading.catch(() => { loading = undefined; });
      return loading;
    };
    const token = async (alias: string): Promise<string | undefined> => {
      await load();
      const key = alias.toLowerCase();
      let pending = decrypted.get(key);
      if (!pending) {
        const offlineStore = offlineStores.get(key);
        pending = offlineStore
          ? this.offline.accessToken(offlineStore).catch((error: unknown) => {
            // Refused, unreadable or gone: not connected. Anything else (busy, a passing Shopify or
            // store failure) is reported as is and retried by the next call.
            if (error instanceof OfflineTokenError && (error.kind === "refused" || error.kind === "unreadable" || error.kind === "missing")) return undefined;
            throw error instanceof OfflineTokenError ? new Error(error.message) : error;
          })
          : this.decryptStored(email, records.get(key));
        decrypted.set(key, pending);
        // A passing failure is retried by the next call rather than cached.
        pending.catch(() => decrypted.delete(key));
      }
      const value = await pending;
      // A rotated-away key or a tampered record reads as "not connected" from here on.
      if (value === undefined) tokens.delete(key);
      return value;
    };
    // Every "not connected" or "expired" tool error carries the one reconnect link.
    return { tokens, load, token, storesUrl: this.storesUrl, connectUrl: () => this.reconnectUrl, now: this.now };
  }

  /** Decrypt one stored token, re-encrypting it under the newest key after a rotation. */
  private async decryptStored(email: string, entry: { store: StoreConfig; record: ShopifyTokenRecord } | undefined): Promise<string | undefined> {
    if (!entry) return undefined;
    const { store, record } = entry;
    try {
      const binding = { email, alias: store.alias, shop: store.shop };
      const { token, keyId } = await decryptToken(this.options.encryptionKeys, record.encryptedToken, binding);
      const primary = this.options.encryptionKeys[0]!;
      if (keyId !== primary.id) {
        // Rotation: re-encrypt with the newest key so the old key can be retired.
        await this.options.store.put<ShopifyTokenRecord>("shopify_token", tokenKey(email, store.alias), { ...record, encryptedToken: await encryptToken(primary, token, binding) }, record.expiresAt + EXPIRED_RECORD_GRACE_MS);
      }
      return token;
    } catch {
      console.error(`Stored Shopify token for ${store.alias} could not be decrypted; the user must reconnect.`);
      return undefined;
    }
  }

  // ---------- Sign-in with Shopify ----------

  /** Stores a person can sign in through: *.myshopify.com, with app credentials on this server. */
  private async loginStores(): Promise<StoreConfig[]> {
    const stores = (await this.options.loadStores()).filter((store) => SHOP_HOST.test(store.shop) && this.options.clientId(store) && this.options.clientSecret(store));
    const preferred = this.options.identityStore?.toLowerCase();
    const index = preferred ? stores.findIndex((store) => store.alias.toLowerCase() === preferred) : -1;
    if (index > 0) stores.unshift(...stores.splice(index, 1));
    return stores;
  }

  /**
   * The login step of a sign-in: with one store, straight to its Shopify admin; with several, one
   * "Sign in with Shopify" button for the identity store (or the first store) and a field to name
   * another store. Store names are never listed on this public page.
   */
  private async startLogin(loginState: string): Promise<Response> {
    const stores = await this.loginStores();
    if (!stores.length) return page(503, "Sign-in unavailable", "No store on this server can be used to sign in. Ask the operator to configure the Shopify app credentials.");
    if (stores.length === 1) return this.redirectLogin(loginState, stores[0]!);
    const displayName = escapeHtml(this.options.auth.displayName);
    const state = escapeHtml(loginState);
    const body = `<div class="card">
<h1>Sign in to ${displayName}</h1>
<p>Sign in with your Shopify staff login. This only confirms who you are; every store you connect stays available to your AI app.</p>
<form method="post" action="/login/shopify"><input type="hidden" name="state" value="${state}"><input type="hidden" name="store" value="${escapeHtml(stores[0]!.alias)}"><div class="actions"><button class="primary" type="submit">Sign in with Shopify</button></div></form>
<h2>No login on our main store?</h2>
<form method="post" action="/login/shopify"><input type="hidden" name="state" value="${state}"><label for="store">Your store's name or .myshopify.com address</label><input id="store" name="store" type="text" autocomplete="off" required maxlength="100"> <button type="submit">Continue</button></form>
<p class="muted">What you can do in each store is exactly what your Shopify staff permissions there allow.</p>
</div>`;
    return htmlPage({ title: `Sign in - ${this.options.auth.displayName}`, body, formAction: CONNECT_FORM_ACTION });
  }

  /** POST /login/shopify: the store picked on the chooser. The browser must hold the sign-in's binding cookie. */
  async chooseLogin(request: Request): Promise<Response> {
    if (request.method.toUpperCase() !== "POST") return new Response(JSON.stringify({ error: "method_not_allowed" }), { status: 405, headers: { "content-type": "application/json" } });
    if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) {
      return htmlPage({ status: 400, title: "Bad request", body: `<div class="card"><p>Unsupported form submission.</p></div>` });
    }
    if (!sameOrigin(request, this.options.auth.issuer)) {
      return htmlPage({ status: 403, title: "Forbidden", body: `<div class="card"><p>This form was submitted from another site.</p></div>` });
    }
    const form = new URLSearchParams(await request.text());
    const loginState = form.get("state") ?? "";
    const peeked = await this.options.auth.peekLogin(request, loginState);
    if ("response" in peeked) return peeked.response;
    const typed = (form.get("store") ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    const handle = typed.endsWith(".myshopify.com") ? typed.slice(0, -".myshopify.com".length) : typed;
    const store = (await this.loginStores()).find((candidate) => candidate.alias.toLowerCase() === handle || candidate.shop.toLowerCase() === `${handle}.myshopify.com`);
    if (!store) return page(400, "Sign-in problem", "We couldn't find that store. Check the name, or use Sign in with Shopify.");
    return this.redirectLogin(loginState, store);
  }

  private async redirectLogin(loginState: string, store: StoreConfig): Promise<Response> {
    await this.options.auth.setLoginStore(loginState, store.alias);
    return new Response(null, { status: 302, headers: { location: this.authorizeUrl(store, loginState), "cache-control": "no-store" } });
  }

  /** Shopify's authorize URL: per-user by default; offline (no grant_options) for an allowlisted person's offline leg. */
  private authorizeUrl(store: StoreConfig, state: string, offline = false): string {
    const target = new URL(`https://${store.shop}/admin/oauth/authorize`);
    target.searchParams.set("client_id", this.options.clientId(store)!);
    target.searchParams.set("scope", this.options.scopes.join(","));
    target.searchParams.set("redirect_uri", `${this.options.auth.issuer}/shopify/callback`);
    target.searchParams.set("state", state);
    if (!offline) target.searchParams.append("grant_options[]", "per-user");
    return target.toString();
  }

  // ---------- /stores session ----------

  /** A page sign-in finished: open a /stores session, then show the page or reconnect every store. */
  async signedIn(email: string, purpose: PageSignInPurpose = "stores"): Promise<Response> {
    const value = randomToken(32);
    const key = sha256(value);
    await this.options.store.put<SessionRecord>("session", key, { email, purpose: "stores" }, this.now() + SESSION_TTL_MS);
    await this.options.auth.auditAuth({ event: "sign_in", user: email, clientId: PAGE_SIGN_IN_CLIENT, reason: purpose === "reconnect" ? "reconnect all stores" : "stores page" });
    const setCookie = { "set-cookie": cookie(SESSION_COOKIE, value, SESSION_TTL_MS / 1000) };
    if (purpose === "reconnect") {
      const next = await this.nextUnconnected(email);
      if (next) {
        const response = await this.startConnection({ key, email }, next, true);
        return appendSetCookie(response, setCookie["set-cookie"]);
      }
    }
    return redirect("/stores", setCookie);
  }

  private async session(request: Request): Promise<Session | undefined> {
    const value = readCookie(request, SESSION_COOKIE);
    if (!value || value.length > 100) return undefined;
    const key = sha256(value);
    const record = await this.options.store.get<SessionRecord>("session", key);
    if (!record || record.purpose !== "stores") return undefined;
    return { key, email: record.email, csrf: sha256(`csrf:${value}`), theme: themeFrom(request) };
  }

  /** Every configured store. Whether the person may use one is up to Shopify. */
  private visibleStores(): Promise<StoreConfig[]> {
    return this.options.loadStores();
  }

  private async record(email: string, store: StoreConfig): Promise<ShopifyTokenRecord | undefined> {
    const record = await this.options.store.get<ShopifyTokenRecord>("shopify_token", tokenKey(email, store.alias));
    return record && record.shop === store.shop ? record : undefined;
  }

  /**
   * Scopes the server now requests that this connection was not granted (a write_ scope covers
   * its read_ scope). Non-empty after the requested scopes grow, so Reconnect all picks the store
   * up and Shopify asks the person to approve the new access.
   */
  private missingScopes(record: { scope: string; connectedAt: number }): string[] {
    // A connection made in the last 10 minutes already went through Shopify's approval with the
    // current scopes; if Shopify still left one out, asking again would loop Reconnect all.
    if (record.connectedAt > this.now() - 10 * 60 * 1000) return [];
    const granted = new Set(record.scope.split(",").map((scope) => scope.trim()).filter(Boolean));
    return this.options.scopes.filter((scope) => !granted.has(scope) && !(scope.startsWith("read_") && granted.has(`write_${scope.slice(5)}`)));
  }

  /** The next store that is not connected, whose connection expired, or that lacks newly requested access. */
  private async nextUnconnected(email: string, skip: string[] = [], rows?: StoreStatus[]): Promise<StoreConfig | undefined> {
    const skipped = new Set(skip.map((alias) => alias.toLowerCase()));
    return (rows ?? await this.statuses(email)).find((row) => this.connectable(row.store) && !skipped.has(row.store.alias.toLowerCase()) && row.due)?.store;
  }

  private connectable(store: StoreConfig): boolean {
    return SHOP_HOST.test(store.shop) && Boolean(this.options.clientId(store)) && Boolean(this.options.clientSecret(store));
  }

  // ---------- /stores ----------

  async handleStoresPage(request: Request): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method === "GET") {
      const session = await this.session(request);
      if (!session) return this.options.auth.startPageSignIn("stores");
      const url = new URL(request.url);
      const theme = url.searchParams.get("theme");
      if (theme === "system" || theme === "light" || theme === "dark") {
        return redirect("/stores", { "set-cookie": cookie(THEME_COOKIE, theme, theme === "system" ? 0 : 365 * 86_400) });
      }
      return this.render(session, undefined, 200, skippedFrom(url, await this.visibleStores()));
    }
    if (method === "POST") return this.action(request);
    return new Response(JSON.stringify({ error: "method_not_allowed" }), { status: 405, headers: { "content-type": "application/json" } });
  }

  /**
   * GET /stores/reconnect: the one link tool errors return. Signed out, it signs in with Shopify
   * and then reconnects every expired or unconnected store in a row. Signed in, it shows the
   * stores page, where one "Reconnect all" click does the same.
   */
  async handleReconnect(request: Request): Promise<Response> {
    if (request.method.toUpperCase() !== "GET") return new Response(JSON.stringify({ error: "method_not_allowed" }), { status: 405, headers: { "content-type": "application/json" } });
    const session = await this.session(request);
    if (!session) return this.options.auth.startPageSignIn("reconnect");
    return redirect("/stores");
  }

  /** Where each store stands for this person: connected, expired, never connected, or missing newly requested access. */
  private async statuses(email: string): Promise<StoreStatus[]> {
    const now = this.now();
    const stores = await this.visibleStores();
    const allowlisted = this.offlineFor(email);
    return Promise.all(stores.map(async (store) => {
      const record = await this.record(email, store);
      if (allowlisted) {
        const offline = await this.offline.authorizedFor(email, store);
        if (offline && !offline.failure && offline.refreshExpiresAt > now) {
          const outdated = this.missingScopes(offline).length > 0;
          return { store, ...(record ? { record } : {}), offline, auto: true, live: true, outdated, due: outdated };
        }
        // Not on offline access yet, stopped, or ended: Reconnect all moves the store to it.
        const live = !offline && Boolean(record && record.expiresAt > now);
        const outdated = Boolean(live && record && this.missingScopes(record).length);
        return { store, ...(record ? { record } : {}), ...(offline ? { offline } : {}), auto: false, live, outdated, due: true };
      }
      const live = Boolean(record && record.expiresAt > now);
      const outdated = Boolean(live && record && this.missingScopes(record).length);
      const due = !live || outdated || Boolean(record && record.expiresAt - now < RENEW_WITHIN_MS);
      return { store, ...(record ? { record } : {}), live, outdated, due };
    }));
  }

  private async render(session: Session, message?: string, status = 200, skipped: string[] = []): Promise<Response> {
    const displayName = this.options.auth.displayName;
    const csrfField = `<input type="hidden" name="csrf" value="${session.csrf}">`;
    const now = this.now();
    const rows = await this.statuses(session.email);
    const skippedSet = new Set(skipped.map((alias) => alias.toLowerCase()));
    // Counts cover only stores this server can connect, so they match what Reconnect all does.
    const usable = rows.filter((row) => this.connectable(row.store));
    const total = usable.length;
    const ready = usable.filter((row) => row.live && !row.outdated).length;
    const unconnected = usable.filter((row) => row.due).length;
    const failedNames: string[] = [];
    const items = rows.map(({ store, record, live, outdated, offline, auto }) => {
      const user = record?.associatedUser;
      const who = user ? `${escapeHtml(user.email ?? `Shopify user ${user.id}`)}${user.accountOwner ? " (store owner)" : ""}${user.collaborator ? " (collaborator)" : ""}` : "";
      const usableStore = this.connectable(store);
      const failed = usableStore && skippedSet.has(store.alias.toLowerCase()) && !(live && !outdated);
      if (failed) failedNames.push(escapeHtml(store.alias));
      const [pill, detail] = !usableStore
        ? [`<span class="pill off">Not set up</span>`, "This server has no Shopify app for this store."]
        : offline && !auto
        ? [`<span class="pill bad">Not connected</span>`, escapeHtml(offline.failure ? `Automatic renewal stopped: ${offline.failure.reason}` : `Automatic renewal ended ${relativeTime(offline.refreshExpiresAt, now)}. Reconnect the store.`)]
        : auto && outdated
        ? [`<span class="pill warn">Needs approval</span>`, "Connected, renews automatically. Reconnect to approve new access."]
        : auto
        ? [`<span class="pill ok">Connected</span>`, "Connected, renews automatically. Uses this server's Shopify app access, which you approved."]
        : failed
        ? [`<span class="pill bad">Could not connect</span>`, "Reconnect all skipped this store. Use Reconnect to see why."]
        : !record
          ? [`<span class="pill off">Not connected</span>`, ""]
          : live && outdated
            ? [`<span class="pill warn">Needs approval</span>`, `Connected as ${who}. Reconnect to approve new access.`]
            : live
              ? [`<span class="pill ok">Connected</span>`, `As ${who}. Expires ${relativeTime(record.expiresAt, now)}.${record.expiresAt - now < RENEW_WITHIN_MS ? " Reconnect all renews it now." : ""}`]
              : [`<span class="pill warn">Expired</span>`, `Was ${who}. Expired ${relativeTime(record.expiresAt, now)}.`];
      const connect = usableStore ? this.connectForm(session, store.alias, false, record || offline ? "Reconnect" : "Connect") : "";
      // Allowlisted: renew this store's offline token now (the post-deploy canary in the runbook).
      const renew = auto
        ? `<form class="inline" method="post" action="/stores">${csrfField}<input type="hidden" name="action" value="renew"><input type="hidden" name="store" value="${escapeHtml(store.alias)}"><button type="submit">Renew now</button></form>`
        : "";
      // Offline approvers keep a Disconnect after their 24-hour per-user record ages out.
      const disconnect = record || offline
        ? `<form class="inline" method="post" action="/stores">${csrfField}<input type="hidden" name="action" value="disconnect"><input type="hidden" name="store" value="${escapeHtml(store.alias)}"><button class="danger" type="submit">Disconnect</button></form>`
        : "";
      return `<li class="store"><div class="store-main"><div class="store-name">${escapeHtml(store.alias)} ${pill}${isReadOnly(store.alias, session.email) ? ` <span class="pill off" title="Changes to this store are turned off for you on this server.">Read only</span>` : ""}</div><code class="muted">${escapeHtml(store.shop)}</code>${detail ? `<div class="muted">${detail}</div>` : ""}</div><div class="store-actions">${connect}${renew}${disconnect}</div></li>`;
    });
    const first = unconnected ? await this.nextUnconnected(session.email, [], rows) : undefined;
    const percent = total ? Math.round((ready / total) * 100) : 0;
    const summary = total
      ? `<div class="summary"><div><div class="summary-count">${ready} of ${total} stores connected</div><div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${ready}" aria-label="Stores connected"><span style="width:${percent}%"></span></div></div>${first
        ? `<div>${this.connectForm(session, first.alias, true, `Reconnect all (${unconnected} ${unconnected === 1 ? "store" : "stores"})`, "primary")}</div>`
        : `<span class="pill ok">All set</span>`}</div>`
      : "";
    const skippedNames = failedNames;
    const autoNote = this.offlineFor(session.email)
      ? `<p class="muted">Your connections renew automatically: this server keeps the Shopify app's own token for each store you connect, so you do not reconnect every day. On those stores AI apps act with the app's full access, not only your staff permissions. Stores not yet switched need Reconnect all once.</p>`
      : `<p class="muted">Shopify ends each connection after 24 hours, or when you log out of the Shopify admin. While you are logged in to Shopify, Reconnect all goes through every store without more clicks. AI apps act as you in each connected store, limited by your Shopify staff permissions.</p>`;
    const body = `<div class="card">
<h1>Your Shopify stores</h1>
<p class="muted">Signed in with Shopify as ${escapeHtml(session.email)}</p>
${summary}
${message ? `<div class="warn"><p>${escapeHtml(message)}</p></div>` : ""}
${skippedNames.length ? `<div class="warn"><p>Could not connect ${skippedNames.join(", ")}. Make sure you are staff on ${skippedNames.length === 1 ? "that store" : "those stores"} with the same email, then press Reconnect on ${skippedNames.length === 1 ? "it" : "each one"}.</p></div>` : ""}
${total ? `<ul class="stores">${items.join("")}</ul>` : `<p class="muted">No stores are configured on this server.</p>`}
${autoNote}
<details><summary class="muted">Server details</summary><p class="muted">${escapeHtml(displayName)}. These connections belong to this server only: <code>${escapeHtml(this.options.auth.issuer)}</code>. AI apps reach it at <code>${escapeHtml(this.options.auth.resource)}</code>. Another server URL keeps its own connections.</p></details>
<form method="post" action="/stores">${csrfField}<input type="hidden" name="action" value="signout"><div class="actions"><button type="submit">Sign out</button></div></form>
${themeSwitch(session.theme ?? "system", "/stores")}
</div>`;
    return htmlPage({ status, title: `Your Shopify stores - ${displayName}`, body, formAction: CONNECT_FORM_ACTION, theme: session.theme ?? "system" });
  }

  /**
   * The page shown while the browser goes to Shopify. It is a real page rather than a redirect, so
   * a long Reconnect all never hits the browser's redirect limit (about 20 hops, which stopped
   * runs after 5 or 6 stores), and the person sees which store is connecting and how far along it is.
   * A meta refresh moves on at once; the Continue link covers a browser that does not follow it.
   */
  private async progressPage(session: { email: string; theme?: Theme }, store: StoreConfig, location: string, chain: boolean, skip: string[], note?: string, known?: StoreStatus[]): Promise<Response> {
    const email = session.email;
    const target = escapeHtml(location);
    const skipped = new Set(skip.map((alias) => alias.toLowerCase()));
    let body: string;
    if (chain) {
      const rows = (known ?? await this.statuses(email)).filter((row) => this.connectable(row.store));
      const total = rows.length;
      const done = rows.filter((row) => row.live && !row.outdated && row.store.alias !== store.alias).length;
      const position = Math.min(done + skipped.size + 1, total);
      const percent = total ? Math.round(((position - 1) / total) * 100) : 0;
      const list = rows.map(({ store: row, live, outdated }) => {
        const [cls, label] = row.alias === store.alias
          ? ["now", "Connecting"]
          : skipped.has(row.alias.toLowerCase())
            ? ["bad", "Skipped"]
            : live && !outdated ? ["ok", "Connected"] : ["off", "Waiting"];
        return `<li class="step ${cls}"><span class="dot" aria-hidden="true"></span><span class="step-name">${escapeHtml(row.alias)}</span><span class="muted">${label}</span></li>`;
      }).join("");
      body = `<div class="card">
<h1><span class="spinner" aria-hidden="true"></span>Connecting your stores</h1>
<p role="status">Store ${position} of ${total}: opening Shopify for <strong>${escapeHtml(store.alias)}</strong>.</p>
<div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${position - 1}" aria-label="Stores done"><span style="width:${percent}%"></span></div>
${note ? `<div class="warn"><p>${escapeHtml(note)}</p></div>` : ""}
<ul class="steps">${list}</ul>
<p class="muted">If Shopify asks you to log in, log in once. The other stores then connect on their own.</p>
<div class="actions"><a class="button primary" href="${target}">Continue</a><a class="button" href="/stores">Stop</a></div>
</div>`;
    } else {
      body = `<div class="card">
<h1><span class="spinner" aria-hidden="true"></span>Connecting ${escapeHtml(store.alias)}</h1>
<p role="status">Opening Shopify for <code>${escapeHtml(store.shop)}</code>.</p>
<div class="actions"><a class="button primary" href="${target}">Continue</a><a class="button" href="/stores">Back to your stores</a></div>
</div>`;
    }
    // A skip note stays up a few seconds so it can be read before the next store opens.
    return htmlPage({ title: chain ? "Connecting your stores" : `Connecting ${store.alias}`, body, head: `<meta http-equiv="refresh" content="${note ? 4 : 0};url=${target}">`, theme: session.theme ?? "system" });
  }

  private async action(request: Request): Promise<Response> {
    if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) {
      return htmlPage({ status: 400, title: "Bad request", body: `<div class="card"><p>Unsupported form submission.</p></div>` });
    }
    if (!sameOrigin(request, this.options.auth.issuer)) {
      return htmlPage({ status: 403, title: "Forbidden", body: `<div class="card"><p>This form was submitted from another site.</p></div>` });
    }
    const session = await this.session(request);
    if (!session) return page(401, "Signed out", `Your session ended. <a href="/stores">Sign in again</a>.`);
    const form = new URLSearchParams(await request.text());
    if (!safeEqual(form.get("csrf") ?? "", session.csrf)) {
      return page(403, "Forbidden", `This form could not be verified. Reload the page and try again.`);
    }
    const action = form.get("action");
    if (action === "signout") {
      await this.options.store.delete("session", session.key);
      return htmlPage({ title: "Signed out", body: `<div class="card"><h1>Signed out</h1><p><a href="/stores">Sign in again</a>.</p></div>`, headers: { "set-cookie": cookie(SESSION_COOKIE, "", 0) } });
    }
    if (action === "renew" && this.offlineFor(session.email)) {
      const alias = form.get("store") ?? "";
      const store = (await this.visibleStores()).find((candidate) => candidate.alias.toLowerCase() === alias.toLowerCase());
      if (!store) return this.render(session, "That store was not found.", 404);
      const approved = await this.offline.authorizedFor(session.email, store);
      if (!approved || approved.failure) return this.render(session, `${store.alias} does not renew automatically for you yet. Reconnect it first.`, 400);
      let message: string;
      try {
        const after = await this.offline.refreshIfStale(store, "forced");
        message = after && !after.failure
          ? `Renewed ${store.alias}: Shopify issued a new token pair. Automatic renewal is good for another ${Math.round((after.refreshExpiresAt - this.now()) / 86_400_000)} days.`
          : `${store.alias} was not renewed${after?.failure ? `: ${after.failure.reason}` : "."}`;
      } catch (error) {
        // Only this module's own messages reach the page; anything else is internal text.
        message = `${store.alias} was not renewed: ${error instanceof OfflineTokenError ? error.message : "something went wrong on this server. Try again in a minute."}`;
        if (!(error instanceof OfflineTokenError)) {
          await this.options.auth.auditAuth({ event: "shopify_refresh_failed", user: session.email, store: store.alias, reason: "Renew now failed with an unexpected error", error: auditError(error) });
        }
      }
      return this.render(session, message);
    }
    if (action === "disconnect") {
      const alias = form.get("store") ?? "";
      const store = (await this.visibleStores()).find((candidate) => candidate.alias.toLowerCase() === alias.toLowerCase());
      if (!store) return this.render(session, "That store was not found.", 404);
      // Off the store's offline approvers first (the token goes when nobody approves it), so a
      // renewal holding the lease leaves everything as it was rather than half disconnected.
      // This runs whenever offline tokens are on, so someone since taken off OFFLINE_TOKEN_USERS
      // can still withdraw an old approval. remove() only reads the record, and takes the lease
      // only when this person is an approver. With offline tokens off, nothing offline is touched.
      if (this.offlineEnabled) {
        try {
          await this.offline.remove(session.email, store);
        } catch (error) {
          await this.options.auth.auditAuth({ event: "shopify_disconnect_failed", user: session.email, store: store.alias, reason: error instanceof OfflineTokenError ? `offline approval not removed (${error.kind}); nothing changed` : "offline approval not removed; nothing changed", error: auditError(error) });
          return this.render(session, `${store.alias} was not disconnected: ${error instanceof OfflineTokenError && error.kind === "busy" ? "its connection is being renewed right now" : "something went wrong on this server"}. Nothing changed. Press Disconnect again in a minute.`, 503);
        }
      }
      await this.options.store.delete("shopify_token", tokenKey(session.email, store.alias));
      await this.options.auth.auditAuth({ event: "shopify_disconnected", user: session.email, store: store.alias });
      return redirect("/stores");
    }
    return this.render(session, "Unknown action.", 400);
  }

  // ---------- /shopify/connect ----------

  /**
   * GET shows a confirmation button; only a POST with the /stores CSRF token creates the state and
   * redirects to Shopify, so another site cannot start a Shopify authorization in the user's name.
   */
  async connect(request: Request): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "POST") return new Response(JSON.stringify({ error: "method_not_allowed" }), { status: 405, headers: { "content-type": "application/json" } });
    if (method === "GET") {
      const url = new URL(request.url);
      const session = await this.session(request);
      if (!session) return this.options.auth.startPageSignIn("stores");
      const checked = await this.connectableStore(session, url.searchParams.get("store") ?? "");
      if ("error" in checked) return checked.error;
      const chain = url.searchParams.get("chain") === "1";
      const body = `<div class="card">
<h1>Connect ${escapeHtml(checked.store.alias)}</h1>
<p>You will sign in to <code>${escapeHtml(checked.store.shop)}</code> with your Shopify staff account. AI apps will then act as you in this store, limited by your Shopify permissions.</p>
${this.connectForm(session, checked.store.alias, chain, "Continue to Shopify", "primary")}
<p><a href="/stores">Back to your stores</a></p>
</div>`;
      return htmlPage({ title: `Connect ${checked.store.alias}`, body, formAction: CONNECT_FORM_ACTION });
    }
    if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) {
      return htmlPage({ status: 400, title: "Bad request", body: `<div class="card"><p>Unsupported form submission.</p></div>` });
    }
    if (!sameOrigin(request, this.options.auth.issuer)) {
      return htmlPage({ status: 403, title: "Forbidden", body: `<div class="card"><p>This form was submitted from another site.</p></div>` });
    }
    const session = await this.session(request);
    if (!session) return page(401, "Signed out", `Your session ended. <a href="/stores">Sign in again</a>.`);
    const form = new URLSearchParams(await request.text());
    if (!safeEqual(form.get("csrf") ?? "", session.csrf)) {
      return page(403, "Forbidden", `This form could not be verified. Reload the page and try again.`);
    }
    const checked = await this.connectableStore(session, form.get("store") ?? "");
    if ("error" in checked) return checked.error;
    return this.startConnection(session, checked.store, form.get("chain") === "1");
  }

  /** Create a single-use connection state bound to the /stores session and send the browser to Shopify. */
  private async startConnection(session: { key: string; email: string; theme?: Theme }, store: StoreConfig, chain: boolean, skip: string[] = [], note?: string, known?: StoreStatus[]): Promise<Response> {
    const state = randomToken(32);
    // An allowlisted person first proves who they are on the store with a per-user token; once
    // that is fresh, the next leg asks Shopify for the store's offline token.
    const offline = this.offlineFor(session.email) && await this.freshlyVerified(session.email, store);
    const record: StateRecord = { email: session.email, alias: store.alias, shop: store.shop, sessionSha256: session.key, chain, ...(skip.length ? { skip } : {}), ...(offline ? { offline: true as const } : {}) };
    await this.options.store.put("shopify_state", sha256(state), record, this.now() + STATE_TTL_MS);
    return this.progressPage(session, store, this.authorizeUrl(store, state, offline), chain, skip, note, known);
  }

  /** This person connected the store with their own per-user token, as the same verified email, in the last few minutes. */
  private async freshlyVerified(email: string, store: StoreConfig): Promise<boolean> {
    const record = await this.record(email, store);
    const now = this.now();
    return Boolean(record && record.associatedUser.email === email && record.connectedAt > now - VERIFIED_WITHIN_MS && record.expiresAt > now);
  }

  /**
   * Reconnect all hit a store it cannot connect: note it, skip it, and go on to the next store,
   * so one store does not stop the run. A single Connect shows the error instead.
   */
  private async skipInChain(session: Session, state: StateRecord, store: StoreConfig, reason: string, error: () => Response): Promise<Response> {
    if (!state.chain) return error();
    const skip = [...(state.skip ?? []), store.alias];
    const rows = await this.statuses(session.email);
    const next = await this.nextUnconnected(session.email, skip, rows);
    if (next) return this.startConnection(session, next, true, skip, `${store.alias} was skipped: ${reason}`, rows);
    return redirect(storesLocation(skip));
  }

  private connectForm(session: Session, alias: string, chain: boolean, label: string, style = ""): string {
    return `<form class="inline" method="post" action="/shopify/connect"><input type="hidden" name="csrf" value="${session.csrf}"><input type="hidden" name="store" value="${escapeHtml(alias)}">${chain ? `<input type="hidden" name="chain" value="1">` : ""}<button${style ? ` class="${style}"` : ""} type="submit">${escapeHtml(label)}</button></form>`;
  }

  private async connectableStore(session: Session, alias: string): Promise<{ store: StoreConfig } | { error: Response }> {
    const store = (await this.visibleStores()).find((candidate) => candidate.alias.toLowerCase() === alias.toLowerCase());
    if (!store) return { error: await this.render(session, `Store "${alias}" is not configured on this server.`, 404) };
    if (!SHOP_HOST.test(store.shop)) return { error: await this.render(session, `Store ${store.alias} does not use a *.myshopify.com domain, so it cannot be connected.`, 400) };
    if (!this.options.clientId(store) || !this.options.clientSecret(store)) {
      return { error: await this.render(session, `Store ${store.alias} has no Shopify app client id and secret on this server. Ask the operator to set SHOPIFY_APP_CLIENT_ID and SHOPIFY_APP_CLIENT_SECRET.`, 500) };
    }
    return { store };
  }

  // ---------- /shopify/callback ----------

  /**
   * Shopify's redirect back, for a sign-in or a store connection. The signature (keyed with the
   * store's app secret) and timestamp are checked first; the state then says which flow it is.
   */
  async callback(request: Request): Promise<Response> {
    if (request.method.toUpperCase() !== "GET") return new Response(JSON.stringify({ error: "method_not_allowed" }), { status: 405, headers: { "content-type": "application/json" } });
    const url = new URL(request.url);
    const params = url.searchParams;
    const shop = (params.get("shop") ?? "").toLowerCase();
    const stores = await this.options.loadStores();
    // The shop must be a configured store. Its secret verifies the signature.
    const store = SHOP_HOST.test(shop) ? stores.find((candidate) => candidate.shop.toLowerCase() === shop) : undefined;
    const secret = store ? this.options.clientSecret(store) : undefined;
    if (!store || !secret || !(await verifyShopifyHmac(params, secret, this.now()))) {
      await this.options.auth.auditAuth({ event: "shopify_connect_denied", reason: "invalid Shopify signature, stale timestamp, or unknown shop", ...(store ? { store: store.alias } : {}) });
      return page(400, "Connection failed", "Shopify's response could not be verified. Start again from the stores page.");
    }
    const stateValue = params.get("state") ?? "";
    if (await this.options.auth.isLogin(stateValue)) return this.loginCallback(request, stateValue, store, secret);
    return this.connectionCallback(request, stateValue, store, secret);
  }

  /** Exchange an authorization code for an online token. */
  private async exchange(store: StoreConfig, secret: string, code: string): Promise<OnlineToken | { error: string; offline?: boolean; failed?: unknown }> {
    let payload: Record<string, unknown> = {};
    let failed: unknown;
    // One retry when Shopify is slow or busy (no answer in time, a network error, 429 or 5xx).
    // A 4xx means the code itself was refused, and a used code cannot be exchanged twice.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      failed = undefined;
      try {
        const response = await this.fetcher(`https://${store.shop}/admin/oauth/access_token`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ client_id: this.options.clientId(store), client_secret: secret, code }),
          // "manual" and a status check rather than "error", which Workers' fetch does not accept.
          redirect: "manual",
          signal: AbortSignal.timeout(10_000)
        });
        if (response.status >= 300 && response.status < 400) throw Object.assign(new Error(`HTTP ${response.status} redirect`), { final: true });
        payload = await response.json().catch(() => ({})) as Record<string, unknown>;
        if (!response.ok || typeof payload.access_token !== "string") {
          throw Object.assign(new Error(`HTTP ${response.status}`), { final: response.status !== 429 && response.status < 500 });
        }
        break;
      } catch (error) {
        failed = error;
        if ((error as { final?: boolean }).final) break;
      }
    }
    if (failed) return { error: "Shopify did not issue a token. Try again.", failed };
    return onlineToken(payload);
  }

  /** Keep an online token as the person's connection to a store. */
  private async saveToken(email: string, store: StoreConfig, token: OnlineToken): Promise<void> {
    const now = this.now();
    const expiresAt = now + token.expiresIn * 1000;
    const record: ShopifyTokenRecord = {
      email,
      alias: store.alias,
      shop: store.shop,
      encryptedToken: await encryptToken(this.options.encryptionKeys[0]!, token.accessToken, { email, alias: store.alias, shop: store.shop }),
      scope: token.scope,
      associatedUserScope: token.associatedUserScope,
      associatedUser: token.associatedUser,
      connectedAt: now,
      expiresAt
    };
    await this.options.store.put("shopify_token", tokenKey(email, store.alias), record, expiresAt + EXPIRED_RECORD_GRACE_MS);
    await this.options.auth.auditAuth({ event: "shopify_connected", user: email, store: store.alias, shopifyUserId: token.associatedUser.id, shopifyEmail: token.associatedUser.email!, reason: `expires ${new Date(expiresAt).toISOString()}` });
  }

  /** Shopify callback for a sign-in: the verified staff email becomes the person's identity. */
  private async loginCallback(request: Request, loginState: string, store: StoreConfig, secret: string): Promise<Response> {
    const auth = this.options.auth;
    const taken = await auth.takeLogin(request, loginState);
    if ("response" in taken) return taken.response;
    const { record } = taken;
    const done = (response: Response) => auth.clearLogin(response, loginState);
    if (!record.loginStore || record.loginStore.toLowerCase() !== store.alias.toLowerCase()) {
      return done(await auth.denyLogin(record, "Shopify returned a different store than the one you chose."));
    }
    const code = new URL(request.url).searchParams.get("code");
    if (!code) return done(await auth.denyLogin(record, "Shopify did not return an authorization code."));
    const token = await this.exchange(store, secret, code);
    if ("error" in token) {
      await auth.auditAuth({ event: "shopify_connect_denied", store: store.alias, reason: token.offline ? "Shopify returned an offline token" : token.failed ? "token exchange failed" : "no verified staff email", ...(token.failed ? { error: auditError(token.failed) } : {}) });
      return done(await auth.denyLogin(record, token.error));
    }
    const email = token.associatedUser.email!;
    await this.saveToken(email, store, token);
    return done(await auth.completeLogin(record, email));
  }

  /** Shopify callback for connecting one more store from the /stores session. */
  private async connectionCallback(request: Request, stateValue: string, store: StoreConfig, secret: string): Promise<Response> {
    const params = new URL(request.url).searchParams;
    const state = stateValue ? await this.options.store.take<StateRecord>("shopify_state", sha256(stateValue)) : undefined;
    const session = await this.session(request);
    if (!state || !session || !safeEqual(state.sessionSha256, session.key) || state.email !== session.email) {
      await this.options.auth.auditAuth({ event: "shopify_connect_denied", store: store.alias, reason: "missing, expired, reused, or foreign state", ...(session ? { user: session.email } : {}) });
      return page(400, "Connection failed", "This connection link expired, was already used, or was started in another browser. Start again from the stores page.");
    }
    if (state.shop !== store.shop || state.alias.toLowerCase() !== store.alias.toLowerCase()) {
      await this.options.auth.auditAuth({ event: "shopify_connect_denied", user: session.email, store: state.alias, reason: `shop does not match the store being connected (Shopify returned ${store.shop}, expected ${state.shop})` });
      // Usually two configured aliases for one store (an old .myshopify.com domain that now redirects).
      // Reconnect all skips the alias instead of ending the run on it.
      const expected = (await this.visibleStores()).find((candidate) => candidate.alias.toLowerCase() === state.alias.toLowerCase()) ?? store;
      return this.skipInChain(session, state, expected, `Shopify returned ${store.shop} instead of ${state.shop}. Two store entries may point at the same store.`, () => page(400, "Connection failed", "Shopify returned a different store than the one you were connecting."));
    }
    const code = params.get("code");
    if (!code) return this.skipInChain(session, state, store, "Shopify did not return an authorization code.", () => page(400, "Connection failed", "Shopify did not return an authorization code."));
    if (state.offline) return this.offlineCallback(session, state, store, code);
    const token = await this.exchange(store, secret, code);
    if ("error" in token) {
      await this.options.auth.auditAuth({ event: "shopify_connect_denied", user: session.email, store: store.alias, reason: token.offline ? "Shopify returned an offline token" : token.failed ? "token exchange failed" : "no verified staff email", ...(token.failed ? { error: auditError(token.failed) } : {}) });
      return this.skipInChain(session, state, store, token.error, () => page(502, "Connection failed", escapeHtml(token.error)));
    }
    // One identity per person: every store connection must be the same verified Shopify email
    // the person signed in with, so nobody can act through someone else's staff account.
    if (token.associatedUser.email !== session.email) {
      await this.options.auth.auditAuth({ event: "shopify_connect_denied", user: session.email, store: store.alias, shopifyUserId: token.associatedUser.id, shopifyEmail: token.associatedUser.email!, reason: "Shopify email does not match the signed-in email" });
      return this.skipInChain(session, state, store, `Shopify reported ${token.associatedUser.email!}, not ${session.email}.`, () => page(403, "Connection refused", `You are signed in as ${escapeHtml(session.email)}, but Shopify reported ${escapeHtml(token.associatedUser.email!)} for ${escapeHtml(store.alias)}. Log in to that store's admin with the same staff email, then try again.`));
    }
    await this.saveToken(session.email, store, token);
    // Allowlisted: identity confirmed on this store; now ask Shopify for its offline token.
    if (this.offlineFor(session.email)) return this.startConnection(session, store, state.chain, state.skip ?? []);
    return this.continueChain(session, state, store);
  }

  /** The offline leg's callback: exchange the code for an expiring offline token and keep it for the store. */
  private async offlineCallback(session: Session, state: StateRecord, store: StoreConfig, code: string): Promise<Response> {
    // Checked again here: still allowlisted, and still freshly verified as themselves on this store.
    if (!this.offlineFor(session.email) || !(await this.freshlyVerified(session.email, store))) {
      await this.options.auth.auditAuth({ event: "shopify_connect_denied", user: session.email, store: store.alias, reason: "offline approval without a fresh per-user check, or not on OFFLINE_TOKEN_USERS" });
      return this.skipInChain(session, state, store, "Your Shopify login on this store could not be confirmed. Reconnect it.", () => page(403, "Connection refused", "Your Shopify login on this store could not be confirmed. Reconnect it from the stores page."));
    }
    let token: Awaited<ReturnType<OfflineTokens["approve"]>>;
    try {
      token = await this.offline.approve(session.email, store, code);
    } catch (error) {
      // OfflineTokenError text is written for people ("busy"); anything else stays in the audit only.
      token = { error: error instanceof OfflineTokenError ? error.message : "Shopify did not issue a token. Try again.", failed: error };
    }
    if ("error" in token) {
      await this.options.auth.auditAuth({ event: "shopify_connect_denied", user: session.email, store: store.alias, reason: token.failed ? "offline token exchange failed" : `offline token refused: ${token.error}`, ...(token.failed ? { error: auditError(token.failed) } : {}) });
      return this.skipInChain(session, state, store, token.error, () => page(502, "Connection failed", escapeHtml(token.error)));
    }
    await this.options.auth.auditAuth({ event: "shopify_connected", user: session.email, store: store.alias, shopifyEmail: OFFLINE_ACCOUNT, reason: `offline token, renews automatically; refresh token expires ${new Date(this.now() + token.refreshExpiresIn * 1000).toISOString()}` });
    return this.continueChain(session, state, store);
  }

  /** After a store connected: Reconnect all goes on to the next store; a single Connect returns to the stores page. */
  private async continueChain(session: Session, state: StateRecord, store: StoreConfig): Promise<Response> {
    if (state.chain) {
      // Reconnect all: go straight on to the next store. With an active Shopify admin session
      // Shopify redirects back without asking, so the whole chain needs no further clicks.
      const rows = await this.statuses(session.email);
      // A store just renewed is never picked again, even if Shopify gave it less than RENEW_WITHIN_MS.
      const skip = state.skip ?? [];
      const done = [...skip, store.alias];
      const next = await this.nextUnconnected(session.email, done, rows);
      if (next) return this.startConnection(session, next, true, skip, undefined, rows);
      return redirect(storesLocation(skip));
    }
    return redirect("/stores");
  }
}
