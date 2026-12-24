const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function getAlwaadiConfig() {
  return {
    baseUrl: (process.env.ALWAADI_URL || 'https://api.alwaadi.net').trim().replace(/\/+$/, ''),
    db: (process.env.ALWAADI_DB || 'alwaadi_DB').trim(),
    login: (process.env.ALWAADI_LOGIN || '770326M').trim(),
    password: (process.env.ALWAADI_PASSWORD || '770326828moh').trim(),
  };
}

let cachedSession = null;
let cachedSessionAt = 0;

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function authenticateOdoo(force = false) {
  const now = Date.now();
  if (!force && cachedSession && now - cachedSessionAt < 20 * 60 * 1000) {
    return cachedSession;
  }
  const cfg = getAlwaadiConfig();
  const res = await fetchWithTimeout(`${cfg.baseUrl}/web/session/authenticate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': UA,
      'Origin': cfg.baseUrl,
      'Referer': `${cfg.baseUrl}/web`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      params: {
        db: cfg.db,
        login: cfg.login,
        password: cfg.password,
      },
    }),
  });
  if (!res.ok) {
    const err = new Error('تعذر الاتصال بمنظومة الوادي حالياً.');
    err.providerUnavailable = true;
    throw err;
  }
  const cookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie') || ''];
  const cookie = cookies.map((c) => c.split(';')[0]).filter(Boolean).join('; ');
  const json = await res.json();
  if (!json?.result?.uid || !cookie) {
    const err = new Error('تعذر تسجيل الدخول في منظومة الوادي.');
    err.providerUnavailable = true;
    throw err;
  }
  cachedSession = { cookie, uid: json.result.uid, baseUrl: cfg.baseUrl };
  cachedSessionAt = now;
  return cachedSession;
}

async function callOdooKw(model, method, args = [], kwargs = {}, retryAuth = true) {
  const session = await authenticateOdoo(false);
  const res = await fetchWithTimeout(
    `${session.baseUrl}/web/dataset/call_kw/${model}/${method}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': session.cookie,
        'User-Agent': UA,
        'Origin': session.baseUrl,
        'Referer': `${session.baseUrl}/web`,
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'call',
        params: { model, method, args, kwargs },
      }),
    }
  );
  if ((res.status === 401 || res.status === 403 || res.status === 404) && retryAuth) {
    cachedSession = null;
    await authenticateOdoo(true);
    return callOdooKw(model, method, args, kwargs, false);
  }
  if (!res.ok) {
    const err = new Error(`استجابة غير متوقعة من منظومة الوادي (${res.status}).`);
    err.providerUnavailable = true;
    throw err;
  }
  const json = await res.json().catch(() => null);
  if (!json) {
    const err = new Error('استجابة غير صالحة من منظومة الوادي.');
    err.providerUnavailable = true;
    throw err;
  }
  if (json.error) {
    const msg =
      json.error?.data?.message ||
      json.error?.message ||
      'خطأ من منظومة الوادي.';
    if (/session|expired/i.test(msg) && retryAuth) {
      cachedSession = null;
      await authenticateOdoo(true);
      return callOdooKw(model, method, args, kwargs, false);
    }
    const err = new Error(msg);
    err.odooError = true;
    throw err;
  }
  return json.result;
}

export async function lookupAlwaadiCard(cardNumber) {
  const clean = String(cardNumber || '').trim();
  if (!clean) {
    return { ok: false, found: false, message: 'يرجى إدخال رقم الكرت أولاً.' };
  }
  try {
    const rows = await callOdooKw(
      'subscribers',
      'search_read',
      [[['num_card', '=', clean]]],
      {
        limit: 1,
        fields: [
          'id',
          'name',
          'num_card',
          'expiry_date',
          'remaining_days',
          'mobile',
          'status',
        ],
      }
    );
    if (!Array.isArray(rows) || rows.length === 0) {
      return {
        ok: true,
        found: false,
        message: `عذراً، رقم الكرت ${clean} غير موجود.`,
      };
    }
    const sub = rows[0];
    return {
      ok: true,
      found: true,
      subscriberId: sub.id,
      subscriberName: String(sub.name || '').trim(),
      name: String(sub.name || '').trim(),
      numCard: String(sub.num_card || clean).trim(),
      expiryDate: String(sub.expiry_date || '').trim(),
      expiry: String(sub.expiry_date || '').trim(),
      daysLeft: sub.remaining_days ?? 0,
      days_left: sub.remaining_days ?? 0,
      mobile: sub.mobile && sub.mobile !== false ? String(sub.mobile).trim() : '',
      status: String(sub.status || '').trim(),
    };
  } catch (err) {
    if (err?.providerUnavailable || err?.name === 'AbortError' || !err?.odooError) {
      return {
        ok: false,
        found: false,
        providerUnavailable: true,
        message: 'الاستعلام متوقف حالياً، يمكنك السداد مباشرة.',
      };
    }
    return {
      ok: false,
      found: false,
      providerUnavailable: true,
      message: 'الاستعلام متوقف حالياً، يمكنك السداد مباشرة.',
    };
  }
}

export async function renewAlwaadiCard({ cardNumber, categoryId, mobile = '' }) {
  const cleanCard = String(cardNumber || '').trim();
  const catId = Number(categoryId);
  if (!cleanCard || !Number.isFinite(catId) || catId <= 0) {
    const err = new Error('بيانات الكرت أو الفئة غير مكتملة.');
    err.notFound = true;
    throw err;
  }

  let subRows;
  let catRows;
  try {
    [subRows, catRows] = await Promise.all([
      callOdooKw('subscribers', 'search_read', [[['num_card', '=', cleanCard]]], {
        limit: 1,
        fields: ['id', 'name', 'num_card', 'mobile', 'expiry_date'],
      }),
      callOdooKw('renewal.categories', 'search_read', [[['id', '=', catId]]], {
        limit: 1,
        fields: ['id', 'name', 'price', 'is_active'],
      }),
    ]);
  } catch (err) {
    err.providerUnavailable = true;
    throw err;
  }

  if (!Array.isArray(subRows) || subRows.length === 0) {
    const err = new Error(`عذراً، رقم الكرت ${cleanCard} غير موجود في منظومة الوادي.`);
    err.notFound = true;
    throw err;
  }
  if (!Array.isArray(catRows) || catRows.length === 0) {
    const err = new Error('فئة التجديد المختارة غير متوفرة حالياً.');
    err.notFound = true;
    throw err;
  }

  const sub = subRows[0];
  const cat = catRows[0];
  const cleanMobile = String(mobile || (sub.mobile !== false ? sub.mobile : '') || '').trim();

  try {
    const defaults = await callOdooKw('renewal.proces', 'default_get', [
      ['sales_centers', 'sales_centers_email', 'renewal_proces_date', 'payment_type'],
    ]);
    const payload = {
      subscriber: sub.id,
      renewal_categories: cat.id,
      price: cat.price,
      mobile: cleanMobile || false,
      payment_type: defaults?.payment_type || 'cash',
      ...(defaults?.sales_centers ? { sales_centers: defaults.sales_centers } : {}),
      ...(defaults?.renewal_proces_date
        ? { renewal_proces_date: defaults.renewal_proces_date }
        : {}),
    };
    const recordId = await callOdooKw('renewal.proces', 'create', [payload]);
    if (!recordId) {
      const err = new Error('تعذر إنشاء عملية التجديد في منظومة الوادي.');
      err.providerUnavailable = true;
      throw err;
    }

    await callOdooKw('renewal.proces', 'create_other', [[recordId]]).catch(() => null);

    const createdRows = await callOdooKw(
      'renewal.proces',
      'search_read',
      [[['id', '=', recordId]]],
      {
        limit: 1,
        fields: ['id', 'number', 'expiry_date', 'sync_state', 'process_state'],
      }
    ).catch(() => []);
    const created = Array.isArray(createdRows) && createdRows[0] ? createdRows[0] : {};

    return {
      ok: true,
      renewed: true,
      renewId: recordId,
      processNumber: String(created.number || recordId),
      subscriberName: String(sub.name || '').trim(),
      expiryDate: String(created.expiry_date || sub.expiry_date || '').trim(),
      syncState: String(created.sync_state || '').trim(),
      processState: String(created.process_state || '').trim(),
    };
  } catch (err) {
    if (!err.notFound) {
      err.providerUnavailable = true;
    }
    throw err;
  }
}
