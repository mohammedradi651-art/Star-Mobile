import crypto from 'crypto';
import { dispatchSmsViaAdmin } from './sms-gateway.js';
import { getFirebaseConfig, getFcmConfig } from './_env.js';
import { collectUserFcmTokens } from './_notify.js';
import { updateDirectoryBalance, pushRecentTransaction } from './_customers-directory.js';
import {
  verifyFirebaseIdToken,
  verifyAdminFirebaseIdToken,
  isAdminAuthorized,
} from './_auth.js';
import {
  getMessagesConfig,
  resolveNotificationTemplate,
  dispatchMatchingServiceNotifications,
} from './_messages-config.js';
import { processPendingWhatsAppReceipts } from './_whatsapp-bot.js';

const { projectId: FIREBASE_PROJECT_ID, baseUrl: FIRESTORE_BASE, runQueryUrl: FIRESTORE_RUN_QUERY } = getFirebaseConfig();
const FCM_CONFIG = getFcmConfig();
const COMPACT_LOG_DOC = 'bank_incoming_deposits/all';
const MAX_COMPACT_ITEMS = 1500;

function compactKey(uniqueKey = '') {
  if (uniqueKey.startsWith('mashqas_')) return `m_${uniqueKey.slice(8)}`;
  if (uniqueKey.startsWith('kuraimi_')) return `k_${uniqueKey.slice(8)}`;
  return uniqueKey;
}

function expandCompactItem(it) {
  const isMashqas = it.b === 'm';
  return {
    id: it.k || '',
    uniqueKey: it.k || '',
    bank: isMashqas ? 'mashqas' : 'kuraimi',
    bankName: isMashqas ? 'المشقاص للصرافة' : 'بنك الكريمي',
    amount: Number(it.a || 0),
    operationId: it.r || '',
    referenceNumber: it.r || '',
    accountNumber: it.ac || '',
    senderName: it.sn || '',
    receivedAt: it.t || '',
    status: it.st === 1 ? 'matched' : 'available',
    matchedUserName: it.mu || '',
    matchedRequestId: it.mr || '',
    rawText: it.raw || '',
  };
}

let cachedToken = null;
let cachedTokenExp = 0;

async function getAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && now < cachedTokenExp - 300) {
    return cachedToken;
  }
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: FCM_CONFIG.clientEmail,
    scope:
      'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  };
  const b64 = (obj) =>
    Buffer.from(JSON.stringify(obj)).toString('base64url');
  const data = `${b64(header)}.${b64(claim)}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(data);
  const jwt = `${data}.${signer.sign(FCM_CONFIG.privateKey, 'base64url')}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  if (!res.ok) {
    throw new Error(`OAuth failed: ${res.status} ${await res.text()}`);
  }
  const json = await res.json();
  cachedToken = json.access_token;
  cachedTokenExp = now + (json.expires_in || 3600);
  return cachedToken;
}

function toFsValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val)
      ? { integerValue: String(val) }
      : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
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

function fromFsValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) {
    return (v.arrayValue.values || []).map(fromFsValue);
  }
  if ('mapValue' in v) {
    return fromFsFields(v.mapValue.fields || {});
  }
  return null;
}

function fromFsFields(fields = {}) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = fromFsValue(v);
  }
  return out;
}

async function fsGetDoc(docPath, token) {
  const res = await fetch(`${FIRESTORE_BASE}/${docPath}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`fsGetDoc(${docPath}) ${res.status}: ${await res.text()}`);
  }
  const doc = await res.json();
  return fromFsFields(doc.fields || {});
}

async function fsGetDocInTransaction(docPath, token, transaction) {
  const url = `${FIRESTORE_BASE}/${docPath}?transaction=${encodeURIComponent(transaction)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(
      `fsGetDocInTransaction(${docPath}) ${res.status}: ${await res.text()}`
    );
  }
  const doc = await res.json();
  return fromFsFields(doc.fields || {});
}

async function beginFirestoreTransaction(token) {
  const res = await fetch(`${FIRESTORE_BASE}:beginTransaction`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ options: { readWrite: {} } }),
  });
  if (!res.ok) {
    throw new Error(`beginTransaction failed: ${res.status} ${await res.text()}`);
  }
  return (await res.json()).transaction;
}

async function rollbackFirestoreTransaction(token, transaction) {
  if (!transaction) return;
  try {
    await fetch(`${FIRESTORE_BASE}:rollback`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ transaction }),
    });
  } catch (error) {
    console.warn('Could not roll back Firestore transaction:', error);
  }
}

async function commitFirestoreTransaction(token, transaction, writes) {
  const res = await fetch(`${FIRESTORE_BASE}:commit`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ transaction, writes }),
  });
  if (res.status === 409) {
    const error = new Error('TRANSACTION_CONFLICT');
    error.isConflict = true;
    throw error;
  }
  if (!res.ok) {
    throw new Error(`Firestore commit failed: ${res.status} ${await res.text()}`);
  }
  return res.json();
}

async function runFirestoreTransaction(token, work) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const transaction = await beginFirestoreTransaction(token);
    try {
      const result = await work(transaction);
      if (result.writes.length > 0) {
        await commitFirestoreTransaction(token, transaction, result.writes);
      } else {
        await rollbackFirestoreTransaction(token, transaction);
      }
      return result.value;
    } catch (error) {
      await rollbackFirestoreTransaction(token, transaction);
      if (error?.isConflict && attempt < 2) continue;
      throw error;
    }
  }
  throw new Error('Firestore transaction retry limit exceeded');
}

function firestoreUpdateWrite(docPath, data, exists = true) {
  const fields = {};
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) fields[key] = toFsValue(value);
  }
  return {
    update: {
      name: `projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/${docPath}`,
      fields,
    },
    updateMask: { fieldPaths: Object.keys(fields) },
    currentDocument: { exists },
  };
}

async function fsSetDoc(docPath, dataObj, token, mergeFields = null) {
  let url = `${FIRESTORE_BASE}/${docPath}`;
  if (Array.isArray(mergeFields) && mergeFields.length > 0) {
    const params = mergeFields
      .map((f) => `updateMask.fieldPaths=${encodeURIComponent(f)}`)
      .join('&');
    url += `?${params}`;
  }
  const fields = {};
  for (const [k, v] of Object.entries(dataObj)) {
    if (v !== undefined) fields[k] = toFsValue(v);
  }
  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) {
    throw new Error(`fsSetDoc(${docPath}) ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

async function fsRunQuery(structuredQuery, token) {
  const res = await fetch(FIRESTORE_RUN_QUERY, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ structuredQuery }),
  });
  if (!res.ok) {
    throw new Error(`fsRunQuery ${res.status}: ${await res.text()}`);
  }
  const rows = await res.json();
  return rows
    .filter((r) => r.document)
    .map((r) => ({
      id: r.document.name.split('/').pop(),
      ...fromFsFields(r.document.fields || {}),
    }));
}

async function sendFcmToTopic(topic, dataPayload, token) {
  const sendUrl = `https://fcm.googleapis.com/v1/projects/${FCM_CONFIG.projectId}/messages:send`;
  const stringData = {};
  for (const [k, v] of Object.entries(dataPayload)) {
    stringData[k] = String(v ?? '');
  }
  const res = await fetch(sendUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      message: {
        topic,
        android: {
          priority: 'HIGH',
        },
        data: stringData,
      },
    }),
  });
  return res.ok;
}

async function sendFcmToCustomer(fcmToken, { title, body, type = 'deposit_approved' }, token) {
  const tokens = collectUserFcmTokens(fcmToken);
  if (!tokens.length) {
    return false;
  }
  const sendUrl = `https://fcm.googleapis.com/v1/projects/${FCM_CONFIG.projectId}/messages:send`;
  const results = await Promise.all(
    tokens.map(async (tok) => {
      try {
        const res = await fetch(sendUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            message: {
              token: tok,
              notification: { title, body },
              android: {
                priority: 'HIGH',
                notification: {
                  channel_id: 'starmobile_notifications_channel',
                  icon: 'ic_notification',
                  sound: 'default',
                  notification_priority: 'PRIORITY_MAX',
                  visibility: 'PUBLIC',
                },
              },
              data: { title, body, type },
            },
          }),
        });
        return res.ok;
      } catch (_) {
        return false;
      }
    })
  );
  return results.some(Boolean);
}

function detectBankKind(bankName = '', bankId = '') {
  const s = `${bankName} ${bankId}`.toLowerCase();
  if (s.includes('المشقاص') || s.includes('مشقاص') || s.includes('mashqas')) {
    return 'mashqas';
  }
  if (s.includes('الكريمي') || s.includes('كريمي') || s.includes('kuraimi')) {
    return 'kuraimi';
  }
  return 'other';
}

async function isAuthorizedAdmin(req) {
  if (isAdminAuthorized(req)) return true;
  return Boolean(await verifyAdminFirebaseIdToken(req));
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, x-admin-session, x-webhook-secret'
  );
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    const token = await getAccessToken();

    if (req.method === 'GET') {
      if (!await isAuthorizedAdmin(req)) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
      }
      const [statusDoc, compactDoc] = await Promise.all([
        fsGetDoc('system_status/auto_deposit_listener', token),
        fsGetDoc(COMPACT_LOG_DOC, token),
      ]);
      const rawItems = Array.isArray(compactDoc?.items) ? compactDoc.items : [];
      const logs = rawItems.map(expandCompactItem);
      return res.status(200).json({
        success: true,
        listenerStatus: statusDoc || { online: false, updatedAtMs: 0 },
        logs,
      });
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ success: false, error: 'Method Not Allowed' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const action = body.action || 'incoming_deposit';

    if (action === 'listener_status') {
      if (!await isAuthorizedAdmin(req)) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
      }
      const online = Boolean(body.online);
      await fsSetDoc(
        'system_status/auto_deposit_listener',
        {
          online,
          updatedAtMs: Date.now(),
        },
        token
      );
      return res.status(200).json({ success: true, online });
    }

    if (action === 'incoming_deposit') {
      if (!await isAuthorizedAdmin(req)) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
      }
      const rawUniqueKey = String(body.uniqueKey || '').trim();
      const amount = Number(body.amount || 0);
      if (!rawUniqueKey || !amount || amount <= 0) {
        return res.status(400).json({ success: false, error: 'Invalid payload' });
      }

      const k = compactKey(rawUniqueKey);
      const bankCode = String(body.bank || '') === 'mashqas' ? 'm' : 'k';
      const newEntry = {
        k,
        b: bankCode,
        a: amount,
        r: String(body.referenceNumber || body.operationId || ''),
        ac: String(body.accountNumber || ''),
        sn: String(body.senderName || ''),
        t: String(body.receivedAt || new Date().toISOString()),
        st: 0,
        raw: String(body.rawText || '').slice(0, 320),
      };

      const result = await runFirestoreTransaction(token, async (transaction) => {
        const compactDoc = await fsGetDocInTransaction(
          COMPACT_LOG_DOC,
          token,
          transaction
        );
        const items = Array.isArray(compactDoc?.items)
          ? [...compactDoc.items]
          : [];
        const existing = items.find((item) => item && item.k === k);
        if (existing) {
          return {
            writes: [],
            value: {
              duplicate: true,
              status: existing.st === 1 ? 'matched' : 'available',
            },
          };
        }

        const nextItems = [newEntry, ...items].slice(0, MAX_COMPACT_ITEMS);
        return {
          writes: [
            firestoreUpdateWrite(
              COMPACT_LOG_DOC,
              { items: nextItems },
              compactDoc !== null
            ),
          ],
          value: { stored: k },
        };
      });

      if (result?.stored) {
        await processPendingWhatsAppReceipts(newEntry).catch(() => null);
      }

      return res.status(200).json({ success: true, ...result });
    }

    if (action === 'delete_incoming_deposit') {
      if (!await isAuthorizedAdmin(req)) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
      }
      const targetKey = String(body.uniqueKey || body.k || body.id || '').trim();
      if (!targetKey) {
        return res.status(400).json({ success: false, error: 'Missing uniqueKey' });
      }
      const normalizedTarget = compactKey(targetKey);
      const delRes = await runFirestoreTransaction(token, async (transaction) => {
        const compactDoc = await fsGetDocInTransaction(
          COMPACT_LOG_DOC,
          token,
          transaction
        );
        const items = Array.isArray(compactDoc?.items)
          ? [...compactDoc.items]
          : [];
        const filtered = items.filter(
          (it) => it && String(it.k || '') !== targetKey && String(it.k || '') !== normalizedTarget
        );
        if (filtered.length === items.length) {
          return { writes: [], value: { deleted: false } };
        }
        return {
          writes: [
            firestoreUpdateWrite(
              COMPACT_LOG_DOC,
              { items: filtered },
              compactDoc !== null
            ),
          ],
          value: { deleted: true, key: normalizedTarget },
        };
      });
      return res.status(200).json({ success: true, ...delRes });
    }

    if (action === 'verify_and_match_deposit') {
      const authUser = await verifyFirebaseIdToken(req);
      if (!authUser?.uid) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
      }
      const requestedUserId = String(body.userId || '').trim();
      if (requestedUserId && requestedUserId !== authUser.uid) {
        return res.status(403).json({ success: false, error: 'Forbidden' });
      }
      const userId = authUser.uid;
      const requestId = String(body.requestId || '').trim();
      if (!requestId) {
        return res.status(400).json({ success: false, error: 'Missing fields' });
      }

      const requestPath = `users/${userId}/deposit_requests/requests`;
      const historyPath = `users/${userId}/transactions/history`;
      const result = await runFirestoreTransaction(token, async (transaction) => {
        const [statusDoc, compactDoc, userDoc, depositDoc, historyDoc, banksDoc, summaryDoc] =
          await Promise.all([
            fsGetDocInTransaction(
              'system_status/auto_deposit_listener',
              token,
              transaction
            ),
            fsGetDocInTransaction(COMPACT_LOG_DOC, token, transaction),
            fsGetDocInTransaction(`users/${userId}`, token, transaction),
            fsGetDocInTransaction(requestPath, token, transaction),
            fsGetDocInTransaction(historyPath, token, transaction),
            fsGetDocInTransaction('banks/all_banks', token, transaction),
            fsGetDocInTransaction('finance_summary/summary', token, transaction),
          ]);

        const requestList = Array.isArray(depositDoc?.requests)
          ? [...depositDoc.requests]
          : [];
        const requestIndex = requestList.findIndex(
          (item) =>
            String(item?.id || '') === requestId ||
            String(item?.operationId || '') === requestId
        );
        if (requestIndex === -1) {
          return {
            writes: [],
            value: { error: { status: 404, message: 'Deposit request not found.' } },
          };
        }

        const depositRequest = requestList[requestIndex];
        if (
          depositRequest.userId &&
          String(depositRequest.userId) !== userId
        ) {
          return {
            writes: [],
            value: { error: { status: 403, message: 'Forbidden.' } },
          };
        }

        if (depositRequest.status === 'approved') {
          return {
            writes: [],
            value: {
              matched: true,
              duplicate: true,
              newBalance: Number(userDoc?.balance || 0),
            },
          };
        }
        if (depositRequest.status !== 'pending') {
          return {
            writes: [],
            value: { error: { status: 409, message: 'Deposit request is not pending.' } },
          };
        }
        if (!userDoc || !depositDoc || !historyDoc) {
          return {
            writes: [],
            value: { error: { status: 409, message: 'Deposit records are incomplete.' } },
          };
        }

        const amount = Number(depositRequest.amount);
        const bankName = String(depositRequest.bankName || '').trim();
        const bankId = String(depositRequest.bankId || '').trim();
        const reference = String(
          depositRequest.referenceNumber ||
            depositRequest.accountNumber ||
            depositRequest.identifierCode ||
            ''
        ).trim();
        const suppliedAmount = Number(body.amount || 0);
        const suppliedReference = String(
          body.referenceNumber || body.accountNumber || ''
        ).trim();
        if (
          !Number.isFinite(amount) ||
          amount <= 0 ||
          !bankName ||
          !reference ||
          (suppliedAmount > 0 && Math.abs(suppliedAmount - amount) >= 0.01) ||
          (suppliedReference && suppliedReference !== reference) ||
          (body.bankId &&
            depositRequest.bankId &&
            String(body.bankId) !== String(depositRequest.bankId))
        ) {
          return {
            writes: [],
            value: { error: { status: 400, message: 'Deposit request data mismatch.' } },
          };
        }

        const listenerOnline = statusDoc?.online === true;
        const bankKind = detectBankKind(bankName, bankId);
        const compactItems = Array.isArray(compactDoc?.items)
          ? [...compactDoc.items]
          : [];
        const normRef = reference.replace(/\s+/g, '');
        let matchedIdx = -1;
        if (listenerOnline && (bankKind === 'mashqas' || bankKind === 'kuraimi')) {
          matchedIdx = compactItems.findIndex((item) => {
            if (!item || item.st !== 0 || Math.abs(Number(item.a || 0) - amount) >= 0.01) {
              return false;
            }
            if (bankKind === 'kuraimi') {
              const itemRef = String(item.r || '').replace(/\s+/g, '');
              return item.k === `k_${normRef}` || (itemRef.length > 0 && itemRef === normRef);
            }
            return item.b === 'm' && String(item.ac || '').replace(/\s+/g, '') === normRef;
          });
        }

        const trustedName = String(
          depositRequest.userName || userDoc.name || userDoc.fullName || 'عميل'
        ).trim();
        const trustedPhone = String(
          userDoc.phoneNumber || userDoc.phone || depositRequest.userPhone || ''
        ).trim();
        if (matchedIdx === -1) {
          return {
            writes: [],
            value: {
              matched: false,
              listenerOnline,
              userId,
              requestId,
              userName: trustedName,
              userPhone: trustedPhone,
              bankName,
              amount,
              reference,
            },
          };
        }

        const matchedItem = compactItems[matchedIdx];
        const nowIso = new Date().toISOString();
        const previousBalance = Number(userDoc.balance || 0);
        const newBalance = Math.round((previousBalance + amount) * 100) / 100;
        compactItems[matchedIdx] = {
          ...matchedItem,
          st: 1,
          mu: trustedName,
          mr: requestId,
        };
        requestList[requestIndex] = {
          ...depositRequest,
          status: 'approved',
          approvedAt: nowIso,
          autoApproved: true,
          matchedBankDocId: matchedItem.k,
        };

        const historyList = Array.isArray(historyDoc.list)
          ? [...historyDoc.list]
          : Array.isArray(historyDoc.items)
          ? [...historyDoc.items]
          : Array.isArray(historyDoc.transactions)
          ? [...historyDoc.transactions]
          : [];
        const historyKey = Array.isArray(historyDoc.list)
          ? 'list'
          : Array.isArray(historyDoc.items)
          ? 'items'
          : 'transactions';
        const historyIndex = historyList.findIndex(
          (item) => String(item?.id || '') === requestId
        );
        if (historyIndex === -1) {
          return {
            writes: [],
            value: {
              error: {
                status: 409,
                message: 'Deposit transaction history entry not found.',
              },
            },
          };
        }

        historyList[historyIndex] = {
          ...historyList[historyIndex],
          s: 'completed',
          r: 'موافق عليه',
          readiness: 'تمت الموافقة',
          pb: previousBalance,
          nb: newBalance,
          d: nowIso,
          note: `تم قبول وتغذية الرصيد بنجاح بمبلغ ${amount} ريال عبر ${bankName}`,
          notes: `تم قبول وتغذية الرصيد بنجاح بمبلغ ${amount} ريال عبر ${bankName}`,
        };

        const writes = [
          firestoreUpdateWrite(COMPACT_LOG_DOC, { items: compactItems }),
          firestoreUpdateWrite(`users/${userId}`, { balance: newBalance }),
          firestoreUpdateWrite(requestPath, {
            requests: requestList,
            lastUpdated: nowIso,
          }),
          firestoreUpdateWrite(historyPath, {
            [historyKey]: historyList,
            lastUpdated: nowIso,
          }),
        ];

        let updatedBanksTotal = null;
        const banksFieldKey = Array.isArray(banksDoc?.banksList)
          ? 'banksList'
          : Array.isArray(banksDoc?.banks)
          ? 'banks'
          : null;
        if (banksFieldKey) {
          const banks = [...banksDoc[banksFieldKey]];
          const normBank = (s) =>
            String(s || '')
              .replace(/[أإآ]/g, 'ا')
              .replace(/ة/g, 'ه')
              .replace(/ى/g, 'ي')
              .replace(/\s+/g, ' ')
              .trim()
              .toLowerCase();
          let bankIndex = banks.findIndex(
            (bank) => String(bank?.id || '') === bankId
          );
          if (bankIndex === -1 && depositRequest.bankAccountNumber) {
            const reqAcc = String(depositRequest.bankAccountNumber).trim();
            if (reqAcc) {
              bankIndex = banks.findIndex(
                (bank) => String(bank?.accountNumber || '').trim() === reqAcc
              );
            }
          }
          if (bankIndex === -1) {
            const targetBank = normBank(bankName);
            bankIndex = banks.findIndex((bank) => {
              const bName = normBank(bank?.bankName || bank?.name || '');
              return (
                bName === targetBank ||
                bName.includes(targetBank) ||
                targetBank.includes(bName) ||
                (bankKind === 'mashqas' && (bName.includes('مشقاص') || bName.includes('عمقي'))) ||
                (bankKind === 'kuraimi' && bName.includes('كريمي'))
              );
            });
          }
          if (bankIndex !== -1) {
            banks[bankIndex] = {
              ...banks[bankIndex],
              balance: Number(banks[bankIndex].balance || 0) + amount,
            };
            updatedBanksTotal = banks.reduce(
              (sum, bank) => sum + Number(bank?.balance || 0),
              0
            );
            writes.push(
              firestoreUpdateWrite('banks/all_banks', {
                [banksFieldKey]: banks,
                updatedAt: nowIso,
              })
            );
          }
        }

        if (summaryDoc) {
          const banksTotal =
            updatedBanksTotal ?? Number(summaryDoc.banksTotal || 0);
          const cashBalance = Number(summaryDoc.cashBalance || 0);
          const providerBalance = Number(summaryDoc.providerBalance || 0);
          writes.push(
            firestoreUpdateWrite('finance_summary/summary', {
              customersTotal:
                Number(summaryDoc.customersTotal || 0) + amount,
              banksTotal,
              totalGeneral: cashBalance + providerBalance + banksTotal,
              updatedAt: nowIso,
            })
          );
        }

        return {
          writes,
          value: {
            matched: true,
            duplicate: false,
            newBalance,
            amount,
            bankName,
            reference,
            requestId,
            userId,
            userName: trustedName,
            userPhone: trustedPhone,
            fcmToken: collectUserFcmTokens(userDoc),
          },
        };
      });

      if (result.error) {
        return res.status(result.error.status).json({
          success: false,
          error: result.error.message,
        });
      }

      if (result.matched) {
        if (!result.duplicate) {
          await Promise.all([
            updateDirectoryBalance(result.userId, result.newBalance),
            pushRecentTransaction({
              id: result.requestId || `dep_${Date.now()}`,
              trxId: result.requestId || `dep_${Date.now()}`,
              customerId: result.userId,
              customerName: result.userName || '',
              t: 'إيداع بنكي',
              op: result.bankName || 'إيداع',
              net: result.bankName || '',
              a: result.amount,
              nb: result.newBalance,
              dir: 'credit',
              s: 'completed',
              r: 'جاهز',
              d: new Date().toISOString(),
              note: `إيداع عبر ${result.bankName || 'البنك'} - مرجع: ${result.reference || ''}`,
            }),
          ]).catch(() => null);
          const msgCfg = await getMessagesConfig();
          const depositTpl = resolveNotificationTemplate(
            msgCfg,
            'deposit_approved',
            {
              amount: result.amount,
              bankName: result.bankName,
              newBalance: result.newBalance,
              reference: result.reference,
            },
            {
              title: 'تم قبول طلب الإيداع',
              body: `تم إضافة ${result.amount} ريال يمني إلى رصيدك عبر ${result.bankName} تلقائياً`,
            }
          );
          await Promise.all([
            depositTpl.enabled
              ? sendFcmToCustomer(
                  result.fcmToken,
                  {
                    title: depositTpl.title,
                    body: depositTpl.body,
                    type: 'deposit_approved',
                  },
                  token
                ).catch(() => null)
              : Promise.resolve(null),
            dispatchMatchingServiceNotifications({
              uid: result.userId,
              serviceKey: 'deposit',
              trigger: 'on_success',
              transid: result.reference || result.requestId || '',
              fcmToken: result.fcmToken || '',
              vars: {
                serviceName: `إيداع ${result.bankName}`,
                amount: result.amount,
                mobile: result.userPhone,
                transid: result.reference || result.requestId || '',
                reason: '',
              },
            }).catch(() => null),
            sendFcmToTopic(
              'deposit_alerts',
              {
                type: 'auto_deposit_success',
                title: 'عميل أكمل عملية إيداع',
                body: `تم اعتماد إيداع ${result.amount} ر.ي للعميل ${result.userName} (${result.bankName})`,
                userId: result.userId,
                requestId: result.requestId,
                userName: result.userName,
                userPhone: result.userPhone,
                bankName: result.bankName,
                amount: result.amount,
                referenceNumber: result.reference,
              },
              token
            ).catch(() => null),
            dispatchSmsViaAdmin({
              templateKey: 'deposit_approved',
              phone: result.userPhone,
              vars: {
                amount: result.amount,
                bank: result.bankName,
                balance: result.newBalance,
              },
            }).catch(() => null),
          ]);
        }
        return res.status(200).json({
          success: true,
          matched: true,
          status: 'approved',
          duplicate: result.duplicate,
          newBalance: result.newBalance,
        });
      }

      await sendFcmToTopic(
        'deposit_alerts',
        {
          type: 'pending_deposit_alarm',
          title: 'طلب إيداع قيد المراجعة!',
          body: `طلب إيداع بمبلغ ${result.amount} ر.ي من ${result.userName} (${result.bankName})`,
          userId: result.userId,
          requestId: result.requestId,
          userName: result.userName,
          userPhone: result.userPhone,
          bankName: result.bankName,
          amount: result.amount,
          referenceNumber: result.reference,
          accountNumber: result.reference,
        },
        token
      );

      return res.status(200).json({
        success: true,
        matched: false,
        status: 'pending',
        listenerOnline: result.listenerOnline,
      });
    }

    return res.status(400).json({ success: false, error: 'Unknown action' });
  } catch (err) {
    console.error('[bank-deposit-webhook] Error:', err);
    return res.status(500).json({
      success: false,
      error: err.message || 'Internal Server Error',
    });
  }
}
