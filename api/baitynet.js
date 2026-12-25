import {
  verifyFirebaseIdToken,
  verifyAdminFirebaseIdToken,
  verifyAdminSessionToken,
} from './_auth.js';
import { recordCommissionEntryIfEligible } from './_commissions-ledger.js';
import { handleAlwadiRequest } from './_alwadi.js';

const DEFAULT_BASE_URL = 'https://apis.baitynet.net/api';

function getBaityConfig() {
  const apiKey = String(process.env.BAITYNET_API_KEY || '').trim();
  const baseUrl = String(process.env.BAITYNET_BASE_URL || DEFAULT_BASE_URL)
    .trim()
    .replace(/\/+$/, '');
  return { apiKey, baseUrl };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function authorizeRequest(req, { adminOnly = false } = {}) {
  const adminSession = String(req.headers?.['x-admin-session'] || '').trim();
  if (adminSession && verifyAdminSessionToken(adminSession)) {
    return { uid: 'admin', isAdmin: true };
  }
  const adminUser = await verifyAdminFirebaseIdToken(req);
  if (adminUser) {
    return { uid: adminUser.uid, isAdmin: true };
  }
  if (adminOnly) return null;

  const user = await verifyFirebaseIdToken(req);
  if (user) {
    return { uid: user.uid, isAdmin: false };
  }
  return null;
}

async function callBaityApi(
  path,
  { method = 'GET', headers = {}, body = undefined, timeoutMs = 20000 } = {}
) {
  const { apiKey, baseUrl } = getBaityConfig();
  if (!apiKey) {
    return {
      networkError: false,
      httpStatus: 500,
      json: {
        error: {
          code: 'CONFIG_MISSING',
          message: {
            ar: 'مفتاح شبكات بيتي (BAITYNET_API_KEY) غير مضاف في متغيرات البيئة.',
            en: 'BAITYNET_API_KEY is not configured.',
          },
        },
      },
    };
  }

  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const reqHeaders = {
    'x-api-key': apiKey,
    ...headers,
  };
  if (body !== undefined && !reqHeaders['Content-Type']) {
    reqHeaders['Content-Type'] = 'application/json';
  }

  try {
    const res = await fetch(`${baseUrl}${cleanPath}`, {
      method,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (_) {
      json = null;
    }

    return {
      networkError: false,
      httpStatus: res.status,
      retryAfter: res.headers.get('retry-after'),
      json,
    };
  } catch (err) {
    return {
      networkError: true,
      httpStatus: 0,
      errorMessage: err?.message || 'Network timeout or connection error',
      json: null,
    };
  }
}

function formatErrorPayload(httpStatus, json, fallbackAr) {
  const errObj = json?.error || {};
  const code = String(errObj.code || '').trim();
  const msgAr =
    errObj?.message?.ar ||
    errObj?.message?.en ||
    fallbackAr ||
    'تعذر إتمام الطلب من مزود شبكات بيتي.';
  return {
    ok: false,
    httpStatus,
    errorCode: code || null,
    message: msgAr,
    details: errObj.details || null,
    raw: json,
  };
}

export async function handleOrderWithRetry({ classId, idempotencyKey, externalRef }) {
  const payload = {
    data: {
      class: Number(classId),
      ...(externalRef ? { externalRef: String(externalRef).slice(0, 190) } : {}),
    },
  };

  const delaysMs = [0, 3000, 6000];
  let lastResult = null;

  for (let attempt = 0; attempt < delaysMs.length; attempt++) {
    if (delaysMs[attempt] > 0) {
      await sleep(delaysMs[attempt]);
    }

    const res = await callBaityApi('/partner/v2/orders', {
      method: 'POST',
      timeoutMs: 20000,
      headers: {
        'Idempotency-Key': idempotencyKey,
        'X-Baity-Request-Time': String(Date.now()),
        'X-Baity-Request-Timeout': '15',
      },
      body: payload,
    });
    lastResult = res;

    if (!res.networkError && res.httpStatus === 200 && res.json?.data?.order) {
      return {
        httpStatus: 200,
        body: {
          ok: true,
          status: 200,
          replay: Boolean(res.json.data.replay),
          order: res.json.data.order,
          balance: res.json.data.balance || null,
          sandbox: Boolean(res.json.data.sandbox || res.json.sandbox),
        },
      };
    }

    const errCode = String(res.json?.error?.code || '').trim();
    const isUnknown =
      res.networkError ||
      !res.json ||
      !errCode ||
      errCode === 'ORD_4091';

    if (!isUnknown) {
      // Explicit error.code != ORD_4091 => order was NOT executed & NOT deducted
      return {
        httpStatus: res.httpStatus >= 400 ? res.httpStatus : 400,
        body: {
          ...formatErrorPayload(
            res.httpStatus,
            res.json,
            'فشلت عملية شراء الكرت من مزود شبكات بيتي.'
          ),
          definitelyFailed: true,
          canRefundCustomer: true,
          idempotencyKey,
        },
      };
    }
  }

  return {
    httpStatus: 504,
    body: {
      ok: false,
      outcome: 'unknown',
      definitelyFailed: false,
      canRefundCustomer: false,
      errorCode: String(lastResult?.json?.error?.code || 'ORD_UNKNOWN'),
      idempotencyKey,
      message:
        'النتيجة غير مؤكدة من المزود بعد عدة محاولات. يرجى التحقق عبر حالة الطلب بنفس المفتاح قبل إرجاع الرصيد.',
    },
  };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, x-admin-session'
  );

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ ok: false, message: 'Method not allowed' });
  }

  try {
    const body =
      req.method === 'POST'
        ? typeof req.body === 'string'
          ? JSON.parse(req.body || '{}')
          : req.body || {}
        : {};
    const query = req.query || {};
    const action = String(body.action || query.action || '')
      .trim()
      .toLowerCase();

    if (!action) {
      return res.status(400).json({ ok: false, message: 'الإجراء (action) مطلوب.' });
    }

    const adminOnlyActions = new Set([
      'balance',
      'refund_request',
      'refund_status',
    ]);
    const auth = await authorizeRequest(req, {
      adminOnly: adminOnlyActions.has(action),
    });
    if (!auth) {
      return res.status(401).json({
        ok: false,
        message: 'غير مصرح. يرجى تسجيل الدخول أولاً.',
      });
    }

    if (String(req.url || '').includes('__alwadi=1') || String(req.url || '').includes('/api/alwadi')) {
      return handleAlwadiRequest(req, res);
    }

    if (action === 'balance') {
      const r = await callBaityApi('/partner/balance');
      if (!r.networkError && r.httpStatus === 200 && r.json?.data) {
        return res.status(200).json({ ok: true, ...r.json });
      }
      return res
        .status(r.httpStatus || 502)
        .json(formatErrorPayload(r.httpStatus, r.json, 'تعذر جلب رصيد شبكات بيتي.'));
    }

    if (action === 'networks') {
      const params = new URLSearchParams();
      for (const key of ['q', 'area', 'limit', 'offset', 'page', 'sort', 'include']) {
        const val = body[key] ?? query[key];
        if (val !== undefined && val !== null && String(val).trim() !== '') {
          params.set(key, String(val).trim());
        }
      }
      const qs = params.toString();
      const r = await callBaityApi(`/partner/networks${qs ? `?${qs}` : ''}`);
      if (!r.networkError && r.httpStatus === 200) {
        return res.status(200).json({ ok: true, ...r.json });
      }
      return res
        .status(r.httpStatus || 502)
        .json(formatErrorPayload(r.httpStatus, r.json, 'تعذر جلب قائمة شبكات بيتي.'));
    }

    if (action === 'classes') {
      const networkId = String(body.networkId || query.networkId || '').trim();
      if (!/^\d+$/.test(networkId)) {
        return res.status(400).json({ ok: false, message: 'معرّف الشبكة غير صالح.' });
      }
      const r = await callBaityApi(`/partner/networks/${networkId}/classes`);
      if (!r.networkError && r.httpStatus === 200) {
        return res.status(200).json({ ok: true, ...r.json });
      }
      return res
        .status(r.httpStatus || 502)
        .json(formatErrorPayload(r.httpStatus, r.json, 'تعذر جلب فئات الشبكة.'));
    }

    if (action === 'by_code') {
      const code = String(body.code || query.code || '').trim();
      const include = String(body.include || query.include || '').trim();
      if (!code) {
        return res.status(400).json({ ok: false, message: 'رقم الشبكة مطلوب.' });
      }
      const qs = include ? `?include=${encodeURIComponent(include)}` : '';
      const r = await callBaityApi(
        `/partner/networks/by-code/${encodeURIComponent(code)}${qs}`
      );
      if (!r.networkError && r.httpStatus === 200) {
        return res.status(200).json({ ok: true, ...r.json });
      }
      return res
        .status(r.httpStatus || 502)
        .json(formatErrorPayload(r.httpStatus, r.json, 'تعذر العثور على الشبكة بهذا الرقم.'));
    }

    if (action === 'quote') {
      const classId = String(body.classId || body.class || query.class || '').trim();
      if (!/^\d+$/.test(classId)) {
        return res.status(400).json({ ok: false, message: 'رقم الفئة غير صالح.' });
      }
      const r = await callBaityApi(`/partner/quote?class=${classId}`);
      if (!r.networkError && r.httpStatus === 200) {
        return res.status(200).json({ ok: true, ...r.json });
      }
      return res
        .status(r.httpStatus || 502)
        .json(formatErrorPayload(r.httpStatus, r.json, 'تعذر الاستعلام عن سعر الفئة.'));
    }

    if (action === 'order') {
      const classId = Number(body.classId ?? body.class);
      const idempotencyKey = String(
        body.idempotencyKey || body.externalRef || body.transid || ''
      ).trim();
      const externalRef = String(body.externalRef || idempotencyKey).trim();

      if (!Number.isInteger(classId) || classId <= 0) {
        return res.status(400).json({
          ok: false,
          definitelyFailed: true,
          canRefundCustomer: true,
          message: 'رقم الفئة (class) غير صالح.',
        });
      }
      if (!idempotencyKey || idempotencyKey.length > 180) {
        return res.status(400).json({
          ok: false,
          definitelyFailed: true,
          canRefundCustomer: true,
          message: 'مفتاح منع التكرار (Idempotency-Key) مطلوب وألا يتجاوز 180 حرفاً.',
        });
      }

      const result = await handleOrderWithRetry({
        classId,
        idempotencyKey,
        externalRef,
      });
      if (result.httpStatus === 200 && result.body?.ok && result.body?.order && auth?.uid && auth.uid !== 'admin') {
        const ord = result.body.order;
        const amt = Number(ord.baseCost ?? ord.finalCost ?? ord.price ?? ord.amount ?? body.amount ?? 0);
        if (amt > 0) {
          const txKey = String(idempotencyKey || ord.uuidOrder || ord.id || '').trim();
          await recordCommissionEntryIfEligible(auth.uid, {
            id: txKey,
            transid: txKey,
            a: amt,
            t: 'شراء كرت شبكة بيتي',
            net: String(ord.network_name || ord.networkName || body.networkName || 'شبكات بيتي'),
            op: 'شبكات بيتي',
            s: 'completed',
            d: new Date().toISOString(),
          }).catch(() => {});
        }
      }
      return res.status(result.httpStatus).json(result.body);
    }

    if (action === 'order_status') {
      const key = String(
        body.idempotencyKey || body.key || query.key || ''
      ).trim();
      if (!key) {
        return res.status(400).json({ ok: false, message: 'مفتاح العملية مطلوب.' });
      }
      const r = await callBaityApi('/partner/v2/orders/status', {
        method: 'GET',
        headers: { 'Idempotency-Key': key },
      });
      if (!r.networkError && r.httpStatus === 200) {
        return res.status(200).json({ ok: true, ...r.json });
      }
      return res
        .status(r.httpStatus || 502)
        .json(formatErrorPayload(r.httpStatus, r.json, 'تعذر الاستعلام عن حالة الطلب.'));
    }

    if (action === 'refund_request') {
      const uuidOrder = String(body.uuidOrder || '').trim();
      const externalRef = String(body.externalRef || '').trim();
      const reason = String(body.reason || '').trim();
      const idemKey = String(body.idempotencyKey || '').trim();
      if ((!uuidOrder && !externalRef) || reason.length < 5 || reason.length > 255) {
        return res.status(400).json({
          ok: false,
          message: 'يرجى تحديد رقم الطلب وسبب استرجاع واضح (من 5 إلى 255 حرفاً).',
        });
      }
      const r = await callBaityApi('/partner/v2/refund-requests', {
        method: 'POST',
        headers: idemKey ? { 'Idempotency-Key': idemKey } : {},
        body: {
          data: {
            ...(uuidOrder ? { uuidOrder } : {}),
            ...(externalRef ? { externalRef } : {}),
            reason,
          },
        },
      });
      if (!r.networkError && (r.httpStatus === 200 || r.httpStatus === 201)) {
        return res.status(r.httpStatus).json({ ok: true, ...r.json });
      }
      return res
        .status(r.httpStatus || 502)
        .json(formatErrorPayload(r.httpStatus, r.json, 'تعذر إرسال طلب الاسترجاع.'));
    }

    if (action === 'refund_status') {
      const requestUuid = String(body.requestUuid || query.requestUuid || '').trim();
      const uuidOrder = String(body.uuidOrder || query.uuidOrder || '').trim();
      const status = String(body.status || query.status || '').trim();
      let path = '/partner/v2/refund-requests';
      if (requestUuid) {
        path = `/partner/v2/refund-requests/${encodeURIComponent(requestUuid)}`;
      } else {
        const params = new URLSearchParams();
        if (uuidOrder) params.set('uuidOrder', uuidOrder);
        if (status) params.set('status', status);
        const qs = params.toString();
        if (qs) path += `?${qs}`;
      }
      const r = await callBaityApi(path);
      if (!r.networkError && r.httpStatus === 200) {
        return res.status(200).json({ ok: true, ...r.json });
      }
      return res
        .status(r.httpStatus || 502)
        .json(formatErrorPayload(r.httpStatus, r.json, 'تعذر جلب حالة طلب الاسترجاع.'));
    }

    return res.status(400).json({ ok: false, message: 'إجراء غير مدعوم.' });
  } catch (err) {
    console.error('[baitynet] Error:', err);
    return res.status(500).json({
      ok: false,
      message: 'حدث خطأ داخلي في الخادم.',
    });
  }
}
