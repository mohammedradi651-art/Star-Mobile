import crypto from 'crypto';
import { getFirebaseConfig, getFcmConfig } from './_env.js';

let cachedToken = null;
let cachedTokenExp = 0;

export async function getDirectoryAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && now < cachedTokenExp - 300) return cachedToken;
  const fcm = getFcmConfig();
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: fcm.clientEmail,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  };
  const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
  const data = `${b64(header)}.${b64(claim)}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(data);
  const jwt = `${data}.${signer.sign(fcm.privateKey, 'base64url')}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  if (!res.ok) throw new Error(`OAuth token error ${res.status}`);
  const tok = await res.json();
  cachedToken = tok.access_token;
  cachedTokenExp = now + (tok.expires_in || 3600);
  return cachedToken;
}

export function fromFsVal(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromFsVal);
  if ('mapValue' in v) {
    const out = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) out[k] = fromFsVal(val);
    return out;
  }
  return null;
}

export function toFsVal(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (Array.isArray(val)) return { arrayValue: { values: val.map(toFsVal) } };
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) fields[k] = toFsVal(v);
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function buildDirectoryEntry(uid, d = {}) {
  return {
    uid: String(uid || d.uid || ''),
    name: String(d.fullName || d.name || d.displayName || '').trim(),
    fullName: String(d.fullName || d.name || d.displayName || '').trim(),
    phoneNumber: String(
      d.phoneNumber || d.phone || d.mobile || d.tel ||
      (/^\d{7,12}@/.test(String(d.email || '')) ? String(d.email).split('@')[0] : '') || ''
    ).trim(),
    accountNumber: String(d.accountNumber || d.clientNumber || d.account_number || '').trim(),
    balance: Number(d.balance || 0),
    status: String(d.status || 'active').trim(),
    isAgent: d.agentEnabled === true || d.isAgent === true,
    agentEnabled: d.agentEnabled === true || d.isAgent === true,
    accountType: String(d.accountType || 'user').trim(),
    parentAgentId: String(d.parentAgentId || '').trim(),
    agentName: String(d.agentName || '').trim(),
    governorate: String(d.governorate || '').trim(),
    district: String(d.district || d.city || '').trim(),
    createdAt: String(d.createdAt || ''),
    updatedAt: new Date().toISOString(),
  };
}

export async function upsertDirectoryCustomer(uid, userObj, tokenOverride = null) {
  if (!uid) return;
  try {
    const { baseUrl } = getFirebaseConfig();
    const token = tokenOverride || (await getDirectoryAccessToken());
    const entry = buildDirectoryEntry(uid, userObj);
    const url = `${baseUrl}/Lineage/customers_directory?updateMask.fieldPaths=${encodeURIComponent(`items.\`${uid}\``)}&updateMask.fieldPaths=updatedAt`;
    await fetch(url, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          items: { mapValue: { fields: { [uid]: toFsVal(entry) } } },
          updatedAt: toFsVal(new Date().toISOString()),
        },
      }),
    });
  } catch (_) {}
}

export async function updateDirectoryBalance(uid, newBalance, tokenOverride = null) {
  if (!uid) return;
  const numBal = Number(newBalance);
  if (!Number.isFinite(numBal)) return;
  try {
    const { baseUrl } = getFirebaseConfig();
    const token = tokenOverride || (await getDirectoryAccessToken());
    const url = `${baseUrl}/Lineage/customers_directory?updateMask.fieldPaths=${encodeURIComponent(`items.\`${uid}\`.balance`)}&updateMask.fieldPaths=${encodeURIComponent(`items.\`${uid}\`.updatedAt`)}&updateMask.fieldPaths=updatedAt`;
    await fetch(url, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          items: {
            mapValue: {
              fields: {
                [uid]: {
                  mapValue: {
                    fields: {
                      balance: toFsVal(numBal),
                      updatedAt: toFsVal(new Date().toISOString()),
                    },
                  },
                },
              },
            },
          },
          updatedAt: toFsVal(new Date().toISOString()),
        },
      }),
    });
  } catch (_) {}
}

export async function readCustomersDirectory(tokenOverride = null) {
  const { baseUrl } = getFirebaseConfig();
  const token = tokenOverride || (await getDirectoryAccessToken());
  const res = await fetch(`${baseUrl}/Lineage/customers_directory`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const doc = await res.json();
  const items = fromFsVal(doc.fields?.items) || {};
  return Object.entries(items)
    .filter(([, v]) => v && typeof v === 'object' && v.uid)
    .map(([, v]) => v);
}

export async function pushRecentTransaction(entry, tokenOverride = null) {
  if (!entry || (!entry.id && !entry.trxId)) return;
  try {
    const { baseUrl } = getFirebaseConfig();
    const token = tokenOverride || (await getDirectoryAccessToken());
    const uid = String(entry.customerId || entry.uid || '').trim();
    if (uid && (!entry.customerName || String(entry.customerName).trim() === uid)) {
      try {
        const uRes = await fetch(`${baseUrl}/users/${encodeURIComponent(uid)}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (uRes.ok) {
          const uDoc = await uRes.json();
          const uf = uDoc.fields || {};
          const nm = fromFsVal(uf.fullName) || fromFsVal(uf.name) || fromFsVal(uf.displayName) || '';
          if (nm) entry = { ...entry, customerName: String(nm).trim() };
        }
      } catch (_) {}
    }
    const url = `${baseUrl}/Lineage/recent_transactions`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    let list = [];
    if (res.ok) {
      const doc = await res.json();
      const parsed = fromFsVal(doc.fields?.list);
      if (Array.isArray(parsed)) list = parsed;
    }
    const entryId = String(entry.id || entry.trxId || '');
    const filtered = list.filter((x) => String(x?.id || x?.trxId || '') !== entryId);
    const updated = [entry, ...filtered].slice(0, 30);
    await fetch(url, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          list: toFsVal(updated),
          updatedAt: toFsVal(new Date().toISOString()),
        },
      }),
    });
  } catch (_) {}
}

export async function updateRecentTransactionStatus(opId, status, newBalance = null, tokenOverride = null) {
  const ids = (Array.isArray(opId) ? opId : [opId])
    .map((v) => String(v || '').trim())
    .filter(Boolean);
  if (ids.length === 0) return;
  const idSet = new Set(ids);
  try {
    const { baseUrl } = getFirebaseConfig();
    const token = tokenOverride || (await getDirectoryAccessToken());
    const url = `${baseUrl}/Lineage/recent_transactions`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return;
    const doc = await res.json();
    const list = fromFsVal(doc.fields?.list);
    if (!Array.isArray(list) || list.length === 0) return;
    let changed = false;
    const stLower = String(status || '').trim().toLowerCase();
    const normalizedStatus = (stLower === 'completed' || stLower === 'success' || stLower === 'جاهز' || stLower === 'ناجحة')
      ? 'completed'
      : ((stLower === 'failed' || stLower === 'fail' || stLower === 'error' || stLower === 'فاشلة' || stLower === 'غير جاهز')
        ? 'failed'
        : 'pending');
    const readiness = normalizedStatus === 'completed' ? 'جاهز' : (normalizedStatus === 'failed' ? 'فاشلة' : 'قيد الانتظار');
    const updated = list.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const candidates = [item.id, item.trxId, item.transid, item.operationId, item.rcpt]
        .map((v) => String(v || '').trim())
        .filter(Boolean);
      if (!candidates.some((c) => idSet.has(c))) return item;
      changed = true;
      return {
        ...item,
        s: normalizedStatus,
        status: normalizedStatus,
        r: readiness,
        readiness,
        ...(newBalance !== null && Number.isFinite(Number(newBalance))
          ? { nb: Number(newBalance), newBalance: Number(newBalance) }
          : {}),
      };
    });
    if (!changed) return;
    await fetch(url, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          list: toFsVal(updated),
          updatedAt: toFsVal(new Date().toISOString()),
        },
      }),
    });
  } catch (_) {}
}
