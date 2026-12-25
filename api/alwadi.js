import crypto from 'node:crypto';
import {
  verifyFirebaseIdToken,
  verifyAdminFirebaseIdToken,
  verifyAdminSessionToken,
} from './_auth.js';

export const config = {
  regions: ['fra1'],
};

function getProviderConfig() {
  return {
    baseUrl: String(process.env.ALWAADI_PROVIDER_URL || '')
      .trim()
      .replace(/\/+$/, ''),
    apiKey: String(process.env.ALWAADI_API_KEY || '').trim(),
    apiSecret: String(process.env.ALWAADI_API_SECRET || '').trim(),
    partnerUser: String(process.env.ALWAADI_PARTNER_USER || '').trim(),
    partnerPass: String(process.env.ALWAADI_PARTNER_PASS || '').trim(),
  };
}

async function authorizeUser(req) {
  const adminSession = String(req.headers?.['x-admin-session'] || '').trim();
  if (adminSession && verifyAdminSessionToken(adminSession)) {
    return { uid: 'admin', isAdmin: true };
  }
  const adminUser = await verifyAdminFirebaseIdToken(req);
  if (adminUser) {
    return { uid: adminUser.uid, isAdmin: true };
  }
  const user = await verifyFirebaseIdToken(req);
  if (user) {
    return { uid: user.uid, isAdmin: false };
  }
  return null;
}

async function callAlwaadiProvider(path, payload, idempotencyKey) {
  const { baseUrl, apiKey, apiSecret, partnerUser, partnerPass } = getProviderConfig();
  if (!baseUrl || !apiKey || !apiSecret) {
    return { configured: false };
  }

  const rawBody = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signingPayload = `${timestamp}.POST.${path}.${rawBody}`;
  const signature = crypto
    .createHmac('sha256', apiSecret)
    .update(signingPayload, 'utf8')
    .digest('hex');

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-API-Key': apiKey,
    'X-Timestamp': timestamp,
    'X-Signature': signature,
  };
  if (partnerUser) headers['X-Partner-Username'] = partnerUser;
  if (partnerPass) headers['X-Partner-Password'] = partnerPass;
  if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;

  const resp = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers,
    body: rawBody,
  });

  const text = await resp.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { success: false, message: `HTTP ${resp.status}` };
  }
  return { configured: true, status: resp.status, json };
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, message: 'Method not allowed' });
  }

  const authUser = await authorizeUser(req);
  if (!authUser) {
    return res.status(401).json({ ok: false, message: 'يجب تسجيل الدخول أولاً.' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const action = String(body.action || 'lookup').trim().toLowerCase();
  const cardNumber = String(body.number || body.cardNumber || '').trim();

  if (action === 'lookup') {
    if (!cardNumber) {
      return res.status(400).json({ ok: false, found: false, message: 'يرجى إدخال رقم الكرت أولاً.' });
    }
    try {
      const result = await callAlwaadiProvider('/api/v1/lookup', { cardNumber });
      if (!result.configured) {
        return res.status(503).json({
          ok: false,
          found: false,
          providerUnavailable: true,
          message: 'خدمة الاستعلام غير مفعّلة في السيرفر حالياً.',
        });
      }
      const { status, json } = result;
      if (status === 404 || json?.found === false) {
        return res.status(200).json({
          ok: true,
          found: false,
          message: json?.message || `عذراً، رقم الكرت ${cardNumber} غير موجود.`,
        });
      }
      if (status < 200 || status >= 300 || !json?.success || !json?.data) {
        return res.status(502).json({
          ok: false,
          found: false,
          providerUnavailable: true,
          message: json?.message || 'تعذر الاستعلام من المزود حالياً.',
        });
      }
      const sub = json.data;
      return res.status(200).json({
        ok: true,
        found: true,
        subscriberId: sub.subscriberId,
        subscriberName: String(sub.name || '').trim(),
        name: String(sub.name || '').trim(),
        numCard: String(sub.cardNumber || cardNumber).trim(),
        expiryDate: String(sub.expiryDate || '').trim(),
        expiry: String(sub.expiryDate || '').trim(),
        daysLeft: sub.daysLeft ?? 0,
        days_left: sub.daysLeft ?? 0,
        mobile: String(sub.mobile || '').trim(),
        status: String(sub.status || '').trim(),
      });
    } catch {
      return res.status(502).json({
        ok: false,
        found: false,
        providerUnavailable: true,
        message: 'تعذر الاتصال بمزود منظومة الوادي حالياً.',
      });
    }
  }

  if (action === 'renew') {
    const categoryId = Number(body.categoryId || body.packageId || 0);
    if (!cardNumber || !Number.isInteger(categoryId) || categoryId <= 0) {
      return res.status(400).json({ ok: false, success: false, message: 'بيانات الكرت أو الفئة غير مكتملة.' });
    }
    const requestId =
      String(body.requestId || '').trim() || `APP-${Date.now()}-${cardNumber}`;
    const payload = {
      cardNumber,
      categoryId,
      requestId,
      ...(String(body.mobile || '').trim() ? { mobile: String(body.mobile).trim() } : {}),
    };
    try {
      const result = await callAlwaadiProvider('/api/v1/renew', payload, requestId);
      if (!result.configured) {
        return res.status(503).json({
          ok: false,
          success: false,
          message: 'خدمة التجديد غير مفعّلة في السيرفر حالياً.',
        });
      }
      const { status, json } = result;
      if (json?.success) {
        const data = json.data || {};
        return res.status(200).json({
          ok: true,
          success: true,
          renewed: true,
          renewId: data.alwaadiRecordId || json.transactionId,
          processNumber: String(data.alwaadiRecordId || json.transactionId || ''),
          subscriberName: String(data.subscriberName || '').trim(),
          expiryDate: String(data.newExpiryDate || '').trim(),
        });
      }
      return res.status(status >= 400 ? status : 502).json({
        ok: false,
        success: false,
        code: json?.code || 'RENEWAL_FAILED',
        message: json?.message || 'فشل التجديد لدى المزود.',
      });
    } catch {
      return res.status(502).json({
        ok: false,
        success: false,
        message: 'تعذر الاتصال بمزود منظومة الوادي حالياً.',
      });
    }
  }

  return res.status(400).json({ ok: false, message: 'Unsupported action' });
}
