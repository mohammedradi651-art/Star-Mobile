import { verifyFirebaseIdToken, isAdminAuthorized } from './_auth.js';
import { handleYrbsoTelecom } from './_yrbso.js';

const WATER_CITY_MAP = {
  '1': 'HD41',
  '2': 'HD34',
  '3': 'HD43',
  '4': 'HD53',
  '5': 'HD42',
  HD41: 'HD41',
  HD34: 'HD34',
  HD43: 'HD43',
  HD53: 'HD53',
  HD42: 'HD42',
};

async function fetchWaterInvoiceDirect(cityRaw, numberRaw) {
  const cityKey = String(cityRaw || 'HD41').trim();
  const city = WATER_CITY_MAP[cityKey] || cityKey;
  const number = String(numberRaw || '').trim();
  const targetUrl = `https://lwscwhd.com/f?c=${encodeURIComponent(city)}&query=${encodeURIComponent(number)}`;

  const response = await fetch(targetUrl, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    },
  });
  if (!response.ok) {
    throw new Error('فشل الاتصال بسيرفر مؤسسة المياه.');
  }
  const html = await response.text();
  const rows = html.match(/<tr[^>]*>([\s\S]*?)<\/tr>/gi);
  if (!rows || rows.length < 2) {
    return {
      found: false,
      message: 'لم يتم العثور على بيانات لهذا الرقم في المنطقة المختارة.',
    };
  }
  const cells = rows[1].match(/<td[^>]*>([\s\S]*?)<\/td>/gi);
  if (!cells || cells.length < 4) {
    return {
      found: false,
      message: 'تنسيق البيانات في موقع المؤسسة غير متوقع حالياً.',
    };
  }
  const clean = (s) => s.replace(/<[^>]*>?/gm, '').trim();
  const extractedNumber = clean(cells[0]);
  const name = clean(cells[1]);
  const period = clean(cells[2]);
  const amountStr = clean(cells[3]).replace(/,/g, '');

  if (name && amountStr) {
    return {
      found: true,
      name,
      amount: amountStr,
      period,
      subscriberNumber: extractedNumber || number,
      cityCode: city,
    };
  }
  return {
    found: false,
    message: 'تعذر استخراج بيانات الفاتورة. تأكد من صحة الرقم والمنطقة.',
  };
}

async function fetchElectricityInvoiceDirect(numberRaw) {
  const number = String(numberRaw || '').trim();
  const targetUrl = `https://pec-wadi.com/fatoora?query=${encodeURIComponent(number)}`;
  const response = await fetch(targetUrl, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    },
  });
  if (!response.ok) {
    throw new Error('فشل الاتصال بسيرفر مؤسسة الكهرباء.');
  }
  const html = await response.text();
  const nameMatch = html.match(/الإسم\s*:\s*(.*?)<br>/);
  const amountMatch = html.match(/إجمالي المبلغ المستحق\s*([0-9]+)/);
  const dateMatch = html.match(/التاريخ:\s*([^<]+)/);

  const name = nameMatch ? nameMatch[1].trim() : null;
  const amount = amountMatch ? amountMatch[1].trim() : null;
  const date = dateMatch ? dateMatch[1].trim() : null;

  if (name || amount) {
    return {
      found: true,
      name: name || 'غير متوفر',
      amount: amount || '0',
      date: date || 'غير متوفر',
      subscriberNumber: number,
    };
  }
  return {
    found: false,
    message: 'لم يتم العثور على بيانات لهذا الرقم. تأكد من صحة رقم المشترك.',
  };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, x-webhook-secret, x-admin-session'
  );
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method Not Allowed' });
  }

  try {
    const user = await verifyFirebaseIdToken(req);
    const adminOk = isAdminAuthorized(req);
    if (!user && !adminOk) {
      return res.status(401).json({
        success: false,
        message: 'غير مصرح. يرجى تسجيل الدخول أولاً.',
      });
    }

    const reqBody =
      typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};

    const target = String(reqBody.target || 'external').trim();
    const path = String(reqBody.path || '').trim();
    const upstreamBody = reqBody.body || {};

    if (target === 'telecom') {
      const result = await handleYrbsoTelecom(upstreamBody);
      return res.status(result.httpStatus).json(result.data);
    }

    if (path === '/api/water/lookup') {
      const city = String(upstreamBody.city || '').trim();
      const number = String(upstreamBody.number || '').trim();
      if (!city || !number) {
        return res.status(400).json({
          success: false,
          message: 'رقم الاتفاقية والمنطقة مطلوبان.',
        });
      }
      const invoice = await fetchWaterInvoiceDirect(city, number);
      if (!invoice.found) {
        return res.status(404).json({ success: false, message: invoice.message });
      }
      return res.status(200).json({
        success: true,
        data: {
          name: invoice.name,
          amount: invoice.amount,
          period: invoice.period,
          subscriberNumber: invoice.subscriberNumber,
          cityCode: invoice.cityCode,
        },
      });
    }

    if (path === '/api/electricity/lookup') {
      const number = String(upstreamBody.number || '').trim();
      if (!number) {
        return res.status(400).json({
          success: false,
          message: 'رقم المشترك مطلوب.',
        });
      }
      const invoice = await fetchElectricityInvoiceDirect(number);
      if (!invoice.found) {
        return res.status(404).json({ success: false, message: invoice.message });
      }
      return res.status(200).json({
        success: true,
        data: {
          name: invoice.name,
          amount: invoice.amount,
          date: invoice.date,
          subscriberNumber: invoice.subscriberNumber,
        },
      });
    }

    return res.status(503).json({
      success: false,
      message: 'هذه الخدمة غير متاحة حالياً وسيتم ربطها بالمزود الجديد قريباً.',
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message || 'Internal Server Error',
    });
  }
}
