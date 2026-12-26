import { waitUntil } from '@vercel/functions';
import { verifyFirebaseIdToken, isAdminAuthorized } from './_auth.js';
import { getFirebaseConfig } from './_env.js';
import { handleYrbsoGame, handleYrbsoTelecom } from './_yrbso.js';
import { handleDeduct, handleRefund, markTransactionCompleted } from './wallet.js';
import { recordPendingTransaction, markPendingTransactionFailed } from './_pending.js';
import {
  getMessagesConfig,
  applyProviderErrorRules,
  resolveNotificationTemplate,
  dispatchMatchingServiceNotifications,
  sendCustomerPushAndRecord,
} from './_messages-config.js';

function mapStarServiceKey(rawService) {
  const s = String(rawService || '').trim().toLowerCase();
  if (s === 'yem') return 'yemen_mobile';
  if (s === 'mtn') return 'you';
  if (s === 'sabafon' || s === 'saba') return 'sabafon';
  if (s === 'why') return 'why';
  if (s === 'aden' || s === 'adennet') return 'aden_net';
  if (s === '4g' || s === 'yemen4g') return 'yemen_4g';
  if (s === 'post' || s === 'adsl') return 'adsl';
  if (s === 'line') return 'line';
  if (s === 'water') return 'water';
  if (s === 'elec' || s === 'electricity') return 'electricity';
  if (s === 'games') return 'games';
  return s || 'all';
}

async function finalizeProviderResult(
  result,
  { uid = '', serviceKey = 'all', serviceName = '', mobile = '', amount = '', isQuery = false } = {}
) {
  const data = result?.data;
  if (!data || typeof data !== 'object') return result;
  const code = String(data.resultCode ?? '').trim();
  if (code !== '0' && data.resultDesc) {
    const msgCfg = await getMessagesConfig();
    data.resultDesc = applyProviderErrorRules(
      data.resultDesc,
      msgCfg?.provider_error_rules
    );
  }
  if (!isQuery && uid) {
    const txId = String(data.transid || '').trim();
    const tasks = [];
    if (txId) {
      if (code === '0') {
        tasks.push(markTransactionCompleted(uid, { transId: txId }).catch(() => null));
      } else if (data.topUpDelivered === true) {
        const deliveredDesc = String(
          data.resultDesc || 'تم تسديد الرصيد للرقم بنجاح، لكن تعذر تفعيل الباقة.'
        ).trim();
        tasks.push(
          markTransactionCompleted(uid, {
            transId: txId,
            notes: deliveredDesc,
          }).catch(() => null)
        );
      } else if (code !== '1') {
        const reasonText = String(data.resultDesc || 'فشلت العملية').trim();
        tasks.push(
          handleRefund(uid, {
            transId: txId,
            reason: reasonText,
            useItemAmount: true,
            skipNotification: true,
          }).catch(() => null),
          markPendingTransactionFailed([txId], reasonText, {
            id: txId,
            transid: txId,
            uid,
            t: serviceName || serviceKey,
            op: serviceName || serviceKey,
            p: mobile || '',
            a: Number(amount || data.price || 0) || 0,
            source: 'auto',
            serviceKey,
          }).catch(() => null)
        );
      } else {
        tasks.push(
          recordPendingTransaction({
            id: txId,
            transid: txId,
            uid,
            t: serviceName || serviceKey,
            op: serviceName || serviceKey,
            p: mobile || '',
            a: Number(amount || data.price || 0) || 0,
            source: 'auto',
            serviceKey,
          }).catch(() => null)
        );
      }
    }
    const trigger =
      code === '0' ? 'on_success' : code === '1' ? 'on_pending' : 'on_failed';
    if (trigger !== 'on_failed') {
      tasks.push(
        dispatchMatchingServiceNotifications({
          uid,
          serviceKey,
          trigger,
          transid: txId,
          vars: {
            serviceName: serviceName || serviceKey,
            amount: amount || data.price || '',
            mobile: mobile || '',
            transid: txId,
            reason: data.resultDesc || '',
          },
        }).catch(() => null)
      );
    }
    await Promise.all(tasks);
  }
  return result;
}

function decodeFirestoreValue(value) {
  if (!value || typeof value !== 'object') return value;
  if ('stringValue' in value) return value.stringValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('booleanValue' in value) return value.booleanValue;
  if ('nullValue' in value) return null;
  if ('arrayValue' in value) {
    return (value.arrayValue.values || []).map(decodeFirestoreValue);
  }
  if ('mapValue' in value) {
    return decodeFirestoreFields(value.mapValue.fields || {});
  }
  return value;
}

function decodeFirestoreFields(fields) {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      decodeFirestoreValue(value),
    ])
  );
}

async function validateGameAgainstCatalog(body, idToken, uid) {
  const { baseUrl } = getFirebaseConfig();
  const response = await fetch(`${baseUrl}/Lineage/app_config`, {
    headers: { Authorization: `Bearer ${idToken}` },
  });
  if (!response.ok) {
    throw new Error('تعذر التحقق من كتالوج الألعاب في قاعدة البيانات.');
  }
  const document = await response.json();
  const config = decodeFirestoreFields(document.fields || {});
  const games = config.telecom_catalog?.games?.games;
  if (!Array.isArray(games)) {
    return { error: 'كتالوج الألعاب غير مهيأ في لوحة التحكم.' };
  }

  const type = String(body.type || '').trim();
  const uniqcode = String(body.uniqcode || '').trim();
  const game = games.find(
    (item) => item?.type === type && item?.enabled !== false
  );
  const category = game?.categories?.find(
    (item) => item?.uniqcode === uniqcode && item?.enabled !== false
  );
  if (!game || !category) {
    return { error: 'اللعبة أو فئة الشحن غير موجودة أو متوقفة.' };
  }

  const inputFields =
    body.fields && typeof body.fields === 'object' && !Array.isArray(body.fields)
      ? body.fields
      : {};
  const configuredFields = Array.isArray(game.fields) ? game.fields : [];
  const allowedKeys = new Set(
    configuredFields.map((field) => String(field?.key || '')).filter(Boolean)
  );
  if (Object.keys(inputFields).some((key) => !allowedKeys.has(key))) {
    return { error: 'تتضمن بيانات اللاعب حقولاً غير معرفة لهذه اللعبة.' };
  }
  const missingField = configuredFields.find(
    (field) =>
      field?.required !== false &&
      !String(inputFields[field.key] || '').trim()
  );
  if (missingField) {
    return { error: `يرجى إدخال ${missingField.label || 'بيانات اللاعب'}.` };
  }

  const transid = String(body.transid || '').trim();
  const transaction = await findTransactionInHistoryShards(
    baseUrl,
    uid,
    idToken,
    (item) => String(item?.id || '') === transid
  );
  const minimumAmount = Number(category.price);
  const validTitle =
    transaction?.t === `شحن ألعاب - ${game.name}` ||
    transaction?.t === `${game.name} - ${category.name}`;
  if (
    !transaction ||
    transaction.s !== 'pending' ||
    !validTitle ||
    transaction.gameType !== type ||
    transaction.uniqcode !== uniqcode ||
    transaction.net !== game.name ||
    transaction.cat !== category.name ||
    !Number.isFinite(minimumAmount) ||
    minimumAmount <= 0 ||
    Number(transaction.a) <= 0 ||
    Number(transaction.a) < Math.floor(minimumAmount * 0.5)
  ) {
    return { error: 'لم يتم التحقق من خصم الرصيد أو بيانات عملية الشحن.' };
  }
  return { game, category };
}

async function findTransactionInHistoryShards(baseUrl, uid, idToken, predicate) {
  const basePath = `${baseUrl}/users/${encodeURIComponent(uid)}/transactions/history`;
  const baseRes = await fetch(basePath, {
    headers: { Authorization: `Bearer ${idToken}` },
  });
  if (!baseRes.ok) {
    throw new Error('تعذر التحقق من عملية خصم الرصيد.');
  }
  const baseDoc = await baseRes.json();
  const baseHistory = decodeFirestoreFields(baseDoc.fields || {});
  const activePart = Math.max(0, Number(baseHistory.activePart || 0));

  const minPart = Math.max(0, activePart - 1);
  for (let part = activePart; part >= minPart; part--) {
    let hist = baseHistory;
    if (part > 0) {
      const partRes = await fetch(`${basePath}${part}`, {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (!partRes.ok) continue;
      const partDoc = await partRes.json();
      hist = decodeFirestoreFields(partDoc.fields || {});
    }
    const list = Array.isArray(hist.list) ? hist.list : [];
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i];
      if (item && typeof item === 'object' && predicate(item)) {
        return item;
      }
    }
  }
  return null;
}

async function validateTelecomAgainstHistory(body, idToken, uid) {
  const transid = String(body.transid || '').trim();
  if (!transid) {
    return { error: 'رقم العملية مطلوب للتحقق من الخصم.' };
  }
  const { baseUrl } = getFirebaseConfig();
  const transaction = await findTransactionInHistoryShards(
    baseUrl,
    uid,
    idToken,
    (item) =>
      String(item?.transid || '') === transid ||
      String(item?.id || '') === transid
  );
  if (
    !transaction ||
    transaction.s !== 'pending' ||
    !(Number(transaction.a) > 0)
  ) {
    return { error: 'لم يتم التحقق من خصم الرصيد لهذه العملية.' };
  }
  return { transaction };
}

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

  let authUid = '';
  let reqTarget = '';
  let reqPath = '';
  let reqUpstreamBody = {};

  try {
    const user = await verifyFirebaseIdToken(req);
    const adminOk = isAdminAuthorized(req);
    if (!user && !adminOk) {
      return res.status(401).json({
        success: false,
        message: 'غير مصرح. يرجى تسجيل الدخول أولاً.',
      });
    }
    authUid = user?.uid || '';

    const reqBody =
      typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};

    const target = String(reqBody.target || 'external').trim();
    const path = String(reqBody.path || '').trim();
    const upstreamBody = reqBody.body || {};
    reqTarget = target;
    reqPath = path;
    reqUpstreamBody = upstreamBody;

    if (path === '/api/external/v1/games') {
      if (!user) {
        return res.status(401).json({
          success: false,
          message: 'يجب تسجيل الدخول قبل طلب شحن لعبة.',
        });
      }
      const idToken = String(req.headers?.authorization || '')
        .replace(/^Bearer\s+/i, '')
        .trim();
      let validation;
      try {
        validation = await validateGameAgainstCatalog(
          upstreamBody,
          idToken,
          user.uid
        );
      } catch (error) {
        return res.status(503).json({
          success: false,
          providerCalled: false,
          message: error.message || 'تعذر التحقق من طلب الشحن.',
        });
      }
      if (validation.error) {
        return res.status(400).json({
          success: false,
          message: validation.error,
        });
      }
      const result = await finalizeProviderResult(
        await handleYrbsoGame(upstreamBody),
        {
          uid: user.uid,
          serviceKey: 'games',
          serviceName: validation.game?.name || 'شحن ألعاب',
          mobile: upstreamBody?.fields?.playerid || upstreamBody?.fields?.mobile || '',
          amount: validation.category?.price || '',
          isQuery: false,
        }
      );
      return res.status(result.httpStatus).json(result.data);
    }

    if (target === 'telecom') {
      const actionName = String(upstreamBody.action || '').trim().toLowerCase();
      const isQuery = actionName === 'query' || actionName === 'queryoffer' || actionName === 'solfa' || actionName === 'status' || actionName === 'offers' || actionName === 'balance';
      const isPhoneBalanceActivation = upstreamBody.activationFromPhoneBalance === true;
      const tTotalStart = Date.now();
      let validateMs = 0;
      let didInlineDeduct = false;
      let inlineNewBalance = null;
      const inlineDeduct =
        reqBody.deduct && typeof reqBody.deduct === 'object' ? reqBody.deduct : null;
      if (!isQuery && !adminOk && !isPhoneBalanceActivation) {
        if (!user) {
          return res.status(401).json({ success: false, message: 'يجب تسجيل الدخول لتنفيذ العملية.' });
        }
        const tVal = Date.now();
        if (inlineDeduct) {
          try {
            const deductRes = await handleDeduct(user.uid, inlineDeduct);
            if (deductRes?.duplicate === true) {
              return res.status(409).json({
                success: false,
                providerCalled: false,
                didDeduct: false,
                message: 'تم إرسال هذه العملية مسبقاً، يرجى التحقق من سجل العمليات.',
              });
            }
            didInlineDeduct = true;
            if (typeof deductRes?.newBalance === 'number') {
              inlineNewBalance = deductRes.newBalance;
            }
          } catch (error) {
            return res.status(error?.status || 400).json({
              success: false,
              providerCalled: false,
              didDeduct: false,
              message: error?.message || 'تعذر خصم الرصيد لتنفيذ العملية.',
            });
          }
          validateMs = Date.now() - tVal;
        } else {
          const idToken = String(req.headers?.authorization || '')
            .replace(/^Bearer\s+/i, '')
            .trim();
          let txCheck;
          try {
            txCheck = await validateTelecomAgainstHistory(upstreamBody, idToken, user.uid);
          } catch (error) {
            return res.status(503).json({
              success: false,
              providerCalled: false,
              message: error.message || 'تعذر التحقق من خصم الرصيد.',
            });
          }
          validateMs = Date.now() - tVal;
          if (txCheck.error) {
            return res.status(400).json({ success: false, message: txCheck.error });
          }
        }
      }
      const tProv = Date.now();
      let rawResult = await handleYrbsoTelecom({ ...upstreamBody, uid: user?.uid || '' });
      const providerMs = Date.now() - tProv;
      const pendingTxId = String(rawResult?.data?.transid || upstreamBody.transid || '').trim();
      let pollCount = 0;
      let pollMs = 0;
      if (!isQuery && String(rawResult?.data?.resultCode ?? '') === '1' && pendingTxId) {
        const pollStart = Date.now();
        while (Date.now() - pollStart < 25000) {
          await new Promise((r) => setTimeout(r, 1000));
          pollCount++;
          const checkRes = await handleYrbsoTelecom({
            action: 'status',
            transid: pendingTxId,
            service: upstreamBody.service,
            mobile: upstreamBody.mobile,
            uid: user?.uid || '',
          }).catch(() => null);
          const checkCode = String(checkRes?.data?.resultCode ?? '').trim();
          if (checkRes && (checkCode === '0' || checkCode === '-1')) {
            rawResult = checkRes;
            break;
          }
        }
        pollMs = Date.now() - pollStart;
      }
      const tFin = Date.now();
      const finalizeMeta = {
        uid: user?.uid || '',
        serviceKey: mapStarServiceKey(upstreamBody.service),
        serviceName: String(upstreamBody.serviceName || upstreamBody.service || ''),
        mobile: String(upstreamBody.mobile || ''),
        amount: String(upstreamBody.amount || upstreamBody.packageAmount || ''),
        isQuery,
      };
      const rawCodeStr = String(rawResult?.data?.resultCode ?? '').trim();
      let result = rawResult;
      if (!isQuery && user?.uid && (rawCodeStr === '0' || rawCodeStr === '1')) {
        waitUntil(finalizeProviderResult(rawResult, finalizeMeta).catch(() => null));
      } else {
        result = await finalizeProviderResult(rawResult, finalizeMeta);
      }
      const finalizeMs = Date.now() - tFin;
      const totalMs = Date.now() - tTotalStart;
      if (!isQuery) {
        console.log('[telecom-timing]', JSON.stringify({
          service: upstreamBody.service,
          action: actionName,
          code: rawResult?.data?.resultCode,
          validateMs,
          providerMs,
          pollCount,
          pollMs,
          finalizeMs,
          totalMs,
        }));
        if (result?.data && typeof result.data === 'object') {
          if (didInlineDeduct) {
            result.data.didDeduct = true;
            if (inlineNewBalance !== null) {
              result.data.newBalance = inlineNewBalance;
            }
            if (rawCodeStr !== '0' && rawCodeStr !== '1') {
              result.data.refunded = true;
            }
          }
          result.data._timing = { validateMs, providerMs, pollCount, pollMs, finalizeMs, totalMs };
        }
      }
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
    const actionName = String(reqUpstreamBody?.action || '').trim().toLowerCase();
    const isQuery =
      actionName === 'query' ||
      actionName === 'queryoffer' ||
      actionName === 'solfa' ||
      actionName === 'status' ||
      actionName === 'offers' ||
      actionName === 'balance';
    const txId = String(reqUpstreamBody?.transid || '').trim();
    if (
      authUid &&
      txId &&
      ((reqTarget === 'telecom' && !isQuery) || reqPath === '/api/external/v1/games')
    ) {
      await recordPendingTransaction({
        id: txId,
        transid: txId,
        uid: authUid,
        t: String(reqUpstreamBody?.serviceName || reqUpstreamBody?.service || 'عملية سداد'),
        op: String(reqUpstreamBody?.serviceName || reqUpstreamBody?.service || 'عملية سداد'),
        p: String(reqUpstreamBody?.mobile || ''),
        a: Number(reqUpstreamBody?.amount || reqUpstreamBody?.packageAmount || 0) || 0,
        source: 'auto',
        serviceKey: mapStarServiceKey(reqUpstreamBody?.service),
      }).catch(() => null);
      // عدم إرجاع المبلغ تلقائياً عند خطأ اتصال/مهلة بعد محاولة المزود — يُترك قيد الانتظار للمراجعة أو الـ Webhook
      return res.status(200).json({
        resultCode: '1',
        status: 'pending',
        readiness: 'قيد الانتظار',
        resultDesc: 'تم إرسال الطلب وجاري التحقق من حالته لدى المزود',
        transid: txId,
      });
    }
    return res.status(500).json({
      success: false,
      message: err.message || 'Internal Server Error',
    });
  }
}
