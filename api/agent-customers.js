import crypto from 'crypto';
import { getFirebaseConfig, getFcmConfig } from './_env.js';
import { verifyFirebaseIdToken } from './_auth.js';
import { dispatchSmsViaAdmin } from './sms-gateway.js';
import { sendUserDeviceNotification } from './_notify.js';
import { getMessagesConfig, resolveNotificationTemplate } from './_messages-config.js';
import { readCustomersDirectory, upsertDirectoryCustomer } from './_customers-directory.js';

const { projectId: FIREBASE_PROJECT_ID, baseUrl: FIRESTORE_BASE, runQueryUrl: FIRESTORE_RUN_QUERY } = getFirebaseConfig();
const FIRESTORE_AGGREGATE = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents:runAggregationQuery`;
const FCM_CONFIG = getFcmConfig();

let cachedToken = null;
let cachedTokenExp = 0;

async function getAdminAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && now < cachedTokenExp - 300) {
    return cachedToken;
  }
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: FCM_CONFIG.clientEmail,
    scope:
      'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  };
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const data = `${b64(header)}.${b64(claim)}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(data);
  const sig = signer.sign(FCM_CONFIG.privateKey, 'base64url');

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${data}.${sig}`,
    }),
  });
  const json = await res.json();
  if (!json.access_token) {
    throw new Error('Failed to get admin access token');
  }
  cachedToken = json.access_token;
  cachedTokenExp = now + (json.expires_in || 3600);
  return cachedToken;
}

function fromFsValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromFsValue);
  if ('mapValue' in v) {
    const out = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) {
      out[k] = fromFsValue(val);
    }
    return out;
  }
  return null;
}

function toFsValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFsValue) } };
  }
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFsValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function docToJs(doc) {
  const out = {};
  for (const [k, v] of Object.entries(doc?.fields || {})) {
    out[k] = fromFsValue(v);
  }
  if (doc?.name) {
    out.uid = doc.name.split('/').pop();
  }
  return out;
}

async function getUserDoc(uid, token) {
  const res = await fetch(`${FIRESTORE_BASE}/users/${encodeURIComponent(uid)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const doc = await res.json();
  return docToJs(doc);
}

async function patchUserDoc(uid, fieldsObj, token) {
  const maskParams = Object.keys(fieldsObj)
    .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
    .join('&');
  const fields = {};
  for (const [k, v] of Object.entries(fieldsObj)) {
    fields[k] = toFsValue(v);
  }
  const res = await fetch(`${FIRESTORE_BASE}/users/${encodeURIComponent(uid)}?${maskParams}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Firestore patch failed: ${res.status} ${errText}`);
  }
  return res.json();
}

function normalizePermissions(rawPerms) {
  const p = rawPerms && typeof rawPerms === 'object' ? rawPerms : {};
  return {
    canViewLoginName: p.canViewLoginName !== false,
    canFundCustomer: p.canFundCustomer !== false,
    canViewCustomerReport: p.canViewCustomerReport !== false,
    canResetCustomerPassword: p.canResetCustomerPassword !== false,
    canManageCustomerDevices: p.canManageCustomerDevices !== false,
    canToggleCustomerStatus: p.canToggleCustomerStatus !== false,
    canCreateCustomer: p.canCreateCustomer !== false,
  };
}

function normalizePhone(raw) {
  let d = String(raw || '').replace(/[^\d]/g, '');
  if (d.startsWith('00967')) d = d.slice(5);
  else if (d.startsWith('967') && d.length > 9) d = d.slice(3);
  if (d.startsWith('0') && d.length === 10) d = d.slice(1);
  return d;
}

function mapUserToCustomer(u) {
  return {
    uid: u.uid,
    name: u.name || u.fullName || '',
    phoneNumber: u.phoneNumber || u.phone || u.mobile || '',
    accountNumber: u.accountNumber || u.clientNumber || '',
    district: u.district || u.city || '',
    balance: Number(u.balance || 0),
    isDisabled: u.isDisabled === true,
    mustVerifyAccount: u.mustVerifyAccount === true,
    createdAt: u.createdAt || '',
  };
}

async function queryAgentCustomersPage(agentUid, token, { limit = 10, startAfterUid = '' } = {}) {
  const pageSize = Math.min(Math.max(Number(limit) || 10, 1), 500);
  const structuredQuery = {
    from: [{ collectionId: 'users' }],
    where: {
      fieldFilter: {
        field: { fieldPath: 'parentAgentId' },
        op: 'EQUAL',
        value: { stringValue: agentUid },
      },
    },
    orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }],
    limit: pageSize + 1,
  };
  if (startAfterUid) {
    structuredQuery.startAt = {
      values: [
        {
          referenceValue: `projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/users/${startAfterUid}`,
        },
      ],
      before: false,
    };
  }

  const qRes = await fetch(FIRESTORE_RUN_QUERY, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ structuredQuery }),
  });
  const rows = await qRes.json();
  const docs = [];
  if (Array.isArray(rows)) {
    for (const r of rows) {
      if (!r.document) continue;
      docs.push(mapUserToCustomer(docToJs(r.document)));
    }
  }
  const hasMore = docs.length > pageSize;
  const customers = hasMore ? docs.slice(0, pageSize) : docs;
  const nextCursor = customers.length > 0 ? customers[customers.length - 1].uid : '';
  return { customers, hasMore, nextCursor };
}

async function countAgentCustomers(agentUid, token) {
  try {
    const res = await fetch(FIRESTORE_AGGREGATE, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        structuredAggregationQuery: {
          structuredQuery: {
            from: [{ collectionId: 'users' }],
            where: {
              fieldFilter: {
                field: { fieldPath: 'parentAgentId' },
                op: 'EQUAL',
                value: { stringValue: agentUid },
              },
            },
          },
          aggregations: [{ alias: 'total', count: {} }],
        },
      }),
    });
    const rows = await res.json();
    const val = rows?.[0]?.result?.aggregateFields?.total?.integerValue;
    return val !== undefined ? Number(val) : null;
  } catch (_) {
    return null;
  }
}

async function searchAgentCustomerDirect(agentUid, token, rawQuery) {
  const q = String(rawQuery || '').trim();
  if (!q) return [];
  const digits = q.replace(/[^\d]/g, '');
  const seen = new Set();
  const results = [];

  const addDocs = (rows) => {
    if (!Array.isArray(rows)) return;
    for (const r of rows) {
      if (!r.document) continue;
      const u = docToJs(r.document);
      if (String(u.parentAgentId || '') !== agentUid) continue;
      if (seen.has(u.uid)) continue;
      seen.add(u.uid);
      results.push(mapUserToCustomer(u));
    }
  };

  if (digits.length >= 3) {
    for (const fieldPath of ['phoneNumber', 'accountNumber']) {
      const qRes = await fetch(FIRESTORE_RUN_QUERY, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'users' }],
            where: {
              compositeFilter: {
                op: 'AND',
                filters: [
                  { fieldFilter: { field: { fieldPath }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: digits } } },
                  { fieldFilter: { field: { fieldPath }, op: 'LESS_THAN_OR_EQUAL', value: { stringValue: `${digits}\uf8ff` } } },
                ],
              },
            },
            limit: 15,
          },
        }),
      });
      addDocs(await qRes.json());
    }
  }

  if (q.length >= 2 && !/^\d+$/.test(q)) {
    for (const fieldPath of ['fullName', 'name']) {
      try {
        const qRes = await fetch(FIRESTORE_RUN_QUERY, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            structuredQuery: {
              from: [{ collectionId: 'users' }],
              where: {
                compositeFilter: {
                  op: 'AND',
                  filters: [
                    { fieldFilter: { field: { fieldPath: 'parentAgentId' }, op: 'EQUAL', value: { stringValue: agentUid } } },
                    { fieldFilter: { field: { fieldPath }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: q } } },
                    { fieldFilter: { field: { fieldPath }, op: 'LESS_THAN_OR_EQUAL', value: { stringValue: `${q}\uf8ff` } } },
                  ],
                },
              },
              limit: 20,
            },
          }),
        });
        if (qRes.ok) addDocs(await qRes.json());
      } catch (_) {}
    }
    if (results.length === 0) {
      try {
        const qLow = q.toLowerCase();
        const page = await queryAgentCustomersPage(agentUid, token, { limit: 500 });
        for (const c of page.customers || []) {
          const hay = `${c.fullName || ''} ${c.name || ''} ${c.phoneNumber || ''} ${c.accountNumber || ''}`.toLowerCase();
          if (hay.includes(qLow) && !seen.has(c.uid)) {
            seen.add(c.uid);
            results.push(c);
          }
        }
      } catch (_) {}
    }
  }
  return results;
}

async function allocateSequentialAccountNumber(token) {
  const cfgPath = `projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/Lineage/app_config`;
  const beginRes = await fetch(
    `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents:beginTransaction`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ options: { readWrite: {} } }),
    }
  );
  const beginJson = await beginRes.json();
  const tx = beginJson.transaction;
  if (!tx) throw new Error('Failed to start accountNumber transaction');

  const getRes = await fetch(
    `${FIRESTORE_BASE}/Lineage/app_config?transaction=${encodeURIComponent(tx)}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  let nextNum = 10000;
  if (getRes.ok) {
    const doc = await getRes.json();
    const cur = Number(fromFsValue(doc.fields?.nextAccountNumber) || 0);
    if (Number.isInteger(cur) && cur >= 10000) nextNum = cur;
  }

  const commitRes = await fetch(
    `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents:commit`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        transaction: tx,
        writes: [
          {
            update: {
              name: cfgPath,
              fields: { nextAccountNumber: { integerValue: String(nextNum + 1) } },
            },
            updateMask: { fieldPaths: ['nextAccountNumber'] },
          },
        ],
      }),
    }
  );
  if (!commitRes.ok) {
    throw new Error('Failed to commit sequential accountNumber');
  }
  return String(nextNum);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method Not Allowed' });
  }

  try {
    const decoded = await verifyFirebaseIdToken(req);
    const agentUid = decoded?.uid ? String(decoded.uid) : '';
    if (!agentUid) {
      return res.status(401).json({ success: false, message: 'يرجى تسجيل الدخول أولاً.' });
    }

    const token = await getAdminAccessToken();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const action = String(body.action || '').trim();
    const agentDoc = await getUserDoc(agentUid, token);

    if (action === 'sync_self') {
      if (agentDoc) {
        const rawAcc = String(agentDoc.accountNumber || '').trim();
        const curAcc = Number(rawAcc);
        if (!Number.isInteger(curAcc) || curAcc < 10000 || rawAcc.length >= 7) {
          try {
            const seqAcc = await allocateSequentialAccountNumber(token);
            await patchUserDoc(
              agentUid,
              { accountNumber: seqAcc, clientNumber: seqAcc },
              token
            );
            agentDoc.accountNumber = seqAcc;
            agentDoc.clientNumber = seqAcc;
          } catch (_) {}
        }
        await upsertDirectoryCustomer(agentUid, agentDoc, token);
      }
      return res.status(200).json({
        success: true,
        accountNumber: String(agentDoc?.accountNumber || ''),
      });
    }

    const isAgent = agentDoc?.agentEnabled === true || agentDoc?.isAgent === true;
    if (!isAgent) {
      return res.status(403).json({
        success: false,
        code: 'NOT_AGENT',
        message: 'ليس لديك صلاحية ! راجع الإدارة بخصوص ذالك',
      });
    }

    const perms = normalizePermissions(agentDoc?.agentPermissions);

    if (action === 'check_count') {
      const totalCount = await countAgentCustomers(agentUid, token);
      return res.status(200).json({ success: true, totalCount });
    }

    if (action === 'list') {
      const search = String(body.search || '').trim();
      const dirList = await readCustomersDirectory(token).catch(() => null);
      if (Array.isArray(dirList)) {
        let myCustomers = dirList
          .filter((c) => String(c.parentAgentId || '') === agentUid)
          .map(mapUserToCustomer)
          .sort((a, b) => {
            const cmp = String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
            return cmp !== 0 ? cmp : String(a.uid || '').localeCompare(String(b.uid || ''));
          });
        if (search) {
          const qLow = search.toLowerCase();
          myCustomers = myCustomers.filter((c) =>
            `${c.name || ''} ${c.fullName || ''} ${c.phoneNumber || ''} ${c.accountNumber || ''}`
              .toLowerCase()
              .includes(qLow)
          );
        }
        return res.status(200).json({
          success: true,
          permissions: perms,
          customers: myCustomers,
          totalCount: myCustomers.length,
          hasMore: false,
          nextCursor: '',
        });
      }
      if (search) {
        const found = await searchAgentCustomerDirect(agentUid, token, search);
        return res.status(200).json({
          success: true,
          permissions: perms,
          customers: found,
          hasMore: false,
          nextCursor: '',
        });
      }
      const limit = Number(body.limit) || 20;
      const startAfterUid = String(body.startAfterUid || '').trim();
      const [page, totalCount] = await Promise.all([
        queryAgentCustomersPage(agentUid, token, { limit, startAfterUid }),
        !startAfterUid ? countAgentCustomers(agentUid, token) : Promise.resolve(null),
      ]);
      return res.status(200).json({
        success: true,
        permissions: perms,
        customers: page.customers,
        totalCount: totalCount ?? undefined,
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      });
    }

    if (action === 'payments_report') {
      const fromMs = Number(body.fromMs) || 0;
      const toMs = Number(body.toMs) || Date.now();

      const dir = await readCustomersDirectory(token);
      let childList = (dir?.customers || [])
        .filter((c) => c && String(c.parentAgentId || '').trim() === agentUid)
        .map((c) => ({
          uid: String(c.uid || '').trim(),
          name: String(c.fullName || c.name || c.phoneNumber || 'عميل').trim(),
        }))
        .filter((c) => c.uid);

      if (childList.length === 0) {
        const qRes = await fetch(FIRESTORE_RUN_QUERY, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            structuredQuery: {
              from: [{ collectionId: 'users' }],
              where: {
                fieldFilter: {
                  field: { fieldPath: 'parentAgentId' },
                  op: 'EQUAL',
                  value: { stringValue: agentUid },
                },
              },
              limit: 500,
            },
          }),
        });
        const rows = await qRes.json();
        if (Array.isArray(rows)) {
          for (const r of rows) {
            if (!r.document?.name) continue;
            const u = docToJs(r.document);
            childList.push({
              uid: r.document.name.split('/').pop(),
              name: String(u.fullName || u.name || u.phoneNumber || 'عميل').trim(),
            });
          }
        }
      }

      const parseTxMs = (val) => {
        if (!val) return null;
        if (typeof val === 'number') return val;
        const t = Date.parse(String(val));
        return Number.isNaN(t) ? null : t;
      };

      const isCompletedTx = (tx) => {
        const st = String(tx.s ?? tx.status ?? '').toLowerCase().trim();
        const rd = String(tx.r ?? tx.readiness ?? '').toLowerCase().trim();
        const combined = `${st} ${rd}`;
        if (
          combined.includes('فاشل') ||
          combined.includes('ملغ') ||
          combined.includes('مرفوض') ||
          combined.includes('غير جاهز') ||
          st === 'failed' ||
          st === 'rejected' ||
          st === 'cancelled'
        ) {
          return false;
        }
        return true;
      };

      const isCreditTx = (tx) => {
        const dirVal = String(tx.dir ?? tx.direction ?? '').toLowerCase().trim();
        if (dirVal === 'credit' || dirVal === 'in') return true;
        if (dirVal === 'debit' || dirVal === 'out') return false;
        const tRaw = String(tx.t ?? tx.transactionType ?? '');
        return (
          tRaw.includes('سند قبض') ||
          tRaw.includes('تغذية') ||
          tRaw.includes('إيداع') ||
          tRaw.includes('استلام حوالة') ||
          tRaw.includes('استرداد')
        );
      };

      const accumulateInto = (totals, list) => {
        let oldestMs = Infinity;
        if (!Array.isArray(list)) return oldestMs;
        for (const tx of list) {
          if (!tx || typeof tx !== 'object') continue;
          const ms = parseTxMs(tx.d ?? tx.date ?? tx.createdAt);
          if (ms !== null && ms < oldestMs) oldestMs = ms;
          if (!isCompletedTx(tx) || isCreditTx(tx)) continue;
          if (ms === null || ms < fromMs || ms > toMs) continue;

          const tRaw = String(tx.t ?? tx.transactionType ?? '');
          if (
            tRaw.includes('شراء كرت') ||
            tRaw.includes('تحويل') ||
            tRaw.includes('تغذية') ||
            tRaw.includes('إيداع') ||
            tRaw.includes('ايداع') ||
            tRaw.includes('منظومة') ||
            tRaw.includes('كهرباء') ||
            tRaw.includes('ماء') ||
            tRaw.includes('مياه') ||
            tRaw.includes('ببجي') ||
            tRaw.includes('فري فاير') ||
            tRaw.includes('سحب')
          ) {
            continue;
          }

          const amt = Math.abs(Number(tx.a ?? tx.amount ?? 0) || 0);
          const net = String(tx.net ?? tx.networkName ?? tx.network ?? '').toLowerCase().trim();
          const op = String(tx.op ?? tx.operationType ?? tx.operatorName ?? '').toLowerCase().trim();
          const text = `${net} ${op} ${tRaw.toLowerCase()}`.trim();

          if (text.includes('فورجي') || text.includes('4g') || text.includes('yem4g')) {
            totals['يمن فورجي'] += amt;
          } else if (
            text.includes('يمن موبايل') ||
            text.includes('موبايل') ||
            text.includes('yemen_mobile') ||
            text.includes('yemen_north')
          ) {
            totals['يمن موبايل'] += amt;
          } else if (text.includes('سبأ') || text.includes('سبا') || text.includes('saba')) {
            totals['سبأفون'] += amt;
          } else if (
            tx.gameId == null &&
            !text.includes('نيو') &&
            !text.includes('ببجي') &&
            !text.includes('لعبة') &&
            (net === 'يو' ||
              op.includes('تسديد يو') ||
              text.includes('you') ||
              /(^|\s)يو(\s|$)/.test(text))
          ) {
            totals['YOU'] += amt;
          } else if (
            net === 'واي' ||
            op.includes('تسديد واي') ||
            text.includes('why') ||
            /(^|\s)واي(\s|$)/.test(text)
          ) {
            totals['واي'] += amt;
          } else if (
            text.includes('الإنترنت الأرضي') ||
            text.includes('الانترنت الأرضي') ||
            text.includes('الانترنت الارضي') ||
            text.includes('انترنت') ||
            text.includes('إنترنت') ||
            text.includes('يمن نت') ||
            text.includes('adsl') ||
            net === 'النت'
          ) {
            totals['النت'] += amt;
          } else if (
            text.includes('الهاتف الثابت') ||
            text.includes('ثابت') ||
            text.includes('hatif')
          ) {
            totals['الثابت'] += amt;
          } else if (text.includes('عدن') || text.includes('aden')) {
            totals['عدن نت'] += amt;
          }
        }
        return oldestMs;
      };

      const childrenResults = [];
      for (let i = 0; i < childList.length; i += 10) {
        const batch = childList.slice(i, i + 10);
        const batchRes = await Promise.all(
          batch.map(async (child) => {
            const totals = {
              'يمن موبايل': 0,
              'سبأفون': 0,
              'YOU': 0,
              'واي': 0,
              'الثابت': 0,
              'النت': 0,
              'عدن نت': 0,
              'يمن فورجي': 0,
            };
            try {
              const hRes = await fetch(
                `${FIRESTORE_BASE}/users/${encodeURIComponent(child.uid)}/transactions/history`,
                { headers: { Authorization: `Bearer ${token}` } }
              );
              if (hRes.ok) {
                const hJson = await hRes.json();
                const list = fromFsValue(hJson.fields?.list);
                const oldestMs = accumulateInto(totals, list);
                const activePart = Number(fromFsValue(hJson.fields?.activePart) || 0);
                if (activePart >= 1 && oldestMs >= fromMs) {
                  for (let p = activePart; p >= 1; p--) {
                    const pRes = await fetch(
                      `${FIRESTORE_BASE}/users/${encodeURIComponent(child.uid)}/transactions/history${p}`,
                      { headers: { Authorization: `Bearer ${token}` } }
                    );
                    if (!pRes.ok) continue;
                    const pJson = await pRes.json();
                    const pList = fromFsValue(pJson.fields?.list);
                    const pOldest = accumulateInto(totals, pList);
                    if (pOldest < fromMs) break;
                  }
                }
              }
            } catch (_) {}
            const grand = Object.values(totals).reduce((s, v) => s + v, 0);
            return { uid: child.uid, name: child.name, totals, grand };
          })
        );
        childrenResults.push(...batchRes);
      }

      return res.status(200).json({
        success: true,
        children: childrenResults,
      });
    }

    if (action === 'children_transactions') {
      const qRes = await fetch(FIRESTORE_RUN_QUERY, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'users' }],
            where: {
              fieldFilter: {
                field: { fieldPath: 'parentAgentId' },
                op: 'EQUAL',
                value: { stringValue: agentUid },
              },
            },
            limit: 500,
          },
        }),
      });
      const rows = await qRes.json();
      const childUids = [];
      if (Array.isArray(rows)) {
        for (const r of rows) {
          if (r.document?.name) childUids.push(r.document.name.split('/').pop());
        }
      }
      const allLists = await Promise.all(
        childUids.map(async (cUid) => {
          const histRes = await fetch(
            `${FIRESTORE_BASE}/users/${encodeURIComponent(cUid)}/transactions/history`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (!histRes.ok) return [];
          const histJson = await histRes.json();
          const parsed = fromFsValue(histJson.fields?.list);
          return Array.isArray(parsed) ? parsed : [];
        })
      );
      return res.status(200).json({
        success: true,
        transactions: allLists.flat(),
      });
    }

    if (action === 'create_customer') {
      if (!perms.canCreateCustomer) {
        return res.status(403).json({
          success: false,
          message: 'ليس لديك صلاحية إنشاء حساب عميل ! راجع الإدارة بخصوص ذالك',
        });
      }
      const fullName = String(body.fullName || '').trim();
      const phone = normalizePhone(body.phoneNumber);
      const password = String(body.password || '').trim();
      const governorate = String(body.governorate || '').trim();
      const district = String(body.district || '').trim();

      if (fullName.length < 3) {
        return res.status(400).json({ success: false, message: 'يرجى إدخال اسم العميل الثلاثي بشكل صحيح.' });
      }
      if (phone.length !== 9) {
        return res.status(400).json({ success: false, message: 'يرجى إدخال رقم جوال يمني صحيح مكون من 9 أرقام.' });
      }
      if (password.length < 6) {
        return res.status(400).json({ success: false, message: 'يجب أن تكون كلمة السر 6 أحرف أو أرقام على الأقل.' });
      }

      const email = `${phone}@starmobile.com`;
      const dupRes = await fetch(FIRESTORE_RUN_QUERY, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'users' }],
            where: {
              fieldFilter: {
                field: { fieldPath: 'phoneNumber' },
                op: 'EQUAL',
                value: { stringValue: phone },
              },
            },
            limit: 1,
          },
        }),
      });
      const dupRows = await dupRes.json();
      if (Array.isArray(dupRows) && dupRows.some((r) => Boolean(r.document))) {
        return res.status(409).json({ success: false, message: 'رقم الجوال مسجل مسبقاً في النظام.' });
      }

      const signUpRes = await fetch(
        `https://identitytoolkit.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/accounts`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            email,
            password,
            displayName: fullName,
            emailVerified: false,
          }),
        }
      );
      const signUpData = await signUpRes.json().catch(() => ({}));
      if (!signUpRes.ok || !signUpData.localId) {
        const msg = String(signUpData?.error?.message || '');
        if (msg.includes('EMAIL_EXISTS')) {
          return res.status(409).json({ success: false, message: 'هذا الحساب مسجل مسبقاً.' });
        }
        return res.status(400).json({
          success: false,
          message: `تعذر إنشاء الحساب: ${msg || signUpRes.status}`,
        });
      }

      const newUid = String(signUpData.localId);
      const accountNumber = await allocateSequentialAccountNumber(token);
      const nowIso = new Date().toISOString();

      await patchUserDoc(
        newUid,
        {
          uid: newUid,
          accountNumber,
          clientNumber: accountNumber,
          name: fullName,
          fullName,
          email,
          phoneNumber: phone,
          governorate,
          district,
          city: district || governorate,
          accountType: 'user',
          balance: 0,
          parentAgentId: agentUid,
          agentUid,
          agentName: agentDoc?.name || agentDoc?.fullName || '',
          mustVerifyAccount: true,
          isDisabled: false,
          createdAt: nowIso,
        },
        token
      );

      const createdObj = {
        uid: newUid,
        name: fullName,
        fullName,
        phoneNumber: phone,
        accountNumber,
        clientNumber: accountNumber,
        governorate,
        district: district || governorate,
        accountType: 'user',
        balance: 0,
        parentAgentId: agentUid,
        agentName: agentDoc?.name || agentDoc?.fullName || '',
        status: 'active',
        createdAt: nowIso,
      };
      await upsertDirectoryCustomer(newUid, createdObj, token);

      const newCustomerEntry = {
        uid: newUid,
        name: fullName,
        phoneNumber: phone,
        accountNumber,
        district: district || governorate,
        balance: 0,
        isDisabled: false,
        mustVerifyAccount: true,
        createdAt: nowIso,
      };
      return res.status(200).json({
        success: true,
        message: 'تم إنشاء حساب العميل بنجاح',
        customer: newCustomerEntry,
      });
    }

    const customerUid = String(body.customerUid || '').trim();
    if (!customerUid) {
      return res.status(400).json({ success: false, message: 'معرف العميل مطلوب.' });
    }
    const customerDoc = await getUserDoc(customerUid, token);
    if (!customerDoc || String(customerDoc.parentAgentId || '') !== agentUid) {
      return res.status(403).json({ success: false, message: 'هذا العميل غير تابع لحسابك.' });
    }

    if (action === 'customer_statement') {
      if (!perms.canViewCustomerReport) {
        return res.status(403).json({
          success: false,
          message: 'ليس لديك صلاحية عرض تقرير حساب العميل',
        });
      }
      const histRes = await fetch(
        `${FIRESTORE_BASE}/users/${encodeURIComponent(customerUid)}/transactions/history`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      let list = [];
      if (histRes.ok) {
        const histJson = await histRes.json();
        const parsed = fromFsValue(histJson.fields?.list);
        if (Array.isArray(parsed)) list = parsed;
      }
      return res.status(200).json({
        success: true,
        customer: {
          uid: customerUid,
          name: customerDoc.name || customerDoc.fullName || '',
          phoneNumber: customerDoc.phoneNumber || '',
          accountNumber: customerDoc.accountNumber || '',
          balance: Number(customerDoc.balance || 0),
        },
        transactions: list,
      });
    }

    if (action === 'reset_password') {
      if (!perms.canResetCustomerPassword) {
        return res.status(403).json({
          success: false,
          message: 'ليس لديك صلاحية استعادة كلمة السر للعميل',
        });
      }
      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
      let newPassword = '';
      for (let i = 0; i < 9; i++) {
        newPassword += chars.charAt(Math.floor(Math.random() * chars.length));
      }
      const updRes = await fetch(
        `https://identitytoolkit.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/accounts:update`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            localId: customerUid,
            password: newPassword,
          }),
        }
      );
      const updData = await updRes.json().catch(() => ({}));
      if (!updRes.ok) {
        return res.status(500).json({
          success: false,
          message: `تعذر تحديث كلمة السر: ${updData?.error?.message || updRes.status}`,
        });
      }

      await patchUserDoc(customerUid, { mustVerifyAccount: true }, token);

      const phone = normalizePhone(customerDoc.phoneNumber);
      const smsMsg = `كلمة السر الجديدة لحسابك في ستار موبايل هي: ${newPassword}\nيرجى تسجيل الدخول وتأكيد الحساب`;
      const smsRes = await dispatchSmsViaAdmin({
        templateKey: 'agent_reset_password',
        phone,
        customMessage: smsMsg,
        accessToken: token,
      });

      return res.status(200).json({
        success: true,
        newPassword,
        phone,
        smsDispatched: Boolean(smsRes?.success),
        message: 'تم إنشاء كلمة السر الجديدة بنجاح',
      });
    }

    if (action === 'devices_list') {
      if (!perms.canManageCustomerDevices) {
        return res.status(403).json({
          success: false,
          message: 'ليس لديك صلاحية تأكيد أجهزة العميل',
        });
      }
      const devRes = await fetch(
        `${FIRESTORE_BASE}/users/${encodeURIComponent(customerUid)}/user_devices/${encodeURIComponent(customerUid)}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      let devices = [];
      if (devRes.ok) {
        const devJson = await devRes.json();
        const parsed = fromFsValue(devJson.fields?.devices);
        if (Array.isArray(parsed)) devices = parsed;
      }
      return res.status(200).json({ success: true, devices });
    }

    if (action === 'devices_save') {
      if (!perms.canManageCustomerDevices) {
        return res.status(403).json({
          success: false,
          message: 'ليس لديك صلاحية تأكيد أجهزة العميل',
        });
      }
      const incoming = Array.isArray(body.devices) ? body.devices : [];
      const existingRes = await fetch(
        `${FIRESTORE_BASE}/users/${encodeURIComponent(customerUid)}/user_devices/${encodeURIComponent(customerUid)}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      let prevApprovedIds = new Set();
      if (existingRes.ok) {
        const existingJson = await existingRes.json();
        const parsedPrev = fromFsValue(existingJson.fields?.devices);
        if (Array.isArray(parsedPrev)) {
          parsedPrev.forEach((d) => {
            if (d && String(d.status || '').toLowerCase() === 'approved') {
              prevApprovedIds.add(String(d.deviceId || '').trim());
            }
          });
        }
      }

      const sanitized = incoming
        .filter((d) => d && typeof d === 'object' && String(d.deviceId || '').trim())
        .map((d, idx) => {
          const rawSt = String(d.status || 'approved').toLowerCase().trim();
          const st = ['approved', 'pending', 'blocked'].includes(rawSt) ? rawSt : 'approved';
          return {
            deviceId: String(d.deviceId).trim(),
            hardwareId: String(d.hardwareId || d.deviceId).trim(),
            model: String(d.model || 'جهاز معتمد من الوكيل').trim(),
            os: String(d.os || '').trim(),
            status: st,
            verifiedVia: st === 'approved' ? String(d.verifiedVia || 'agent') : String(d.verifiedVia || ''),
            isPrimary: d.isPrimary === true || idx === 0,
            updatedAt: String(d.updatedAt || new Date().toISOString()),
          };
        });

      const devUrl = `${FIRESTORE_BASE}/users/${encodeURIComponent(customerUid)}/user_devices/${encodeURIComponent(customerUid)}?updateMask.fieldPaths=devices&updateMask.fieldPaths=userId`;
      const saveRes = await fetch(devUrl, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fields: {
            userId: { stringValue: customerUid },
            devices: toFsValue(sanitized),
          },
        }),
      });
      if (!saveRes.ok) {
        return res.status(500).json({ success: false, message: 'تعذر حفظ الأجهزة المرخصة.' });
      }

      const newlyApproved = sanitized.some(
        (d) => d.status === 'approved' && !prevApprovedIds.has(d.deviceId)
      );
      if (newlyApproved) {
        await patchUserDoc(customerUid, { mustVerifyAccount: false }, token);
        const msgCfg = await getMessagesConfig();
        const devTpl = resolveNotificationTemplate(
          msgCfg,
          'device_approved_agent',
          {},
          {
            title: 'تم اعتماد جهازك بنجاح',
            body: 'تهانينا! تمت الموافقة على جهازك من قبل الوكيل، يمكنك الآن الدخول إلى حسابك ومتابعة خدماتك.',
          }
        );
        if (devTpl.enabled !== false) {
          await sendUserDeviceNotification({
            accessToken: token,
            projectId: FIREBASE_PROJECT_ID,
            firestoreBase: FIRESTORE_BASE,
            uid: customerUid,
            title: devTpl.title,
            body: devTpl.body,
            type: 'device_approved',
            data: { approvedBy: 'agent' },
          });
        }
      }
      return res.status(200).json({ success: true, devices: sanitized });
    }

    if (action === 'toggle_status') {
      if (!perms.canToggleCustomerStatus) {
        return res.status(403).json({
          success: false,
          message: 'ليس لديك صلاحية تفعيل أو إلغاء تفعيل حساب العميل',
        });
      }
      const nextDisabled = body.isDisabled === true;
      await fetch(
        `https://identitytoolkit.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/accounts:update`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            localId: customerUid,
            disableUser: nextDisabled,
          }),
        }
      );
      await patchUserDoc(customerUid, { isDisabled: nextDisabled }, token);
      await upsertDirectoryCustomer(
        customerUid,
        { ...customerDoc, status: nextDisabled ? 'suspended' : 'active' },
        token
      );
      return res.status(200).json({
        success: true,
        isDisabled: nextDisabled,
        message: nextDisabled ? 'تم إلغاء تفعيل حساب العميل بنجاح' : 'تم تفعيل حساب العميل بنجاح',
      });
    }

    return res.status(400).json({ success: false, message: `Unsupported action: ${action}` });
  } catch (err) {
    console.error('agent-customers error:', err);
    return res.status(500).json({
      success: false,
      message: err?.message || 'Internal Server Error',
    });
  }
}
