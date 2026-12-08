const SCHEMA = 'markout-evidence-replay/1';
const HASH_SCOPE = 'UTF-8 JSON.stringify(payload)';

export function resolveReplayView(view, reviewed) {
  const kind = view?.kind === 'snapshot' ? 'snapshot' : 'fill';
  const items = kind === 'snapshot' ? reviewed.trajectory : reviewed.replayFills;
  const index = Number.isSafeInteger(view?.index) && view.index >= 0 && view.index < items.length ? view.index : 0;
  return {
    kind,
    index,
    reference: view?.reference === 'trade' && reviewed.ledger.references.trade ? 'trade' : 'mark',
  };
}

async function digest(value) {
  if (!globalThis.crypto?.subtle) throw new Error('SHA-256 is unavailable here. Open MARKOUT from its standalone file or a secure origin.');
  const data = new TextEncoder().encode(JSON.stringify(value));
  const hash = await globalThis.crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function makeReplayBundle(replay, view) {
  const payload = { replay, view };
  return {
    schema: SCHEMA,
    payload,
    integrity: { algorithm: 'SHA-256', scope: HASH_SCOPE, sha256: await digest(payload) },
  };
}

export async function readReplayInput(text) {
  const parsed = JSON.parse(text);
  if (parsed?.schema !== SCHEMA) return { source: parsed };
  const { payload, integrity } = parsed;
  if (!payload?.replay || integrity?.algorithm !== 'SHA-256' || integrity.scope !== HASH_SCOPE ||
      typeof integrity.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(integrity.sha256) ||
      await digest(payload) !== integrity.sha256) {
    throw new Error('Replay bundle integrity check failed. Open the original file or export it again.');
  }
  return { source: payload.replay, view: payload.view, digestVerified: true };
}

export function redactedReplaySummary(reviewed, view) {
  return {
    schema: 'markout-replay-summary/1',
    source: 'imported-local',
    disclosure: 'Method and availability only. No source data or private results.',
    receiptStatus: 'not-queried',
    view: { reference: view.reference },
    available: {
      gross: Number.isFinite(reviewed.ledger.gross),
      net: Number.isFinite(reviewed.ledger.net),
      afterFeeMarkout: Number.isFinite(reviewed.markout.afterFeeBps),
    },
    methodology: {
      window: 'markout-financial-window/1',
      cost: reviewed.costOracle.protocol,
      accounting: 'Local reconciliation of supplied inputs',
    },
  };
}
