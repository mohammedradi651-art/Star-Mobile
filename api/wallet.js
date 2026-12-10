import crypto from 'crypto';
import { getFirebaseConfig, getFcmConfig } from './_env.js';
import { verifyFirebaseIdToken } from './_auth.js';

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
    scope: 'https://www.googleapis.com/auth/datastore',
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

async function handleDeduct(uid, body, allowZero = false) {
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

    const [userData, opsDoc] = await Promise.all([
      getDocInTx(accessToken, userPath, tx),
      getDocInTx(accessToken, opsPath, tx),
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

    const historyData = await getDocInTx(accessToken, historyPath, tx);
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
    list.push(historyEntry);
    const { kept: trimmedHistory, overflow: historyOverflow } = splitHistoryOverflow(list);
    const currentPartNum = Math.max(2, Number(historyData?.nextPart || 2));
    const nextPartVal = historyOverflow.length > 0 ? currentPartNum + 1 : currentPartNum;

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
    writes.push(
      {
        update: {
          name: docName(historyPath),
          fields: {
            lastUpdated: toFirestoreValue(new Date()),
            schema: toFirestoreValue('compact_v1'),
            nextPart: toFirestoreValue(nextPartVal),
            list: toFirestoreValue(trimmedHistory),
          },
        },
        updateMask: { fieldPaths: ['lastUpdated', 'schema', 'nextPart', 'list'] },
      },
      buildWalletOperationsWrite(opsPath, opsDoc, opKey, {
        action: operationAction,
        operationId,
        amount: amt,
        transactionType,
        response,
        createdAt: new Date(),
      }),
    );

    return {
      writes,
      response: {
        ...response,
        ...(historyOverflow.length > 0 ? { _rollover: [{ uid, partNum: currentPartNum, items: historyOverflow }] } : {}),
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
  if (Array.isArray(txResult?._rollover)) {
    await flushHistoryRollover(txResult._rollover);
    delete txResult._rollover;
  }
  if (Array.isArray(txResult?._syncTargets)) {
    delete txResult._syncTargets;
  }
  return txResult;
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
    const historyPath = `users/${uid}/transactions/history`;

    const userData = await getDocInTx(accessToken, userPath, tx);
    if (!userData) {
      throw new HttpError(404, 'بيانات الحساب غير موجودة.');
    }

    const historyData = await getDocInTx(accessToken, historyPath, tx);
    if (!historyData || !Array.isArray(historyData.list)) {
      throw new HttpError(404, 'سجل العمليات غير موجود.');
    }

    const list = [...historyData.list];
    let foundIdx = -1;
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i];
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id || '');
      const rcpt = String(item.rcpt || '');
      const tid = String(item.transid || '');
      if (
        id === opId ||
        id === transId ||
        rcpt === opId ||
        rcpt === transId ||
        (tid && tid === transId)
      ) {
        foundIdx = i;
        break;
      }
    }

    if (foundIdx === -1) {
      throw new HttpError(404, 'لم يتم العثور على العملية المطلوبة للاسترجاع.');
    }

    const item = { ...list[foundIdx] };
    const currentBalance = Number(userData.balance || 0);

    if (String(item.s || '') === 'failed') {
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

    const oldNote = String(item.note || '');
    item.s = 'failed';
    item.r = 'غير جاهز';
    item.note = oldNote
      ? `${oldNote} - تعذر التنفيذ: ${reason}`
      : `تعذر التنفيذ: ${reason}`;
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
        fcmToken: String(userData.fcmToken || ''),
        mobile: String(item.p || item.phone || ''),
        serviceName: String(body.serviceName || item.op || item.t || 'عملية سداد'),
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
  if (Array.isArray(txResult?._syncTargets)) {
    delete txResult._syncTargets;
  }
  return txResult;
}

export async function markTransactionCompleted(uid, { transId, notes = 'تم تسديد المبلغ بنجاح !' } = {}) {
  const tid = String(transId || '').trim();
  if (!uid || !tid) return { ok: false };
  return runFirestoreTransaction(async (accessToken, tx) => {
    const historyPath = `users/${uid}/transactions/history`;
    const historyData = await getDocInTx(accessToken, historyPath, tx);
    if (!historyData || !Array.isArray(historyData.list)) return { writes: [], response: { ok: false } };
    const list = [...historyData.list];
    let foundIdx = -1;
    for (let i = list.length - 1; i >= 0; i--) {
      const it = list[i];
      if (!it || typeof it !== 'object') continue;
      if (String(it.transid || '') === tid || String(it.id || '') === tid) {
        foundIdx = i;
        break;
      }
    }
    if (foundIdx === -1) return { writes: [], response: { ok: false } };
    const item = { ...list[foundIdx] };
    if (String(item.s || '') !== 'pending') {
      return { writes: [], response: { ok: true, alreadyUpdated: true } };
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
      response: { ok: true },
    };
  });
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

    const { kept: keptSenderList, overflow: senderOverflow } = splitHistoryOverflow([...senderList, senderEntry]);
    const { kept: keptRecipientList, overflow: recipientOverflow } = splitHistoryOverflow([...recipientList, recipientEntry]);
    const senderPartNum = Math.max(2, Number(senderHistory?.nextPart || 2));
    const recipientPartNum = Math.max(2, Number(recipientHistory?.nextPart || 2));
    const senderNextPart = senderOverflow.length > 0 ? senderPartNum + 1 : senderPartNum;
    const recipientNextPart = recipientOverflow.length > 0 ? recipientPartNum + 1 : recipientPartNum;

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
          name: docName(senderHistoryPath),
          fields: {
            lastUpdated: toFirestoreValue(nowDate),
            schema: toFirestoreValue('compact_v1'),
            nextPart: toFirestoreValue(senderNextPart),
            list: toFirestoreValue(keptSenderList),
          },
        },
        updateMask: { fieldPaths: ['lastUpdated', 'schema', 'nextPart', 'list'] },
      },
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
          name: docName(recipientHistoryPath),
          fields: {
            lastUpdated: toFirestoreValue(nowDate),
            schema: toFirestoreValue('compact_v1'),
            nextPart: toFirestoreValue(recipientNextPart),
            list: toFirestoreValue(keptRecipientList),
          },
        },
        updateMask: { fieldPaths: ['lastUpdated', 'schema', 'nextPart', 'list'] },
      },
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

    const rolloverQueue = [];
    if (senderOverflow.length > 0) rolloverQueue.push({ uid, partNum: senderPartNum, items: senderOverflow });
    if (recipientOverflow.length > 0) rolloverQueue.push({ uid: recipientUid, partNum: recipientPartNum, items: recipientOverflow });

    return {
      writes,
      response: {
        ...response,
        ...(rolloverQueue.length > 0 ? { _rollover: rolloverQueue } : {}),
        ...(syncTargets.length > 0 ? { _syncTargets: syncTargets } : {}),
      },
    };
  });
  if (Array.isArray(txResult?._rollover)) {
    await flushHistoryRollover(txResult._rollover);
    delete txResult._rollover;
  }
  if (Array.isArray(txResult?._syncTargets)) {
    delete txResult._syncTargets;
  }
  return txResult;
}

function splitHistoryOverflow(list, maxLen = 2500, keepLen = 100) {
  if (!Array.isArray(list) || list.length <= maxLen) return { kept: list || [], overflow: [] };
  const sorted = [...list].sort((a, b) => (Date.parse(a?.d || 0) || 0) - (Date.parse(b?.d || 0) || 0));
  return {
    overflow: sorted.slice(0, sorted.length - keepLen),
    kept: sorted.slice(-keepLen),
  };
}

async function flushHistoryRollover(entries) {
  try {
    const token = await getDatastoreAccessToken();
    for (const { uid, partNum, items } of entries) {
      if (!uid || !Array.isArray(items) || !items.length) continue;
      const path = `users/${uid}/transactions/history${partNum}`;
      await fetch(`${FIREBASE_CONFIG.baseUrl}/${path}?updateMask.fieldPaths=list&updateMask.fieldPaths=schema&updateMask.fieldPaths=lastUpdated`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            list: toFirestoreValue(items),
            schema: toFirestoreValue('compact_v1'),
            lastUpdated: toFirestoreValue(new Date()),
          },
        }),
      });
    }
  } catch (e) {
    console.error('[wallet] flushHistoryRollover error:', e);
  }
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
    const authUser = await verifyFirebaseIdToken(req);
    if (!authUser?.uid) {
      return res.status(401).json({
        ok: false,
        error: 'غير مصرح. يرجى تسجيل الدخول لتنفيذ العملية.',
      });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const action = String(body.action || '').trim();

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
    if (action === 'transfer') {
      const result = await handleTransfer(authUser.uid, body);
      return res.status(200).json(result);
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
