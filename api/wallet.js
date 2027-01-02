import crypto from 'crypto';
import { getFirebaseConfig, getFcmConfig } from './_env.js';
import { verifyFirebaseIdToken, isAdminAuthorized } from './_auth.js';
import { recordCommissionEntryIfEligible } from './_commissions-ledger.js';
import { collectUserFcmTokens, sendUserDeviceNotification } from './_notify.js';
import { shortenProviderError, sendCustomerPushAndRecord } from './_messages-config.js';
import { updateDirectoryBalance, pushRecentTransaction, updateRecentTransactionStatus } from './_customers-directory.js';
import {
  recordPendingTransaction,
  removePendingTransaction,
  markPendingTransactionFailed,
  listPendingTransactions,
  checkAndResolvePending,
} from './_pending.js';

const FIREBASE_CONFIG = getFirebaseConfig();
const FCM_CONFIG = getFcmConfig();

let cachedToken = null;
let cachedTokenExpiry = 0;

async function getDatastoreAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && now < cachedTokenExpiry - 300) {
    return cachedToken;
  }

  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: FCM_CONFIG.clientEmail,
    scope: 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  };

  const b64url = (obj) =>
    Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)).toString(
      'base64url'
    );
  const data = `${b64url(header)}.${b64url(claim)}`;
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
    const txt = await res.text();
    throw new Error(`Failed to get OAuth token: ${res.status} ${txt}`);
  }

  const tokenData = await res.json();
  cachedToken = tokenData.access_token;
  cachedTokenExpiry = now + (tokenData.expires_in || 3600);
  return cachedToken;
}

function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFirestoreValue) } };
  }
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function fromFirestoreValue(val) {
  if (!val || typeof val !== 'object') return null;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('timestampValue' in val) return val.timestampValue;
  if ('stringValue' in val) return val.stringValue;
  if ('arrayValue' in val) {
    return (val.arrayValue?.values || []).map(fromFirestoreValue);
  }
  if ('mapValue' in val) {
    return fromFirestoreFields(val.mapValue?.fields || {});
  }
  return null;
}

function fromFirestoreFields(fields = {}) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = fromFirestoreValue(v);
  }
  return out;
}

function roundMoney(n) {
  return Math.round(Number(n) * 100) / 100;
}

function yemenIsoNow() {
  const yemenMs = Date.now() + 3 * 60 * 60 * 1000;
  return new Date(yemenMs).toISOString().replace('Z', '+03:00');
}

function isSuspendedUser(data) {
  return data?.isSuspended === true || data?.status === 'suspended';
}

function docName(docPath) {
  return `projects/${FIREBASE_CONFIG.projectId}/databases/(default)/documents/${docPath}`;
}

function walletOperationsDocPath(uid) {
  return `users/${uid}/wallet_operations/recent`;
}

function walletOperationKey(action, operationId) {
  return crypto
    .createHash('sha256')
    .update(`${action}:${operationId}`)
    .digest('hex');
}

function buildWalletOperationsWrite(opsPath, opsDoc, opKey, entry) {
  const prevItems = Array.isArray(opsDoc?.items) ? opsDoc.items : [];
  const nextItems = [
    ...prevItems.filter((it) => it && it.key !== opKey),
    { key: opKey, ...entry },
  ].slice(-100);
  return {
    update: {
      name: docName(opsPath),
      fields: {
        items: toFirestoreValue(nextItems),
        updatedAt: toFirestoreValue(new Date()),
      },
    },
    updateMask: { fieldPaths: ['items', 'updatedAt'] },
  };
}

async function beginTransaction(accessToken) {
  const res = await fetch(`${FIREBASE_CONFIG.baseUrl}:beginTransaction`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ options: { readWrite: {} } }),
  });
  if (!res.ok) {
    throw new Error(`beginTransaction failed: ${res.status} ${await res.text()}`);
  }
  const data = await res.json();
  return data.transaction;
}

async function rollbackTransaction(accessToken, transaction) {
  if (!transaction) return;
  try {
    await fetch(`${FIREBASE_CONFIG.baseUrl}:rollback`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ transaction }),
    });
  } catch (_) {}
}

async function getDocInTx(accessToken, docPath, transaction) {
  const url = `${FIREBASE_CONFIG.baseUrl}/${docPath}?transaction=${encodeURIComponent(transaction)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`getDoc failed (${docPath}): ${res.status} ${await res.text()}`);
  }
  const json = await res.json();
  return fromFirestoreFields(json.fields || {});
}

async function commitTx(accessToken, transaction, writes) {
  const res = await fetch(`${FIREBASE_CONFIG.baseUrl}:commit`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ transaction, writes }),
  });
  if (res.status === 409) {
    const err = new Error('TRANSACTION_CONFLICT');
    err.isConflict = true;
    throw err;
  }
  if (!res.ok) {
    throw new Error(`commit failed: ${res.status} ${await res.text()}`);
  }
  return res.json();
}

async function runFirestoreTransaction(work) {
  const accessToken = await getDatastoreAccessToken();
  for (let attempt = 0; attempt < 3; attempt++) {
    const tx = await beginTransaction(accessToken);
    try {
      const result = await work(accessToken, tx);
      if (result.writes && result.writes.length > 0) {
        await commitTx(accessToken, tx, result.writes);
      } else {
        await rollbackTransaction(accessToken, tx);
      }
      return result.response;
    } catch (err) {
      await rollbackTransaction(accessToken, tx);
      if (err?.isConflict && attempt < 2) {
        continue;
      }
      throw err;
    }
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function buildHistoryEntry({
  txId,
  transactionType,
  amount,
  previousBalance,
  newBalance,
  extraData = {},
}) {
  const status = String(extraData.status || 'completed');
  const readiness = String(
    extraData.readiness ||
      (status === 'completed' || status === 'جاهز'
        ? 'جاهز'
        : status === 'pending'
          ? 'قيد الانتظار'
          : 'غير جاهز')
  );

  const entry = {
    id: txId,
    t: transactionType,
    a: amount,
    pb: previousBalance,
    nb: newBalance,
    d: yemenIsoNow(),
    s: status,
    r: readiness,
  };

  const setIfNonEmpty = (key, val) => {
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      entry[key] = String(val);
    }
  };

  setIfNonEmpty('recipientName', extraData.recipientName);
  setIfNonEmpty('subscriberName', extraData.subscriberName);
  setIfNonEmpty('recipientAccount', extraData.recipientAccount);
  setIfNonEmpty('senderName', extraData.senderName);
  setIfNonEmpty(
    'op',
    extraData.operationType ?? extraData.operatorName
  );
  setIfNonEmpty('net', extraData.networkName ?? extraData.network);
  setIfNonEmpty(
    'cat',
    extraData.itemType ?? extraData.className ?? extraData.category
  );
  setIfNonEmpty('gameId', extraData.gameId);
  setIfNonEmpty('gameType', extraData.gameType);
  setIfNonEmpty('uniqcode', extraData.uniqcode);
  setIfNonEmpty('card', extraData.cardNumber ?? extraData.card);
  setIfNonEmpty(
    'pwd',
    extraData.cardPassword ?? extraData.pwd ?? extraData.password
  );
  setIfNonEmpty(
    'ph',
    extraData.phone ??
      extraData.targetPhone ??
      extraData.targetNumber ??
      extraData.recipientPhoneNumber
  );
  setIfNonEmpty('note', extraData.notes ?? extraData.note);
  if (
    extraData.receiptNumber !== undefined &&
    extraData.receiptNumber !== null &&
    String(extraData.receiptNumber).trim() !== '' &&
    String(extraData.receiptNumber) !== txId
  ) {
    entry.rcpt = String(extraData.receiptNumber);
  }
  setIfNonEmpty('transid', extraData.transid);

  return entry;
}

export async function handleDeduct(uid, body, allowZero = false) {
  const amt = Number(body.amount);
  const transactionType = String(body.transactionType || '').trim();
  const operationAction = allowZero ? 'record-free' : 'deduct';
  const extraData =
    body.extraData && typeof body.extraData === 'object' ? body.extraData : {};
  const operationId = String(
    extraData.transactionId || extraData.operationId || ''
  ).trim();

  if (!Number.isFinite(amt) || amt < 0 || (amt === 0 && !allowZero)) {
    throw new HttpError(400, 'مبلغ العملية غير صالح.');
  }
  if (
    allowZero &&
    (amt !== 0 ||
      transactionType !== 'تفعيل باقة من رصيد الهاتف' ||
      !String(extraData.targetPhone || '').trim() ||
      !String(extraData.transid || '').trim() ||
      !String(extraData.category || '').trim() ||
      !['yemen', 'yemen_north'].includes(String(extraData.service || '')) ||
      String(extraData.status || '') !== 'pending')
  ) {
    throw new HttpError(400, 'بيانات تسجيل تفعيل الباقة المجاني غير مكتملة.');
  }
  if (!transactionType) {
    throw new HttpError(400, 'نوع العملية مطلوب.');
  }
  if (!operationId) {
    throw new HttpError(400, 'معرّف العملية مطلوب لمنع تكرار الخصم.');
  }
  if (operationId.length > 128) {
    throw new HttpError(400, 'معرّف العملية غير صالح.');
  }

  const txResult = await runFirestoreTransaction(async (accessToken, tx) => {
    const userPath = `users/${uid}`;
    const historyPath = `users/${uid}/transactions/history`;
    const opsPath = walletOperationsDocPath(uid);
    const opKey = walletOperationKey(operationAction, operationId);

    const [userData, opsDoc, historyData] = await Promise.all([
      getDocInTx(accessToken, userPath, tx),
      getDocInTx(accessToken, opsPath, tx),
      getDocInTx(accessToken, historyPath, tx),
    ]);
    const operationData = Array.isArray(opsDoc?.items)
      ? opsDoc.items.find((it) => it && it.key === opKey)
      : null;
    if (operationData) {
      if (
        operationData.action !== operationAction ||
        operationData.operationId !== operationId ||
        Number(operationData.amount) !== amt ||
        operationData.transactionType !== transactionType ||
        !operationData.response ||
        typeof operationData.response !== 'object'
      ) {
        throw new HttpError(409, 'معرّف العملية مستخدم لطلب مختلف.');
      }
      return {
        writes: [],
        response: { ...operationData.response, duplicate: true },
      };
    }
    if (!userData) {
      throw new HttpError(404, 'بيانات الحساب غير موجودة.');
    }
    if (isSuspendedUser(userData)) {
      throw new HttpError(403, 'هذا الحساب موقوف مؤقتاً ولا يمكنه تنفيذ عمليات مالية.');
    }

    const currentBalance = Number(userData.balance || 0);
    if (amt > 0 && (currentBalance < amt || currentBalance <= 0)) {
      throw new HttpError(
        400,
        `رصيدك الحالي (${currentBalance.toFixed(2)} ريال) لا يكفي لتنفيذ العملية بقيمة (${amt.toFixed(2)} ريال). يرجى شحن الرصيد أولاً.`
      );
    }

    const newBalance = roundMoney(currentBalance - amt);
    const txId = operationId;

    const historyEntry = buildHistoryEntry({
      txId,
      transactionType,
      amount: amt,
      previousBalance: currentBalance,
      newBalance,
      extraData,
    });

    const list = Array.isArray(historyData?.list) ? [...historyData.list] : [];
    const priorHistoryEntry = list.find(
      (item) => String(item?.id || '') === operationId
    );
    if (priorHistoryEntry) {
      if (
        Number(priorHistoryEntry.a) !== amt ||
        String(priorHistoryEntry.t || '') !== transactionType
      ) {
        throw new HttpError(409, 'معرّف العملية مستخدم لعملية سابقة مختلفة.');
      }
      const previousBalance = Number(priorHistoryEntry.pb);
      const newBalance = Number(priorHistoryEntry.nb);
      if (!Number.isFinite(previousBalance) || !Number.isFinite(newBalance)) {
        throw new HttpError(409, 'سجل العملية السابقة غير مكتمل.');
      }
      const response = {
        ok: true,
        txId: operationId,
        previousBalance,
        newBalance,
        duplicate: true,
      };
      return {
        writes: [
          buildWalletOperationsWrite(opsPath, opsDoc, opKey, {
            action: operationAction,
            operationId,
            amount: amt,
            transactionType,
            response,
            createdAt: new Date(),
          }),
        ],
        response,
      };
    }
    const activePart = Math.max(0, Number(historyData?.activePart || 0));
    let targetHistoryPath = historyPath;
    let targetList = list;
    let nextActivePart = activePart;

    if (activePart === 0) {
      if (list.length >= 2500) {
        nextActivePart = 1;
        targetHistoryPath = `users/${uid}/transactions/history1`;
        const partData = await getDocInTx(accessToken, targetHistoryPath, tx);
        targetList = Array.isArray(partData?.list) ? [...partData.list] : [];
      }
    } else {
      targetHistoryPath = `users/${uid}/transactions/history${activePart}`;
      const partData = await getDocInTx(accessToken, targetHistoryPath, tx);
      targetList = Array.isArray(partData?.list) ? [...partData.list] : [];
      if (targetList.length >= 2500) {
        nextActivePart = activePart + 1;
        targetHistoryPath = `users/${uid}/transactions/history${nextActivePart}`;
        const nextPartData = await getDocInTx(accessToken, targetHistoryPath, tx);
        targetList = Array.isArray(nextPartData?.list) ? [...nextPartData.list] : [];
      }
    }
    targetList.push(historyEntry);

    const response = {
      ok: true,
      txId,
      previousBalance: currentBalance,
      newBalance,
    };
    const writes = [];
    if (amt > 0) {
      writes.push({
        update: {
          name: docName(userPath),
          fields: {
            balance: toFirestoreValue(newBalance),
          },
        },
        updateMask: { fieldPaths: ['balance'] },
        currentDocument: { exists: true },
      });
    }
    const nowDate = new Date();
    writes.push(
      {
        update: {
          name: docName(targetHistoryPath),
          fields: {
            lastUpdated: toFirestoreValue(nowDate),
            schema: toFirestoreValue('compact_v1'),
            ...(targetHistoryPath === historyPath ? { activePart: toFirestoreValue(nextActivePart) } : {}),
            list: toFirestoreValue(targetList),
          },
        },
        updateMask: {
          fieldPaths: targetHistoryPath === historyPath
            ? ['lastUpdated', 'schema', 'activePart', 'list']
            : ['lastUpdated', 'schema', 'list'],
        },
      },
      ...(targetHistoryPath !== historyPath
        ? [{
            update: {
              name: docName(historyPath),
              fields: {
                lastUpdated: toFirestoreValue(nowDate),
                activePart: toFirestoreValue(nextActivePart),
              },
            },
            updateMask: { fieldPaths: ['lastUpdated', 'activePart'] },
          }]
        : []),
      buildWalletOperationsWrite(opsPath, opsDoc, opKey, {
        action: operationAction,
        operationId,
        amount: amt,
        transactionType,
        response,
        createdAt: new Date(),
      }),
    );

    const lastItem = targetList[targetList.length - 1];
    return {
      writes,
      response: {
        ...response,
        _lastItem: lastItem,
        _custName: String(userData.fullName || userData.name || ''),
        ...(lastItem && String(lastItem.s || '') === 'completed'
          ? { _completedEntry: lastItem }
          : {}),
        ...(amt > 0 && userData.parentAgentId
          ? {
              _syncTargets: [
                {
                  agentUid: String(userData.parentAgentId),
                  customerUid: uid,
                  newBalance,
                },
              ],
            }
          : {}),
      },
    };
  });
  const lastItemForDir = txResult?._lastItem;
  if (lastItemForDir) delete txResult._lastItem;
  const custNameForDir = txResult?._custName || '';
  if (txResult?._custName !== undefined) delete txResult._custName;
  if (!txResult?.duplicate && Number.isFinite(Number(txResult?.newBalance))) {
    await updateDirectoryBalance(uid, txResult.newBalance).catch(() => null);
  }
  if (!txResult?.duplicate && lastItemForDir) {
    await pushRecentTransaction({ ...lastItemForDir, customerId: uid, customerName: custNameForDir }).catch(() => null);
    if (String(lastItemForDir.s || '') === 'pending') {
      await recordPendingTransaction({ ...lastItemForDir, customerId: uid, customerName: custNameForDir }).catch(() => null);
    }
  }
  if (Array.isArray(txResult?._syncTargets)) {
    delete txResult._syncTargets;
  }
  if (txResult?._completedEntry) {
    const completedEntry = txResult._completedEntry;
    delete txResult._completedEntry;
    await recordCommissionEntryIfEligible(uid, completedEntry).catch(() => null);
  }
  return txResult;
}

async function findTransactionShardInTx(accessToken, uid, tx, matcher) {
  const basePath = `users/${uid}/transactions/history`;
  const baseData = await getDocInTx(accessToken, basePath, tx);
  if (!baseData) return null;

  const activePart = Math.max(0, Number(baseData.activePart || 0));
  for (let part = activePart; part >= 0; part--) {
    const path = part === 0 ? basePath : `${basePath}${part}`;
    const docData = part === 0 ? baseData : await getDocInTx(accessToken, path, tx);
    const list = Array.isArray(docData?.list) ? [...docData.list] : [];
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i];
      if (!item || typeof item !== 'object') continue;
      if (matcher(item)) {
        return { historyPath: path, list, foundIdx: i };
      }
    }
  }
  return null;
}

export async function handleRefund(uid, body) {
  const transId = String(body.transId || '').trim();
  const opId = String(body.operationId || transId).trim();
  const reason = String(body.reason || 'تعذر تنفيذ العملية').trim();
  const useItemAmount = body.useItemAmount === true;
  const requestedAmt = Number(body.amount);

  if (!opId && !transId) {
    throw new HttpError(400, 'معرّف العملية مطلوب للاسترجاع.');
  }
  if (!useItemAmount && (!Number.isFinite(requestedAmt) || requestedAmt <= 0)) {
    throw new HttpError(400, 'مبلغ الاسترجاع غير صالح.');
  }

  const txResult = await runFirestoreTransaction(async (accessToken, tx) => {
    const userPath = `users/${uid}`;

    const userData = await getDocInTx(accessToken, userPath, tx);
    if (!userData) {
      throw new HttpError(404, 'بيانات الحساب غير موجودة.');
    }

    const found = await findTransactionShardInTx(accessToken, uid, tx, (item) => {
      const id = String(item.id || '');
      const rcpt = String(item.rcpt || '');
      const tid = String(item.transid || '');
      return (
        id === opId ||
        id === transId ||
        rcpt === opId ||
        rcpt === transId ||
        (tid && tid === transId)
      );
    });

    if (!found) {
      throw new HttpError(404, 'لم يتم العثور على العملية المطلوبة للاسترجاع.');
    }
    const { historyPath, list, foundIdx } = found;

    const item = { ...list[foundIdx] };
    const currentBalance = Number(userData.balance || 0);

    if (String(item.s || '') === 'failed' || item.refunded === true) {
      return {
        writes: [],
        response: {
          ok: true,
          alreadyRefunded: true,
          newBalance: currentBalance,
          serviceName: String(body.serviceName || item.t || 'عملية سداد'),
        },
      };
    }

    if (String(item.s || '') === 'completed') {
      throw new HttpError(403, 'لا يمكن استرجاع رصيد عملية مكتملة.');
    }

    const itemType = String(item.t || item.op || '').trim();
    if (
      itemType.includes('تغذية') ||
      itemType.includes('إيداع') ||
      itemType.includes('تحويل') ||
      itemType.toLowerCase().includes('deposit')
    ) {
      throw new HttpError(403, 'لا يمكن استرجاع هذا النوع من العمليات.');
    }

    if (!useItemAmount && String(item.s || '') !== 'pending') {
      throw new HttpError(403, 'لا يمكن استرجاع رصيد عملية مكتملة.');
    }

    const originalAmt = Number(item.a || 0);
    const refundAmt = useItemAmount
      ? originalAmt
      : (originalAmt > 0 && requestedAmt > originalAmt ? originalAmt : requestedAmt);
    if (!Number.isFinite(refundAmt) || refundAmt <= 0) {
      return {
        writes: [],
        response: {
          ok: true,
          alreadyRefunded: true,
          newBalance: currentBalance,
          serviceName: String(body.serviceName || item.op || item.t || 'عملية سداد'),
        },
      };
    }
    const newBalance = roundMoney(currentBalance + refundAmt);

    const cleanReason = shortenProviderError(reason);
    const oldNote = String(item.note || '');
    item.s = 'failed';
    item.r = 'غير جاهز';
    item.refunded = true;
    item.failureReason = cleanReason;
    item.note = oldNote && !oldNote.includes('فشلت العملية')
      ? `${oldNote} - ${cleanReason}`
      : cleanReason;
    item.nb = newBalance;
    list[foundIdx] = item;

    const writes = [
      {
        update: {
          name: docName(userPath),
          fields: {
            balance: toFirestoreValue(newBalance),
          },
        },
        updateMask: { fieldPaths: ['balance'] },
        currentDocument: { exists: true },
      },
      {
        update: {
          name: docName(historyPath),
          fields: {
            lastUpdated: toFirestoreValue(new Date()),
            list: toFirestoreValue(list),
          },
        },
        updateMask: { fieldPaths: ['lastUpdated', 'list'] },
        currentDocument: { exists: true },
      },
    ];

    return {
      writes,
      response: {
        ok: true,
        alreadyRefunded: false,
        refundedAmount: refundAmt,
        newBalance,
        operationId: String(item.id || transId),
        fcmToken: collectUserFcmTokens(userData),
        mobile: String(item.p || item.phone || ''),
        serviceName: String(body.serviceName || item.op || item.t || 'عملية سداد'),
        _refundItem: item,
        _custName: String(userData.fullName || userData.name || ''),
        ...(userData.parentAgentId
          ? {
              _syncTargets: [
                {
                  agentUid: String(userData.parentAgentId),
                  customerUid: uid,
                  newBalance,
                },
              ],
            }
          : {}),
      },
    };
  });
  const refundItemForDir = txResult?._refundItem;
  if (refundItemForDir) delete txResult._refundItem;
  const refundCustName = txResult?._custName || '';
  if (txResult?._custName !== undefined) delete txResult._custName;
  if (!txResult?.alreadyRefunded && Number.isFinite(Number(txResult?.newBalance))) {
    await updateDirectoryBalance(uid, txResult.newBalance).catch(() => null);
  }
  if (!txResult?.alreadyRefunded && refundItemForDir) {
    await pushRecentTransaction({ ...refundItemForDir, customerId: uid, customerName: refundCustName }).catch(() => null);
    await markPendingTransactionFailed(
      [
        refundItemForDir.id,
        refundItemForDir.transid,
        transId,
        opId,
      ],
      reason,
      {
        id: refundItemForDir.id || transId,
        transid: refundItemForDir.transid || transId,
        uid,
        t: refundItemForDir.t || 'عملية سداد',
        op: refundItemForDir.op || refundItemForDir.t || 'عملية سداد',
        p: refundItemForDir.ph || '',
        a: Number(refundItemForDir.a || txResult.refundedAmount || 0) || 0,
        source: 'auto',
      }
    ).catch(() => null);
    const itemCreatedMs = refundItemForDir?.d ? new Date(refundItemForDir.d).getTime() : 0;
    const isImmediateForegroundFail = Number.isFinite(itemCreatedMs) && itemCreatedMs > 0 && (Date.now() - itemCreatedMs) <= 45000;
    if (!body?.skipNotification && !isImmediateForegroundFail) {
      await sendCustomerPushAndRecord({
        uid,
        fcmToken: txResult.fcmToken || [],
        title: 'تعذر تنفيذ العملية واسترجاع الرصيد',
        body: `تعذر تنفيذ عمليتك رقم ${txResult.operationId} (${txResult.serviceName}). تم استرجاع مبلغ ${txResult.refundedAmount} ريال إلى رصيدك.`,
        type: 'operation_failed',
        transid: txResult.operationId,
        storeInApp: true,
      }).catch(() => null);
    }
  }
  if (Array.isArray(txResult?._syncTargets)) {
    delete txResult._syncTargets;
  }
  return txResult;
}

export async function handlePartialRefund(uid, body) {
  const transId = String(body.transId || '').trim();
  const opId = String(body.operationId || transId).trim();
  const reason = String(body.reason || 'استرجاع فرق كمية لم تصدر').trim();
  const requestedRefund = Number(body.refundAmount ?? body.amount ?? 0);

  if (!opId && !transId) {
    throw new HttpError(400, 'معرّف العملية مطلوب للاسترجاع الجزئي.');
  }
  if (!Number.isFinite(requestedRefund) || requestedRefund <= 0) {
    throw new HttpError(400, 'مبلغ الاسترجاع الجزئي غير صالح.');
  }

  const txResult = await runFirestoreTransaction(async (accessToken, tx) => {
    const userPath = `users/${uid}`;
    const userData = await getDocInTx(accessToken, userPath, tx);
    if (!userData) {
      throw new HttpError(404, 'بيانات الحساب غير موجودة.');
    }

    const found = await findTransactionShardInTx(accessToken, uid, tx, (item) => {
      const id = String(item.id || '');
      const rcpt = String(item.rcpt || '');
      const tid = String(item.transid || '');
      return (
        id === opId ||
        id === transId ||
        rcpt === opId ||
        rcpt === transId ||
        (tid && tid === transId)
      );
    });

    if (!found) {
      throw new HttpError(404, 'لم يتم العثور على العملية المطلوبة للاسترجاع الجزئي.');
    }
    const { historyPath, list, foundIdx } = found;
    const item = { ...list[foundIdx] };
    const currentBalance = Number(userData.balance || 0);

    if (item.partialRefunded === true || item.refunded === true) {
      return {
        writes: [],
        response: {
          ok: true,
          alreadyRefunded: true,
          newBalance: currentBalance,
        },
      };
    }

    if (String(item.s || '') !== 'pending') {
      throw new HttpError(403, 'لا يمكن تعديل رصيد عملية غير معلقة.');
    }

    const rawAmt = Number(item.a || 0);
    const absAmt = Math.abs(rawAmt);
    const refundAmt = Math.min(roundMoney(requestedRefund), absAmt);
    if (!Number.isFinite(refundAmt) || refundAmt <= 0) {
      return {
        writes: [],
        response: {
          ok: true,
          alreadyRefunded: true,
          newBalance: currentBalance,
        },
      };
    }

    const issuedAmt = roundMoney(absAmt - refundAmt);
    const newBalance = roundMoney(currentBalance + refundAmt);
    item.a = rawAmt < 0 ? -issuedAmt : issuedAmt;
    item.partialRefunded = true;
    item.refundedAmount = refundAmt;
    item.nb = newBalance;
    const oldNote = String(item.note || '');
    item.note = oldNote ? `${oldNote} - ${reason}` : reason;
    list[foundIdx] = item;

    const writes = [
      {
        update: {
          name: docName(userPath),
          fields: {
            balance: toFirestoreValue(newBalance),
          },
        },
        updateMask: { fieldPaths: ['balance'] },
        currentDocument: { exists: true },
      },
      {
        update: {
          name: docName(historyPath),
          fields: {
            lastUpdated: toFirestoreValue(new Date()),
            list: toFirestoreValue(list),
          },
        },
        updateMask: { fieldPaths: ['lastUpdated', 'list'] },
        currentDocument: { exists: true },
      },
    ];

    return {
      writes,
      response: {
        ok: true,
        alreadyRefunded: false,
        refundedAmount: refundAmt,
        issuedAmount: issuedAmt,
        newBalance,
        _refundItem: item,
        _custName: String(userData.fullName || userData.name || ''),
      },
    };
  });

  const refundItemForDir = txResult?._refundItem;
  if (refundItemForDir) delete txResult._refundItem;
  const refundCustName = txResult?._custName || '';
  if (txResult?._custName !== undefined) delete txResult._custName;

  if (!txResult?.alreadyRefunded && Number.isFinite(Number(txResult?.newBalance))) {
    await updateDirectoryBalance(uid, txResult.newBalance).catch(() => null);
  }
  if (!txResult?.alreadyRefunded && refundItemForDir) {
    await pushRecentTransaction({ ...refundItemForDir, customerId: uid, customerName: refundCustName }).catch(() => null);
  }
  return txResult;
}

export async function markTransactionCompleted(uid, { transId, notes = 'تم تسديد عملية الرصيد بنجاح !' } = {}) {
  const tid = String(transId || '').trim();
  if (!uid || !tid) return { ok: false };
  const result = await runFirestoreTransaction(async (accessToken, tx) => {
    const found = await findTransactionShardInTx(
      accessToken,
      uid,
      tx,
      (it) => String(it.transid || '') === tid || String(it.id || '') === tid
    );
    if (!found) return { writes: [], response: { ok: false } };
    const { historyPath, list, foundIdx } = found;
    const item = { ...list[foundIdx] };
    if (String(item.s || '') !== 'pending') {
      return { writes: [], response: { ok: true, alreadyUpdated: true, item } };
    }
    item.s = 'completed';
    item.r = 'جاهز';
    item.note = notes;
    item.pd = new Date().toISOString();
    list[foundIdx] = item;
    return {
      writes: [
        {
          update: {
            name: docName(historyPath),
            fields: {
              lastUpdated: toFirestoreValue(new Date()),
              list: toFirestoreValue(list),
            },
          },
          updateMask: { fieldPaths: ['lastUpdated', 'list'] },
          currentDocument: { exists: true },
        },
      ],
      response: { ok: true, item },
    };
  });
  if (result?.ok && result.item) {
    await recordCommissionEntryIfEligible(uid, result.item).catch(() => null);
    await removePendingTransaction([result.item.id, result.item.transid, tid]).catch(() => null);
    if (!result.alreadyUpdated) {
      await pushRecentTransaction({ ...result.item, customerId: uid }).catch(() => null);
    }
  }
  return result;
}

async function handleTransfer(uid, body) {
  const amt = Number(body.amount);
  const recipientUid = String(body.recipientUid || '').trim();
  const note = String(body.note || '').trim();
  const opId = String(body.opId || '').trim();

  if (!Number.isFinite(amt) || amt <= 0) {
    throw new HttpError(400, 'مبلغ التحويل غير صالح.');
  }
  if (!recipientUid) {
    throw new HttpError(400, 'معرّف المستلم مطلوب.');
  }
  if (!opId) {
    throw new HttpError(400, 'معرّف العملية مطلوب لمنع تكرار التحويل.');
  }
  if (opId.length > 128) {
    throw new HttpError(400, 'معرّف العملية غير صالح.');
  }
  if (recipientUid === uid) {
    throw new HttpError(400, 'لا يمكنك التحويل إلى نفس حسابك.');
  }

  const txResult = await runFirestoreTransaction(async (accessToken, tx) => {
    const senderPath = `users/${uid}`;
    const senderHistoryPath = `users/${uid}/transactions/history`;
    const recipientPath = `users/${recipientUid}`;
    const recipientHistoryPath = `users/${recipientUid}/transactions/history`;
    const opsPath = walletOperationsDocPath(uid);
    const opKey = walletOperationKey('transfer', opId);

    const [
      senderData,
      recipientData,
      senderHistory,
      recipientHistory,
      opsDoc,
    ] = await Promise.all([
      getDocInTx(accessToken, senderPath, tx),
      getDocInTx(accessToken, recipientPath, tx),
      getDocInTx(accessToken, senderHistoryPath, tx),
      getDocInTx(accessToken, recipientHistoryPath, tx),
      getDocInTx(accessToken, opsPath, tx),
    ]);
    const operationData = Array.isArray(opsDoc?.items)
      ? opsDoc.items.find((it) => it && it.key === opKey)
      : null;

    if (operationData) {
      if (
        operationData.action !== 'transfer' ||
        operationData.operationId !== opId ||
        Number(operationData.amount) !== amt ||
        operationData.recipientUid !== recipientUid ||
        !operationData.response ||
        typeof operationData.response !== 'object'
      ) {
        throw new HttpError(409, 'معرّف العملية مستخدم لطلب مختلف.');
      }
      return {
        writes: [],
        response: { ...operationData.response, duplicate: true },
      };
    }

    if (!senderData) {
      throw new HttpError(404, 'بيانات حساب المرسل غير موجودة.');
    }
    if (!recipientData) {
      throw new HttpError(404, 'بيانات حساب المستلم غير موجودة.');
    }

    const senderList = Array.isArray(senderHistory?.list) ? senderHistory.list : [];
    const recipientList = Array.isArray(recipientHistory?.list)
      ? recipientHistory.list
      : [];
    const priorSenderEntry = senderList.find(
      (item) => String(item?.id || '') === opId
    );
    const priorRecipientEntry = recipientList.find(
      (item) => String(item?.id || '') === `${opId}-IN`
    );
    if (priorSenderEntry || priorRecipientEntry) {
      if (
        !priorSenderEntry ||
        !priorRecipientEntry ||
        Number(priorSenderEntry.a) !== amt ||
        Number(priorRecipientEntry.a) !== amt ||
        String(priorSenderEntry.t || '') !== 'تحويل لمشترك' ||
        String(priorRecipientEntry.t || '') !== 'استلام حوالة من مشترك'
      ) {
        throw new HttpError(409, 'معرّف العملية مستخدم لعملية تحويل سابقة مختلفة.');
      }
      const senderNewBalanceFromHistory = Number(priorSenderEntry.nb);
      const recipientNewBalanceFromHistory = Number(priorRecipientEntry.nb);
      if (
        !Number.isFinite(senderNewBalanceFromHistory) ||
        !Number.isFinite(recipientNewBalanceFromHistory)
      ) {
        throw new HttpError(409, 'سجل التحويل السابق غير مكتمل.');
      }
      const response = {
        ok: true,
        opId,
        senderNewBalance: senderNewBalanceFromHistory,
        recipientNewBalance: recipientNewBalanceFromHistory,
        fetchedRecipientPhone: String(
          body.recipientPhone ||
            recipientData.phoneNumber ||
            recipientData.phone ||
            ''
        ),
        senderName: String(
          senderData.fullName || senderData.name || 'مشترك'
        ),
        duplicate: true,
      };
      return {
        writes: [
          buildWalletOperationsWrite(opsPath, opsDoc, opKey, {
            action: 'transfer',
            operationId: opId,
            amount: amt,
            recipientUid,
            response,
            createdAt: new Date(),
          }),
        ],
        response,
      };
    }

    if (isSuspendedUser(senderData)) {
      throw new HttpError(403, 'هذا الحساب موقوف مؤقتاً ولا يمكنه تنفيذ تحويلات.');
    }
    if (isSuspendedUser(recipientData)) {
      throw new HttpError(403, 'حساب المستلم موقوف ولا يمكن التحويل إليه.');
    }

    const senderBalance = Number(senderData.balance || 0);
    if (senderBalance < amt || senderBalance <= 0) {
      throw new HttpError(
        400,
        `رصيدك الحالي (${senderBalance.toFixed(2)} ريال) لا يكفي لتنفيذ التحويل بقيمة (${amt.toFixed(2)} ريال).`
      );
    }

    const senderNewBalance = roundMoney(senderBalance - amt);
    const recipientBalance = Number(recipientData.balance || 0);
    const recipientNewBalance = roundMoney(recipientBalance + amt);

    const senderName = String(
      senderData.fullName || senderData.name || 'مشترك'
    );
    const senderAccount = String(senderData.accountNumber || '');
    const resolvedRecipientName = String(
      body.recipientName ||
        recipientData.fullName ||
        recipientData.name ||
        'مشترك'
    );
    const resolvedRecipientAccount = String(
      body.recipientAccount || recipientData.accountNumber || ''
    );
    const fetchedRecipientPhone = String(
      body.recipientPhone ||
        recipientData.phoneNumber ||
        recipientData.phone ||
        ''
    );

    const senderEntry = buildHistoryEntry({
      txId: opId,
      transactionType: 'تحويل لمشترك',
      amount: amt,
      previousBalance: senderBalance,
      newBalance: senderNewBalance,
      extraData: {
        status: 'completed',
        readiness: 'جاهز',
        recipientName: resolvedRecipientName,
        recipientAccount: resolvedRecipientAccount,
        phone: fetchedRecipientPhone,
        note,
      },
    });

    const recipientEntry = buildHistoryEntry({
      txId: `${opId}-IN`,
      transactionType: 'استلام حوالة من مشترك',
      amount: amt,
      previousBalance: recipientBalance,
      newBalance: recipientNewBalance,
      extraData: {
        status: 'completed',
        readiness: 'جاهز',
        senderName,
        recipientAccount: senderAccount,
        note,
      },
    });

    const senderActivePart = Math.max(0, Number(senderHistory?.activePart || 0));
    const recipientActivePart = Math.max(0, Number(recipientHistory?.activePart || 0));

    let targetSenderPath = senderHistoryPath;
    let targetSenderList = [...senderList];
    let nextSenderPart = senderActivePart;
    if (senderActivePart === 0) {
      if (targetSenderList.length >= 2500) {
        nextSenderPart = 1;
        targetSenderPath = `users/${uid}/transactions/history1`;
        const pData = await getDocInTx(accessToken, targetSenderPath, tx);
        targetSenderList = Array.isArray(pData?.list) ? [...pData.list] : [];
      }
    } else {
      targetSenderPath = `users/${uid}/transactions/history${senderActivePart}`;
      const pData = await getDocInTx(accessToken, targetSenderPath, tx);
      targetSenderList = Array.isArray(pData?.list) ? [...pData.list] : [];
      if (targetSenderList.length >= 2500) {
        nextSenderPart = senderActivePart + 1;
        targetSenderPath = `users/${uid}/transactions/history${nextSenderPart}`;
        const p2Data = await getDocInTx(accessToken, targetSenderPath, tx);
        targetSenderList = Array.isArray(p2Data?.list) ? [...p2Data.list] : [];
      }
    }
    targetSenderList.push(senderEntry);

    let targetRecipientPath = recipientHistoryPath;
    let targetRecipientList = [...recipientList];
    let nextRecipientPart = recipientActivePart;
    if (recipientActivePart === 0) {
      if (targetRecipientList.length >= 2500) {
        nextRecipientPart = 1;
        targetRecipientPath = `users/${recipientUid}/transactions/history1`;
        const pData = await getDocInTx(accessToken, targetRecipientPath, tx);
        targetRecipientList = Array.isArray(pData?.list) ? [...pData.list] : [];
      }
    } else {
      targetRecipientPath = `users/${recipientUid}/transactions/history${recipientActivePart}`;
      const pData = await getDocInTx(accessToken, targetRecipientPath, tx);
      targetRecipientList = Array.isArray(pData?.list) ? [...pData.list] : [];
      if (targetRecipientList.length >= 2500) {
        nextRecipientPart = recipientActivePart + 1;
        targetRecipientPath = `users/${recipientUid}/transactions/history${nextRecipientPart}`;
        const p2Data = await getDocInTx(accessToken, targetRecipientPath, tx);
        targetRecipientList = Array.isArray(p2Data?.list) ? [...p2Data.list] : [];
      }
    }
    targetRecipientList.push(recipientEntry);

    const response = {
      ok: true,
      opId,
      senderNewBalance,
      recipientNewBalance,
      fetchedRecipientPhone,
      senderName,
    };
    const nowDate = new Date();
    const writes = [
      {
        update: {
          name: docName(senderPath),
          fields: { balance: toFirestoreValue(senderNewBalance) },
        },
        updateMask: { fieldPaths: ['balance'] },
        currentDocument: { exists: true },
      },
      {
        update: {
          name: docName(targetSenderPath),
          fields: {
            lastUpdated: toFirestoreValue(nowDate),
            schema: toFirestoreValue('compact_v1'),
            ...(targetSenderPath === senderHistoryPath ? { activePart: toFirestoreValue(nextSenderPart) } : {}),
            list: toFirestoreValue(targetSenderList),
          },
        },
        updateMask: {
          fieldPaths: targetSenderPath === senderHistoryPath
            ? ['lastUpdated', 'schema', 'activePart', 'list']
            : ['lastUpdated', 'schema', 'list'],
        },
      },
      ...(targetSenderPath !== senderHistoryPath
        ? [{
            update: {
              name: docName(senderHistoryPath),
              fields: {
                lastUpdated: toFirestoreValue(nowDate),
                activePart: toFirestoreValue(nextSenderPart),
              },
            },
            updateMask: { fieldPaths: ['lastUpdated', 'activePart'] },
          }]
        : []),
      {
        update: {
          name: docName(recipientPath),
          fields: { balance: toFirestoreValue(recipientNewBalance) },
        },
        updateMask: { fieldPaths: ['balance'] },
        currentDocument: { exists: true },
      },
      {
        update: {
          name: docName(targetRecipientPath),
          fields: {
            lastUpdated: toFirestoreValue(nowDate),
            schema: toFirestoreValue('compact_v1'),
            ...(targetRecipientPath === recipientHistoryPath ? { activePart: toFirestoreValue(nextRecipientPart) } : {}),
            list: toFirestoreValue(targetRecipientList),
          },
        },
        updateMask: {
          fieldPaths: targetRecipientPath === recipientHistoryPath
            ? ['lastUpdated', 'schema', 'activePart', 'list']
            : ['lastUpdated', 'schema', 'list'],
        },
      },
      ...(targetRecipientPath !== recipientHistoryPath
        ? [{
            update: {
              name: docName(recipientHistoryPath),
              fields: {
                lastUpdated: toFirestoreValue(nowDate),
                activePart: toFirestoreValue(nextRecipientPart),
              },
            },
            updateMask: { fieldPaths: ['lastUpdated', 'activePart'] },
          }]
        : []),
      buildWalletOperationsWrite(opsPath, opsDoc, opKey, {
        action: 'transfer',
        operationId: opId,
        amount: amt,
        recipientUid,
        response,
        createdAt: nowDate,
      }),
    ];

    const syncTargets = [];
    if (senderData.parentAgentId) {
      syncTargets.push({
        agentUid: String(senderData.parentAgentId),
        customerUid: uid,
        newBalance: senderNewBalance,
      });
    }
    if (recipientData.parentAgentId) {
      syncTargets.push({
        agentUid: String(recipientData.parentAgentId),
        customerUid: recipientUid,
        newBalance: recipientNewBalance,
      });
    }

    return {
      writes,
      response: {
        ...response,
        _notifyTarget: {
          recipientUid,
          senderName,
          amt,
          opId,
          recipientNewBalance,
        },
        ...(syncTargets.length > 0 ? { _syncTargets: syncTargets } : {}),
      },
    };
  });
  if (!txResult?.duplicate) {
    if (Number.isFinite(Number(txResult?.senderNewBalance))) {
      await updateDirectoryBalance(uid, txResult.senderNewBalance).catch(() => null);
    }
    if (recipientUid && Number.isFinite(Number(txResult?.recipientNewBalance))) {
      await updateDirectoryBalance(recipientUid, txResult.recipientNewBalance).catch(() => null);
    }
  }
  if (Array.isArray(txResult?._syncTargets)) {
    delete txResult._syncTargets;
  }
  const notifyInfo = txResult?._notifyTarget;
  if (notifyInfo?.recipientUid) {
    delete txResult._notifyTarget;
    await sendUserDeviceNotification({
      uid: notifyInfo.recipientUid,
      title: 'استلام حوالة مالية',
      body: `تم استلام حوالة بمبلغ ${notifyInfo.amt} ريال من ${notifyInfo.senderName || 'مشترك'}. رصيدك الحالي: ${notifyInfo.recipientNewBalance} ريال.`,
      type: 'transfer_received',
      data: {
        operationId: notifyInfo.opId,
        amount: String(notifyInfo.amt),
        senderName: notifyInfo.senderName || '',
      },
    }).catch(() => {});
  }
  return txResult;
}

async function handleCreditNetworkOwner(buyerUid, body) {
  const ownerUid = String(body.ownerUid || '').trim();
  const amt = roundMoney(body.netOwnerAmount ?? body.amount);
  const grossPrice = roundMoney(body.cardPrice ?? 0);
  const adminFee = grossPrice > 0 ? roundMoney(Math.max(0, grossPrice - amt)) : 0;
  const categoryDepleted = body.categoryDepleted === true;
  const cardCount = Math.max(1, parseInt(body.cardCount ?? 1, 10) || 1);
  const opId = String(body.operationId || '').trim();
  const networkName = String(body.networkName || 'شبكة محلية').trim();
  const className = String(body.className || '').trim();
  const cardNumber = String(body.cardNumber || '').trim();
  const buyerName = String(body.buyerName || '').trim();
  const buyerAccount = String(body.buyerAccount || '').trim();
  const buyerLabel = buyerName || buyerAccount || 'عميل';
  if (!ownerUid || amt <= 0 || !opId) {
    throw new HttpError(400, 'بيانات إيداع مالك الشبكة غير مكتملة.');
  }

  const nowDate = new Date().toISOString();
  const opKey = `netowner_${opId}`;
  const txResult = await runFirestoreTransaction(async (accessToken, tx) => {
    const ownerPath = `users/${ownerUid}`;
    const ownerHistoryPath = `users/${ownerUid}/transactions/history`;
    const opsPath = `users/${ownerUid}/wallet_ops/ops`;
    const [ownerData, ownerHistory, opsDoc] = await Promise.all([
      getDocInTx(accessToken, ownerPath, tx),
      getDocInTx(accessToken, ownerHistoryPath, tx),
      getDocInTx(accessToken, opsPath, tx),
    ]);
    if (!ownerData) throw new HttpError(404, 'حساب مالك الشبكة غير موجود.');
    const existingOp = Array.isArray(opsDoc?.items)
      ? opsDoc.items.find((it) => it && it.key === opKey)
      : opsDoc?.items?.[opKey];
    if (existingOp?.response) {
      return { writes: [], response: existingOp.response, replay: true };
    }
    const prevBal = roundMoney(ownerData.balance ?? 0);
    const newBal = roundMoney(prevBal + amt);
    const list = Array.isArray(ownerHistory?.list) ? [...ownerHistory.list] : [];
    if (!list.some((e) => String(e?.id || '') === opId)) {
      list.push(
        buildHistoryEntry({
          txId: opId,
          transactionType: 'إيداع رصيد الشبكة',
          amount: amt,
          previousBalance: prevBal,
          newBalance: newBal,
          extraData: {
            status: 'completed',
            readiness: 'جاهز',
            direction: 'credit',
            networkName,
            className,
            cardNumber,
            buyerName,
            buyerAccount,
            note: `لكم قيمة ${cardCount} كرت مبلغ ${amt} للشبكة الخاصة بك : ${networkName} مخصوم منها نسبة الإدارة مبلغ ${adminFee} نقطة البيع : ${buyerLabel} رقم الكرت ${cardNumber || opId}`,
          },
        })
      );
    }
    const response = { ok: true, ownerUid, previousBalance: prevBal, newBalance: newBal, amount: amt };
    return {
      writes: [
        {
          update: { name: docName(ownerPath), fields: { balance: toFirestoreValue(newBal) } },
          updateMask: { fieldPaths: ['balance'] },
          currentDocument: { exists: true },
        },
        {
          update: {
            name: docName(ownerHistoryPath),
            fields: { lastUpdated: toFirestoreValue(nowDate), schema: toFirestoreValue('compact_v1'), list: toFirestoreValue(list) },
          },
          updateMask: { fieldPaths: ['lastUpdated', 'schema', 'list'] },
        },
        buildWalletOperationsWrite(opsPath, opsDoc, opKey, {
          action: 'credit_network_owner',
          operationId: opId,
          buyerUid,
          amount: amt,
          response,
          createdAt: nowDate,
        }),
      ],
      response,
    };
  });

  if (txResult?.ok && !txResult?.replay) {
    await updateDirectoryBalance(ownerUid, txResult.newBalance).catch(() => null);
    await pushRecentTransaction({
      id: opId,
      customerId: ownerUid,
      customerName: '',
      type: 'network_deposit',
      t: 'إيداع رصيد الشبكة',
      cat: className,
      a: amt,
      amount: amt,
      newBalance: txResult.newBalance,
      s: 'completed',
      direction: 'credit',
      d: new Date().toISOString(),
      date: new Date().toISOString(),
      net: networkName,
    }).catch(() => null);
    await sendUserDeviceNotification({
      accessToken: await getDatastoreAccessToken(),
      projectId: FIREBASE_CONFIG.projectId,
      firestoreBase: FIREBASE_CONFIG.baseUrl,
      uid: ownerUid,
      title: 'إيداع مبيعات الشبكة',
      body: `لكم قيمة ${cardCount} كرت مبلغ ${amt} للشبكة الخاصة بك : ${networkName} مخصوم منها نسبة الإدارة مبلغ ${adminFee} نقطة البيع : ${buyerLabel} رقم الكرت ${cardNumber || opId}`,
      type: 'network_owner_credit',
      data: { operationId: opId, amount: String(amt), adminFee: String(adminFee), cardCount: String(cardCount), networkName, cardNumber },
    }).catch(() => {});
    if (categoryDepleted) {
      await sendUserDeviceNotification({
        accessToken: await getDatastoreAccessToken(),
        projectId: FIREBASE_CONFIG.projectId,
        firestoreBase: FIREBASE_CONFIG.baseUrl,
        uid: ownerUid,
        title: 'تنبيه نفاذ كروت الشبكة',
        body: `الكروت في الشبكة / ${networkName} للفئة / ${className || 'المحددة'} قد نفذت`,
        type: 'network_cards_depleted',
        data: { networkName, className },
      }).catch(() => {});
    }
  }
  return txResult;
}

export async function handlePurchaseLocalNetworkCard(buyerUid, body) {
  const networkId = String(body.networkId || '').trim();
  const cleanId = networkId.replace(/^local_/, '').trim();
  const classId = String(body.classId || '').trim();
  const qty = Math.min(20, Math.max(1, parseInt(body.quantity ?? 1, 10) || 1));
  const opId = String(body.operationId || '').trim();
  const networkName = String(body.networkName || 'شبكة محلية').trim();
  const className = String(body.className || '').trim();
  if (!cleanId || !classId || !opId) {
    throw new HttpError(400, 'بيانات شراء الكرت غير مكتملة.');
  }

  const isSelf = cleanId === buyerUid;
  if (isSelf) {
    throw new HttpError(400, 'لا يمكنك شراء كرت من شبكتك الخاصة.');
  }
  const nowDate = new Date().toISOString();
  const opKey = `purchase_local_${opId}`;

  const txResult = await runFirestoreTransaction(async (accessToken, tx) => {
    const buyerPath = `users/${buyerUid}`;
    const buyerHistoryPath = `users/${buyerUid}/transactions/history`;
    const opsPath = `users/${buyerUid}/wallet_ops/ops`;
    const netPath = `users/${cleanId}/local_networks/${cleanId}`;
    const cardsPath = `users/${cleanId}/local_networks/${cleanId}/cards_data/cards`;
    const appCfgPath = 'Lineage/app_config';

    const reads = [
      getDocInTx(accessToken, buyerPath, tx),
      getDocInTx(accessToken, buyerHistoryPath, tx),
      getDocInTx(accessToken, opsPath, tx),
      getDocInTx(accessToken, netPath, tx),
      getDocInTx(accessToken, cardsPath, tx),
      getDocInTx(accessToken, appCfgPath, tx),
    ];
    if (!isSelf) {
      reads.push(getDocInTx(accessToken, `users/${cleanId}`, tx));
      reads.push(getDocInTx(accessToken, `users/${cleanId}/transactions/history`, tx));
    }

    const [
      buyerData,
      buyerHistory,
      opsDoc,
      netDoc,
      cardsDoc,
      appCfg,
      otherOwnerData,
      otherOwnerHistory,
    ] = await Promise.all(reads);

    if (!buyerData) throw new HttpError(404, 'حساب العميل غير موجود.');
    if (
      buyerData.isSuspended === true ||
      String(buyerData.status || '').trim() === 'suspended'
    ) {
      throw new HttpError(403, 'حسابك موقوف حالياً، يرجى التواصل مع الإدارة.');
    }
    const existingOp = Array.isArray(opsDoc?.items)
      ? opsDoc.items.find((it) => it && it.key === opKey)
      : opsDoc?.items?.[opKey];
    if (existingOp?.response) {
      return { writes: [], response: existingOp.response, replay: true };
    }

    if (netDoc?.isSalesPaused === true) {
      throw new HttpError(400, 'مبيعات الكروت لهذه الشبكة متوقفة حالياً من قبل إدارة الشبكة.');
    }

    const rawCards = Array.isArray(cardsDoc?.cards) ? cardsDoc.cards : [];
    const cards = rawCards.map((c) => (c && typeof c === 'object' ? { ...c } : c));
    const availableIndices = [];
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      if (!c || typeof c !== 'object') continue;
      const catId = String(c.cat ?? c.categoryId ?? c.id ?? '');
      const catName = String(c.categoryName ?? c.name ?? '');
      const matchesClass = catId === classId || catName === classId;
      const isAvailable = c.u !== true && c.isUsed !== true;
      if (matchesClass && isAvailable) availableIndices.push(i);
    }

    if (availableIndices.length === 0) {
      throw new HttpError(400, 'نفذت كروت هذه الفئة، يرجى المحاولة لاحقاً.');
    }
    if (availableIndices.length < qty) {
      throw new HttpError(
        400,
        `الكمية المطلوبة (${qty}) غير متوفرة، المتبقي حالياً في هذه الفئة (${availableIndices.length}) كرت فقط.`
      );
    }

    const feePct = Number(appCfg?.networkOwnerFeePercent ?? 10);
    const netRatio = Math.max(0, Math.min(1, (100 - feePct) / 100));
    const depletedAfter = availableIndices.length === qty;
    const soldAt = nowDate;

    let fallbackCatPrice = 0;
    if (Array.isArray(netDoc?.categories)) {
      const matchedCat = netDoc.categories.find(
        (cat) =>
          cat &&
          (String(cat.id ?? '') === classId || String(cat.name ?? '') === classId)
      );
      fallbackCatPrice = roundMoney(matchedCat?.price ?? 0);
    }

    const orders = [];
    let totalFacePrice = 0;
    let totalNetOwner = 0;

    for (let k = 0; k < qty; k++) {
      const card = cards[availableIndices[k]];
      const face = roundMoney(card.p ?? card.price ?? fallbackCatPrice ?? 0);
      if (!(face > 0)) {
        throw new HttpError(400, 'سعر الكرت غير صالح، يرجى مراجعة إدارة الشبكة.');
      }
      const netAmt = roundMoney(face * netRatio);
      card.u = true;
      card.isUsed = true;
      card.soldAt = soldAt;
      card.net = netAmt;
      card.feePct = feePct;
      card.creditedToOwner = true;

      totalFacePrice = roundMoney(totalFacePrice + face);
      totalNetOwner = roundMoney(totalNetOwner + netAmt);

      orders.push({
        transactionId: String(Math.floor(10000000 + Math.random() * 90000000)),
        cardNumber: String(card.c ?? card.cardNo ?? ''),
        cardPassword: '',
        price: face,
        isCategoryDepleted: depletedAfter,
      });
    }

    const buyerPrevBal = roundMoney(buyerData.balance ?? 0);
    if (buyerPrevBal < totalFacePrice) {
      throw new HttpError(400, 'رصيدك غير كافٍ لإتمام هذه العملية.');
    }

    const cardsList = orders.map((o) => ({
      cardNumber: o.cardNumber,
      cardPassword: o.cardPassword,
    }));
    const joinedCards = orders
      .map((o) => o.cardNumber)
      .filter(Boolean)
      .join(', ');
    const buyerName = String(
      body.buyerName || buyerData.fullName || buyerData.name || ''
    ).trim();
    const buyerAccount = String(
      body.buyerAccount || buyerData.accountNumber || buyerData.phoneNumber || ''
    ).trim();
    const adminFee = roundMoney(Math.max(0, totalFacePrice - totalNetOwner));

    const buyerAfterDebit = roundMoney(buyerPrevBal - totalFacePrice);
    const buyerEntry = buildHistoryEntry({
      txId: opId,
      transactionType: 'شراء كرت شبكة',
      amount: totalFacePrice,
      previousBalance: buyerPrevBal,
      newBalance: buyerAfterDebit,
      extraData: {
        status: 'completed',
        readiness: 'جاهز',
        direction: 'debit',
        networkName,
        className,
        cardNumber: joinedCards,
        cards: cardsList,
        quantity: qty,
        notes: `${networkName} - ${className}${qty > 1 ? ` (×${qty})` : ''}`,
      },
    });

    const ownerPrevBal = isSelf
      ? buyerAfterDebit
      : roundMoney(otherOwnerData?.balance ?? 0);
    const ownerNewBal = roundMoney(ownerPrevBal + totalNetOwner);
    const ownerEntry = buildHistoryEntry({
      txId: opId,
      transactionType: 'إيداع رصيد الشبكة',
      amount: totalNetOwner,
      previousBalance: ownerPrevBal,
      newBalance: ownerNewBal,
      extraData: {
        status: 'completed',
        readiness: 'جاهز',
        direction: 'credit',
        networkName,
        className,
        cardNumber: joinedCards,
        buyerName,
        buyerAccount,
        note: `لكم قيمة ${qty} كرت مبلغ ${totalNetOwner} للشبكة الخاصة بك : ${networkName} مخصوم منها نسبة الإدارة مبلغ ${adminFee} نقطة البيع : ${buyerName || buyerAccount || 'عميل'} رقم الكرت ${joinedCards || opId}`,
      },
    });

    const buyerList = Array.isArray(buyerHistory?.list) ? [...buyerHistory.list] : [];
    buyerList.push(buyerEntry);

    const writes = [
      {
        update: {
          name: docName(cardsPath),
          fields: {
            cards: toFirestoreValue(cards),
            updatedAt: toFirestoreValue(new Date()),
          },
        },
        updateMask: { fieldPaths: ['cards', 'updatedAt'] },
      },
    ];

    if (isSelf) {
      buyerList.push(ownerEntry);
      writes.push(
        {
          update: {
            name: docName(buyerPath),
            fields: { balance: toFirestoreValue(ownerNewBal) },
          },
          updateMask: { fieldPaths: ['balance'] },
          currentDocument: { exists: true },
        },
        {
          update: {
            name: docName(buyerHistoryPath),
            fields: {
              lastUpdated: toFirestoreValue(nowDate),
              schema: toFirestoreValue('compact_v1'),
              list: toFirestoreValue(buyerList),
            },
          },
          updateMask: { fieldPaths: ['lastUpdated', 'schema', 'list'] },
        }
      );
    } else {
      const ownerList = Array.isArray(otherOwnerHistory?.list)
        ? [...otherOwnerHistory.list]
        : [];
      ownerList.push(ownerEntry);
      writes.push(
        {
          update: {
            name: docName(buyerPath),
            fields: { balance: toFirestoreValue(buyerAfterDebit) },
          },
          updateMask: { fieldPaths: ['balance'] },
          currentDocument: { exists: true },
        },
        {
          update: {
            name: docName(buyerHistoryPath),
            fields: {
              lastUpdated: toFirestoreValue(nowDate),
              schema: toFirestoreValue('compact_v1'),
              list: toFirestoreValue(buyerList),
            },
          },
          updateMask: { fieldPaths: ['lastUpdated', 'schema', 'list'] },
        },
        {
          update: {
            name: docName(`users/${cleanId}`),
            fields: { balance: toFirestoreValue(ownerNewBal) },
          },
          updateMask: { fieldPaths: ['balance'] },
          currentDocument: { exists: true },
        },
        {
          update: {
            name: docName(`users/${cleanId}/transactions/history`),
            fields: {
              lastUpdated: toFirestoreValue(nowDate),
              schema: toFirestoreValue('compact_v1'),
              list: toFirestoreValue(ownerList),
            },
          },
          updateMask: { fieldPaths: ['lastUpdated', 'schema', 'list'] },
        }
      );
    }

    const response = {
      ok: true,
      orders,
      totalFacePrice,
      newBalance: isSelf ? ownerNewBal : buyerAfterDebit,
      ownerUid: cleanId,
      ownerNewBalance: ownerNewBal,
      totalNetOwner,
      adminFee,
      cardCount: qty,
      categoryDepleted: depletedAfter,
      joinedCards,
      buyerName,
      buyerAccount,
      _buyerEntry: buyerEntry,
    };

    writes.push(
      buildWalletOperationsWrite(opsPath, opsDoc, opKey, {
        action: 'purchase_local_network_card',
        operationId: opId,
        buyerUid,
        ownerUid: cleanId,
        amount: totalFacePrice,
        response: {
          ok: true,
          orders,
          totalFacePrice,
          newBalance: response.newBalance,
          cardCount: qty,
          categoryDepleted: depletedAfter,
        },
        createdAt: nowDate,
      })
    );

    return { writes, response };
  });

  if (txResult?.ok && !txResult?.replay) {
    const buyerEntry = txResult._buyerEntry;
    if (buyerEntry) delete txResult._buyerEntry;
    const ownerNewBal = txResult.ownerNewBalance;
    const totalNetOwner = txResult.totalNetOwner;
    const adminFee = txResult.adminFee;
    const joinedCards = txResult.joinedCards || '';
    const buyerLabel = txResult.buyerName || txResult.buyerAccount || 'عميل';

    await updateDirectoryBalance(buyerUid, txResult.newBalance).catch(() => null);
    if (!isSelf) {
      await updateDirectoryBalance(cleanId, ownerNewBal).catch(() => null);
    }
    if (buyerEntry) {
      await pushRecentTransaction({
        ...buyerEntry,
        customerId: buyerUid,
        customerName: txResult.buyerName || '',
      }).catch(() => null);
    }

    const accessToken = await getDatastoreAccessToken();
    await sendUserDeviceNotification({
      accessToken,
      projectId: FIREBASE_CONFIG.projectId,
      firestoreBase: FIREBASE_CONFIG.baseUrl,
      uid: cleanId,
      title: 'إيداع مبيعات الشبكة',
      body: `لكم قيمة ${qty} كرت مبلغ ${totalNetOwner} للشبكة الخاصة بك : ${networkName} مخصوم منها نسبة الإدارة مبلغ ${adminFee} نقطة البيع : ${buyerLabel} رقم الكرت ${joinedCards || opId}`,
      type: 'network_owner_credit',
      data: {
        operationId: opId,
        amount: String(totalNetOwner),
        adminFee: String(adminFee),
        cardCount: String(qty),
        networkName,
        cardNumber: joinedCards,
      },
    }).catch(() => {});

    if (txResult.categoryDepleted) {
      await sendUserDeviceNotification({
        accessToken,
        projectId: FIREBASE_CONFIG.projectId,
        firestoreBase: FIREBASE_CONFIG.baseUrl,
        uid: cleanId,
        title: 'تنبيه نفاذ كروت الشبكة',
        body: `الكروت في الشبكة / ${networkName} للفئة / ${className || 'المحددة'} قد نفذت`,
        type: 'network_cards_depleted',
        data: { networkName, className },
      }).catch(() => {});
    }
  }

  return txResult;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization'
  );

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  try {
    const isAdmin = isAdminAuthorized(req);
    const authUser = isAdmin ? null : await verifyFirebaseIdToken(req);
    if (!isAdmin && !authUser?.uid) {
      return res.status(401).json({
        ok: false,
        error: 'غير مصرح. يرجى تسجيل الدخول لتنفيذ العملية.',
      });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const action = String(body.action || '').trim();

    if (action === 'list_pending_admin') {
      if (!isAdmin) {
        return res.status(403).json({ ok: false, error: 'صلاحية الإدارة مطلوبة.' });
      }
      const list = await listPendingTransactions();
      return res.status(200).json({ ok: true, list });
    }

    if (action === 'check_pending_status') {
      const targetUid = isAdmin ? String(body.uid || '').trim() : authUser.uid;
      const result = await checkAndResolvePending({
        transid: body.transid || body.transId || body.opId || body.id,
        uid: targetUid,
        isAdmin,
        markTransactionCompleted,
        handleRefund,
      });
      return res.status(200).json(result);
    }

    if (action === 'remove_pending_admin') {
      if (!isAdmin) {
        return res.status(403).json({ ok: false, error: 'صلاحية الإدارة مطلوبة.' });
      }
      await removePendingTransaction([body.transid, body.transId, body.opId, body.id]).catch(() => null);
      return res.status(200).json({ ok: true });
    }

    if (action === 'resolve_pending_admin') {
      if (!isAdmin) {
        return res.status(403).json({ ok: false, error: 'صلاحية الإدارة مطلوبة.' });
      }
      const forceStatus = String(body.status || '').trim();
      if (forceStatus !== 'completed' && forceStatus !== 'failed') {
        return res.status(400).json({ ok: false, error: 'الحالة المطلوبة غير صالحة.' });
      }
      const result = await checkAndResolvePending({
        transid: body.transid || body.transId || body.opId || body.id,
        uid: String(body.uid || '').trim(),
        isAdmin: true,
        forceStatus,
        reason: String(body.reason || '').trim(),
        markTransactionCompleted,
        handleRefund,
      });
      if (forceStatus === 'completed' && result?.ok && result?.uid && !result?.alreadyFinal) {
        const tid = String(body.transid || body.transId || body.opId || body.id || '').trim();
        await sendCustomerPushAndRecord({
          uid: result.uid,
          title: 'اكتمال عملية سداد',
          body: `تم اعتماد وتنفيذ عمليتك (${result.serviceName || 'عملية سداد'} - رقم: ${tid}) بنجاح.`,
          type: 'operation_success',
          transid: tid,
          storeInApp: true,
        }).catch(() => null);
      }
      return res.status(200).json(result);
    }

    if (action === 'notify_status_change_admin') {
      if (!isAdmin) {
        return res.status(403).json({ ok: false, error: 'صلاحية الإدارة مطلوبة.' });
      }
      const targetUid = String(body.uid || '').trim();
      const targetStatus = String(body.status || '').trim().toLowerCase();
      const opId = String(body.opId || body.transid || '').trim();
      const delta = Number(body.balanceDelta || 0);
      if (targetUid) {
        const isComp = targetStatus === 'completed';
        const title = isComp ? 'تحديث حالة عملية: ناجحة' : 'تحديث حالة عملية: فاشلة';
        const bodyMsg = isComp
          ? `تم تحديث حالة عمليتك رقم ${opId} إلى ناجحة.`
          : `تم تحديث حالة عمليتك رقم ${opId} إلى فاشلة${delta > 0 ? ` وتم إرجاع ${delta} ريال إلى رصيدك` : ''}.`;
        await sendCustomerPushAndRecord({
          uid: targetUid,
          title,
          body: bodyMsg,
          type: isComp ? 'operation_success' : 'operation_failed',
          transid: opId,
          storeInApp: true,
        }).catch(() => null);
      }
      return res.status(200).json({ ok: true });
    }

    if (!authUser?.uid) {
      return res.status(401).json({
        ok: false,
        error: 'غير مصرح. يرجى تسجيل الدخول لتنفيذ العملية.',
      });
    }

    if (action === 'record_deposit_pending') {
      const item = {
        id: String(body.id || '').trim(),
        uid: authUser.uid,
        customerId: authUser.uid,
        customerUid: authUser.uid,
        customerName: String(body.customerName || '').trim(),
        customerPhone: String(body.customerPhone || '').trim(),
        t: String(body.t || '').trim(),
        a: Number(body.a || 0),
        pb: Number(body.pb || 0),
        nb: Number(body.nb || 0),
        d: String(body.d || new Date().toISOString()).trim(),
        s: 'pending',
        r: 'قيد الانتظار',
        readiness: 'قيد الانتظار',
        net: String(body.net || '').trim(),
        bankId: String(body.bankId || '').trim(),
        bankName: String(body.bankName || '').trim(),
        cat: 'إيداع',
        type: 'customer_deposit',
        ph: String(body.ph || body.customerPhone || '').trim(),
        note: String(body.note || '').trim(),
        rcpt: String(body.rcpt || '').trim(),
        referenceNumber: String(body.referenceNumber || body.rcpt || '').trim(),
      };
      if (!item.id) {
        return res.status(400).json({ ok: false, error: 'Missing deposit id' });
      }
      await Promise.all([
        recordPendingTransaction(item).catch(() => null),
        pushRecentTransaction(item).catch(() => null),
      ]);
      return res.status(200).json({ ok: true });
    }

    if (action === 'deduct') {
      const result = await handleDeduct(authUser.uid, body);
      return res.status(200).json(result);
    }
    if (action === 'record-free') {
      const result = await handleDeduct(authUser.uid, body, true);
      return res.status(200).json(result);
    }
    if (action === 'refund') {
      const result = await handleRefund(authUser.uid, body);
      return res.status(200).json(result);
    }
    if (action === 'partial_refund') {
      const result = await handlePartialRefund(authUser.uid, body);
      return res.status(200).json(result);
    }
    if (action === 'transfer') {
      const result = await handleTransfer(authUser.uid, body);
      return res.status(200).json(result);
    }
    if (action === 'credit_network_owner') {
      const result = await handleCreditNetworkOwner(authUser.uid, body);
      return res.status(200).json(result);
    }
    if (action === 'purchase_local_network_card') {
      const result = await handlePurchaseLocalNetworkCard(authUser.uid, body);
      return res.status(200).json(result);
    }
    if (action === 'sync_recent_status') {
      const st = String(body.status || 'completed').trim();
      await updateRecentTransactionStatus(
        [body.opId, body.transId],
        st,
        body.newBalance ?? null
      ).catch(() => null);
      if (st === 'failed' || st === 'فاشلة' || st === 'غير جاهز') {
        await markPendingTransactionFailed([body.opId, body.transId], body.reason || 'فشلت العملية').catch(() => null);
      } else if (st === 'completed' || st === 'جاهز') {
        await removePendingTransaction([body.opId, body.transId]).catch(() => null);
      }
      if (st === 'completed' || st === 'جاهز') {
        try {
          const accessToken = await getDatastoreAccessToken();
          const hDoc = await getDocumentOrNull(accessToken, `users/${authUser.uid}/transactions/history`);
          const ids = new Set([body.opId, body.transId].map(v => String(v || '').trim()).filter(Boolean));
          const found = Array.isArray(hDoc?.list)
            ? hDoc.list.find(it => it && [it.id, it.trxId, it.transid, it.operationId, it.rcpt].some(k => ids.has(String(k || '').trim())))
            : null;
          const isCardPurchase = String(found?.t || '').includes('شراء كرت');
          if (found && !isCardPurchase) await recordCommissionEntryIfEligible(authUser.uid, found, accessToken).catch(() => null);
        } catch (_) {}
      }
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({
      ok: false,
      error: 'نوع العملية غير مدعوم.',
    });
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ ok: false, error: err.message });
    }
    console.error('wallet handler error:', err);
    return res.status(500).json({
      ok: false,
      error: 'حدث خطأ داخلي في الخادم أثناء تنفيذ العملية المالية.',
    });
  }
}
