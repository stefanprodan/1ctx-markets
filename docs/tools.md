# Tools

Governs the Model Context Protocol (MCP) tools: `src/server/mcp.ts`,
`src/server/instructions.ts`, `src/tools/index.ts`,
`src/tools/schema.ts`, and `answer.ts`, `args.ts`, `markets.ts`,
`targets.ts`, `quote.ts`, `extended.ts`, `history.ts`, `search.ts`,
`movers.ts`, `screen.ts` and `sets.ts` under `src/operations/`. Each
area's own tools are in its doc.

## The MCP endpoint

- **The handler is stateless: a new `McpServer` per request**
  (`mcpHandler()`), so no tool may keep per-session state. A new tool
  is added to `tools()` in `src/tools/index.ts`.
- **The caller rides in `authInfo`**: the router passes the key's name
  and its portfolio, alerts, profile, analysis and trade plans access as
  the scopes `portfolio:<access>`, `alerts:<access>`,
  `profile:<access>`, `analysis:<access>` and `trade_plans:<access>`
  (`whoOf()` in `src/server/http.ts`, `Who` in `src/operations/who.ts`),
  the factory registers the tools with it, and a tool that needs it
  reads it from its second argument; a tool that needs none ignores it.
- **A key lists only the tools its access opens** (`tools(m, opens)`,
  built once per access in `registerTools()`): no alerts tool for alerts
  access `none`, `alerts` for `read`, `alerts_edit` too for `write`, no
  portfolio tool for portfolio access `none`, only the
  `portfolio` read for `read`, and the write tools for `write`; the same
  for the profile, `profile` for `read`, `profile_edit` too for `write`,
  the analysis, `analysis` for `read`, `analysis_edit` too for
  `write`, and the trade plans, `trade_plans` for `read`,
  `trade_plans_edit` too for `write`. The list is cached per
  combination of all five, so the cache key names each.
  An agent shown a write it would be refused tries it, and a read-only
  key must be read-only to the agent too. The call-time check stays,
  since a client may hold an older list; a tool no longer listed answers
  the SDK's "Tool … not found".
- **SDK errors are logged with type and code only**
  (`sdkErrorFields()`), since an SDK message can quote the request.

## Server instructions

- **One text sent on initialize, per key** (`instructions()`), says
  which tool answers what and what holds across tools, and names only
  the tools the key lists: the alerts line goes for alerts access `none`
  and names `alerts_edit` only for `write`,
  the portfolio line for portfolio access `none`, and its writes and
  `portfolio_setup` for `read`; the profile line comes only for a key
  that lists `profile`, and the analysis line, second after quote's,
  only for a key that lists `analysis`: a view on a symbol, not a price
  or move, reads its note first, so no price or bar question reads one.
  The trade plans line comes only for a key that lists `trade_plans`:
  the owner's plans for a symbol, which `quote` names, intent and never
  an order. It never names `profile_edit`, `analysis_edit` or
  `trade_plans_edit`, for want of room:
  each read tool's description names its edit tool for a write key. A
  client may list a tool by one line and cuts its description
  (below), so guidance across tools lives here; never repeat a
  description's argument list.
- **At most `INSTRUCTIONS_BYTES` (4,096 bytes) at every access level**,
  the key with every access at write the longest, ASCII only. The cap
  follows Claude Code's, which cuts server instructions at 4,096
  characters from the end; OpenAI advises the key details in the first
  512, so the routing leads. A new line pushes an old one out, or the
  cap is raised as a choice in review. Every line changes what an agent
  does; nothing that dates (symbol lists, dates, prices).
- **Routing first, what the server does not hold last**, so a cut drops
  the least. No one's holding, market, country, currency or default
  symbol: the text goes to every user.
- **`test/instructions.test.ts` holds it to that** for each access
  level, and every access combination for the cap: under the cap and
  ASCII, the groups in order, every listed tool named but
  `profile_edit`, `analysis_edit` and `trade_plans_edit`, `analysis`
  second or not at all, the trade plans line only with access,
  every backticked name a listed tool, its argument or a listed answer
  field, and a deny list. Whether those fields are still
  answered is left to review.

## The answer contract

- **Every answer is one JSON text part** (`textResult()`,
  `errorResult()` in `answer.ts`). Clients render a second part or a
  structured result differently, and 1ctx (an agent workspace, this
  server's first MCP client) reads the first text part only.
- **A page fits 32 KiB twice: its text, and the result serialized
  plus the JSON-RPC envelope** (`PAGE_BYTES`, `fits()`). Codex has the
  smallest limit of the clients 1ctx supports, used with untouched
  defaults. Measure bytes, never characters: escapes grow inside the
  result's JSON.
- **Pages hold whole items** (`fitPage()`), the list as the object's
  last field; one item too large alone throws `PageOverflow`. Never
  cut text inside an item; shorten what an item holds instead.
- **A cursor is bound to the arguments it continues**: `cursor()`
  appends a digest of the arguments without `next`, and `readCursor()`
  refuses it with other arguments (`bad_arguments`). quote binds its
  `benchmark` only when one is given, so a cursor without one stays
  valid. The position is the next offset, the rows already shown
  (movers, screen, holdings), the next bar's date (history), the next
  point's `at` with its bounds (history's `5m`) or the next alert id
  (the alerts list), or the last trigger id shown (the alerts history).
- **movers, screen and portfolio holdings page a fresh view by the
  rows shown**: each call reads and ranks again, and the cursor holds a
  6-character tag of each row shown (`tagOf()`: an instrument's id, a
  holding's `keyOf`, `err:<input>` for an error row with none), so a
  symbol unavailable on one page and matched on the next is not shown
  again, and a move between pages neither repeats nor skips a row;
  `counts` cover every page. A row is dropped only when its tag is
  unique in the new list (`notShown()`): a collision repeats a row,
  never hides one. A row that stopped matching just ends the walk
  sooner. The cursor grows by
  seven characters a row, so movers' and screen's `next` cap fits two
  tags a symbol (`MAX_SET_NEXT`).
- **An error is a result with `isError`, in the same one-part form**,
  cut to `error` and a 1,024-character message when too long. An
  `ArgError` answers `bad_arguments`; any other throw is logged and
  answered `internal` "internal error", since a thrown message can
  quote a source (`call()` in `src/tools/index.ts`).
- **A symbol's failure is an item, not the call's.** quote, movers and
  screen answer per-symbol errors as items with fixed messages
  (`ERRORS`, `itemError()` in `targets.ts`). history fails as a whole
  when its symbol fails; a failed benchmark is an error inside
  `relative`, and fails a screen call.
- **Numbers are rounded on the way out**: `round()` (6 significant
  digits) for signals and changes, `price()` (8) for bar prices, which
  drops Yahoo's single-precision noise and keeps a crypto price's
  cents (`src/market/format.ts`). Quote prices go out as the source
  sent them. Times are UTC to the second (`iso()`).

## Arguments

- **Each tool checks its own arguments**: the MCP schemas use a
  permissive validator (`permissive`), so an error names the argument
  in the tool's words. Schemas set `additionalProperties: false` and
  `fields()` refuses an unknown argument rather than ignoring it.
- **Arguments are checked before anything is resolved or fetched.**
  A symbol is 1 to 100 characters (`MAX_SYMBOL`), a list 1 to 100
  symbols (`MAX_SYMBOLS`), a date `YYYY-MM-DD`. Text quoted back in an
  error is cut at 64 characters (`quoted()`).
- **A write argument's number, id or true/false may come as text.**
  Some clients send a number as text, so the portfolio tools, the
  alerts tools, the profile and analysis tools' `revision` and the trade
  plans tools' `id` and `revision` read `"1"`, `"2.5"` and `"true"` as
  their values (`textValues()`), and `profile_edit`, `analysis_edit`
  and `trade_plans_edit` read `edits` sent as JSON text. Other text is
  refused, and so is a number's text past 64 characters, so no pattern
  runs over a long one.
- **Arguments are typed, each meaning one thing**: an id is an
  integer, never a union with a string, a mode is its own boolean
  (`all: true`), and an argument that changes a row never also picks
  it. Only an argument that is a name or an id (`portfolio`) is a
  union.
- **Write annotations are per tool**: `alerts_edit`, the portfolio write
  tools, `profile_edit`, `analysis_edit` and `trade_plans_edit` are
  `destructiveHint: true`, so an add asks as a remove does. Every other
  tool, `portfolio`, `alerts`, `profile`, `analysis` and `trade_plans`
  included, is `readOnlyHint: true`,
  `openWorldHint: true`: an inline fetch only adds market data.

## The tools

| Tool | Takes | Answers |
|---|---|---|
| `quote` | `symbols`, `benchmark`, `extended`, `next` | per symbol a `QuoteItem` (`quote.ts`) with `returns`, `session`, with a benchmark `relative_return_1m`, `_3m`, `relative_to`, `relative_live` and, across currencies, `relative_note`, with `extended` true `extended`, `extended_reason` and `opens`; for a key with trade plans access, `trade_plans` when the caller has active plans tagged with it |
| `history` | `symbol`, `interval`, `from`, `to`, `benchmark`, `extended`, `next` | bars oldest first with `final` and signals; `session`; `relative`; with `5m`, `points` and `sessions`, and `extended_points` with `extended_reason` and `extended_session` when `extended` |
| `search` | `query`, `next` | up to 20 stored matches, then up to 20 Bucharest listings from the stored list pages while the feed is on, then Yahoo's, each with id, exchange, type, name, `source`, `stored`; a listing Yahoo found adds `exchange_name`, the exchange in Yahoo's words, the stored copy of it too, and a stored one its `currency`, so one fund on several exchanges reads apart; a Bucharest listing adds its `isin`; last, up to 20 CFTC futures markets from the held list (`CFTC:<code>`, `name`, `source` `cftc`, `latest_report`), for research's `positioning` only |
| `movers` | `symbols`, `min_move_pct`, `direction`, `average`, `relation`, `next` | matches by absolute change, largest first; `counts` |
| `screen` | `symbols`, `filters`, `benchmark`, `sort`, `order`, `fields`, `next` | matches with each used and asked field's value, unit, kind and date; `counts` |
| `research` | `symbol`, `section`, `since`, `expiry`, `next` | `overview` (quote, a fund's `top_holdings`, Finnhub sections, an ADR's `valuation` from Yahoo, next event, headlines, `filings` with three flags), or one section paged: `analysts`, `earnings`, `insiders`, `news`, `filings`; or unpaged `top_holdings`, a fund's on any exchange from Yahoo, or `options`, Yahoo's chains: a summary of the nearest expiries, or with `expiry` one expiry's strikes near the money; or `positioning`, a CFTC futures market's weeks paged newest first, for a `CFTC:<code>` or a paired World markets symbol (`docs/research.md`, `docs/cftc.md`, `docs/edgar.md`) |
| `events` | `from`, `to`, `symbols`, `next` | events by date with `status`, `reported_seen_at` and `filed_at`; `unavailable`, `no_event` (`docs/research.md`) |
| `alerts`, `alerts_edit` | see `docs/alerts.md` | |
| `portfolio`, `portfolio_trade`, `portfolio_cash`, `portfolio_bond`, `portfolio_fund`, `portfolio_setup` | see `docs/portfolios.md` | |
| `profile`, `profile_edit` | see `docs/profile.md` | |
| `analysis`, `analysis_edit` | see `docs/analysis.md` | |
| `trade_plans`, `trade_plans_edit` | see `docs/trade-plans.md` | |

- **quote never points at a note**: every price question calls it,
  and a pointer there drew agents into a symbol's note for a move
  question. The `research` overview carries the pointer
  (`docs/analysis.md`).
- **quote points at the caller's own trade plans**: `trade_plans:
  [{id, name, updated_at, read_with}]` of the active plans tagged with
  the item, the 10 newest (`QUOTE_PLANS`), with `trade_plans_more: <n>`
  only when more are tagged, which `trade_plans` `list` with `symbol`
  gives; left out with none or without trade plans access, never their
  text. An item is never split across pages, so the pointer stays
  short. A plan holds the owner's levels for that very price, so
  the pointer belongs where the price is (`docs/trade-plans.md`). It is
  added in `agentItem()` from the tool's `who`; the REST projection and
  admin's quote never carry it.
- **quote's `returns` answer "how did it do" without `history`**:
  `1w`, `1m`, `3m`, `ytd` and `1y`, `to` and `live` (`docs/signals.md`,
  "Trailing returns").
- **quote's `benchmark` is one symbol for the call**, resolved and
  fetched as history's, adding `relative_return_1m` and `_3m` per item,
  `relative_to` and `relative_live` (the benchmark's end both periods
  read to, and whether it is a live price, as history's `relative`
  says), and `relative_note`, history's note, only when the two
  currencies differ, since no FX conversion is applied; and the
  benchmark's id, `fetched_at` and `stale` on the page, its
  reasons prefixed `benchmark:` in the page's `stale`; a benchmark that
  fails is that object's error and the relative fields are null. The
  API's `/quotes` takes no benchmark.
- **quote's `session` is the last regular session the source
  reported**: `state` `open` or `closed` by `isQuoted()`, `start` and
  `end` in UTC. At an opening it reads `closed` until a check stores
  the day's session. Crypto is always `open` with null bounds; a FRED
  series answers null. Only the regular session is stored
  (`docs/calendars.md`), so there is no pre-market or holiday state.
  Not named `market`, which an id's prefix already is.
- **quote's `extended` is asked, never default** (`extended.ts`), so a
  large quote at night makes no extra calls. A reader of a share that
  reports after the close wants the first price after the release, and
  before the open the pre-market one. It is the latest priced bar in a
  pre or post window since the last regular close, kept until the next
  regular open, with `change` from the regular close. Null comes with
  its reason in `extended_reason` (`EXTENDED` in `stale.ts`), never
  meaning the price held; the item's `stale` stays about its regular
  quote and signals, so a live price is never marked by the null
  `extended` beside it. One chart per listing within the call's deadline
  (`docs/yahoo.md`), kept in memory for a quote period
  (`m.extended`), so the thin market is never fresher than the regular
  one. Never stored: signals, bars, movers, screen, history and alerts
  read the regular session only. Each `extended` names its `source`.
- **`extended` `session` `overnight` is Yahoo's v7 quote**
  (`overnightRead()`), since no chart holds overnight bars
  (`docs/yahoo.md`). Asked only for a closed Yahoo listing with pre and
  post trading whose held chart read shows now outside every pre,
  regular and post window: one v7 call for every such listing in the
  call, in batches of `SPARK_MAX`, held per listing for one quote period
  whatever it answered (`m.overnight`), a failure too, so a refusing
  Yahoo costs one attempt a period; a call no request left (deadline,
  back-off, shutdown) is not held. It
  answers only while `marketState` is `OVERNIGHT` and the trade is
  after the chart's last regular trade and extended bar, with `change`
  from the chart's regular price; otherwise, or when the call fails or
  misses the deadline, the chart's read stands. No hours or market are
  fixed: Yahoo's state decides. Never asked for history's points.
- **A Xetra listing's `extended` is Tradegate's** (`docs/tradegate.md`)
  once it has an ISIN: the live price with `bid`, `ask`, `day_high`,
  `day_low`, `volume` and `tradegate_close`, all day and in Xetra's
  regular session too, `session` `pre`, `regular`, `post` or
  `closed`, held 15 seconds per ISIN. Without an ISIN it answers `no
  ISIN for Tradegate`. The tool text names no broker: Tradegate is the
  venue some brokers execute on and a proxy for others' Xetra prices.
- **`opens` comes with `extended`**: while closed, the next regular
  start in UTC from the same chart (`nextOpen()`), once Yahoo names it
  at its pre window's start, indexes included; null while open, for
  crypto, FRED and other sources, and when the chart fails. The stored
  session is not moved: it rolls only at the open, which starts the bar
  jobs.
- **`returns`, `session` and `extended` are the quote tool's only**:
  `quoteItem()`, which screen, movers and the API's quotes route share,
  never computes them. Bars are read from the earliest start a call
  needs (`readCloses()`), the benchmark's once per call.
- **history's latest session bar is its live quote's** (`withLive()`
  in `history.ts`): the quote's price as the close, its day range
  widening the stored one, beside the live row's signals, even before
  the source has a bar for the day. A stored bar of that session is
  from the bar pass near the open, hours old, and the Bucharest feed
  often has none. It is the bar the live row steps from
  (`docs/signals.md`), so the two never disagree.
- **A bar not final answers `open` null when its open is outside its
  own range** (`ownOpen()`, after `withLive()` widens it): Yahoo's
  first-minute daily bar carries the previous session's open until it
  turns final. Read time only; stored and final bars are as the source
  gives them.
- **history's `session` is quote's**, so a reader tells an intraday
  bar from an unsettled close: a day's bar stays not final after its
  close until the source shows a later session (`docs/calendars.md`).
  A bar is live only while `session` is open and it is not `final`: an
  open market whose last bar is final has had no trade yet today.
- **history defaults its range from the last bar**: `to` the latest
  bar, `from` 3 months back for `1d`, 24 for `1wk` (`DEFAULT_MONTHS`).
  `basis` states the price basis (`BASIS`, `FRED_BASIS`).
- **history's `5m` is asked, never default** (`intraday.ts`), so no
  answer of `1d` or `1wk` changes. It answers the stored 5-minute
  closes (`docs/storage.md`, "Intraday closes") oldest first as
  `points` (`at` UTC, `session`, `close`, `final`), `sessions` with
  each one's `fetched_at`, and quote's `session`; no signals, since an
  average over 5-minute closes is not one this server computes.
  `from` and `to` are session dates, `to` the newest stored session by
  default and `from` `to`. `benchmark` with it is `bad_arguments`. A
  source with no such closes (FRED, the Bucharest feed) or none stored
  in the range is `no_data`, with which in the message.
- **`previous_close` is what a 5m move is measured from:** the stored
  quote's previous close when the quote's trade date, in the market's
  zone, is the first session's, so a day's move is quote's change, else the last daily close before
  the first session. Yahoo's previous close for a currency pair is not
  its prior daily bar's close, so the bar never stands in for the quote.
- **history's `5m` with `extended=true` adds `extended_points`**: the
  pre and post trading of the sessions answered, the last close of each
  5 minutes (`extendedPoints()`), from the same read and cache as
  quote's `extended`, so a closed chart costs no call more. While the
  regular session trades, quote reads nothing, but the chart reads once
  and holds the answer to the session's end (`heldOpen()`), since the
  day's pre-market cannot change once it trades. A failed read leaves
  the list empty and the points stand, and nothing of it is stored. An empty
  list comes with `extended_reason`, quote's reasons or `none in the
  sessions answered` when the read held points of other sessions only,
  so it never reads as no trading; null with points.
  `extended_session` is the newest session answered from its pre-market
  start to its post-market end (`extendedHours()`: each regular window
  with the pre and post windows that touch it, as the source names
  them), from the same read, so a day's chart spans the hours it may
  trade; null when not known: a listing without pre or post trading, a
  failed read, or a session older than the read's last two days
  (`INTRADAY_RANGE`), so null alone never reads as no extended trading.
  Asked with another interval it is `bad_arguments`.
- **history's `5m` cursor holds the next point's `at` and the resolved
  `from` and `to`**, never a session date, which would repeat a page
  inside a session, so a session added between pages never moves the
  bounds. A cursor whose point is no longer stored (replaced, pruned or
  cleared) is `bad_arguments`, so the client starts again rather than
  reading an empty last page.
- **A Bucharest search candidate comes from the database, never the
  exchange** (`bvb_listings`, `docs/bvb.md`): the list pages the jobs
  read each exchange day, matched case-blind anywhere in the symbol,
  name or ISIN, an exact symbol first, then symbols that start with
  the query. Its type is the one its list gives, the type its
  instrument would take; its `isin` is the list's, kept on a stored
  candidate too. Before the list pages are first read there are no
  Bucharest candidates.
- **A CFTC search candidate comes from the list the job holds, never
  a call** (`docs/cftc.md`): matched case-blind in the name or the code,
  the exact code first, after every instrument, since none is one. None
  before the list's first fill; a list two days old puts `cftc` in
  `errors`. REST's `/symbols` lists none, since its callers add
  instruments.
- **search fetches no prices and tracks nothing**, and never answers a
  fund the owner prices (`docs/portfolios.md`). FRED is asked only
  for `FRED:<series id>`, with a note when the series is not daily; a
  stored series also matches by symbol or name. A source that failed
  or timed out is in `errors`, beside what the other side found.
- **movers needs a move, an average or both.** `direction` needs
  `min_move_pct`; `average` and `relation` go together. A cross needs
  the live row dated after the last final row: `crossed_up` holds when
  the last final close is at or below the final row's average and the
  live price above the live average, `crossed_down` at or above and
  below (`relate()`). With no live row the symbol is unavailable.
- **screen filters and sorts on a fixed list of fields** (`FIELDS` in
  `screen.ts`), at most 8 filters (`MAX_FILTERS`), all of which must
  hold: `{field, min, max}` inclusive, or `{field, eq}` with -1, 0 or 1
  for the state fields. A call gives filters, a sort or both; `order`
  needs `sort`; a range filter needs `min` or `max`, `min` not above
  `max`; a state field takes `eq` only. A `benchmark` is accepted only
  with a `relative_return_*` field and required by one. `return_*`
  follow quote's `returns`.
- **screen's `fields` shows up to `MAX_FIELDS` (8) more fields on every
  row**, so one call answers values no filter reads. They never
  filter: one missing is `null` on a match, never `unavailable`, and
  never makes a mix of units refused.
- **A match is never made from a missing, null or stale input.** In
  movers and screen such a symbol is `unavailable` with what it lacked,
  listed after the matches by id, then the errors (`sets.ts`). Only a
  match can be wrong in silence.
- **Price-level screen fields refuse a mix of units**: a used field in
  the listing's own unit and currency over symbols spanning more than
  one answers `mixed_units` with the groups, pointing at the percent
  fields such as `distance_sma50`.

## Values, units and staleness

- **A signal row is answered `live`, `close` or `final`**
  (`docs/signals.md`, "Reading"): `close` is a live row while its
  market is closed, to the latest close (a weekly row: the week so far),
  until the next period makes it final. Live prices drive every answer:
  never add a closed-only variant or a warning about intraday prices.
- **A FRED series is an `observation`, not a `market_quote`**: `price`
  null, `observation` the last value and date. It has final rows only,
  never moves in movers, and has no price for a screen distance. A
  page holding FRED values carries FRED's `attribution` once.
- **Every quote item carries its unit and currency**, `unknown`
  answered rather than guessed (`docs/storage.md`, "Instruments"). A
  FRED `percent` series changes in points, so its `change_percent` is
  null; relative return's units are in `docs/signals.md`.
- **Staleness travels with the value**: `stale` holds fixed reasons
  (`docs/storage.md`), a benchmark's prefixed `benchmark:`; an empty
  list means current.

## Resolution and the inline fetch

- **A symbol resolves to one stored instrument, never by a guess**
  (`step()` in `targets.ts`); what is not exact answers `candidates`
  for the caller to pick an id from. Each source's rules are in
  `docs/yahoo.md` and `docs/bvb.md` ("Resolution") and
  `docs/fred.md`; with the Bucharest feed off, a `BVB:` key Yahoo
  lacks answers `no_data`. A fund's key (`fund:<ISIN>`, any case)
  answers `not_found` saying the owner prices it and the holdings have
  its price, before any lookup, the same held or not, so no source is
  asked for it and a key without portfolio access learns nothing.
  `history` and `research` `top_holdings` answer it from what was
  entered, to a caller who holds or priced it, else the same
  `not_found` as for no fund (`docs/portfolios.md`). A CFTC market's id
  (`CFTC:<code>`) answers `not_found` with `NO_PRICE` ("A CFTC market
  has no price; read it with research, section positioning.") the same
  way, before any lookup; `research` reads it (`docs/cftc.md`).
- **What the server lacks is fetched inside the call**: an instrument
  with no bars gets ten years of history, its signals and a fresh
  quote in one write (`fetchInstrument()`); one no longer tracked is
  caught up first (`catchUp()`, `refetchSeries()`).
- **The whole call has one 15-second deadline** (`CALL_MS`), under
  1ctx's untouched 20-second tool timeout. Each input resolves and
  fetches on its own; one not done answers `timeout` with "retry this
  symbol". Inputs on a spaced source share its pace: the Bucharest
  feed serves one fetch's calls before a later fetch's
  (`docs/sources.md`, "Deadlines"), so of several new symbols the
  first lands and a retry lands the next, rather than none landing.
- **Nothing starts or lands after the deadline**: no source call
  starts past it (`docs/sources.md`, "Deadlines"), a late fetch stores
  nothing (`docs/storage.md`, "The writer"), and the tracking write is
  skipped too.
- **Reads never wait out a back-off**: a paused source answers at once
  (`docs/sources.md`, "The source queue" and "Refusals").
- **Concurrent calls share one fetch** (`m.inflight`, `shared()`): a
  caller that joins extends the deadline the fetch's write is held
  to, and a second input naming the same instrument reuses the call's
  fetch. No count caps fetches: the source queue paces them.
- **A read surface that resolves symbols goes through `readTargets()`**,
  so it marks what it answered as read (`docs/storage.md`, "Tracking
  by use") and keeps the deadline.

## No SQL or query tool

- **The tools are fixed; screen is the only open-ended read.** A fixed
  field is checked once in code, an agent's formula is not, and every
  answer must stay inside the page and cost limits. A new need is a
  new field or argument.

## One read, two surfaces

- **Each tool is a read and its paging.** `quoteRows()`,
  `readHistory()`, `searchAll()`, `readMovers()`, `readScreen()`,
  `readEventsOf()`, `alertList()`, `historyList()`, `createAlert()`,
  `updateAlert()`, `pauseAlert()` and `deleteAlert()` answer the whole
  result; the tool pages it and the API (`docs/api.md`) answers it at
  once. A change to what a tool reads goes in the read, so both
  surfaces stay the same.
- **The MCP answers are pinned**: `test/mcp.test.ts` compares every
  tool's pages over the recordings with
  `test/fixtures/mcp/answers.json` byte for byte. A change meant to
  alter an answer records the file again in the same commit, and the
  review reads its diff.

## Tool descriptions

- **A description is for an agent choosing a tool**: what it answers,
  every argument's form and limit, and the fields and units an agent
  filters on; how to continue is the `next` argument's own text, never
  repeated in the description. No history, marketing
  or repetition of the schema's types. A write tool opens with what it
  changes and carries an example call as compact JSON, with made-up
  names.
- **The first sentence says what the tool answers, in at most 160
  characters**: a catalog client lists each tool by its name, argument
  names and first sentence alone (1ctx above 6,000 tokens of offered
  schemas: whitespace folded, the text up to the first `.`, `!` or `?`
  before a space or the end, `e.g.` and `i.e.` skipped, cut at 160). A
  pointer to the write tools comes after it, never first.
  `test/tools-mcp.test.ts` checks every tool at every access level.
- **Under 1,024 characters, the tool's and every argument's**: 1ctx
  cuts each description in a schema there and drops `default`, and
  `test/tools-mcp.test.ts` asserts both at every access level. Shorten
  wording before adding a field. A field list lives in the argument
  that selects it (research's `section`, `since` and `expiry`), the
  tool's own description naming each section's subject in a clause, so
  no list is dropped, only moved; an argument with a default says it. screen names its field groups and points at its schema's enum
  (`FIELD_NAMES`).
- **A limit in a description is the constant interpolated**, never
  written as text.
