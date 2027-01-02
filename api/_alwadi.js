import crypto from 'node:crypto';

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

export async function callAlwaadiProvider(path, payload, idempotencyKey) {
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

export async function getAlwadiPartnerBalance() {
  const { baseUrl, apiKey, apiSecret, partnerUser, partnerPass } = getProviderConfig();
  if (!baseUrl || !apiKey || !apiSecret) {
    return null;
  }
  const path = '/api/v1/balance';
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signingPayload = `${timestamp}.GET.${path}.`;
  const signature = crypto
    .createHmac('sha256', apiSecret)
    .update(signingPayload, 'utf8')
    .digest('hex');

  const headers = {
    Accept: 'application/json',
    'X-API-Key': apiKey,
    'X-Timestamp': timestamp,
    'X-Signature': signature,
  };
  if (partnerUser) headers['X-Partner-Username'] = partnerUser;
  if (partnerPass) headers['X-Partner-Password'] = partnerPass;

  try {
    const resp = await fetch(`${baseUrl}${path}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) return null;
    const json = await resp.json();
    if (json?.success && json?.data && typeof json.data.balance !== 'undefined') {
      return Number(json.data.balance);
    }
    return null;
  } catch {
    return null;
  }
}

export async function handleAlwadiRequest(req, res) {
  const body =
    req.body && typeof req.body === 'object'
      ? req.body
      : typeof req.body === 'string'
        ? JSON.parse(req.body || '{}')
        : {};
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
      ...(Number(body.subscriberId || 0) > 0 ? { subscriberId: Number(body.subscriberId) } : {}),
      ...(String(body.subscriberName || '').trim() ? { subscriberName: String(body.subscriberName).trim() } : {}),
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
