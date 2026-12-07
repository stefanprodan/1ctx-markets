// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: Apache-2.0
// The context every read takes, so no read imports another for it.

import type { ExtendedReason } from "../market/stale.ts";
import { BY_USE, type Tracking } from "../market/tracking.ts";
import { NO_RULES, type RuleHooks } from "../rules/hooks.ts";
import { type Clock, MINUTE_MS } from "../runtime/clock.ts";
import { DEFAULT_QUOTE_EVERY } from "../runtime/config.ts";
import type { Log } from "../runtime/log.ts";
import type { Bvb } from "../sources/bvb/client.ts";
import type { Cftc, Weeks } from "../sources/cftc/client.ts";
import type { MarketList } from "../sources/cftc/list.ts";
import type { Edgar } from "../sources/edgar/client.ts";
import type { Finnhub } from "../sources/finnhub/client.ts";
import { type Hooks, NO_HOOKS } from "../sources/finnhub/store.ts";
import type { Fred } from "../sources/fred/client.ts";
import type { Massive } from "../sources/massive/client.ts";
import type { Tradegate, TradegateQuote } from "../sources/tradegate/client.ts";
import type {
  OptionChain,
  OvernightQuote,
  Window,
  Yahoo,
} from "../sources/yahoo/client.ts";
import { type FastQuotes, fastQuotes } from "../sources/yahoo/fast.ts";
import type { Db } from "../storage/db/index.ts";
import type { Writer } from "../storage/writer.ts";

// under the 20 s an MCP client such as 1ctx waits for a tool by default
export const CALL_MS = 15_000;

export type Flight = { promise: Promise<unknown>; deadline: number };

export type Markets = {
  db: Db;
  clock: Clock;
  writer: Writer;
  // fail-fast clients: a read never waits out a source's back-off
  yahoo: Yahoo;
  // the open instrument page's quote, between the passes
  fast: FastQuotes;
  fred: Fred | null;
  // null while the Bucharest feed is off
  bvb: Bvb | null;
  finnhub: Finnhub | null;
  massive: Massive | null;
  edgar: Edgar | null;
  // the app always has it; null only where reads are built without it
  cftc: CftcReads | null;
  // the app always has it; null only where reads are built without it
  tradegate: Tradegate | null;
  hooks: Hooks;
  rules: RuleHooks;
  tracking: Tracking;
  // so a quote the job fell behind on reads stale
  quoteEveryMs: number;
  callMs: number;
  log: Log;
  // fetches in flight, shared by every call naming the same instrument
  inflight: Map<string, Flight>;
  extended: ExtendedCache;
  overnight: OvernightCache;
  options: OptionsCache;
  positioning: PositioningCache;
  tradegateQuotes: TradegateCache;
  // REST's rule: a bare symbol is Yahoo's listing, the feed's only when
  // Yahoo has none; MCP answers both as candidates
  yahooFirst: boolean;
};

export function markets(options: {
  db: Db;
  clock: Clock;
  writer: Writer;
  yahoo: Yahoo;
  fred: Fred | null;
  bvb?: Bvb | null;
  finnhub?: Finnhub | null;
  massive?: Massive | null;
  edgar?: Edgar | null;
  cftc?: CftcReads | null;
  tradegate?: Tradegate | null;
  hooks?: Hooks;
  rules?: RuleHooks;
  log: Log;
  tracking?: Tracking;
  quoteEveryMs?: number;
  callMs?: number;
  fast?: FastQuotes;
}): Markets {
  return {
    db: options.db,
    clock: options.clock,
    writer: options.writer,
    yahoo: options.yahoo.failFast(),
    fast:
      options.fast ??
      fastQuotes({
        db: options.db,
        clock: options.clock,
        writer: options.writer,
        yahoo: options.yahoo,
        rules: options.rules,
        log: options.log,
      }),
    fred: options.fred?.failFast() ?? null,
    bvb: options.bvb?.failFast() ?? null,
    finnhub: options.finnhub?.failFast() ?? null,
    massive: options.massive?.failFast() ?? null,
    edgar: options.edgar?.failFast() ?? null,
    cftc:
      options.cftc == null
        ? null
        : { client: options.cftc.client.failFast(), list: options.cftc.list },
    tradegate: options.tradegate?.failFast() ?? null,
    hooks: options.hooks ?? NO_HOOKS,
    rules: options.rules ?? NO_RULES,
    tracking: options.tracking ?? BY_USE,
    quoteEveryMs: options.quoteEveryMs ?? DEFAULT_QUOTE_EVERY * MINUTE_MS,
    callMs: options.callMs ?? CALL_MS,
    log: options.log,
    inflight: new Map(),
    extended: new Map(),
    overnight: new Map(),
    options: new Map(),
    positioning: new Map(),
    tradegateQuotes: new Map(),
    yahooFirst: false,
  };
}

type ExtendedPrice = {
  price: number | null;
  // from the regular close
  change: number | null;
  change_percent: number | null;
  time: string | null;
};

// Tradegate's adds its quote, the day's range and shares, and its own close
export type Extended =
  | (ExtendedPrice & {
      session: "pre" | "post" | "overnight";
      source: "yahoo";
    })
  | (ExtendedPrice & {
      session: TradegateSession;
      bid: number | null;
      ask: number | null;
      day_high: number | null;
      day_low: number | null;
      volume: number | null;
      tradegate_close: number | null;
      source: "tradegate";
    });

// pre, regular and post as Xetra trades; closed outside Tradegate's hours
export type TradegateSession = "pre" | "regular" | "post" | "closed";

// opens: the next regular start once the source names it, while closed
export type ExtendedRead = (
  | { extended: Extended; reason: null }
  | { extended: null; reason: ExtendedReason }
) & { opens: string | null };

// by instrument id, for the quote period it was fetched in
export type ExtendedPoint = {
  at: number;
  session: "pre" | "post";
  close: number;
};

export type ExtendedCache = Map<
  string,
  {
    until: number;
    read: ExtendedRead;
    points: ExtendedPoint[];
    hours: ExtendedHours[];
    // the regular windows the chart names, for Tradegate's sessions
    days: Window[];
    // null for a listing without extended trading
    night: Night | null;
  }
>;

// what an overnight trade is weighed against: the chart's windows, its
// regular price, and the newest of its last regular trade and post bar
export type Night = {
  windows: Window[];
  price: number;
  after: number;
};

// by instrument id, for the quote period it was fetched in; null: the
// answer held no overnight read for the listing
export type OvernightCache = Map<
  string,
  { until: number; quote: OvernightQuote | null }
>;

// by ISIN, for HELD_MS from its fetch
export type TradegateCache = Map<
  string,
  { until: number; answer: TradegateQuote }
>;

// a day's pre-market start to its post-market end
export type ExtendedHours = { start: number; end: number };

// by instrument and expiry, "listed" the answer asked without a date, for
// the quote period it was fetched in
export type OptionsCache = Map<string, { until: number; answer: OptionChain }>;

// the client and the market list the job keeps
export type CftcReads = { client: Cftc; list: MarketList };

// by CFTC market code, for POSITIONING_MS from its fetch
export type PositioningCache = Map<string, { until: number; answer: Weeks }>;

// a joining caller extends the write's deadline, so it lands while anyone waits
export function shared<T>(
  m: Markets,
  key: string,
  deadline: number,
  run: (live: () => boolean) => Promise<T>,
): Promise<T> {
  const running = m.inflight.get(key);
  if (running !== undefined) {
    running.deadline = Math.max(running.deadline, deadline);
    return running.promise as Promise<T>;
  }
  const flight: Flight = { promise: Promise.resolve(), deadline };
  const live = () => m.clock.now() < flight.deadline;
  const promise = Promise.resolve()
    .then(() => run(live))
    .finally(() => {
      if (m.inflight.get(key) === flight) m.inflight.delete(key);
    });
  flight.promise = promise;
  m.inflight.set(key, flight);
  return promise;
}
