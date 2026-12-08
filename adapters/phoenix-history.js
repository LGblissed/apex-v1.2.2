const SCHEMA = ['timestamp', 'market', 'type', 'action', 'size', 'price', 'fee_usdc', 'realized_pnl_usdc'];
const MARKET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const STABLE_FILL_ID = /^[\da-f]{8}-[\da-f]{4}-3[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const DECIMAL = /^(-?)(\d{1,40})(?:\.(\d{1,24}))?$/;
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(?:Z|\+00:00)$/;
const TO_SCALE = 24;
const MAPPED_TYPES = new Set(['limit', 'market']);

function decimal(value, field, maxPlaces = TO_SCALE) {
  const match = typeof value === 'string' ? DECIMAL.exec(value) : null;
  if (!match) throw new Error('Expected a plain Phoenix decimal string for ' + field + '.');
  const [, sign, integer, fraction = ''] = match;
  const fractionDigits = fraction.replace(/0+$/, '');
  if (fractionDigits.length > maxPlaces) throw new Error('Unsupported decimal precision for ' + field + '.');
  const scaled = BigInt(integer + fractionDigits.padEnd(TO_SCALE, '0')) * (sign ? -1n : 1n);
  const magnitude = BigInt(integer).toString() + (fractionDigits ? '.' + fractionDigits : '');
  return { scaled, text: scaled < 0n ? '-' + magnitude : magnitude, magnitude };
}

function exportTimestamp(value) {
  const match = typeof value === 'string' ? TIMESTAMP.exec(value) : null;
  if (!match) throw new Error('Expected a UTC timestamp from Phoenix.');
  const [, seconds, fraction = ''] = match;
  const ms = Date.parse(seconds + 'Z');
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== seconds ||
      /[1-9]/.test(fraction.slice(6))) throw new Error('Timestamp exceeds the native export format.');
  return seconds + '.' + fraction.padEnd(6, '0').slice(0, 6) + 'Z';
}

function eventIdentity(row) {
  const coords = [row.slot, row.slotIndex, row.instructionIndex, row.eventIndex,
    row.userId, row.traderId, row.traderPdaIndex, row.subaccountIndex];
  if (!coords.every(value => /^\d+$/.test(String(value)) &&
      (typeof value === 'string' || Number.isSafeInteger(value)))) {
    throw new Error('Phoenix event coordinates are missing or imprecise.');
  }
  const identity = coords.map(value => BigInt(value).toString());
  // An execution may contain both role records. Keep account coordinates and role with the event.
  return JSON.stringify([...identity, row.liquidity]);
}

function exportTrade(row) {
  if (typeof row.marketSymbol !== 'string' || !MARKET.test(row.marketSymbol)) throw new Error('Invalid Phoenix market symbol.');
  const before = decimal(row.baseLotsBefore, 'baseLotsBefore');
  const after = decimal(row.baseLotsAfter, 'baseLotsAfter');
  const change = decimal(row.baseLotsDelta, 'baseLotsDelta');
  if (before.scaled + change.scaled !== after.scaled) throw new Error('Phoenix position delta failed exact reconciliation.');
  const ts = exportTimestamp(row.timestamp);
  const positions = { before: before.text, after: after.text, delta: change.text };
  if (change.scaled === 0n) return { ts, positions, excluded: 'unchanged_position' };
  if (!MAPPED_TYPES.has(row.tradeType)) return { ts, positions, excluded: 'unmapped_trade_type' };
  const price = decimal(row.price, 'price');
  if (price.scaled <= 0n) throw new Error('Phoenix execution price must be positive.');
  const fee = decimal(row.fees, 'fees', 6);
  const pnl = decimal(row.realizedPnl, 'realizedPnl', 6);
  const action = change.scaled > 0n
    ? (before.scaled < 0n ? 'close_short' : 'open_long')
    : (before.scaled > 0n ? 'close_long' : 'open_short');
  return {
    ts, positions,
    columns: [ts, row.marketSymbol, row.tradeType, action, change.magnitude, price.text, fee.text, pnl.text],
  };
}

function quote(value) {
  return '"' + String(value).replaceAll('"', '""') + '"';
}

function compareCoordinates(a, b) {
  for (const field of ['slot', 'slotIndex', 'instructionIndex', 'eventIndex']) {
    const left = BigInt(a[field]);
    const right = BigInt(b[field]);
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
}

function positionWindows(groups) {
  return Array.from(groups.values(), ({ scope, snapshots }) => {
    snapshots.sort((a, b) => compareCoordinates(a.evidence, b.evidence));
    const first = snapshots[0];
    const last = snapshots.at(-1);
    const discontinuities = [];
    for (let i = 1; i < snapshots.length; i++) {
      const previous = snapshots[i - 1];
      const current = snapshots[i];
      if (previous.positions.after !== current.positions.before) {
        discontinuities.push({
          previous: { response: previous.evidence.response, index: previous.evidence.responseIndex, after: previous.positions.after },
          next: { response: current.evidence.response, index: current.evidence.responseIndex, before: current.positions.before },
        });
      }
    }
    return {
      ...scope,
      observations: snapshots.length,
      earliestObservedBefore: first.positions.before,
      earliestObservedTime: first.ts,
      latestObservedAfter: last.positions.after,
      latestObservedTime: last.ts,
      discontinuities,
    };
  });
}

/** Convert captured Phoenix trades_v2 pages to the official eight-column layout. */
export function convertPhoenixHistory(pages) {
  const included = [];
  const excluded = [];
  const seen = new Map();
  const idCoordinates = new Map();
  const positionGroups = new Map();
  const counts = { retrieved: 0, duplicates: 0, zeroPositionChanges: 0, unmappedTradeTypes: 0, converted: 0 };
  for (const { data, source } of pages) {
    if (!Array.isArray(data)) throw new Error('Invalid Phoenix trade page in ' + source + '.');
    for (const [index, row] of data.entries()) {
      counts.retrieved++;
      const pointer = source + '#' + index;
      try {
        const identity = eventIdentity(row);
        const fillId = typeof row.fillId === 'string' && STABLE_FILL_ID.test(row.fillId) ? row.fillId.toLowerCase() : null;
        if (fillId) {
          if (idCoordinates.has(fillId) && idCoordinates.get(fillId) !== identity) {
            throw new Error('A stable fill ID points to conflicting event coordinates.');
          }
          idCoordinates.set(fillId, identity);
        }
        const evidence = {
          response: source, responseIndex: index, fillId: row.fillId ?? null, signature: row.signature ?? null,
          market: row.marketSymbol, timestamp: row.timestamp,
          instructionType: row.instructionType ?? null, liquidity: row.liquidity ?? null,
          authority: `phoenix-user-${BigInt(row.userId)}-trader-${BigInt(row.traderId)}`,
          traderPdaIndex: row.traderPdaIndex, subaccountIndex: row.subaccountIndex,
          slot: row.slot, slotIndex: row.slotIndex, instructionIndex: row.instructionIndex, eventIndex: row.eventIndex,
        };
        const trade = exportTrade(row);
        const fingerprint = JSON.stringify([trade, evidence.fillId, evidence.signature, evidence.instructionType, row.tradeType,
          row.timestamp, row.baseLotsBefore, row.baseLotsAfter, row.baseLotsDelta, row.price, row.fees, row.realizedPnl]);
        if (seen.has(identity)) {
          if (seen.get(identity) !== fingerprint) throw new Error('Conflicting records share the same event coordinates.');
          counts.duplicates++;
          excluded.push({ ...evidence, reason: 'duplicate_event' });
        } else {
          seen.set(identity, fingerprint);
          const scope = {
            market: row.marketSymbol, userId: row.userId, traderId: row.traderId,
            authority: evidence.authority, traderPdaIndex: row.traderPdaIndex, subaccountIndex: row.subaccountIndex,
          };
          const groupKey = JSON.stringify([scope.market, scope.authority,
            BigInt(scope.traderPdaIndex).toString(), BigInt(scope.subaccountIndex).toString()]);
          if (!positionGroups.has(groupKey)) positionGroups.set(groupKey, { scope, snapshots: [] });
          positionGroups.get(groupKey).snapshots.push({ ...trade, evidence });
          if (trade.excluded) {
            if (trade.excluded === 'unchanged_position') counts.zeroPositionChanges++;
            else counts.unmappedTradeTypes++;
            excluded.push({ ...evidence, reason: trade.excluded, tradeType: row.tradeType });
          } else {
            included.push({ ...trade, evidence });
          }
        }
      } catch (error) {
        throw new Error('Phoenix trade ' + pointer + ': ' + error.message, { cause: error });
      }
    }
  }
  included.sort((a, b) => a.ts.localeCompare(b.ts) || compareCoordinates(a.evidence, b.evidence));
  counts.converted = included.length;
  const csv = [
    SCHEMA.map(quote).join(','),
    ...included.map(({ columns }) => columns.map((value, index) => index < 4 ? quote(value) : value).join(',')),
  ].join('\n') + '\n';
  const auditCsv = [
    'ts,market,side,px,qty,fee_quote,liquidity,signature,trade_type,position_before,position_after,trader_pda_index,subaccount_index,fill_id,authority',
    ...included.map(({ columns, evidence, positions }) => {
      const [ts, market, type, action, size, price, fee] = columns;
      const side = action === 'open_long' || action === 'close_short' ? 'buy' : 'sell';
      const liquidity = ['maker', 'taker'].includes(evidence.liquidity) ? evidence.liquidity : 'unknown';
      const signature = typeof evidence.signature === 'string' && SIGNATURE.test(evidence.signature) ? evidence.signature : '';
      const fillId = typeof evidence.fillId === 'string' && STABLE_FILL_ID.test(evidence.fillId) ? evidence.fillId : '';
      return [ts, market, side, price, size, fee, liquidity, signature, type,
        positions.before, positions.after, evidence.traderPdaIndex, evidence.subaccountIndex, fillId, evidence.authority].join(',');
    }),
  ].join('\n') + '\n';
  return {
    csv, auditCsv, counts, excluded, positionWindows: positionWindows(positionGroups),
    lines: included.map(({ evidence, positions }, index) => ({ csvLine: index + 2, ...evidence, positions })),
  };
}
