// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { spec } from "../src/api/openapi.ts";
import { rebuildWeeks } from "../src/market/bars.ts";
import {
  readSession,
  recordSession,
  session,
} from "../src/market/calendars.ts";
import { iso, round } from "../src/market/format.ts";
import { readInstrument, upsertInstrument } from "../src/market/instruments.ts";
import { storeIntraday } from "../src/market/intraday.ts";
import { EXTENDED } from "../src/market/stale.ts";
import { markRead } from "../src/market/tracking.ts";
import { alertsEdit, parseAlertsEdit } from "../src/operations/alerts.ts";
import {
  extendedHours,
  extendedPoints,
  heldOpen,
  heldUntil,
  latestExtended,
  nextOpen,
  preStarts,
  readExtended,
  readExtendedPoints,
} from "../src/operations/extended.ts";
import { CALL_MS, type Markets, markets } from "../src/operations/markets.ts";
import { moversAnswer, parseMovers } from "../src/operations/movers.ts";
import { parseQuote, quotePage } from "../src/operations/quote.ts";
import { ADMIN } from "../src/operations/who.ts";
import { silent } from "../src/runtime/log.ts";
import { recomputeSignals, refreshLive } from "../src/signals/store.ts";
import {
  INTRADAY_RANGE,
  parseIntraday,
  parseOvernight,
  parseSpark,
  yahoo,
} from "../src/sources/yahoo/client.ts";
import { storeQuotes } from "../src/sources/yahoo/quotes.ts";
import { open } from "../src/storage/db/index.ts";
import { writer } from "../src/storage/writer.ts";
import { call, tools } from "../src/tools/index.ts";
import { api } from "./helpers/api.ts";
import { fakeClock } from "./helpers/clock.ts";
import { answerSchema, validate } from "./helpers/schema.ts";
import { gate } from "./helpers/sources.ts";
import { bar, FINAL, instrument, listing, world } from "./helpers/world.ts";
import {
  CRUMB,
  chartSymbol,
  clone,
  fakeFetch,
  type Recorded,
  recorded,
  yahooSession,
} from "./helpers/yahoo.ts";

// recorded in the US post window, about 80 minutes after the close
const POST = "post-2122";
// recorded overnight, after the post window, and in the pre window
const OVERNIGHT = "overnight-0030";
const PRE = "pre-0830";
// recorded in the regular session, eight minutes after the open
const OPEN = "open-1438";

const LISTINGS = [
  { id: "US:HOOD", symbol: "HOOD", exchange: "NMS", zone: "America/New_York" },
  {
    id: "XETRA:VWCE",
    symbol: "VWCE.DE",
    exchange: "GER",
    zone: "Europe/Berlin",
  },
  { id: "CRYPTO:BTC-USD", symbol: "BTC-USD", exchange: "CCC", zone: "UTC" },
  {
    id: "BVB:TLV",
    symbol: "TLV.RO",
    exchange: "BVB",
    zone: "Europe/Bucharest",
  },
];
const DAYS = [
  "2026-10-19",
  "2026-10-20",
  "2026-10-21",
  "2026-10-22",
  "2026-10-23",
  "2026-10-26",
];
const SYMBOLS = LISTINGS.map((l) => l.symbol);
const IDS = LISTINGS.map((l) => l.id);

const chartName = (symbol: string, window = POST) =>
  `chart-${symbol.toLowerCase().replace(".", "-")}-1d-1m-prepost-${window}`;
const hoodChart = (window = POST) => `chart-hood-2d-1m-prepost-${window}`;

const intraday = (url: URL) =>
  url.searchParams.get("includePrePost") === "true";

// a quote fetches nothing but the extended charts
async function setup(
  options: {
    hold?: (url: URL) => Promise<undefined> | undefined;
    window?: string;
  } = {},
) {
  const window = options.window ?? POST;
  // the regular session's recording is a chart alone
  const spark = await recorded(
    `spark-v7-extended-${window === OPEN ? POST : window}`,
  );
  const charts = new Map<string, Recorded>();
  // the others have one-day recordings only, and only some windows; past
  // the post window a chart names the evening's windows, as the post one
  // does; loaded up front so a held chart is the only wait
  for (const s of SYMBOLS) {
    const fx = await recorded(chartName(s, window))
      .catch(() => recorded(chartName(s, POST)))
      .catch(() => undefined);
    if (fx !== undefined) charts.set(s, fx);
  }
  charts.set("HOOD", await recorded(hoodChart(window)));
  const hoodAsked = new URL(
    (charts.get("HOOD") as Recorded & { request: { url: string } }).request.url,
  ).searchParams;
  const clock = fakeClock(Date.parse(charts.get("HOOD")!.recordedAt));
  const { db } = open(":memory:", clock);
  const f = fakeFetch(async (url) => {
    await options.hold?.(url);
    const symbol = chartSymbol(url);
    if (symbol === "HOOD" && intraday(url)) {
      for (const [k, v] of hoodAsked) {
        if (url.searchParams.get(k) !== v) return undefined;
      }
    }
    if (symbol !== null && intraday(url)) return charts.get(symbol);
    if (url.pathname === "/v7/finance/spark") return spark;
    return undefined;
  });
  const client = yahoo({ clock, fetch: f.fetch });
  const now = clock.now();
  for (const l of LISTINGS) {
    const [market, symbol] = l.id.split(":") as [string, string];
    upsertInstrument(
      db,
      {
        market,
        symbol,
        source: "yahoo",
        sourceSymbol: l.symbol,
        exchange: l.exchange,
        name: symbol,
        type: "EQUITY",
        currency: "USD",
        unit: "per_share",
        zone: l.zone,
      },
      now,
    );
    // a final week and a day, so the stored signals are current
    for (const date of DAYS) {
      db.query(
        `insert into bars (instrument, interval, date, open, high, low, close,
           volume, final, fetched_at) values (?, '1d', ?, 90, 90, 90, 90, 1000, 1, ?)`,
      ).run(l.id, date, now);
    }
  }
  // the quote job's write, without telling the client the flags
  storeQuotes(db, parseSpark(spark.body, now));
  for (const l of LISTINGS) {
    const i = readInstrument(db, l.id)!;
    rebuildWeeks(db, l.id, readSession(db, i.market), now);
    recomputeSignals(db, l.id, now);
    refreshLive(db, i, now);
  }
  markRead(db, IDS, now);
  const m: Markets = markets({
    db,
    clock,
    writer: writer(db),
    yahoo: client,
    fred: null,
    log: silent,
  });
  const charted = (symbol?: string) =>
    f.urls.filter(
      (u) => intraday(u) && (symbol === undefined || chartSymbol(u) === symbol),
    );
  return { clock, db, m, client, charted, charts };
}

const text = (m: Markets, args: object) =>
  quotePage(m, parseQuote({ symbols: IDS, ...args }));

async function ask(m: Markets, args: object = { extended: true }) {
  return JSON.parse(await text(m, args)).items as any[];
}

const byId = (items: any[], id: string) => items.find((i) => i.id === id);

// HOOD's last post bar in the recording, against its regular close
const HOOD_CLOSE = 94.56;
// the two-day recording's last bar, 21:22:50 UTC at 89.69
const HOOD_LAST = 89.69;
const HOOD = {
  session: "post",
  price: HOOD_LAST,
  change: round(HOOD_LAST - HOOD_CLOSE),
  change_percent: round(((HOOD_LAST - HOOD_CLOSE) / HOOD_CLOSE) * 100),
  time: "2026-10-27T21:22:50Z",
  source: "yahoo" as const,
};

const against = (session: "pre" | "post", at: number, time: string) => ({
  session,
  price: at,
  change: round(at - HOOD_CLOSE),
  change_percent: round(((at - HOOD_CLOSE) / HOOD_CLOSE) * 100),
  time,
  source: "yahoo" as const,
});
// overnight the evening's last post bar stands; then the morning's pre bar
const HOOD_OVERNIGHT = against("post", 87.3423, "2026-10-27T23:59:59Z");
const HOOD_PRE = against("pre", 86.79, "2026-10-28T08:29:56Z");

describe("quote extended", () => {
  test("the quotes route answers the tool's extended per item, only when asked", async () => {
    const t = await setup();
    await t.client.spark(SYMBOLS);
    const get = async (query: string) => {
      const res = await api(t.m)(
        new Request(
          `http://markets.test/api/v1/quotes?symbols=${IDS.join(",")}${query}`,
        ),
      );
      expect(res.status).toBe(200);
      const body: any = await res.json();
      const schema = answerSchema(spec, "GET", "/quotes", 200)!;
      expect(validate(body, schema, spec)).toEqual([]);
      return body.quotes as any[];
    };
    const asked = await get("&extended=true");
    const tool = await ask(t.m);
    expect(byId(asked, "US:HOOD").extended).toEqual(HOOD);
    for (const [k, item] of asked.entries()) {
      expect(item.extended).toEqual(tool[k].extended);
      expect(item.extended_reason).toEqual(tool[k].extended_reason);
      expect(item.opens).toEqual(tool[k].opens);
      expect(item.stale).toEqual(tool[k].stale);
    }
    for (const query of ["", "&extended=false"]) {
      for (const item of await get(query)) {
        expect(item).not.toContainKey("extended");
        expect(item).not.toContainKey("extended_reason");
        expect(item).not.toContainKey("opens");
        expect(item.stale).toEqual([]);
      }
    }
    // one chart for the period, whichever surface asked first
    expect(t.charted("HOOD")).toHaveLength(1);
  });

  test("answers the last post bar of a listing that trades after hours", async () => {
    const t = await setup();
    await t.client.spark(SYMBOLS);
    const items = await ask(t.m);
    const hood = byId(items, "US:HOOD");
    expect(hood.extended).toEqual(HOOD);
    expect(hood.extended_reason).toBeNull();
    expect(hood.stale).toEqual([]);
    // the regular quote stays the regular session's
    expect(hood.price).toBe(HOOD_CLOSE);
    for (const id of ["XETRA:VWCE", "CRYPTO:BTC-USD", "BVB:TLV"]) {
      const item = byId(items, id);
      expect(item.extended).toBeNull();
      expect(item.extended_reason).toBe(EXTENDED.none);
      expect(item.opens).toBeNull();
      expect(item.stale).toEqual([]);
    }
    // a listing without extended trading still asks, for its next open
    expect(t.charted("BTC-USD")).toHaveLength(0);
    expect(t.charted()).toHaveLength(3);
    expect(t.charted("HOOD")).toHaveLength(1);
    const url = t.charted("HOOD")[0]!;
    expect(url.searchParams.get("interval")).toBe("1m");
    expect(url.searchParams.get("range")).toBe(INTRADAY_RANGE);
  });

  test("learns the flag from the chart of a listing no spark answer named", async () => {
    const t = await setup();
    const items = await ask(t.m);
    expect(byId(items, "US:HOOD").extended).toEqual(HOOD);
    for (const id of ["XETRA:VWCE", "BVB:TLV"]) {
      expect(byId(items, id).extended).toBeNull();
      expect(byId(items, id).extended_reason).toBe(EXTENDED.none);
      expect(byId(items, id).stale).toEqual([]);
    }
    // crypto never closes, so it is never asked
    expect(t.charted("BTC-USD")).toHaveLength(0);
    expect(t.charted()).toHaveLength(3);
    // the next period asks again only the listing that has extended trading
    await t.clock.advance(t.m.quoteEveryMs);
    await ask(t.m);
    expect(t.charted("HOOD")).toHaveLength(2);
    expect(t.charted()).toHaveLength(4);
  });

  test("is fetched once per listing in a quote period", async () => {
    const t = await setup();
    await t.client.spark(SYMBOLS);
    const [first, second] = await Promise.all([ask(t.m), ask(t.m)]);
    expect(byId(first!, "US:HOOD").extended).toEqual(HOOD);
    expect(byId(second!, "US:HOOD").extended).toEqual(HOOD);
    await ask(t.m);
    expect(t.charted("HOOD")).toHaveLength(1);
    await t.clock.advance(t.m.quoteEveryMs);
    await ask(t.m);
    expect(t.charted("HOOD")).toHaveLength(2);
    // overnight, the last post bar is still the newest price
    await t.clock.advance(Date.parse("2026-10-28T01:00:00Z") - t.clock.now());
    const night = await ask(t.m);
    expect(t.charted("HOOD")).toHaveLength(3);
    expect(byId(night, "US:HOOD").extended).toEqual(HOOD);
  });

  test.each([
    ["after the post window", OVERNIGHT, HOOD_OVERNIGHT],
    ["in the pre window", PRE, HOOD_PRE],
  ])("answers the latest extended bar %s", async (_, window, expected) => {
    const t = await setup({ window });
    await t.client.spark(SYMBOLS);
    const items = await ask(t.m);
    const hood = byId(items, "US:HOOD");
    expect(hood.extended).toEqual(expected);
    expect(hood.price).toBe(HOOD_CLOSE);
    for (const id of ["XETRA:VWCE", "CRYPTO:BTC-USD", "BVB:TLV"]) {
      const item = byId(items, id);
      expect(item.extended).toBeNull();
      expect(item.extended_reason).toBe(EXTENDED.none);
    }
    expect(t.charted("HOOD")).toHaveLength(1);
    expect(t.charted("HOOD")[0]!.searchParams.get("range")).toBe(
      INTRADAY_RANGE,
    );
  });

  test("is not reported for a listing another source prices", async () => {
    const w = world();
    listing(w.db, "XX:A");
    instrument(w.db, "FRED:DGS10");
    bar(w.db, "FRED:DGS10", "1d", FINAL, 4.2, true);
    // a FRED series no read kept would be fetched again
    w.db.query("update instruments set last_read_at = ?").run(w.clock.now());
    const items = JSON.parse(
      await quotePage(
        w.m,
        parseQuote({ symbols: ["XX:A", "FRED:DGS10"], extended: true }),
      ),
    ).items;
    for (const item of items) {
      expect(item.extended).toBeNull();
      expect(item.extended_reason).toBe(EXTENDED.unreported);
      expect(item.opens).toBeNull();
    }
  });

  test("leaves the answer as it was when not asked", async () => {
    const t = await setup();
    await t.client.spark(SYMBOLS);
    const before = await text(t.m, {});
    expect(await text(t.m, { extended: false })).toBe(before);
    await ask(t.m);
    expect(await text(t.m, {})).toBe(before);
    for (const item of JSON.parse(before).items) {
      expect(item).not.toContainKey("extended");
      expect(item).not.toContainKey("opens");
    }
    expect(t.charted()).toHaveLength(3);
  });

  test("answers null in the regular session without a chart", async () => {
    const t = await setup();
    const now = t.clock.now();
    recordSession(
      t.db,
      "US",
      session("America/New_York", now - 60_000, now + 60_000),
      now,
    );
    const hood = byId(await ask(t.m), "US:HOOD");
    expect(hood.extended).toBeNull();
    expect(hood.extended_reason).toBe(EXTENDED.open);
    expect(hood.opens).toBeNull();
    expect(hood.stale).toEqual([]);
    const res = await api(t.m)(
      new Request(
        "http://markets.test/api/v1/quotes?symbols=US:HOOD&extended=true",
      ),
    );
    const [rest] = ((await res.json()) as any).quotes;
    expect(rest.extended).toBeNull();
    expect(rest.extended_reason).toBe(EXTENDED.open);
    expect(rest.opens).toBeNull();
    expect(rest.stale).toEqual([]);
    expect(t.charted("HOOD")).toHaveLength(0);
  });

  test("past the deadline answers null with a timeout and fails nothing else", async () => {
    const held = gate();
    const t = await setup({
      hold: (url) =>
        chartSymbol(url) === "HOOD" && intraday(url) ? held.hold() : undefined,
    });
    const page = ask(t.m);
    await held.arrived;
    await t.clock.advance(CALL_MS);
    const items = await page;
    const hood = byId(items, "US:HOOD");
    expect(hood.extended).toBeNull();
    expect(hood.extended_reason).toBe(EXTENDED.timeout);
    expect(hood.stale).toEqual([]);
    expect(hood.price).toBe(HOOD_CLOSE);
    expect(byId(items, "XETRA:VWCE").extended_reason).toBe(EXTENDED.none);
    expect(byId(items, "XETRA:VWCE").stale).toEqual([]);
    held.release();
  });

  test.each([
    ["fails", false],
    ["is late", true],
  ])(
    "a listing without extended trading answers none when its chart %s",
    async (_, late) => {
      const held = gate();
      const t = await setup({
        window: OVERNIGHT,
        hold: (url) =>
          late && chartSymbol(url) === "VWCE.DE" && intraday(url)
            ? held.hold()
            : undefined,
      });
      if (!late) t.charts.delete("VWCE.DE");
      await t.client.spark(SYMBOLS);
      const page = ask(t.m);
      if (late) {
        await held.arrived;
        await t.clock.advance(CALL_MS);
      }
      const vwce = byId(await page, "XETRA:VWCE");
      expect(vwce.extended).toBeNull();
      expect(vwce.extended_reason).toBe(EXTENDED.none);
      expect(vwce.opens).toBeNull();
      expect(vwce.stale).toEqual([]);
      held.release();
    },
  );

  test("names the next regular open while closed, once the source does", async () => {
    const t = await setup({ window: PRE });
    await t.client.spark(SYMBOLS);
    const items = await ask(t.m);
    const hood = byId(items, "US:HOOD");
    expect(hood.extended).toEqual(HOOD_PRE);
    expect(hood.opens).toBe("2026-10-28T13:30:00Z");
    // the others trade by now, or never close
    for (const id of ["XETRA:VWCE", "CRYPTO:BTC-USD", "BVB:TLV"]) {
      expect(byId(items, id).opens).toBeNull();
    }
    const res = await api(t.m)(
      new Request(
        "http://markets.test/api/v1/quotes?symbols=US:HOOD&extended=true",
      ),
    );
    const [rest] = ((await res.json()) as any).quotes;
    expect(rest.opens).toBe(hood.opens);
    expect(t.charted("HOOD")).toHaveLength(1);
  });

  test("leaves signals, movers and rules on the regular price", async () => {
    const t = await setup();
    await t.client.spark(SYMBOLS);
    const tables = () =>
      ["quotes", "bars", "signals", "alerts"].map((table) =>
        t.db.query(`select * from ${table}`).all(),
      );
    const stored = tables();
    const plain = byId(await ask(t.m, {}), "US:HOOD");
    const asked = byId(await ask(t.m), "US:HOOD");
    expect(asked.extended).toEqual(HOOD);
    expect(tables()).toEqual(stored);
    const { extended, extended_reason, opens, stale, ...regular } = asked;
    expect(regular).toEqual((({ stale, ...rest }) => rest)(plain));
    const movers = JSON.parse(
      (
        await moversAnswer(
          t.m,
          parseMovers({ symbols: ["US:HOOD"], min_move_pct: 0 }),
        )
      ).content[0]!.text,
    );
    expect(movers.items[0].change).toBe(plain.change);
    // HOOD's extended price is under 92, its regular close is not
    const rule = JSON.parse(
      (
        await alertsEdit(
          t.m,
          ADMIN,
          parseAlertsEdit({
            action: "create",
            symbol: "US:HOOD",
            when: "price < 92",
            note: "below 92",
          }),
        )
      ).content[0]!.text,
    );
    expect(rule.alert.now[0]).toMatchObject({
      value: HOOD_CLOSE,
      holds: false,
    });
    expect(rule.triggered).toBeNull();
  });
});

function unpricedSinceClose(fx: Recorded): Recorded {
  const out = clone(fx);
  const result = out.body.chart.result[0];
  const end = result.meta.currentTradingPeriod.regular.end;
  const close = result.indicators.quote[0].close;
  result.timestamp.forEach((s: number, i: number) => {
    if (s >= end) close[i] = null;
  });
  return out;
}

const latestOf = (fx: Recorded) => {
  const at = Date.parse(fx.recordedAt);
  return latestExtended(parseIntraday(fx.body, at), at);
};

describe("the latest extended bar", () => {
  test("is today's last post bar in an answer holding the day before", async () => {
    const fx = await recorded(hoodChart());
    const result = fx.body.chart.result[0];
    const last = result.timestamp.length - 1;
    const close = result.indicators.quote[0].close[last];
    expect(latestOf(fx).extended).toEqual({
      session: "post",
      price: close,
      change: round(close - HOOD_CLOSE),
      change_percent: round(((close - HOOD_CLOSE) / HOOD_CLOSE) * 100),
      time: iso(result.timestamp[last] * 1000),
      source: "yahoo",
    });
  });

  test("is the day before's last post bar before today's pre window", async () => {
    const fx = clone(await recorded(hoodChart()));
    const result = fx.body.chart.result[0];
    const now = Date.parse("2026-10-27T07:30:00Z");
    const n = result.timestamp.filter((s: number) => s * 1000 <= now).length;
    result.timestamp = result.timestamp.slice(0, n);
    const quote = result.indicators.quote[0];
    for (const k of Object.keys(quote)) quote[k] = quote[k].slice(0, n);
    const answer = {
      ...parseIntraday(fx.body, now),
      time: Date.parse("2026-10-26T20:00:00Z"),
    };
    const read = latestExtended(answer, now);
    expect(read.extended?.session).toBe("post");
    expect(read.extended?.time).toBe("2026-10-26T23:59:00Z");
  });

  test("never reaches back to the previous day's post bars", async () => {
    const fx = await recorded(hoodChart());
    expect(latestOf(unpricedSinceClose(fx))).toEqual({
      extended: null,
      reason: EXTENDED.noPrice,
      opens: null,
    });
  });

  test("is none when no extended bar has a price since the close", async () => {
    const fx = await recorded(chartName("HOOD"));
    expect(latestOf(unpricedSinceClose(fx))).toEqual({
      extended: null,
      reason: EXTENDED.noPrice,
      opens: null,
    });
  });

  test("is the evening's last post bar after the post window", async () => {
    const fx = await recorded(hoodChart(OVERNIGHT));
    expect(latestOf(fx).extended).toEqual(HOOD_OVERNIGHT);
  });

  test.each([
    ["two-day", hoodChart(PRE)],
    ["one-day", chartName("HOOD", PRE)],
  ])(
    "is the last pre bar in the pre window, from a %s answer",
    async (_, name) => {
      expect(latestOf(await recorded(name)).extended).toEqual(HOOD_PRE);
    },
  );

  test.each([
    ["VWCE.DE", "post", POST],
    ["BTC-USD", "post", POST],
    ["TLV.RO", "post", POST],
    ["VWCE.DE", "pre", PRE],
    ["TLV.RO", "pre", PRE],
  ])(
    "is none for %s, which has no extended trading, in the %s window",
    async (symbol, _, window) => {
      expect(latestOf(await recorded(chartName(symbol, window))).reason).toBe(
        EXTENDED.none,
      );
    },
  );
});

const GSPC = "chart-gspc-1d-5m-overnight";

describe("the next open", () => {
  test("is the next regular start of a stock in its pre window", async () => {
    const fx = await recorded(hoodChart(PRE));
    const read = latestOf(fx);
    expect(read.extended).toEqual(HOOD_PRE);
    expect(read.opens).toBe("2026-10-28T13:30:00Z");
  });

  test("is named for an index with no pre or post trading", async () => {
    const fx = await recorded(GSPC);
    const now = Date.parse(fx.recordedAt);
    const answer = parseIntraday(fx.body, now);
    expect(answer.prePost).toBe(false);
    expect(latestExtended(answer, now)).toEqual({
      extended: null,
      reason: EXTENDED.none,
      opens: "2026-11-04T14:30:00Z",
    });
    expect(nextOpen(answer, now)).toBe("2026-11-04T14:30:00Z");
  });

  test("is null once the session start has passed", async () => {
    const fx = await recorded(GSPC);
    const answer = parseIntraday(fx.body, Date.parse(fx.recordedAt));
    const start = Date.parse("2026-11-04T14:30:00Z");
    expect(nextOpen(answer, start - 1)).toBe("2026-11-04T14:30:00Z");
    expect(nextOpen(answer, start)).toBeNull();
    expect(latestExtended(answer, start).opens).toBeNull();
  });

  test("is null when the answer holds no later regular window", async () => {
    for (const name of [
      hoodChart(),
      chartName("TLV.RO"),
      chartName("VWCE.DE"),
    ]) {
      expect(latestOf(await recorded(name)).opens).toBeNull();
    }
  });
});

describe("the extended points of a chart's day", () => {
  test("an older session answers none, with why", async () => {
    const t = await setup();
    await t.client.spark(SYMBOLS);
    // a session before the chart's two days
    const day = Date.parse("2026-10-23T14:00:00Z");
    storeIntraday(
      t.db,
      "US:HOOD",
      "America/New_York",
      [0, 1, 2].map((k) => ({ at: day + k * 300_000, close: 90 + k })),
      t.clock.now(),
    );
    const history = tools(t.m).find((x) => x.name === "history")!;
    const asked = { symbol: "US:HOOD", interval: "5m", extended: true };
    const SESSIONS = ((await call(t.m, history, asked)).content[0] as any).text;
    const old = { ...asked, from: "2026-10-23", to: "2026-10-23" };
    const r = await call(t.m, history, old);
    const body = JSON.parse((r.content[0] as any).text);
    expect(body.extended_points).toEqual([]);
    expect(body.extended_reason).toBe(EXTENDED.outside);
    // the recording names no hours of that day
    expect(body.extended_session).toBeNull();
    const res = await api(t.m)(
      new Request(
        `http://markets.test/api/v1/instruments/US:HOOD/bars?interval=5m&extended=true&from=${old.from}&to=${old.to}`,
      ),
    );
    expect(((await res.json()) as any).extended_reason).toBe(EXTENDED.outside);
    // the newest session holds the evening's points
    const newest = JSON.parse(SESSIONS);
    expect(newest.extended_points.length).toBeGreaterThan(0);
    expect(newest.extended_reason).toBeNull();
    // its day from the pre-market's start to the post-market's end
    expect(newest.extended_session).toEqual({
      start: "2026-10-27T08:00:00Z",
      end: "2026-10-28T00:00:00Z",
    });
  });

  test("a day's hours run from its pre window's start to its post window's end", async () => {
    const fx = await recorded(hoodChart());
    const answer = parseIntraday(fx.body, Date.parse(fx.recordedAt));
    expect(extendedHours(answer)).toEqual([
      {
        start: Date.parse("2026-10-26T08:00:00Z"),
        end: Date.parse("2026-10-27T00:00:00Z"),
      },
      {
        start: Date.parse("2026-10-27T08:00:00Z"),
        end: Date.parse("2026-10-28T00:00:00Z"),
      },
    ]);
    // a missing window keeps the regular edge on its side
    const { pre, regular } = answer.windows;
    const noPost = {
      ...answer,
      windows: { pre, regular, post: [] },
    };
    expect(extendedHours(noPost).at(-1)).toEqual({
      start: Date.parse("2026-10-27T08:00:00Z"),
      end: Date.parse("2026-10-27T20:00:00Z"),
    });
    // a listing without pre or post trading has none, whatever its windows
    expect(extendedHours({ ...answer, prePost: false })).toEqual([]);
  });

  test("are the last close of each 5 minutes, pre and post only, in order", async () => {
    const fx = await recorded(hoodChart());
    const at = Date.parse(fx.recordedAt);
    const answer = parseIntraday(fx.body, at);
    const points = extendedPoints(answer);
    expect(points.length).toBeGreaterThan(0);
    const { pre, regular, post } = answer.windows;
    const inside = (ws: typeof pre, t: number) =>
      ws.some((w) => t >= w.start && t < w.end);
    for (const [i, p] of points.entries()) {
      expect(p.at % (5 * 60_000)).toBe(0);
      if (i > 0) expect(p.at).toBeGreaterThan(points[i - 1]!.at);
      expect(inside(regular, p.at)).toBe(false);
      expect(inside(p.session === "pre" ? pre : post, p.at)).toBe(true);
    }
    // a bucket holds its last minute's close
    const last = points.at(-1)!;
    const rows = answer.rows.filter(
      (r) => r.close !== null && r.at >= last.at && r.at < last.at + 300_000,
    );
    expect(last.close).toBe(rows.at(-1)!.close!);
  });

  test("are none for a listing without extended trading", async () => {
    const fx = await recorded(hoodChart());
    const answer = { ...parseIntraday(fx.body, Date.now()), prePost: false };
    expect(extendedPoints(answer)).toEqual([]);
  });
});

const until = (t: { m: Markets }) => t.m.extended.get("US:HOOD")!.until;
const at = (time: string) => Date.parse(time);

describe("the extended cache", () => {
  test("holds an answer read after every window until the next pre start", async () => {
    const t = await setup({ window: OVERNIGHT });
    await t.client.spark(SYMBOLS);
    await ask(t.m);
    expect(t.charted("HOOD")).toHaveLength(1);
    expect(until(t)).toBe(at("2026-10-28T08:00:00Z"));
    while (t.clock.now() + t.m.quoteEveryMs < until(t)) {
      await t.clock.advance(t.m.quoteEveryMs);
      expect(byId(await ask(t.m), "US:HOOD").extended).toEqual(HOOD_OVERNIGHT);
    }
    expect(t.charted("HOOD")).toHaveLength(1);
    await t.clock.advance(until(t) - t.clock.now());
    await ask(t.m);
    expect(t.charted("HOOD")).toHaveLength(2);
  });

  test.each([
    ["post", POST],
    ["pre", PRE],
  ])(
    "keeps an answer read in the %s window to the end of its quote period",
    async (_, window) => {
      const t = await setup({ window });
      await t.client.spark(SYMBOLS);
      await ask(t.m);
      const q = t.m.quoteEveryMs;
      expect(until(t)).toBe((Math.floor(t.clock.now() / q) + 1) * q);
      await t.clock.advance(until(t) - t.clock.now() - 1);
      await ask(t.m);
      expect(t.charted("HOOD")).toHaveLength(1);
      await t.clock.advance(1);
      await ask(t.m);
      expect(t.charted("HOOD")).toHaveLength(2);
    },
  );

  test("keeps the quote period across a pre span with no new day", async () => {
    const t = await setup({ window: OVERNIGHT });
    await t.client.spark(SYMBOLS);
    await ask(t.m);
    expect(until(t)).toBe(at("2026-10-28T08:00:00Z"));
    await t.clock.advance(until(t) - t.clock.now());
    await ask(t.m);
    expect(until(t)).toBe(at("2026-10-28T08:00:00Z") + t.m.quoteEveryMs);
    expect(t.charted("HOOD")).toHaveLength(2);
  });

  test("holds an hour outside the pre span of a day with no new session", async () => {
    const fx = await recorded(hoodChart(OVERNIGHT));
    const answer = parseIntraday(fx.body, at("2026-10-29T15:00:00Z"));
    expect(heldUntil(answer, 5 * 60_000)).toBe(at("2026-10-29T16:00:00Z"));
  });

  test("keeps the quote period for one period after the post window ends", async () => {
    const fx = await recorded(hoodChart(POST));
    const q = 5 * 60_000;
    const late = parseIntraday(fx.body, at("2026-10-28T00:00:10Z"));
    expect(heldUntil(late, q)).toBe(at("2026-10-28T00:05:00Z"));
    const settled = parseIntraday(fx.body, at("2026-10-28T00:05:00Z"));
    expect(heldUntil(settled, q)).toBe(at("2026-10-28T08:00:00Z"));
  });

  test("holds a missed day's answer no later than the next pre start", async () => {
    const fx = await recorded(hoodChart(OVERNIGHT));
    const answer = parseIntraday(fx.body, at("2026-10-29T07:30:00Z"));
    expect(heldUntil(answer, 5 * 60_000)).toBe(at("2026-10-29T08:00:00Z"));
  });

  test.each([
    [
      "autumn",
      "2026-10-30T08:00:00Z",
      "2026-10-31T08:00:00Z",
      "2026-11-01T09:00:00Z",
    ],
    [
      "spring",
      "2027-03-12T09:00:00Z",
      "2027-03-13T09:00:00Z",
      "2027-03-14T08:00:00Z",
    ],
  ])(
    "steps across the %s clock change at the same wall time",
    (_, start, after, next) => {
      expect(preStarts("America/New_York", at(start), at(after)).next).toBe(
        at(next),
      );
    },
  );

  test("keeps the quote period for an answer with no pre window", async () => {
    const fx = await recorded(hoodChart(OVERNIGHT));
    const answer = parseIntraday(fx.body, at(fx.recordedAt));
    const q = 5 * 60_000;
    const periodEnd = (Math.floor(answer.fetchedAt / q) + 1) * q;
    expect(heldUntil(answer, q)).toBe(at("2026-10-28T08:00:00Z"));
    const noPre = { ...answer, windows: { ...answer.windows, pre: [] } };
    expect(heldUntil(noPre, q)).toBe(periodEnd);
  });

  test.each([
    ["an index named its next open", GSPC, "2026-11-04T14:30:00Z"],
    [
      "a listing after its post window",
      chartName("VWCE.DE"),
      "2026-10-28T06:00:00Z",
    ],
    [
      "a listing with an empty pre window",
      chartName("TLV.RO"),
      "2026-10-28T08:00:00Z",
    ],
  ])(
    "holds the answer of %s without extended trading until it can change",
    async (_, name, next) => {
      const fx = await recorded(name);
      const answer = parseIntraday(fx.body, at(fx.recordedAt));
      expect(answer.prePost).toBe(false);
      expect(heldUntil(answer, 5 * 60_000)).toBe(at(next));
    },
  );

  test("holds an hour for a listing without extended trading in a pre span with no new day", async () => {
    const fx = await recorded(GSPC);
    // Saturday, inside the pre span of a Wednesday answer
    const answer = parseIntraday(fx.body, at("2026-11-07T10:00:00Z"));
    expect(heldUntil(answer, 5 * 60_000)).toBe(at("2026-11-07T11:00:00Z"));
  });

  test.each([
    [chartName("TLV.RO"), "2026-10-31T08:30:00Z", "2026-11-01T08:00:00Z"],
    [chartName("TLV.RO"), "2026-11-01T12:00:00Z", "2026-11-02T08:00:00Z"],
    [
      "chart-n225-1d-5m-overnight",
      "2026-11-04T09:19:24Z",
      "2026-11-05T00:00:00Z",
    ],
    [
      "chart-n225-1d-5m-overnight",
      "2026-11-07T01:00:00Z",
      "2026-11-08T00:00:00Z",
    ],
  ])(
    "holds %s, whose pre window is empty, read at %s to the next pre start",
    async (name, now, next) => {
      const answer = parseIntraday((await recorded(name)).body, at(now));
      expect(answer.prePost).toBe(false);
      expect(heldUntil(answer, 5 * 60_000)).toBe(at(next));
    },
  );

  test("keeps the quote period for a listing without extended trading while its session is live", async () => {
    const fx = await recorded(GSPC);
    const q = 5 * 60_000;
    const live = parseIntraday(fx.body, at("2026-11-04T15:00:02Z"));
    expect(heldUntil(live, q)).toBe(at("2026-11-04T15:05:00Z"));
    // the post window has no bars, so one period past the close settles it
    const settled = parseIntraday(fx.body, at("2026-11-04T21:05:00Z"));
    expect(heldUntil(settled, q)).toBe(at("2026-11-05T09:00:00Z"));
  });

  test("never keeps a failed read", async () => {
    const t = await setup({ window: OVERNIGHT });
    // another listing's answer fails the read without pausing the source
    const other = clone(t.charts.get("HOOD")!);
    other.body.chart.result[0].meta.symbol = "OTHER";
    t.charts.set("HOOD", other);
    await t.client.spark(SYMBOLS);
    const hood = byId(await ask(t.m), "US:HOOD");
    expect(hood.extended_reason).toBe(EXTENDED.failed);
    expect(hood.stale).toEqual([]);
    expect(t.m.extended.has("US:HOOD")).toBe(false);
    await ask(t.m);
    expect(t.charted("HOOD")).toHaveLength(2);
  });

  test("in the regular session, one read holds the day's pre-market to the close", async () => {
    const t = await setup({ window: OPEN });
    const answer = parseIntraday(t.charts.get("HOOD")!.body, t.clock.now());
    const regular = answer.windows.regular.find(
      (w) => t.clock.now() >= w.start && t.clock.now() < w.end,
    )!;
    const pre = answer.windows.pre.find((w) => w.end === regular.start)!;
    recordSession(
      t.db,
      "US",
      session("America/New_York", regular.start, regular.end),
      t.clock.now(),
    );
    const hood = readInstrument(t.db, "US:HOOD")!;
    const read = () => readExtendedPoints(t.m, hood, t.clock.now() + CALL_MS);
    const today = (await read()).points.filter((p) => p.at >= pre.start);
    expect(today.length).toBeGreaterThan(0);
    for (const p of today) {
      expect(p.session).toBe("pre");
      expect(p.at).toBeLessThan(pre.end);
    }
    expect(t.charted("HOOD")).toHaveLength(1);
    // later in the session: the held answer, no fetch
    await t.clock.advance(3 * t.m.quoteEveryMs);
    expect((await read()).points.length).toBeGreaterThan(0);
    expect(t.charted("HOOD")).toHaveLength(1);
    // the quote's extended price stays off while the session trades
    const quoted = byId(await ask(t.m), "US:HOOD");
    expect(quoted.extended).toBeNull();
    expect(quoted.extended_reason).toBe(EXTENDED.open);
    expect(t.charted("HOOD")).toHaveLength(1);
    // past the close the held answer is over
    await t.clock.advance(regular.end - t.clock.now() + 60_000);
    await read();
    expect(t.charted("HOOD")).toHaveLength(2);
  });

  test("a read at the open holds one quote period, for the pre-market's last bar", async () => {
    const fx = await recorded(hoodChart(OPEN));
    const period = 5 * 60_000;
    const late = parseIntraday(fx.body, Date.parse(fx.recordedAt));
    const regular = late.windows.regular.find(
      (w) => late.fetchedAt >= w.start && late.fetchedAt < w.end,
    )!;
    expect(heldOpen(late, period)).toBe(regular.end);
    const early = parseIntraday(fx.body, regular.start + 30_000);
    expect(heldOpen(early, period)).toBe(regular.start + period);
  });

  test("answers the chart's points from the held answer without a fetch", async () => {
    const t = await setup({ window: OVERNIGHT });
    await t.client.spark(SYMBOLS);
    await ask(t.m);
    const { points: held, hours } = t.m.extended.get("US:HOOD")!;
    expect(held.length).toBeGreaterThan(0);
    expect(hours.length).toBeGreaterThan(0);
    await t.clock.advance(3 * t.m.quoteEveryMs);
    const hood = readInstrument(t.db, "US:HOOD")!;
    const points = await readExtendedPoints(t.m, hood, t.clock.now() + CALL_MS);
    expect(points).toEqual({ points: held, hours, reason: null });
    expect(t.charted("HOOD")).toHaveLength(1);
  });
});

describe("a live row's kind in answers", () => {
  const tool = async (m: Markets, name: string, args: object) => {
    const t = tools(m).find((x) => x.name === name)!;
    return JSON.parse(((await call(m, t, args)).content[0] as any).text);
  };

  test("is close once its market closed, live while it trades, crypto always live", async () => {
    const t = await setup();
    const kinds = async () => {
      const items = await ask(t.m, {});
      return Object.fromEntries(
        ["US:HOOD", "CRYPTO:BTC-USD"].map((id) => [
          id,
          [
            byId(items, id).signals.daily?.kind,
            byId(items, id).signals.weekly?.kind,
          ],
        ]),
      );
    };
    expect((await kinds())["US:HOOD"]![0]).toBe("close");
    expect((await kinds())["CRYPTO:BTC-USD"]![0]).toBe("live");
    const hood = await tool(t.m, "history", { symbol: "US:HOOD" });
    const last = hood.bars.at(-1);
    expect(last.final).toBe(false);
    expect(last.signals.kind).toBe("close");
    // the session open again: the same row is live
    const now = t.clock.now();
    recordSession(
      t.db,
      "US",
      session("America/New_York", now - 60_000, now + 60_000),
      now,
    );
    expect((await kinds())["US:HOOD"]![0]).toBe("live");
  });
});

// recorded on the first US overnight session: Sunday night in New York,
// two reads with the market overnight and one in the pre window after them
const NIGHT_0230 = "night-0230";
const NIGHT_0700 = "night-0700";
const NIGHT_PRE = "night-pre-1000";
const NIGHT_LISTINGS = [
  { id: "US:HOOD", symbol: "HOOD", exchange: "NMS" },
  { id: "US:AAPL", symbol: "AAPL", exchange: "NMS" },
  { id: "US:KO", symbol: "KO", exchange: "NYQ" },
];
const NIGHT_IDS = NIGHT_LISTINGS.map((l) => l.id);
const quoted = (url: URL) => url.pathname === "/v7/finance/quote";

async function nightSetup(start: string) {
  const at = { window: start };
  const edits: {
    chart?: (symbol: string, fx: Recorded) => Recorded;
    quote?: (fx: Recorded) => Recorded;
  } = {};
  const fail = {
    quote: 0,
    status: 500,
    hold: null as null | (() => Promise<undefined>),
  };
  const yahooAuth = yahooSession();
  const f = fakeFetch(async (url, headers) => {
    const symbol = chartSymbol(url);
    if (symbol !== null && intraday(url)) {
      const fx = await recorded(
        `chart-${symbol.toLowerCase()}-2d-1m-prepost-${at.window}`,
      );
      return edits.chart?.(symbol, fx) ?? fx;
    }
    if (quoted(url)) {
      if (fail.hold !== null) return fail.hold();
      if (fail.quote > 0) {
        fail.quote--;
        return fail.status === 401
          ? recorded("quotesummary-no-crumb")
          : { recordedAt: "", status: fail.status, headers: {}, body: "{}" };
      }
      const fx = await recorded(`quote-v7-overnight-${at.window}`);
      return edits.quote?.(fx) ?? fx;
    }
    return yahooAuth.answer(url, headers);
  });
  const first = await recorded(`quote-v7-overnight-${start}`);
  const clock = fakeClock(Date.parse(first.recordedAt));
  const { db } = open(":memory:", clock);
  for (const l of NIGHT_LISTINGS) {
    upsertInstrument(
      db,
      {
        market: "US",
        symbol: l.symbol,
        source: "yahoo",
        sourceSymbol: l.symbol,
        exchange: l.exchange,
        name: l.symbol,
        type: "EQUITY",
        currency: "USD",
        unit: "per_share",
        zone: "America/New_York",
      },
      clock.now(),
    );
    // read and stored, so a quote fetches nothing inline
    db.query(
      `insert into bars (instrument, interval, date, open, high, low, close,
         volume, final, fetched_at) values (?, '1d', '2026-12-04', 90, 90, 90, 90, 1000, 1, ?)`,
    ).run(`US:${l.symbol}`, clock.now());
  }
  markRead(db, NIGHT_IDS, clock.now());
  const m: Markets = markets({
    db,
    clock,
    writer: writer(db),
    yahoo: yahoo({ clock, fetch: f.fetch }),
    fred: null,
    log: silent,
  });
  const instruments = NIGHT_IDS.map((id) => readInstrument(db, id)!);
  const read = async (whileOpen = false) =>
    Object.fromEntries(
      await readExtended(m, instruments, clock.now() + CALL_MS, whileOpen),
    );
  const charted = () => f.urls.filter(intraday);
  const asked = () => f.urls.filter(quoted);
  // the chart's own read at the recording's time, before any overnight
  const chartOnly = async (symbol: string, window = at.window) => {
    const fx = await recorded(
      `chart-${symbol.toLowerCase()}-2d-1m-prepost-${window}`,
    );
    const answer = parseIntraday(fx.body, clock.now());
    return latestExtended(answer, clock.now());
  };
  return {
    at,
    edits,
    fail,
    clock,
    db,
    m,
    read,
    charted,
    asked,
    chartOnly,
    session: yahooAuth,
  };
}

// Yahoo's overnight price and time, against the chart's regular price
const overnight = (price: number, regular: number, seconds: number) => ({
  session: "overnight" as const,
  price,
  change: round(price - regular),
  change_percent: round(((price - regular) / regular) * 100),
  time: iso(seconds * 1000),
  source: "yahoo" as const,
});
const AT_0230 = {
  "US:HOOD": overnight(68.48, 69.06, 1796610816),
  "US:AAPL": overnight(345.51, 345.87, 1796610790),
  "US:KO": overnight(95.77, 95.72, 1796610513),
};
const AT_0700 = {
  "US:HOOD": overnight(69.36, 69.06, 1796626834),
  "US:AAPL": overnight(345.18, 345.87, 1796626870),
  "US:KO": overnight(95.89, 95.72, 1796626219),
};

const quoteItems = (fx: Recorded): any[] => fx.body.quoteResponse.result;

describe("quote extended overnight", () => {
  test("answers Yahoo's overnight trade while the chart holds no window", async () => {
    const t = await nightSetup(NIGHT_0230);
    const reads = await t.read();
    for (const [id, expected] of Object.entries(AT_0230)) {
      expect(reads[id]!.extended).toEqual(expected);
      expect(reads[id]!.reason).toBeNull();
      // the next open as the chart named it
      expect(reads[id]!.opens).toBe((await t.chartOnly(id.slice(3))).opens);
    }
    // one v7 call for every listing, on the session
    expect(t.asked()).toHaveLength(1);
    const url = t.asked()[0]!;
    expect(url.hostname).toBe("query1.finance.yahoo.com");
    expect(url.searchParams.get("symbols")!.split(",").sort()).toEqual([
      "AAPL",
      "HOOD",
      "KO",
    ]);
    // as recorded: the list's commas written as they are
    expect(url.search).toStartWith(
      `?symbols=${NIGHT_LISTINGS.map((l) => l.symbol).join(",")}&overnightPrice=true&crumb=`,
    );
    expect(url.searchParams.get("crumb")).toStartWith(CRUMB);
    // the chart's read is held as it was
    expect(t.m.extended.get("US:HOOD")!.read).toEqual(
      await t.chartOnly("HOOD"),
    );
  });

  test("the quotes route answers it as its spec says", async () => {
    const t = await nightSetup(NIGHT_0230);
    const res = await api(t.m)(
      new Request(
        `http://markets.test/api/v1/quotes?symbols=${NIGHT_IDS.join(",")}&extended=true`,
      ),
    );
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(
      validate(body, answerSchema(spec, "GET", "/quotes", 200)!, spec),
    ).toEqual([]);
    for (const [id, expected] of Object.entries(AT_0230)) {
      expect(byId(body.quotes, id).extended).toEqual(expected);
    }
  });

  test("moves with Yahoo's price while the chart read is held", async () => {
    const t = await nightSetup(NIGHT_0230);
    await t.read();
    await t.read();
    await Promise.all([t.read(), t.read()]);
    // one v7 call in a quote period, however many quotes
    expect(t.asked()).toHaveLength(1);
    t.at.window = NIGHT_0700;
    await t.clock.advance(t.m.quoteEveryMs);
    const later = await t.read();
    // the charts are held, the overnight quote is asked again
    expect(t.charted()).toHaveLength(3);
    expect(t.asked()).toHaveLength(2);
    for (const [id, expected] of Object.entries(AT_0700)) {
      expect(later[id]!.extended).toEqual(expected);
      expect(later[id]!.extended).not.toEqual(
        AT_0230[id as keyof typeof AT_0230],
      );
    }
  });

  test("a call overlapping one in flight joins it", async () => {
    const t = await nightSetup(NIGHT_0230);
    // the charts first, so both calls reach the v7 quote together
    await t.read(true);
    const hood = readInstrument(t.db, "US:HOOD")!;
    const [all, one] = await Promise.all([
      t.read(),
      readExtended(t.m, [hood], t.clock.now() + CALL_MS),
    ]);
    expect(t.asked()).toHaveLength(1);
    expect(all["US:HOOD"]!.extended).toEqual(AT_0230["US:HOOD"]);
    expect(one.get("US:HOOD")!.extended).toEqual(AT_0230["US:HOOD"]);
  });

  test("is not asked without extended or for crypto", async () => {
    const t = await nightSetup(NIGHT_0230);
    const res = await api(t.m)(
      new Request(
        `http://markets.test/api/v1/quotes?symbols=${NIGHT_IDS.join(",")}`,
      ),
    );
    expect(res.status).toBe(200);
    expect(t.asked()).toHaveLength(0);
    expect(t.session.issued()).toBe(0);
    upsertInstrument(
      t.db,
      {
        market: "CRYPTO",
        symbol: "BTC-USD",
        source: "yahoo",
        sourceSymbol: "BTC-USD",
        exchange: "CCC",
        name: "BTC-USD",
        type: "CRYPTOCURRENCY",
        currency: "USD",
        unit: "per_unit",
        zone: "UTC",
      },
      t.clock.now(),
    );
    const btc = readInstrument(t.db, "CRYPTO:BTC-USD")!;
    const reads = await readExtended(t.m, [btc], t.clock.now() + CALL_MS);
    expect(reads.get(btc.id)!.reason).toBe(EXTENDED.none);
    expect(t.asked()).toHaveLength(0);
  });

  test("answers the later recording's overnight trade", async () => {
    const t = await nightSetup(NIGHT_0700);
    const reads = await t.read();
    for (const [id, expected] of Object.entries(AT_0700)) {
      expect(reads[id]!.extended).toEqual(expected);
      // the chart names the day's open by now
      expect(reads[id]!.opens).toBe("2026-12-07T14:30:00Z");
    }
  });

  test("in the pre window answers the chart's pre bar and asks no v7 quote", async () => {
    const t = await nightSetup(NIGHT_PRE);
    const reads = await t.read();
    for (const l of NIGHT_LISTINGS) {
      const chart = await t.chartOnly(l.symbol);
      expect(chart.extended?.session).toBe("pre");
      expect(reads[l.id]).toEqual(chart);
    }
    expect(t.asked()).toHaveLength(0);
    expect(t.session.issued()).toBe(0);
  });

  test.each([
    [
      "a state other than overnight",
      (q: any) => {
        q.marketState = "CLOSED";
      },
    ],
    [
      "a trade no newer than the last post bar",
      (q: any) => {
        q.overnightMarketTime = 1796432399;
      },
    ],
    [
      "no overnight price",
      (q: any) => {
        delete q.overnightMarketPrice;
      },
    ],
  ])("keeps the chart's read on %s", async (_, edit) => {
    const t = await nightSetup(NIGHT_0230);
    t.edits.quote = (fx) => {
      const out = clone(fx);
      for (const q of quoteItems(out)) if (q.symbol === "HOOD") edit(q);
      return out;
    };
    const reads = await t.read();
    expect(reads["US:HOOD"]).toEqual(await t.chartOnly("HOOD"));
    expect(reads["US:HOOD"]!.extended?.session).toBe("post");
    expect(reads["US:AAPL"]!.extended).toEqual(AT_0230["US:AAPL"]);
  });

  test("a listing missing or malformed in the answer keeps the chart's read", async () => {
    const t = await nightSetup(NIGHT_0230);
    t.edits.quote = (fx) => {
      const out = clone(fx);
      const items = quoteItems(out).filter((q) => q.symbol !== "KO");
      out.body.quoteResponse.result = items.map((q) =>
        q.symbol === "HOOD" ? "not a quote" : q,
      );
      return out;
    };
    const reads = await t.read();
    expect(reads["US:HOOD"]).toEqual(await t.chartOnly("HOOD"));
    expect(reads["US:KO"]).toEqual(await t.chartOnly("KO"));
    expect(reads["US:AAPL"]!.extended).toEqual(AT_0230["US:AAPL"]);
    // held for the period whatever it answered
    await t.read();
    expect(t.asked()).toHaveLength(1);
  });

  test.each([
    ["fails", 500, 2, 1],
    ["is refused twice", 401, 4, 2],
  ])(
    "a v7 call that %s keeps the charts' reads and is held for its period",
    async (_, status, failures, calls) => {
      const t = await nightSetup(NIGHT_0230);
      t.fail.quote = failures;
      t.fail.status = status;
      const reads = await t.read();
      for (const l of NIGHT_LISTINGS) {
        expect(reads[l.id]).toEqual(await t.chartOnly(l.symbol));
        expect(reads[l.id]!.extended).not.toBeNull();
      }
      // one attempt a period, however many quotes
      const again = await t.read();
      expect(again["US:HOOD"]).toEqual(reads["US:HOOD"]!);
      expect(t.asked()).toHaveLength(calls);
      t.fail.quote = 0;
      await t.clock.advance(t.m.quoteEveryMs);
      const next = await t.read();
      expect(next["US:HOOD"]!.extended).toEqual(AT_0230["US:HOOD"]);
      expect(t.asked()).toHaveLength(calls + 1);
    },
  );

  test("an error body is a failed call, an unauthorized one a refused session", () => {
    const body = (code: string) => ({
      finance: { result: null, error: { code, description: "" } },
    });
    expect(() => parseOvernight(body("Unauthorized"), 0)).toThrow(
      "unauthorized",
    );
    expect(() => parseOvernight(body("Internal"), 0)).toThrow("quote error");
  });

  test("a refused session is asked again once", async () => {
    const t = await nightSetup(NIGHT_0230);
    t.fail.quote = 1;
    t.fail.status = 401;
    const reads = await t.read();
    for (const [id, expected] of Object.entries(AT_0230)) {
      expect(reads[id]!.extended).toEqual(expected);
    }
    expect(t.asked()).toHaveLength(2);
    expect(t.session.issued()).toBe(2);
  });

  test("a v7 call past the deadline keeps the charts' reads", async () => {
    const t = await nightSetup(NIGHT_0230);
    const held = gate();
    t.fail.hold = () => held.hold();
    const page = t.read();
    await held.arrived;
    await t.clock.advance(CALL_MS);
    const reads = await page;
    for (const l of NIGHT_LISTINGS) {
      expect(reads[l.id]).toEqual(await t.chartOnly(l.symbol));
    }
    held.release();
  });

  test("is not asked for a chart's points, a listing without extended trading, or in the regular session", async () => {
    const t = await nightSetup(NIGHT_0230);
    await t.read(true);
    expect(t.asked()).toHaveLength(0);
    const flat = await nightSetup(NIGHT_0230);
    flat.edits.chart = (_, fx) => {
      const out = clone(fx);
      out.body.chart.result[0].meta.hasPrePostMarketData = false;
      return out;
    };
    const reads = await flat.read();
    expect(reads["US:HOOD"]!.extended).toBeNull();
    expect(reads["US:HOOD"]!.reason).toBe(EXTENDED.none);
    expect(flat.asked()).toHaveLength(0);
    const open = await nightSetup(NIGHT_0230);
    const now = open.clock.now();
    recordSession(
      open.db,
      "US",
      session("America/New_York", now - 60_000, now + 60_000),
      now,
    );
    expect((await open.read())["US:HOOD"]!.reason).toBe(EXTENDED.open);
    expect(open.asked()).toHaveLength(0);
  });

  test("writes nothing and leaves the held chart read as it was", async () => {
    const t = await nightSetup(NIGHT_0230);
    const tables = () =>
      ["quotes", "bars", "signals", "intraday"].map((table) =>
        t.db.query(`select * from ${table}`).all(),
      );
    const before = tables();
    await t.read();
    expect(tables()).toEqual(before);
    const hood = readInstrument(t.db, "US:HOOD")!;
    const points = await readExtendedPoints(t.m, hood, t.clock.now() + CALL_MS);
    // the chart's points as held, and no v7 call for them
    expect(points.points).toEqual(t.m.extended.get("US:HOOD")!.points);
    expect(t.m.extended.get("US:HOOD")!.read).toEqual(
      await t.chartOnly("HOOD"),
    );
    expect(t.asked()).toHaveLength(1);
  });
});
