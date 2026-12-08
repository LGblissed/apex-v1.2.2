const MARKET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const FILL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const AUTHORITY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const ISO = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
const PHOENIX_COLUMNS = ['timestamp', 'market', 'type', 'action', 'size', 'price', 'fee_usdc'];
const PHOENIX_SIDES = new Map([
  ['open_long', 'buy'],
  ['close_short', 'buy'],
  ['open_short', 'sell'],
  ['close_long', 'sell'],
]);
const MAX_CSV_CHARS = 8_000_000;
const MAX_CSV_ROWS = 100_000;
const PHOENIX_API = 'https://perp-api.phoenix.trade';
const MINUTE = 60_000;
const MAX_HORIZON = 15 * MINUTE;
const MAX_FETCH_SPAN = 48 * 60 * MINUTE;
const SESSION_GAP = 4 * 60 * MINUTE;
const MAX_FETCH_MARKETS = 4;
const MAX_FETCH_SESSIONS = 8;

function csvRecords(source) {
  if (typeof source !== 'string' || source.length > MAX_CSV_CHARS) {
    throw new Error('CSV must be text and contain at most 8 million characters.');
  }
  const input = source.replace(/^\uFEFF/, '');
  const records = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let closed = false;
  let line = 1;
  let rowLine = 1;

  function finishCell() {
    row.push(cell.trim());
    cell = '';
    closed = false;
  }

  function finishRow() {
    finishCell();
    if (row.length > 1 || row[0] !== '') records.push({ cells: row, line: rowLine });
    if (records.length > MAX_CSV_ROWS + 1) throw new Error('CSV has more than 100,000 data rows.');
    row = [];
  }

  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (quoted) {
      if (char !== '"') {
        cell += char;
        if (char === '\n' || (char === '\r' && input[i + 1] !== '\n')) line++;
      } else if (input[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (char === ',') {
      finishCell();
    } else if (char === '\r' || char === '\n') {
      finishRow();
      if (char === '\r' && input[i + 1] === '\n') i++;
      line++;
      rowLine = line;
    } else if (closed) {
      if (char !== ' ' && char !== '\t') throw new Error('CSV line ' + line + ': after the closing quote, use a comma or new line.');
    } else if (char === '"') {
      if (cell.trim() !== '') throw new Error('CSV line ' + line + ': quote the entire field.');
      cell = '';
      quoted = true;
    } else {
      cell += char;
    }
  }
  if (quoted) throw new Error('CSV line ' + rowLine + ': missing closing quote.');
  finishRow();
  if (!records.length) throw new Error('CSV is empty.');
  return records;
}

function readCSV(text) {
  const [header, ...records] = csvRecords(text);
  const columns = header.cells.map(name => name.toLowerCase());
  if (new Set(columns).size !== columns.length || columns.includes('')) {
    throw new Error('CSV headers must be unique and nonempty.');
  }
  const rows = records.map(({ cells, line }) => {
    if (cells.length !== columns.length) {
      throw new Error('CSV line ' + line + ': expected ' + columns.length + ' columns, found ' + cells.length + '.');
    }
    return { line, values: Object.fromEntries(columns.map((column, i) => [column, cells[i]])) };
  });
  return { columns, rows };
}

function requireColumns(columns, required) {
  const missing = required.filter(column => !columns.includes(column));
  if (missing.length) throw new Error('Missing CSV columns ' + missing.join(', ') + '.');
}

function number(value, label, line, { optional = false, positive = false } = {}) {
  if (optional && (value === undefined || value === '')) return undefined;
  const result = DECIMAL.test(value) ? Number(value) : NaN;
  if (!Number.isFinite(result) || (positive && result <= 0)) {
    throw new Error('CSV line ' + line + ': ' + label + ' must be ' + (positive ? 'positive and finite.' : 'finite.'));
  }
  return result;
}

function timestamp(value, line) {
  let result;
  if (/^\d{13}$/.test(value)) {
    result = Number(value);
  } else {
    const date = ISO.exec(value);
    if (date) {
      const [year, month, day] = date.slice(1).map(Number);
      const calendar = new Date(0);
      calendar.setUTCFullYear(year, month - 1, day);
      if (calendar.getUTCFullYear() === year && calendar.getUTCMonth() === month - 1 &&
          calendar.getUTCDate() === day && value.slice(11, 13) < '24') result = Date.parse(value);
    }
  }
  if (!Number.isSafeInteger(result)) {
    throw new Error('CSV line ' + line + ': use a 13-digit epoch millisecond value or an ISO timestamp with an explicit timezone.');
  }
  return result;
}

function market(value, line) {
  if (!MARKET.test(value)) throw new Error('CSV line ' + line + ': invalid market symbol.');
  return value;
}

function accountIndex(value, label, line) {
  const result = number(value, label, line, { optional: true });
  if (result !== undefined && (!Number.isSafeInteger(result) || result < 0)) {
    throw new Error('CSV line ' + line + ': ' + label + ' must be a nonnegative integer.');
  }
  return result;
}

export function isPhoenixTradeCSV(text) {
  const { columns } = readCSV(text);
  return PHOENIX_COLUMNS.every(column => columns.includes(column));
}

export function isDeclaredAuthority(value) {
  return typeof value === 'string' && AUTHORITY.test(value);
}

export function fillsFromCSV(text) {
  const { columns, rows } = readCSV(text);
  const phoenix = PHOENIX_COLUMNS.every(column => columns.includes(column));
  requireColumns(columns, phoenix ? PHOENIX_COLUMNS : ['ts', 'market', 'side', 'px', 'qty']);
  if (!rows.length) throw new Error('Trade CSV contains no fills.');

  return rows.map(({ values, line }) => {
    const side = phoenix ? PHOENIX_SIDES.get(values.action) : values.side.toLowerCase();
    const liquidity = phoenix ? 'unknown' : values.liquidity?.toLowerCase() || 'unknown';
    if (side !== 'buy' && side !== 'sell') throw new Error('CSV line ' + line + ': unknown fill side or Phoenix action.');
    if (!['maker', 'taker', 'unknown'].includes(liquidity)) throw new Error('CSV line ' + line + ': use maker, taker, or unknown liquidity.');
    if (values.signature && !SIGNATURE.test(values.signature)) throw new Error('CSV line ' + line + ': invalid Solana transaction signature.');
    if (values.fill_id && !FILL_ID.test(values.fill_id)) throw new Error('CSV line ' + line + ': invalid fill identifier.');
    if (values.authority && !isDeclaredAuthority(values.authority)) {
      throw new Error('CSV line ' + line + ': use a declared authority identifier with letters, numbers, periods, underscores or hyphens.');
    }
    const px = number(phoenix ? values.price : values.px, 'price', line, { positive: true });
    const qty = number(phoenix ? values.size : values.qty, 'quantity', line, { positive: true });
    if (!Number.isFinite(px * qty) || px * qty === 0) throw new Error('CSV line ' + line + ': trade notional is out of range.');
    return {
      ts: timestamp(phoenix ? values.timestamp : values.ts, line),
      market: market(values.market, line),
      side, px, qty, liquidity, sourceLine: line,
      feeBps: number(phoenix ? undefined : values.fee_bps, 'fee_bps', line, { optional: true }),
      feeQuote: number(phoenix ? values.fee_usdc : values.fee_quote, 'quote fee', line, { optional: true }),
      signature: values.signature || undefined,
      fillId: values.fill_id || undefined,
      tradeType: (phoenix ? values.type : values.trade_type) || undefined,
      positionBefore: number(values.position_before, 'position_before', line, { optional: true }),
      positionAfter: number(values.position_after, 'position_after', line, { optional: true }),
      authority: values.authority || undefined,
      traderPdaIndex: accountIndex(values.trader_pda_index, 'trader_pda_index', line),
      subaccountIndex: accountIndex(values.subaccount_index, 'subaccount_index', line),
    };
  }).sort((a, b) => a.ts - b.ts);
}

export function seriesFromCSV(text) {
  const { columns, rows } = readCSV(text);
  requireColumns(columns, ['ts', 'market', 'px']);
  if (!rows.length) throw new Error('Reference CSV contains no prices.');
  const series = Object.create(null);
  for (const { values, line } of rows) {
    const key = market(values.market, line);
    (series[key] ??= []).push({
      ts: timestamp(values.ts, line),
      px: number(values.px, 'reference price', line, { positive: true }),
    });
  }
  for (const prices of Object.values(series)) prices.sort((a, b) => a.ts - b.ts);
  return series;
}

async function readPhoenixCandles(url, signal) {
  const timeout = AbortSignal.timeout(12_000);
  try {
    const response = await fetch(url, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
    if (response.status === 429) throw new Error('Phoenix rate limit reached. Wait before retrying or import reference prices.');
    if (!response.ok) throw new Error('Phoenix returned HTTP ' + response.status + '. You can import reference prices instead.');
    return await response.json();
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (timeout.aborted) throw new Error('Phoenix request timed out. You can import reference prices instead.');
    if (error instanceof TypeError) throw new Error('Phoenix is unreachable from this browser. You can import reference prices instead.');
    if (error instanceof SyntaxError) throw new Error('Phoenix returned an unreadable response. You can import reference prices instead.');
    throw error;
  }
}

function normalizeCandles(payload, symbol, from, to, cutoff) {
  if (payload?.symbol !== symbol || payload.timeframe !== '1m' ||
      payload.from !== from || payload.to !== to ||
      !Array.isArray(payload.bars) || typeof payload.page?.hasMore !== 'boolean') {
    throw new Error('Unexpected Phoenix candle response for ' + symbol + '.');
  }
  if (payload.page.hasMore || payload.bars.length > Math.ceil((to - from) / MINUTE)) {
    throw new Error('Phoenix returned an incomplete or oversized candle page for ' + symbol + '. Try a shorter export.');
  }
  const series = [];
  let excluded = 0;
  const prior = new Set();
  for (const bar of payload.bars) {
    if (!Number.isSafeInteger(bar?.time) || bar.time % MINUTE !== 0 ||
        bar.time < from || bar.time >= to || typeof bar.isFinal !== 'boolean' ||
        (bar.externalSource != null && typeof bar.externalSource !== 'string') || prior.has(bar.time)) {
      throw new Error('Unexpected or duplicate Phoenix candle for ' + symbol + '.');
    }
    prior.add(bar.time);
    const availableAt = bar.time + MINUTE;
    if (!bar.isFinal || availableAt > cutoff || bar.externalSource || !Number.isFinite(bar.markClose) || bar.markClose <= 0) {
      excluded++;
    } else {
      series.push({ ts: availableAt, px: bar.markClose });
    }
  }
  return { prices: series.sort((a, b) => a.ts - b.ts), excluded };
}

function requestWindows(fills, nowMs) {
  const timestampsByMarket = new Map();
  for (const { market: symbol, ts } of fills) {
    if (!MARKET.test(symbol) || !Number.isSafeInteger(ts) || ts < MINUTE || ts > nowMs) {
      throw new Error('Phoenix candle requests require valid market symbols and past fill timestamps.');
    }
    if (!timestampsByMarket.has(symbol)) timestampsByMarket.set(symbol, []);
    timestampsByMarket.get(symbol).push(ts);
  }
  if (!timestampsByMarket.size) throw new Error('Import fills first.');
  const windows = [];
  for (const [symbol, times] of timestampsByMarket) {
    times.sort((a, b) => a - b);
    let window = null;
    for (const ts of times) {
      if (!window || ts - window.last > SESSION_GAP || ts - window.first > MAX_FETCH_SPAN) {
        window = { symbol, first: ts, last: ts };
        windows.push(window);
      } else {
        window.last = ts;
      }
    }
  }
  if (timestampsByMarket.size > MAX_FETCH_MARKETS || windows.length > MAX_FETCH_SESSIONS) {
    throw new Error('Phoenix fetch supports up to four markets and eight trading windows. Shorten the export or import reference prices.');
  }
  return windows;
}

export async function fetchPhoenixReference(fills, { signal, nowMs = Date.now(), loadPage = readPhoenixCandles } = {}) {
  const windows = requestWindows(fills, nowMs);
  const urls = [];
  const warnings = [];
  const series = Object.create(null);
  for (const { symbol, first, last } of windows) {
    const from = Math.floor(first / MINUTE) * MINUTE - 2 * MINUTE;
    const to = Math.min(Math.ceil((last + MAX_HORIZON + MINUTE) / MINUTE), Math.floor(nowMs / MINUTE)) * MINUTE;
    const url = new URL('/v1/candles_v2/' + encodeURIComponent(symbol), PHOENIX_API);
    url.search = new URLSearchParams({ timeframe: '1m', from, to, limit: 3_000, includePartial: false }).toString();
    const payload = await loadPage(url, signal);
    const { prices, excluded } = normalizeCandles(payload, symbol, from, to, nowMs);
    urls.push(url.href);
    (series[symbol] ??= []).push(...prices);
    if (excluded) warnings.push(symbol + ': ' + excluded + ' nonfinal, external or unusable candles excluded.');
    if (!prices.length) warnings.push(symbol + ': no usable finalized mark prices in this window.');
  }
  if (!Object.values(series).some(prices => prices.length)) {
    throw new Error('Phoenix returned no usable finalized mark prices. Try a different window or import reference prices.');
  }
  return {
    series,
    label: 'Phoenix historical mark prices',
    detail: 'Finalized 1-minute mark closes, available at the end of each candle. Benchmark coverage follows the returned observations.',
    urls, warnings,
    cadenceMs: MINUTE,
    maxGapMs: MINUTE,
  };
}
