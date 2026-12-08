import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { convertPhoenixHistory } from '../adapters/phoenix-history.js';
import { fetchPhoenixReference, fillsFromCSV } from '../adapters/sources.js';
import { computeMarkouts, pairedRows, summarize } from '../markout.js';

const HOST = 'https://perp-api.phoenix.trade';
const HORIZONS = [60_000, 300_000, 900_000];
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const formatSource = 'https://docs.phoenix.trade/history-export';
const unitsSource = 'https://github.com/Ellipsis-Labs/rise-public/blob/master/rust/types/src/trades.rs#L85-L141';

function message(error) {
  const code = error.cause?.code;
  return code ? error.message + ' (' + code + ')' : error.message;
}

function tradeAddress({ wallet, market, pda, limit }, cursor) {
  const url = new URL('/v1/users/' + wallet + '/trades_v2', HOST);
  url.searchParams.set('limit', limit);
  url.searchParams.set('trader_pda_index', pda);
  if (market) url.searchParams.set('market_symbol', market);
  if (cursor) url.searchParams.set('cursor', cursor);
  return url;
}

function quantity(raw, max, label) {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(label + ' must be an integer from 1 to ' + max + '.');
  }
  return value;
}

async function responseBytes(response) {
  if (!response.body) return Buffer.alloc(0);
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > MAX_RESPONSE_BYTES) throw new Error('Phoenix response exceeds the capture limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

async function captureResponse(directory, log, url, source) {
  const entry = { method: 'GET', url: url.href, attemptedAtUtc: new Date().toISOString(), source: null };
  log.push(entry);
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(15_000), credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    });
    entry.status = response.status;
    entry.contentType = response.headers.get('content-type');
    entry.serverDate = response.headers.get('date');
    entry.retryAfter = response.headers.get('retry-after');
    const bytes = await responseBytes(response);
    await writeFile(join(directory, source), bytes, { flag: 'wx' });
    entry.source = source;
    entry.bytes = bytes.length;
    entry.sha256 = createHash('sha256').update(bytes).digest('hex');
    if (!response.ok) throw new Error('Phoenix returned HTTP ' + response.status + '.');
    return JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    entry.error = message(error);
    throw error;
  }
}

async function saveJson(path, value) {
  await writeFile(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', encoding: 'utf8' });
}

async function collectPages(directory, manifest, options) {
  const { limit, pages } = options;
  const retrieved = [];
  const cursors = new Set();
  let cursor;
  for (let i = 1; i <= pages; i++) {
    const source = 'raw-trades-' + i + '.json';
    const payload = await captureResponse(directory, manifest.requests, tradeAddress(options, cursor), source);
    if (!Array.isArray(payload?.data) || typeof payload.hasMore !== 'boolean' || payload.data.length > limit) {
      throw new Error('Unexpected Phoenix trades_v2 response shape.');
    }
    retrieved.push({ data: payload.data, source });
    manifest.hasMoreTrades = payload.hasMore;
    if (!payload.hasMore) break;
    cursor = payload.nextCursor;
    if (typeof cursor !== 'string' || !cursor || cursor.length > 1_024 || cursors.has(cursor)) {
      throw new Error('Phoenix supplied a missing or repeated next cursor.');
    }
    cursors.add(cursor);
  }
  return retrieved;
}

async function saveTrades(directory, pages) {
  const { csv, auditCsv, counts, lines, excluded, positionWindows } = convertPhoenixHistory(pages);
  await writeFile(join(directory, 'api-derived-trades.csv'), csv, { flag: 'wx', encoding: 'utf8' });
  await writeFile(join(directory, 'markout-fills-with-provenance.csv'), auditCsv, { flag: 'wx', encoding: 'utf8' });
  await saveJson(join(directory, 'api-derived-provenance.json'), {
    origin: 'Phoenix public trades_v2 HTTP API', layout: 'Phoenix Trade History CSV compatible',
    formatSource, unitsSource, counts, lines, excluded, positionWindows,
    positionScope: 'Positions are snapshots at the first and last captured events per account and market. Continuity checks compare only adjacent captured observations.',
  });
  return { auditCsv, counts };
}

async function capture(options) {
  const directory = resolve(options.out);
  await mkdir(directory);
  const manifest = {
    requestedWallet: options.wallet, requestedTraderPdaIndex: options.pda, requestedMarket: options.market ?? null,
    recordedAtUtc: new Date().toISOString(), requests: [],
    responseByteDefinition: 'Decoded HTTP response body bytes as returned by Fetch, before JSON parsing.',
  };
  try {
    const pages = await collectPages(directory, manifest, options);
    const { auditCsv, counts } = await saveTrades(directory, pages);
    manifest.counts = counts;
    if (counts.converted === 0) {
      manifest.result = counts.retrieved ? 'no_convertible_trades' : 'empty_trade_response';
      return;
    }
    manifest.result = 'trades_converted';
    if (!options.prices) return;
    const fills = fillsFromCSV(auditCsv);
    let requestNumber = 0;
    const reference = await fetchPhoenixReference(fills, {
      loadPage: url => captureResponse(directory, manifest.requests, url, 'raw-candles-' + (++requestNumber) + '.json'),
    });
    const prices = ['ts,market,px'];
    for (const [market, points] of Object.entries(reference.series)) {
      for (const { ts, px } of points) prices.push([ts, market, px].join(','));
    }
    await writeFile(join(directory, 'phoenix-mark-closes-1m.csv'), prices.join('\n') + '\n', { flag: 'wx', encoding: 'utf8' });
    const computed = computeMarkouts(fills, reference.series, HORIZONS, { maxGapMs: reference.maxGapMs });
    await saveJson(join(directory, 'api-derived-review.json'), {
      origin: 'Phoenix public trades_v2 and candles_v2 HTTP endpoints',
      reference: reference.detail, warning: 'Coverage is descriptive and restricted to the captured pages.',
      referenceUrls: reference.urls, referenceWarnings: reference.warnings,
      coverage: computed.coverage, summary: summarize(computed.rows),
      sameFillsAtEveryHorizon: summarize(pairedRows(computed.rows, HORIZONS)),
    });
    manifest.result = computed.rows.length ? 'paired_api_data_reviewed' : 'no_matching_references';
  } catch (error) {
    manifest.error = message(error);
    if (!manifest.result) manifest.result = manifest.requests.some(entry => entry.source) ? 'capture_incomplete' : 'no_response_body';
    throw error;
  } finally {
    await saveJson(join(directory, 'capture-manifest.json'), manifest);
    process.stdout.write(directory + '\n' + manifest.result + '\n');
  }
}

export async function verifyCapture(directory) {
  const original = JSON.parse(await readFile(join(directory, 'capture-manifest.json'), 'utf8'));
  const pages = [];
  for (const entry of original.requests) {
    if (!/^raw-(?:trades|candles)-[1-8]\.json$/.test(entry.source)) continue;
    const bytes = await readFile(join(directory, entry.source));
    if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) {
      throw new Error('Captured response hash mismatch for ' + entry.source + '.');
    }
    if (entry.status === 200 && entry.source.startsWith('raw-trades-')) {
      pages.push({ data: JSON.parse(bytes.toString('utf8')).data, source: entry.source });
    }
  }
  if (!pages.length) throw new Error('Capture contains no successful trade responses.');
  const { csv, counts } = convertPhoenixHistory(pages);
  if (!counts.retrieved) throw new Error('Capture returned an empty trade page. History coverage remains unverified.');
  if (!counts.converted) throw new Error('Capture contains no usable fills for the audit.');
  if (csv !== await readFile(join(directory, 'api-derived-trades.csv'), 'utf8')) {
    throw new Error('Derived trade CSV does not match the preserved response.');
  }
  return {
    ...counts,
    checked: 'Preserved response hashes and derived trade CSV',
    earlierTradesReported: typeof original.hasMoreTrades === 'boolean' ? original.hasMoreTrades : null,
    completeness: 'unverified',
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      wallet: { type: 'string' }, out: { type: 'string' }, market: { type: 'string' },
      pda: { type: 'string', default: '0' },
      limit: { type: 'string', default: '100' }, pages: { type: 'string', default: '1' },
      prices: { type: 'boolean' }, verify: { type: 'string' },
    },
  });
  if (values.verify && !values.wallet && !values.out && !values.market && !values.prices) {
    const result = await verifyCapture(resolve(values.verify));
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(values.wallet ?? '') || !values.out || values.verify ||
        !/^\d{1,3}$/.test(values.pda) || Number(values.pda) > 255 ||
        (values.market && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(values.market))) {
      throw new Error('Usage: node scripts/phoenix-history.mjs --wallet ADDRESS --out NEW_DIR [--pda 0] [--market SYMBOL] [--limit 100] [--pages 1] [--prices]');
    }
    await capture({
      ...values, pda: Number(values.pda), limit: quantity(values.limit, 200, 'Limit'), pages: quantity(values.pages, 5, 'Pages'),
    });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(message(error) + '\n');
    process.exitCode = 1;
  }
}
