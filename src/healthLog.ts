// What wallets saw while they ran, for the checks in
// `@absolutejs/wallet/health`: calls to the wallet store, funding events, the
// agent wallet's mandate signer and approval agency, ledger integrity errors
// and each store's funding policy.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. Only method names and outcome
// kinds are kept: never an account, amount, payment reference or key.

export type WalletHealthSeries =
  "approvals" | "funding" | "integrity" | "signer" | "store";

export type WalletFailureKind =
  | "busy"
  | "conflict"
  | "credentials"
  | "down"
  | "error"
  | "full"
  | "integrity"
  | "readonly"
  | "rejected"
  | "signature"
  | "timeout";

export type WalletHealthEvent = {
  at: number;
  key: string;
  kind: WalletFailureKind | "success";
  ok: boolean;
};

export type WalletHealthCounts = { failed: number; ok: number };

type WalletHealthLog = {
  counts: Map<string, Map<number, WalletHealthCounts>>;
  lastSuccess: Map<string, number>;
  series: Map<WalletHealthSeries, WalletHealthEvent[]>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const MAX_KEYS = 1_000;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/wallet/health-log");

const isLog = (value: unknown): value is WalletHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "lastSuccess") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: WalletHealthLog = {
    counts: new Map(),
    lastSuccess: new Map(),
    series: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);
  return fresh;
};

const log = sharedLog();

const capped = <Key>(entries: {
  size: number;
  delete: (key: Key) => boolean;
  keys: () => Iterable<Key>;
}) => {
  for (const key of entries.keys()) {
    if (entries.size <= MAX_KEYS) return;
    entries.delete(key);
  }
};

const count = (
  name: string,
  added: Partial<WalletHealthCounts>,
  when: number,
) => {
  let minutes = log.counts.get(name);
  if (!minutes) {
    minutes = new Map();
    log.counts.set(name, minutes);
    capped(log.counts);
  }
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = minutes.get(minute);
  if (!counts) {
    counts = { failed: 0, ok: 0 };
    minutes.set(minute, counts);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  counts.failed += added.failed ?? 0;
  counts.ok += added.ok ?? 0;
};

const append = (series: WalletHealthSeries, event: WalletHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordWalletSuccess = (
  series: WalletHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { ok: 1 }, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  capped(log.lastSuccess);
  append(series, { at: when, key, kind: "success", ok: true });
};

export const recordWalletProblem = (
  series: WalletHealthSeries,
  key: string,
  kind: WalletFailureKind,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { failed: 1 }, when);
  log.lastSuccess.delete(name);
  append(series, { at: when, key, kind, ok: false });
};

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

const MAX_CAUSES = 5;
const causesOf = (error: unknown) => {
  const chain: unknown[] = [];
  for (
    let link = error;
    link instanceof Object &&
    chain.length < MAX_CAUSES &&
    !chain.includes(link);
    link = read(link, "cause")
  )
    chain.push(link);
  return chain;
};

/* The wallet's own refusals are the ledger working: a balance too low, a
 * limit reached, an account frozen. These say the ledger itself is wrong. */
const INTEGRITY =
  /unbalanced journal|funding balances do not match|missing funding journal entry|account creation was lost|exceeds safe integer cents|invalid journal metadata/u;
/* The same idempotency key with different terms: a caller or payment
 * provider disagreeing with the ledger. */
const CONFLICT =
  /reused with different input|funding account or currency mismatch|incorrect funding account|belongs to another mandate/u;

const kindOf = (error: unknown): WalletFailureKind | "refused" => {
  const text = ["name", "code", "message"]
    .map((name) => read(error, name))
    .filter((part) => typeof part === "string")
    .join(" ");
  if (INTEGRITY.test(text)) return "integrity";
  if (CONFLICT.test(text)) return "conflict";
  if (/invalid spend mandate signature/u.test(text)) return "signature";
  const message = read(error, "message");
  if (
    typeof message === "string" &&
    (message.startsWith("wallet: ") ||
      // The approval agency saying no, or an approval that lapsed.
      /^(?:Action denied|Approval (?:has expired|is not bound|must expire))/u.test(
        message,
      ))
  )
    return "refused";
  const code = read(error, "code");
  const status = Number(read(error, "status") ?? read(error, "statusCode"));
  // PostgreSQL classes: 40 serialization/deadlock, 55P03 lock timeout,
  // 53 out of resources, 25006 read-only, 28 refused login, 57P01 shutdown.
  if (typeof code === "string") {
    if (/^40(?:001|P01)$|^55P03$/u.test(code)) return "busy";
    if (/^53/u.test(code)) return "full";
    if (code === "25006") return "readonly";
    if (/^28/u.test(code)) return "credentials";
    if (/^57P0[1-3]$|^08/u.test(code)) return "down";
  }
  if (
    status === 401 ||
    status === 403 ||
    /unauthori[sz]ed|forbidden|password authentication failed/iu.test(text)
  )
    return "credentials";
  if (
    status === 429 ||
    /rate.?limit|too many (?:requests|clients|connections)/iu.test(text)
  )
    return "busy";
  if (
    /TimeoutError|ETIMEDOUT|timed? ?out|statement timeout|canceling statement/iu.test(
      text,
    )
  )
    return "timeout";
  if (
    (status >= 500 && status < 600) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|connection (?:closed|terminated|ended)|Connection terminated/iu.test(
      text,
    )
  )
    return "down";
  if (/read-only transaction|read only/iu.test(text)) return "readonly";
  if (status >= 400 && status < 500) return "rejected";
  return "error";
};

/** The first cause that says more than "it failed". */
export const walletFailureKind = (
  error: unknown,
): WalletFailureKind | "refused" =>
  causesOf(error)
    .map(kindOf)
    .find((kind) => kind !== "error") ?? "error";

const counted = new WeakSet<object>();

/** Integrity errors go to their own series wherever they surface; a refusal
 *  is the call working. */
export const recordWalletFailure = (
  series: WalletHealthSeries,
  key: string,
  error: unknown,
) => {
  const kind = walletFailureKind(error);
  if (kind === "refused") recordWalletSuccess(series, key);
  else if (kind === "integrity") {
    // The same error passes through the store and the call that used it.
    if (error instanceof Object) {
      if (counted.has(error)) return;
      counted.add(error);
    }
    recordWalletProblem("integrity", key, kind);
  } else recordWalletProblem(series, key, kind);
};

/** Run something and record how it went. */
export const watchWallet = async <Result>(
  series: WalletHealthSeries,
  key: string,
  run: () => Promise<Result> | Result,
): Promise<Result> => {
  try {
    const result = await run();
    recordWalletSuccess(series, key);
    return result;
  } catch (error) {
    recordWalletFailure(series, key, error);
    throw error;
  }
};

export const walletCounts = (
  series: WalletHealthSeries,
  key: string,
  since: number,
) => {
  const total: WalletHealthCounts = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
    if (minute + MINUTE <= since) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }
  return total;
};

export const walletHealthEvents = (series: WalletHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;
  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/* Stores seen without atomic funding limits, by number. */
const POLICIES = Symbol.for("@absolutejs/wallet/funding-policies");
const policies = (): Map<object, string> => {
  const existing: unknown = Reflect.get(globalThis, POLICIES);
  if (existing instanceof Map) return existing;
  const fresh = new Map<object, string>();
  Reflect.set(globalThis, POLICIES, fresh);
  return fresh;
};

export const recordWalletFundingPolicy = (store: object, outcome: string) => {
  const seen = policies();
  seen.set(store, outcome);
  if (seen.size > MAX_KEYS) seen.delete(seen.keys().next().value!);
};

export const walletFundingPolicies = () => [...policies().values()];

/** Forget everything recorded, for tests. */
export const clearWalletHealthLog = () => {
  log.counts.clear();
  log.lastSuccess.clear();
  log.series.clear();
  policies().clear();
};

const WATCHED = Symbol.for("@absolutejs/wallet/watched");

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  value instanceof Object && typeof Reflect.get(value, "then") === "function";

/** Record every call to an object's methods. Methods run on the object itself,
 *  so private fields keep working; wrapping twice records once. */
export const watchWalletCalls = <Target extends object>(
  series: WalletHealthSeries,
  target: Target,
): Target => {
  if (Reflect.get(target, WATCHED) === true) return target;
  /* The proxy stands on an empty object that inherits from the dependency,
   * not on the dependency itself: a frozen store's methods are
   * non-configurable, and a proxy must return those exactly as they are. */
  const stand: Target = Object.create(target);
  return new Proxy(stand, {
    get: (_stand, property) => {
      const object = target;
      if (property === WATCHED) return true;
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value !== "function" || typeof property !== "string")
        return value;
      return (...args: unknown[]) => {
        let result: unknown;
        try {
          result = Reflect.apply(value, object, args);
        } catch (error) {
          recordWalletFailure(series, property, error);
          throw error;
        }
        if (!isThenable(result)) {
          recordWalletSuccess(series, property);
          return result;
        }
        return Promise.resolve(result).then(
          (resolved) => {
            recordWalletSuccess(series, property);
            return resolved;
          },
          (error: unknown) => {
            recordWalletFailure(series, property, error);
            throw error;
          },
        );
      };
    },
  });
};
