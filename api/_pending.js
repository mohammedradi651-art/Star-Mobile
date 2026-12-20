import { getFirebaseConfig } from './_env.js';
import {
  getDirectoryAccessToken,
  updateRecentTransactionStatus,
} from './_customers-directory.js';
import { handleYrbsoTelecom } from './_yrbso.js';

function toFsVal(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) return { arrayValue: { values: val.map(toFsVal) } };
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFsVal(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function fromFsVal(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromFsVal);
  if ('mapValue' in v) {
    const out = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) {
      out[k] = fromFsVal(val);
    }
    return out;
  }
  return null;
}

function collectCandidateIds(item) {
  if (!item || typeof item !== 'object') return [];
  return [item.id, item.trxId, item.transid, item.operationId, item.rcpt]
    .map((v) => String(v || '').trim())
    .filter(Boolean);
}

function normalizeStatus(item) {
  const s = String(item?.s || item?.status || '').trim().toLowerCase();
  const r = String(item?.r || item?.readiness || '').trim();
  if (s === 'completed' || s === 'success' || r === 'جاهز' || r === 'جاهزة') {
    return 'completed';
  }
  if (
    s === 'failed' ||
    s === 'fail' ||
    s === 'error' ||
    r === 'فاشلة' ||
    r === 'غير جاهز' ||
    item?.refunded === true
  ) {
    return 'failed';
  }
  return 'pending';
}

export async function recordPendingTransaction(entry, tokenOverride = null) {
  if (!entry) return;
  const tid = String(entry.transid || entry.id || entry.trxId || '').trim();
  if (!tid) return;
  try {
    const { baseUrl } = getFirebaseConfig();
    const token = tokenOverride || (await getDirectoryAccessToken());
    const uid = String(entry.customerId || entry.uid || '').trim();
    let customerName = String(entry.customerName || '').trim();

    if (uid && (!customerName || customerName === uid)) {
      try {
        const uRes = await fetch(`${baseUrl}/users/${encodeURIComponent(uid)}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (uRes.ok) {
          const uDoc = await uRes.json();
          const uf = uDoc.fields || {};
          const nm =
            fromFsVal(uf.fullName) ||
            fromFsVal(uf.name) ||
            fromFsVal(uf.displayName) ||
            '';
          if (nm) customerName = String(nm).trim();
        }
      } catch (_) {}
    }

    const url = `${baseUrl}/Lineage/pending_transactions`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    let list = [];
    if (res.ok) {
      const doc = await res.json();
      const parsed = fromFsVal(doc.fields?.list);
      if (Array.isArray(parsed)) list = parsed;
    }

    let amtVal = Number(entry.a ?? entry.amount ?? 0) || 0;
    let svcType = String(entry.t || entry.service || entry.op || 'عملية سداد');
    let svcOp = String(entry.op || entry.t || entry.service || 'عملية سداد');
    if (amtVal <= 0 || svcType === 'yemen' || svcType === 'yemen_north') {
      try {
        const recRes = await fetch(`${baseUrl}/Lineage/recent_transactions`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (recRes.ok) {
          const recDoc = await recRes.json();
          const recList = fromFsVal(recDoc.fields?.list);
          if (Array.isArray(recList)) {
            const matchRec = recList.find((r) => collectCandidateIds(r).includes(tid));
            if (matchRec) {
              if (amtVal <= 0 && Number(matchRec.a || 0) > 0) amtVal = Number(matchRec.a);
              if (matchRec.t && (svcType === 'yemen' || svcType === 'yemen_north' || svcType === 'عملية سداد')) svcType = String(matchRec.t);
              if (matchRec.op && (svcOp === 'yemen' || svcOp === 'yemen_north' || svcOp === 'عملية سداد')) svcOp = String(matchRec.op);
              if ((!customerName || customerName === uid) && matchRec.customerName) customerName = String(matchRec.customerName);
            }
          }
        }
      } catch (_) {}
    }

    const cleanEntry = {
      id: String(entry.id || tid),
      transid: tid,
      trxId: String(entry.trxId || tid),
      uid,
      customerId: uid,
      customerName: customerName || uid || 'عميل',
      t: svcType,
      op: svcOp,
      p: String(entry.p || entry.mobile || entry.phone || ''),
      a: amtVal,
      d: String(entry.d || entry.createdAt || new Date().toISOString()),
      source: String(entry.source || 'auto'),
      serviceKey: String(entry.serviceKey || ''),
      s: String(entry.s || 'pending'),
      r: String(entry.r || (entry.s === 'failed' ? 'فاشلة' : 'قيد الانتظار')),
      reason: String(entry.reason || '').replace(/\{[\s\S]*$/, '').trim(),
    };

    const filtered = list.filter((x) => !collectCandidateIds(x).includes(tid));
    const updated = [cleanEntry, ...filtered].slice(0, 200);
    await fetch(url, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fields: {
          list: toFsVal(updated),
          updatedAt: toFsVal(new Date().toISOString()),
        },
      }),
    });
  } catch (_) {}
}

export async function removePendingTransaction(opIds, tokenOverride = null) {
  const ids = (Array.isArray(opIds) ? opIds : [opIds])
    .map((v) => String(v || '').trim())
    .filter(Boolean);
  if (ids.length === 0) return;
  const idSet = new Set(ids);
  try {
    const { baseUrl } = getFirebaseConfig();
    const token = tokenOverride || (await getDirectoryAccessToken());
    const url = `${baseUrl}/Lineage/pending_transactions`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return;
    const doc = await res.json();
    const list = fromFsVal(doc.fields?.list);
    if (!Array.isArray(list) || list.length === 0) return;
    const updated = list.filter(
      (item) => !collectCandidateIds(item).some((c) => idSet.has(c))
    );
    if (updated.length === list.length) return;
    await fetch(url, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fields: {
          list: toFsVal(updated),
          updatedAt: toFsVal(new Date().toISOString()),
        },
      }),
    });
  } catch (_) {}
}

export async function markPendingTransactionFailed(
  opIds,
  reason = '',
  entryFallback = null,
  tokenOverride = null
) {
  const ids = (Array.isArray(opIds) ? opIds : [opIds])
    .map((v) => String(v || '').trim())
    .filter(Boolean);
  if (ids.length === 0) return;
  const idSet = new Set(ids);
  try {
    const { baseUrl } = getFirebaseConfig();
    const token = tokenOverride || (await getDirectoryAccessToken());
    const url = `${baseUrl}/Lineage/pending_transactions`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    let list = [];
    if (res.ok) {
      const doc = await res.json();
      const parsed = fromFsVal(doc.fields?.list);
      if (Array.isArray(parsed)) list = parsed;
    }

    let found = false;
    const cleanReason = String(reason || '').trim();
    const updated = list.map((item) => {
      if (collectCandidateIds(item).some((c) => idSet.has(c))) {
        found = true;
        return {
          ...item,
          s: 'failed',
          r: 'فاشلة',
          reason: cleanReason || String(item.reason || ''),
          updatedAt: new Date().toISOString(),
        };
      }
      return item;
    });

    let finalList = updated;
    if (!found && entryFallback && typeof entryFallback === 'object') {
      const tid = String(
        entryFallback.transid || entryFallback.trxId || entryFallback.id || ids[0]
      ).trim();
      const uid = String(entryFallback.uid || entryFallback.customerId || '').trim();
      let customerName = String(entryFallback.customerName || '').trim();
      if (uid && (!customerName || customerName === uid)) {
        try {
          const uRes = await fetch(`${baseUrl}/users/${encodeURIComponent(uid)}`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (uRes.ok) {
            const uDoc = await uRes.json();
            const uf = uDoc.fields || {};
            const nm =
              fromFsVal(uf.fullName) ||
              fromFsVal(uf.name) ||
              fromFsVal(uf.displayName) ||
              '';
            if (nm) customerName = String(nm).trim();
          }
        } catch (_) {}
      }
      finalList = [
        {
          id: String(entryFallback.id || tid),
          transid: tid,
          trxId: String(entryFallback.trxId || tid),
          uid,
          customerId: uid,
          customerName: customerName || uid || 'عميل',
          t: String(entryFallback.t || entryFallback.op || 'عملية سداد'),
          op: String(entryFallback.op || entryFallback.t || 'عملية سداد'),
          p: String(entryFallback.p || entryFallback.ph || entryFallback.mobile || ''),
          a: Number(entryFallback.a ?? entryFallback.amount ?? 0) || 0,
          d: String(entryFallback.d || entryFallback.createdAt || new Date().toISOString()),
          source: String(entryFallback.source || 'auto'),
          serviceKey: String(entryFallback.serviceKey || ''),
          s: 'failed',
          r: 'فاشلة',
          reason: cleanReason,
          updatedAt: new Date().toISOString(),
        },
        ...updated,
      ];
    } else if (!found) {
      return;
    }

    await fetch(url, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fields: {
          list: toFsVal(finalList.slice(0, 200)),
          updatedAt: toFsVal(new Date().toISOString()),
        },
      }),
    });
  } catch (_) {}
}

export async function listPendingTransactions(tokenOverride = null) {
  const { baseUrl } = getFirebaseConfig();
  const token = tokenOverride || (await getDirectoryAccessToken());
  const url = `${baseUrl}/Lineage/pending_transactions`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return [];
  const doc = await res.json();
  const list = fromFsVal(doc.fields?.list);
  return Array.isArray(list) ? list : [];
}

function isManualOnlyService(item) {
  const txt = `${item?.t || ''} ${item?.op || ''} ${item?.service || ''} ${item?.source || ''}`.toLowerCase();
  if (item?.source === 'manual') return true;
  return (
    txt.includes('كهرباء') ||
    txt.includes('الماء') ||
    txt.includes('ماء') ||
    txt.includes('الوادي') ||
    txt.includes('تغذية') ||
    txt.includes('إيداع') ||
    txt.includes('تحويل') ||
    txt.includes('سحب') ||
    txt.includes('شراء كرت')
  );
}

async function resolveUidFromPendingOrRecent(transid, token) {
  const tid = String(transid || '').trim();
  if (!tid) return '';
  const pendingList = await listPendingTransactions(token).catch(() => []);
  const pMatch = pendingList.find((x) => collectCandidateIds(x).includes(tid));
  if (pMatch?.uid || pMatch?.customerId) {
    return String(pMatch.uid || pMatch.customerId).trim();
  }
  const { baseUrl } = getFirebaseConfig();
  const rRes = await fetch(`${baseUrl}/Lineage/recent_transactions`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (rRes.ok) {
    const rDoc = await rRes.json();
    const rList = fromFsVal(rDoc.fields?.list);
    if (Array.isArray(rList)) {
      const rMatch = rList.find((x) => collectCandidateIds(x).includes(tid));
      if (rMatch?.customerId || rMatch?.uid) {
        return String(rMatch.customerId || rMatch.uid).trim();
      }
    }
  }
  return '';
}

async function findUserHistoryItem(uid, transid, token) {
  const { baseUrl } = getFirebaseConfig();
  const tid = String(transid || '').trim();
  const baseDocRes = await fetch(
    `${baseUrl}/users/${encodeURIComponent(uid)}/transactions/history`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!baseDocRes.ok) return null;
  const baseDoc = await baseDocRes.json();
  const baseList = fromFsVal(baseDoc.fields?.list) || [];
  const activePart = Number(fromFsVal(baseDoc.fields?.activePart) || 0);

  const matchInList = (arr) =>
    arr.find((it) => collectCandidateIds(it).includes(tid)) || null;

  let found = matchInList(baseList);
  if (found) return found;

  for (let p = activePart; p >= 1; p--) {
    const shardRes = await fetch(
      `${baseUrl}/users/${encodeURIComponent(uid)}/transactions/history${p}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!shardRes.ok) continue;
    const shardDoc = await shardRes.json();
    const shardList = fromFsVal(shardDoc.fields?.list) || [];
    found = matchInList(shardList);
    if (found) return found;
  }
  return null;
}

export async function checkAndResolvePending({
  transid,
  uid = '',
  isAdmin = false,
  forceStatus = '',
  reason = '',
  markTransactionCompleted,
  handleRefund,
}) {
  const tid = String(transid || '').trim();
  if (!tid) {
    return { ok: false, error: 'رقم العملية مطلوب للفحص.' };
  }

  const token = await getDirectoryAccessToken();
  let targetUid = String(uid || '').trim();
  if (!targetUid && isAdmin) {
    targetUid = await resolveUidFromPendingOrRecent(tid, token);
  }
  if (!targetUid) {
    return { ok: false, error: 'تعذر تحديد العميل لهذه العملية.' };
  }

  const item = await findUserHistoryItem(targetUid, tid, token);
  if (!item) {
    return { ok: false, error: 'لم يتم العثور على العملية في سجل العميل.' };
  }

  const currentStatus = normalizeStatus(item);
  const allIds = collectCandidateIds(item);

  if (currentStatus === 'completed') {
    await Promise.all([
      removePendingTransaction(allIds, token),
      updateRecentTransactionStatus(allIds, 'completed', null, token),
    ]).catch(() => null);
    return {
      ok: true,
      alreadyFinal: true,
      status: 'completed',
      readiness: 'جاهز',
      message: 'العملية ناجحة ومكتملة مسبقاً.',
    };
  }

  if (currentStatus === 'failed') {
    await Promise.all([
      removePendingTransaction(allIds, token),
      updateRecentTransactionStatus(allIds, 'failed', item.nb ?? null, token),
    ]).catch(() => null);
    return {
      ok: true,
      alreadyFinal: true,
      status: 'failed',
      readiness: 'غير جاهز',
      message: 'العملية فاشلة ومسترجع رصيدها مسبقاً.',
    };
  }

  if (forceStatus) {
    if (!isAdmin) {
      return { ok: false, error: 'غير مصرح بتنفيذ هذا الإجراء.' };
    }
    const targetTid = String(item.transid || item.id || tid).trim();
    if (forceStatus === 'completed') {
      const res = await markTransactionCompleted(targetUid, {
        transId: targetTid,
        notes: reason || 'تم تنفيذ واعتماد العملية بنجاح !',
      });
      await Promise.all([
        removePendingTransaction(allIds, token),
        updateRecentTransactionStatus(allIds, 'completed', null, token),
      ]).catch(() => null);
      return {
        ok: Boolean(res?.ok),
        uid: targetUid,
        serviceName: String(item.op || item.t || 'عملية سداد'),
        status: 'completed',
        readiness: 'جاهز',
        message: 'تم اعتماد العملية كناجحة.',
      };
    }
    if (forceStatus === 'failed') {
      const res = await handleRefund(targetUid, {
        transId: targetTid,
        operationId: String(item.id || targetTid),
        reason: reason || 'فشلت العملية',
        useItemAmount: true,
      });
      await Promise.all([
        removePendingTransaction(allIds, token),
        updateRecentTransactionStatus(allIds, 'failed', res?.newBalance ?? null, token),
      ]).catch(() => null);
      return {
        ok: Boolean(res?.ok),
        status: 'failed',
        readiness: 'غير جاهز',
        newBalance: res?.newBalance ?? null,
        refundedAmount: res?.refundedAmount ?? 0,
        message: res?.alreadyRefunded
          ? 'تم استرجاع الرصيد مسبقاً.'
          : 'تم تحويل العملية لفاشلة وإرجاع الرصيد للعميل.',
      };
    }
  }

  if (isManualOnlyService(item)) {
    return {
      ok: true,
      status: 'pending',
      readiness: 'قيد الانتظار',
      isManual: true,
      message: 'هذه العملية يدوية ولا تزال قيد المراجعة من الإدارة.',
    };
  }

  const queryTid = String(item.transid || item.id || tid).trim();
  const mobile = String(item.ph || item.p || item.phone || '').trim();
  const opText = String(item.t || item.op || '').toLowerCase();
  const svcHint = opText.includes('شمال') ? 'yemen_north' : '';

  const providerRes = await handleYrbsoTelecom({
    action: 'status',
    transid: queryTid,
    mobile,
    service: svcHint,
  });

  const pData = providerRes?.data || {};
  const pCode = String(pData.resultCode ?? '').trim();
  const pStatus = String(pData.status || '').trim().toLowerCase();

  if (pCode === '0' || pStatus === 'success' || pStatus === 'completed') {
    await markTransactionCompleted(targetUid, {
      transId: queryTid,
      notes: String(pData.resultDesc || 'تم تسديد عملية الرصيد بنجاح !').trim(),
    });
    await Promise.all([
      removePendingTransaction(allIds, token),
      updateRecentTransactionStatus(allIds, 'completed', null, token),
    ]).catch(() => null);
    return {
      ok: true,
      status: 'completed',
      readiness: 'جاهز',
      message: 'تم التحقق من المزود: العملية ناجحة ومكتملة.',
    };
  }

  if ((pCode === '-1' || pStatus === 'failed') && !pData.statusUnknown) {
    const rawReason = String(pData.resultDesc || 'رفض من المزود').trim();
    if (/not\s*exists|not\s*found/i.test(rawReason)) {
      return {
        ok: true,
        status: 'pending',
        readiness: 'قيد الانتظار',
        statusUnknown: true,
        message: 'العملية قيد المراجعة لدى المزود، يرجى الانتظار أو مراجعة الإدارة.',
      };
    }
    const reasonText = rawReason;
    const refRes = await handleRefund(targetUid, {
      transId: queryTid,
      operationId: String(item.id || queryTid),
      reason: reasonText,
      useItemAmount: true,
    });
    await Promise.all([
      removePendingTransaction(allIds, token),
      updateRecentTransactionStatus(allIds, 'failed', refRes?.newBalance ?? null, token),
    ]).catch(() => null);
    return {
      ok: true,
      status: 'failed',
      readiness: 'غير جاهز',
      newBalance: refRes?.newBalance ?? null,
      refundedAmount: refRes?.refundedAmount ?? 0,
      message: `تم التحقق من المزود: العملية فاشلة (${reasonText}) وتم إرجاع الرصيد.`,
    };
  }

  return {
    ok: true,
    status: 'pending',
    readiness: 'قيد الانتظار',
    statusUnknown: Boolean(pData.statusUnknown),
    message: pData.statusUnknown
      ? 'العملية غير ظاهرة لدى المزود بعد (قد تكون لم تصل بسبب ضعف الشبكة، يرجى المراجعة من الإدارة).'
      : 'العملية لا تزال قيد التنفيذ لدى المزود، يرجى المحاولة لاحقاً.',
  };
}
