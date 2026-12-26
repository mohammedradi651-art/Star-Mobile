import crypto from 'crypto';
import { getYrbsoConfig, getYrbsoNorthConfig } from './_env.js';

const WEBHOOK_BACKURL = 'https://star2-admin.vercel.app/api/webhook';

function md5(str) {
  return crypto.createHash('md5').update(String(str)).digest('hex');
}

function isPendingYrbsoResponse(description) {
  return /تم استلام طلبك|قيد (?:التنفيذ|المعالجة)|under\s+process|under\s+proccess|transaction\s+id\s+must\s+be\s+unique|لديك\s+عملية\s+جاهزة|عملية\s+جاهزة\s+لنفس\s+الرقم/i.test(
    String(description || '')
  );
}

export function generateYrbsoToken(transid, mobile, cfg = getYrbsoConfig()) {
  const hashPassword = md5(cfg.password);
  return md5(`${hashPassword}${transid}${cfg.username}${mobile}`);
}

export function signBackpass(transid) {
  const { backpassSecret } = getYrbsoConfig();
  return crypto
    .createHmac('sha256', backpassSecret)
    .update(String(transid || '').trim())
    .digest('hex')
    .slice(0, 16);
}

export function verifyBackpass(transid, backpass) {
  if (!transid || !backpass) return false;
  const expected = signBackpass(transid);
  const actual = String(backpass).trim();
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}

async function fetchWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { method: 'GET', signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function yrbsoRequest(endpointPath, paramsObj = {}, cfg = getYrbsoConfig()) {
  const transid = String(paramsObj.transid || Date.now().toString().slice(-8)).trim();
  const mobile = String(paramsObj.mobile || cfg.username).trim();
  const token = generateYrbsoToken(transid, mobile, cfg);

  const search = new URLSearchParams();
  search.set('userid', cfg.userid);
  search.set('mobile', mobile);
  search.set('transid', transid);
  search.set('token', token);
  for (const [k, v] of Object.entries(paramsObj)) {
    if (k === 'userid' || k === 'mobile' || k === 'transid' || k === 'token') continue;
    if (v !== undefined && v !== null && String(v) !== '') {
      search.set(k, String(v));
    }
  }

  const cleanPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
  const fullUrl = `${cfg.baseUrl}${cleanPath}?${search.toString()}`;
  const actionName = String(paramsObj.action || '').trim().toLowerCase();
  const isReadOnly =
    actionName === 'query' ||
    actionName === 'queryoffer' ||
    actionName === 'solfa' ||
    actionName === 'status' ||
    actionName === 'offers' ||
    actionName === 'balance';
  const timeoutMs = isReadOnly ? 9000 : 30000;

  try {
    const res = await fetchWithTimeout(fullUrl, timeoutMs);
    const text = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (_) {}
    if (parsed && typeof parsed === 'object') {
      return { httpStatus: res.status, data: parsed };
    }
    if (!isReadOnly) {
      return {
        httpStatus: 200,
        data: {
          resultCode: '1',
          status: 'pending',
          readiness: 'قيد الانتظار',
          resultDesc: 'تم إرسال الطلب وجاري التحقق من حالته لدى المزود',
          transid,
        },
      };
    }
    throw new Error(`Non-JSON response from ${cfg.baseUrl}: ${res.status}`);
  } catch (err) {
    if (!isReadOnly) {
      return {
        httpStatus: 200,
        data: {
          resultCode: '1',
          status: 'pending',
          readiness: 'قيد الانتظار',
          resultDesc: 'تم إرسال الطلب وجاري التحقق من حالته لدى المزود',
          transid,
        },
      };
    }
    throw err;
  }
}

export function normalizeYrbsoResponse(raw, action = '', transid = '') {
  if (!raw || typeof raw !== 'object') {
    return { resultCode: '-1', resultDesc: 'استجابة غير صالحة من المزود', transid };
  }

  const rawCode = String(raw.resultCode ?? '').trim();
  const rawDesc = String(raw.resultDesc ?? raw.message ?? '').trim();
  const descLower = rawDesc.toLowerCase();

  if (action === 'status') {
    if (rawCode === '0') {
      const isDone = String(raw.isDone ?? '') === '1';
      const isBan = String(raw.isBan ?? '') === '1';
      if (isDone) {
        return {
          ...raw,
          resultCode: '0',
          status: 'success',
          readiness: 'جاهز',
          resultDesc: rawDesc || 'success',
          transid: raw.transid || transid,
        };
      }
      if (isBan) {
        const noteStr = String(raw.note || '').trim();
        const rdMatch =
          noteStr.match(/"RD"\s*:\s*"([^"]+)"/) ||
          noteStr.match(/"(?:msg|message|desc|reason|error)"\s*:\s*"([^"]+)"/i) ||
          noteStr.match(/Error desc:\s*([^\{\r\n]+)/i);
        const extractedNote = (rdMatch ? rdMatch[1] : '').replace(/\{[\s\S]*$/, '').trim();
        const rawReason = String(raw.reason || '').trim();
        const rawAlt = String(raw.desc || raw.msg || raw.statusDesc || raw.errorDesc || '').trim();
        const cleanRawDesc = (/not\s*exists|not\s*found/i.test(rawDesc) ? '' : (rawDesc || rawAlt)).replace(/\{[\s\S]*$/, '').trim();
        const cleanNoteStr = noteStr.replace(/\{[\s\S]*$/, '').trim() || noteStr;
        const cleanReason =
          extractedNote ||
          (rawReason && !/^\d+$/.test(rawReason) ? rawReason.replace(/\{[\s\S]*$/, '').trim() : '') ||
          cleanRawDesc ||
          cleanNoteStr ||
          (rawReason ? `فشلت العملية من المزود (كود ${rawReason})` : 'تم إلغاء أو فشل العملية من المزود');
        return {
          ...raw,
          resultCode: '-1',
          status: 'failed',
          readiness: 'فاشلة',
          resultDesc: String(cleanReason),
          transid: raw.transid || transid,
        };
      }
    }
    if (/not\s*exists|not\s*found|غير\s*موجود|لا\s*يوجد/i.test(rawDesc)) {
      return {
        ...raw,
        resultCode: '1',
        status: 'pending',
        statusUnknown: true,
        readiness: 'قيد الانتظار',
        resultDesc: 'قيد المراجعة لدى المزود',
        transid: raw.transid || transid,
      };
    }
    if (rawCode === '0') {
      return {
        ...raw,
        resultCode: '1',
        status: 'pending',
        readiness: 'قيد الانتظار',
        resultDesc: rawDesc || 'قيد المعالجة',
        transid: raw.transid || transid,
      };
    }
  }

  if (action === 'solfa' && rawCode === '0') {
    const hasLoan = String(raw.status ?? '0').trim() === '1';
    return {
      ...raw,
      resultCode: '0',
      isLoan: hasLoan,
      solfa: hasLoan ? String(raw.loan_amount || '1') : '0',
      loan_amount: hasLoan ? String(raw.loan_amount || '0') : '0',
      transid: raw.transid || transid,
    };
  }

  let normalizedCode = '-1';
  if (rawCode === '0') {
    normalizedCode = '0';
  } else if (
    rawCode === '-2' ||
    rawCode === '1' ||
    isPendingYrbsoResponse(rawDesc) ||
    descLower.includes('under process') ||
    descLower.includes('under proccess')
  ) {
    normalizedCode = '1';
  }

  let finalDesc = rawDesc || (normalizedCode === '0' ? 'success' : 'فشلت العملية');
  if (normalizedCode === '-1' && finalDesc && !/[\u0600-\u06FF]/.test(finalDesc)) {
    finalDesc = `رد المزود: ${finalDesc}`;
  }

  return {
    ...raw,
    resultCode: normalizedCode,
    ...(normalizedCode === '1'
      ? { status: 'pending', readiness: 'قيد الانتظار' }
      : {}),
    resultDesc: finalDesc,
    transid: raw.transid || transid,
  };
}

async function verifyYemenMobilePackageBalance(body, mobile, transid, cfg) {
  const packageAmount = Number(body.packageAmount);
  if (!Number.isFinite(packageAmount) || packageAmount <= 0) {
    return { error: 'قيمة الباقة غير صالحة للتحقق من الرصيد.' };
  }

  const [queryResult, solfaResult] = await Promise.all([
    yrbsoRequest('/yem', { action: 'query', mobile, transid }, cfg),
    yrbsoRequest('/yem', { action: 'solfa', mobile, transid }, cfg),
  ]);
  const query = normalizeYrbsoResponse(queryResult.data, 'query', transid);
  const solfa = normalizeYrbsoResponse(solfaResult.data, 'solfa', transid);
  if (query.resultCode !== '0' || solfa.resultCode !== '0') {
    return { error: 'تعذر التحقق من رصيد الرقم أو السلفة من المزود.' };
  }

  const balanceMatch = String(query.balance ?? '')
    .replace(/[٠-٩]/g, (digit) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)))
    .replace(/,/g, '')
    .match(/-?\d+(?:\.\d+)?/);
  const phoneBalance = Number(balanceMatch?.[0]);
  if (!Number.isFinite(phoneBalance) || phoneBalance < 0) {
    return { error: 'تعذر قراءة رصيد الرقم من المزود.' };
  }
  const hasSolfa =
    solfa.isLoan === true ||
    !['', '0', 'false'].includes(String(solfa.solfa ?? '').trim().toLowerCase());
  if (hasSolfa) {
    return { error: 'لا يمكن تفعيل الباقة مجاناً مع وجود سلفة على الرقم.' };
  }
  if (phoneBalance < packageAmount * 0.826) {
    return { error: 'رصيد الرقم غير كافٍ لتفعيل الباقة من رصيد الهاتف.' };
  }
  return { phoneBalance };
}

export async function handleYrbsoTelecom(body = {}) {
  const service = String(body.service || '').trim().toLowerCase();
  const action = String(body.action || '').trim().toLowerCase();
  const mobile = String(body.mobile || '').trim();
  const transid = String(body.transid || Date.now().toString().slice(-8)).trim();
  const backpass = signBackpass(transid);
  const backUid = String(body.uid || '').trim();
  const backurl = backUid ? `${WEBHOOK_BACKURL}?uid=${encodeURIComponent(backUid)}` : WEBHOOK_BACKURL;

  if (action === 'balance') {
    const cfg = service === 'yemen_north' ? getYrbsoNorthConfig() : getYrbsoConfig();
    const { httpStatus, data } = await yrbsoRequest(
      '/info',
      {
        action: 'balance',
        mobile: mobile || cfg.username,
        transid,
      },
      cfg
    );
    return { httpStatus, data: normalizeYrbsoResponse(data, 'balance', transid) };
  }

  if (action === 'status') {
    const isNorthSvc = service === 'yemen_north' || service === 'yemen_mobile_north';
    const cfg = isNorthSvc ? getYrbsoNorthConfig() : getYrbsoConfig();
    const { httpStatus, data } = await yrbsoRequest(
      '/info',
      {
        action: 'status',
        mobile: mobile || cfg.username,
        transid,
      },
      cfg
    );
    const norm = normalizeYrbsoResponse(data, 'status', transid);
    if (
      !service &&
      (norm.resultCode !== '0' || norm.statusUnknown) &&
      process.env.NORTH_PROVIDER_USERID
    ) {
      try {
        const northCfg = getYrbsoNorthConfig();
        const northRes = await yrbsoRequest(
          '/info',
          { action: 'status', mobile: mobile || northCfg.username, transid },
          northCfg
        );
        if (String(northRes.data?.resultCode ?? '') === '0') {
          return {
            httpStatus: northRes.httpStatus,
            data: normalizeYrbsoResponse(northRes.data, 'status', transid),
          };
        }
      } catch (_) {}
    }
    return { httpStatus, data: norm };
  }

  if (service === 'yemen' || service === 'yemen_north') {
    const ymCfg = service === 'yemen_north' ? getYrbsoNorthConfig() : getYrbsoConfig();
    if (action === 'query' || action === 'queryoffer' || action === 'solfa') {
      const { httpStatus, data } = await yrbsoRequest('/yem', { action, mobile, transid }, ymCfg);
      return { httpStatus, data: normalizeYrbsoResponse(data, action, transid) };
    }
    if (action === 'bill') {
      const { httpStatus, data } = await yrbsoRequest(
        '/yem',
        {
          action: 'bill',
          mobile,
          transid,
          amount: body.amount,
          backurl,
          backpass,
        },
        ymCfg
      );
      return { httpStatus, data: normalizeYrbsoResponse(data, 'bill', transid) };
    }
    if (action === 'billoffer') {
      const offerCode = String(body.offerkey || body.offerid || body.packageid || '').trim();
      const method = String(body.method || 'New').trim();

      if (body.activationFromPhoneBalance === true) {
        const verification = await verifyYemenMobilePackageBalance(
          body,
          mobile,
          transid,
          ymCfg
        );
        if (verification.error) {
          return {
            httpStatus: 400,
            data: {
              resultCode: '-1',
              status: 'failed',
              resultDesc: verification.error,
              transid,
            },
          };
        }
        const { httpStatus, data } = await yrbsoRequest(
          '/yem',
          {
            action: 'billoffer',
            mobile,
            transid,
            offerid: offerCode,
            method,
            backurl,
            backpass,
          },
          ymCfg
        );
        return { httpStatus, data: normalizeYrbsoResponse(data, 'billoffer', transid) };
      }

      if (body.topUpBeforeOffer === true && Number(body.amount) > 0) {
        const billRes = await yrbsoRequest(
          '/yem',
          {
            action: 'bill',
            mobile,
            transid,
            amount: body.amount,
            backurl,
            backpass,
          },
          ymCfg
        );
        const normBill = normalizeYrbsoResponse(billRes.data, 'bill', transid);
        if (normBill.resultCode !== '0' && normBill.resultCode !== '1') {
          return { httpStatus: billRes.httpStatus, data: normBill };
        }
        const offerTid = `${transid.slice(0, 7)}9`;
        const { httpStatus, data } = await yrbsoRequest(
          '/yem',
          {
            action: 'billoffer',
            mobile,
            transid: offerTid,
            offerid: offerCode,
            method,
            backurl,
            backpass,
          },
          ymCfg
        );
        const normOffer = normalizeYrbsoResponse(data, 'billoffer', transid);
        if (normOffer.resultCode !== '0' && normOffer.resultCode !== '1') {
          return {
            httpStatus,
            data: {
              ...normOffer,
              topUpDelivered: true,
              deliveredAmount: Number(body.amount),
              resultDesc: `تم تسديد الرصيد (${body.amount} ريال) إلى الرقم بنجاح، لكن تعذر تفعيل الباقة: ${normOffer.resultDesc || 'الرصيد المتبقي غير كافٍ لتفعيل الباقة'}`,
            },
          };
        }
        return { httpStatus, data: normOffer };
      }

      const hasSolfa =
        body.solfa !== undefined && body.solfa !== null && String(body.solfa).trim() !== '';
      if (hasSolfa) {
        const solfaFlag = String(body.solfa).trim().toUpperCase() === 'Y' ? 'Y' : 'N';
        const { httpStatus, data } = await yrbsoRequest(
          '/offeryem',
          {
            action: 'billoffer',
            mobile,
            transid,
            offerkey: offerCode,
            method,
            solfa: solfaFlag,
            amount: body.amount,
            backurl,
            backpass,
          },
          ymCfg
        );
        return { httpStatus, data: normalizeYrbsoResponse(data, 'billoffer', transid) };
      }
      const { httpStatus, data } = await yrbsoRequest(
        '/yem',
        {
          action: 'billoffer',
          mobile,
          transid,
          offerid: offerCode,
          method,
          amount: body.amount,
          backurl,
          backpass,
        },
        ymCfg
      );
      return { httpStatus, data: normalizeYrbsoResponse(data, 'billoffer', transid) };
    }
  }

  if (service === 'you' || service === 'mtn') {
    if (action === 'billoffer') {
      const num = String(body.num || body.packageid || body.offerid || '').trim();
      const { httpStatus, data } = await yrbsoRequest('/mtnoffer', {
        mobile,
        transid,
        num,
        backurl,
        backpass,
      });
      return { httpStatus, data: normalizeYrbsoResponse(data, 'billoffer', transid) };
    }
    const num = String(body.num || body.amount || '').trim();
    const { httpStatus, data } = await yrbsoRequest('/mtn', {
      action: 'bill',
      mobile,
      transid,
      num,
      type: body.type || 'prepaid',
      israsid: body.israsid,
      backurl,
      backpass,
    });
    return { httpStatus, data: normalizeYrbsoResponse(data, 'bill', transid) };
  }

  if (service === 'sabaphone') {
    const num = String(body.num || body.amount || '').trim();
    const { httpStatus, data } = await yrbsoRequest('/sabaphone', {
      action: 'bill',
      mobile,
      transid,
      num,
      backurl,
      backpass,
    });
    return { httpStatus, data: normalizeYrbsoResponse(data, 'bill', transid) };
  }

  if (service === 'sabaoffer') {
    const num = String(body.num || body.packageid || body.offerid || '').trim();
    const { httpStatus, data } = await yrbsoRequest('/sabaoffer', {
      mobile,
      transid,
      num,
      backurl,
      backpass,
    });
    return { httpStatus, data: normalizeYrbsoResponse(data, 'billoffer', transid) };
  }

  if (service === 'sbay') {
    const num = String(body.num || body.amount || '').trim();
    const { httpStatus, data } = await yrbsoRequest('/sbay', {
      action: 'bill',
      mobile,
      transid,
      num,
      backurl,
      backpass,
    });
    return { httpStatus, data: normalizeYrbsoResponse(data, 'bill', transid) };
  }

  if (service === 'sabaunits') {
    const num = String(body.num || body.amount || '').trim();
    const { httpStatus, data } = await yrbsoRequest('/sabaunits', {
      mobile,
      transid,
      num,
      backurl,
      backpass,
    });
    return { httpStatus, data: normalizeYrbsoResponse(data, 'bill', transid) };
  }

  if (service === 'why') {
    const rawNum = String(body.num || body.packageid || body.amount || '').trim();
    const parsedNum = Number(rawNum);
    const num =
      rawNum && !Number.isNaN(parsedNum) && Number.isInteger(parsedNum)
        ? String(parsedNum)
        : rawNum;
    const { httpStatus, data } = await yrbsoRequest('/why', {
      action: 'bill',
      mobile,
      transid,
      num,
      rasid: body.rasid ?? body.israsid,
      packageid: body.packageid,
      backurl,
      backpass,
    });
    return { httpStatus, data: normalizeYrbsoResponse(data, action || 'bill', transid) };
  }

  if (service === 'adenet' || service === 'aden_net') {
    if (action === 'query') {
      const { httpStatus, data } = await yrbsoRequest('/adenet', {
        action: 'query',
        mobile,
        transid,
        num: body.num,
      });
      return { httpStatus, data: normalizeYrbsoResponse(data, 'query', transid) };
    }
    const num = String(body.num || body.packageid || body.offerid || body.amount || '').trim();
    const { httpStatus, data } = await yrbsoRequest('/adenet', {
      action: 'bill',
      mobile,
      transid,
      num,
      backurl,
      backpass,
    });
    return { httpStatus, data: normalizeYrbsoResponse(data, 'bill', transid) };
  }

  if (service === 'yem4g') {
    if (action === 'query') {
      const { httpStatus, data } = await yrbsoRequest('/yem4g', {
        action: 'query',
        mobile,
        transid,
      });
      return { httpStatus, data: normalizeYrbsoResponse(data, 'query', transid) };
    }
    const { httpStatus, data } = await yrbsoRequest('/yem4g', {
      action: 'bill',
      mobile,
      transid,
      amount: body.amount,
      type: body.type || '1',
      backurl,
      backpass,
    });
    return { httpStatus, data: normalizeYrbsoResponse(data, 'bill', transid) };
  }

  if (service === 'post' || service === 'adsl' || service === 'line') {
    const postType = body.type || (service === 'line' ? 'line' : 'adsl');
    if (action === 'query') {
      const { httpStatus, data } = await yrbsoRequest('/post', {
        action: 'query',
        mobile,
        transid,
        type: postType,
      });
      return { httpStatus, data: normalizeYrbsoResponse(data, 'query', transid) };
    }
    const { httpStatus, data } = await yrbsoRequest('/post', {
      action: 'bill',
      mobile,
      transid,
      amount: body.amount,
      type: postType,
      backurl,
      backpass,
    });
    return { httpStatus, data: normalizeYrbsoResponse(data, 'bill', transid) };
  }

  throw new Error(`Unsupported telecom service/action: ${service}/${action}`);
}

export async function handleYrbsoGame(body = {}) {
  const type = String(body.type || '').trim();
  const uniqcode = String(body.uniqcode || '').trim();
  const transid = String(body.transid || '').trim();
  const rawFields = body.fields;
  if (!/^[a-zA-Z0-9_-]+$/.test(type) || !uniqcode || uniqcode.length > 128) {
    throw new Error('كود اللعبة أو الفئة غير صالح.');
  }
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(transid)) {
    throw new Error('رقم العملية غير صالح.');
  }
  if (!rawFields || typeof rawFields !== 'object' || Array.isArray(rawFields)) {
    throw new Error('بيانات اللاعب مطلوبة.');
  }

  const supportedFields = new Set([
    'playerid',
    'playername',
    'zoneid',
    'email',
    'mobile',
  ]);
  const fields = {};
  for (const [key, rawValue] of Object.entries(rawFields)) {
    if (!supportedFields.has(key)) {
      throw new Error(`حقل اللاعب غير مدعوم: ${key}`);
    }
    const value = String(rawValue || '').trim();
    if (!value) continue;
    if (value.length > 200) {
      throw new Error(`قيمة الحقل ${key} طويلة جداً.`);
    }
    fields[key] = value;
  }
  if (Object.keys(fields).length === 0) {
    throw new Error('أدخل بيانات حساب اللاعب أولاً.');
  }

  const cfg = getYrbsoConfig();
  const mobile = fields.mobile || cfg.username;
  const { httpStatus, data } = await yrbsoRequest(
    '/gameswcards',
    {
      transid,
      mobile,
      type,
      uniqcode,
      ...fields,
    },
    cfg
  );
  const resultCode = String(data?.resultCode ?? '').trim();
  const resultDesc = String(data?.resultDesc ?? data?.message ?? '');
  const pending = resultCode === '1' || resultCode === '-2' ||
    isPendingYrbsoResponse(resultDesc);
  return {
    httpStatus,
    data: {
      ...data,
      success: resultCode === '0' && !pending,
      pending,
      status: pending ? 'pending' : (resultCode === '0' ? 'success' : 'failed'),
      resultCode: pending ? '1' : resultCode,
      resultDesc,
      transid: data?.transid || transid,
    },
  };
}
