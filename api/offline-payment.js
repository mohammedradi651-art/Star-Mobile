import crypto from 'crypto';
import { dispatchSmsViaAdmin } from './sms-gateway.js';
import { getFirebaseConfig, getFcmConfig, getSecrets } from './_env.js';
import { handleYrbsoTelecom } from './_yrbso.js';
import { recordCommissionEntryIfEligible } from './_commissions-ledger.js';
import { handleOrderWithRetry } from './baitynet.js';
import {
  verifyAdminFirebaseIdToken,
  verifyFirebaseIdToken,
} from './_auth.js';

const { baseUrl: FIRESTORE_BASE, runQueryUrl: FIRESTORE_RUN_QUERY } = getFirebaseConfig();
const FIRESTORE_DOC_PREFIX = FIRESTORE_BASE.replace(/^https:\/\/firestore\.googleapis\.com\/v1\//, '');
const { offlineSmsTokenSecret: TOKEN_SECRET } = getSecrets();
const FCM_CONFIG = getFcmConfig();

let cachedToken = null;
let cachedTokenExp = 0;
let cachedAppConfig = null;
let cachedAppConfigAt = 0;

function yemenIsoNow() {
  const yemenMs = Date.now() + 3 * 60 * 60 * 1000;
  return new Date(yemenMs).toISOString().replace('Z', '+03:00');
}

function yemenReadableNow() {
  const yemenMs = Date.now() + 3 * 60 * 60 * 1000;
  return new Date(yemenMs).toISOString().slice(0, 19).replace('T', ' ');
}

async function getAppConfigCached(token) {
  if (cachedAppConfig && Date.now() - cachedAppConfigAt < 60 * 1000) {
    return cachedAppConfig;
  }
  const doc = await fsGetDoc('Lineage/app_config', token);
  if (doc) {
    cachedAppConfig = doc;
    cachedAppConfigAt = Date.now();
  }
  return cachedAppConfig || {};
}

function getRateForService(config, serviceKey, userPhone) {
  if (!config || typeof config !== 'object') return 0;
  const phoneDigits = String(userPhone || '').replace(/\D/g, '');
  const candidateKeys = [serviceKey];
  if (serviceKey === 'local_networks') {
    candidateKeys.push('wifi', 'local_networks', 'networks');
  }

  if (phoneDigits && config.custom_rates && typeof config.custom_rates === 'object') {
    for (const [rawKey, userRules] of Object.entries(config.custom_rates)) {
      const keyClean = String(rawKey).replace(/\D/g, '');
      if (keyClean && phoneDigits.endsWith(keyClean) && userRules && typeof userRules === 'object') {
        for (const k of candidateKeys) {
          if (k in userRules && Number(userRules[k]) > 0) {
            return Number(userRules[k]);
          }
        }
      }
    }
  }

  if (phoneDigits && Array.isArray(config.vip_numbers) && config.vip_rates && typeof config.vip_rates === 'object') {
    const isVip = config.vip_numbers.some((v) => {
      const vClean = String(v).replace(/\D/g, '');
      return vClean && phoneDigits.endsWith(vClean);
    });
    if (isVip) {
      for (const k of candidateKeys) {
        if (k in config.vip_rates && Number(config.vip_rates[k]) > 0) {
          return Number(config.vip_rates[k]);
        }
      }
    }
  }

  if (config.rates && typeof config.rates === 'object') {
    for (const k of candidateKeys) {
      if (k in config.rates && Number(config.rates[k]) > 0) {
        return Number(config.rates[k]);
      }
    }
  }
  return 0;
}

function resolveRateServiceKey(service) {
  if (service === 'yemen_north') return 'yemen_mobile_north';
  if (service === 'yemen') return 'yemen_mobile';
  if (service === 'yem4g') return 'yemen_4g';
  if (service === 'post') return 'internet_telephone';
  return 'yemen_mobile';
}

function resolveCommissionRateKey(parsed) {
  const service = parsed?.service;
  if (service === 'yemen_north') return 'yemen_mobile_north';
  if (service === 'yemen') {
    if (parsed?.isPackage) return 'yemen_mobile_packages';
    if (parsed?.isFawry) return 'yemen_mobile_fawry';
    return 'yemen_mobile_balance';
  }
  if (service === 'yem4g') return 'yemen_4g';
  if (service === 'post') return 'internet_telephone';
  return 'yemen_mobile_balance';
}

async function getAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && now < cachedTokenExp - 300) return cachedToken;
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: FCM_CONFIG.clientEmail,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  })}`;
  const s = crypto.createSign('RSA-SHA256');
  s.update(data);
  const jwt = `${data}.${s.sign(FCM_CONFIG.privateKey, 'base64url')}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  const json = await res.json();
  cachedToken = json.access_token;
  cachedTokenExp = now + (json.expires_in || 3600);
  return cachedToken;
}

function toFsValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) return { arrayValue: { values: val.map(toFsValue) } };
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFsValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function fromFsValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromFsValue);
  if ('mapValue' in v) return fromFsFields(v.mapValue.fields || {});
  return null;
}

function fromFsFields(fields = {}) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) out[k] = fromFsValue(v);
  return out;
}

async function fsGetDoc(path, token) {
  const res = await fetch(`${FIRESTORE_BASE}/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Firestore read failed (${path}): ${res.status} ${await res.text()}`);
  }
  const doc = await res.json();
  return fromFsFields(doc.fields || {});
}

async function fsSetDoc(path, obj, token, mergeFields = null) {
  let url = `${FIRESTORE_BASE}/${path}`;
  if (Array.isArray(mergeFields) && mergeFields.length) {
    url += '?' + mergeFields.map((f) => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join('&');
  }
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) fields[k] = toFsValue(v);
  }
  const res = await fetch(url, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  return res.ok;
}

async function fsCreateDoc(path, obj, token) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) fields[k] = toFsValue(v);
  }
  const res = await fetch(`${FIRESTORE_BASE}:commit`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      writes: [
        {
          update: {
            name: `${FIRESTORE_DOC_PREFIX}/${path}`,
            fields,
          },
          currentDocument: { exists: false },
        },
      ],
    }),
  });
  if (res.ok) return true;
  const error = await res.json().catch(() => ({}));
  if (
    res.status === 409 ||
    error?.error?.status === 'ALREADY_EXISTS' ||
    error?.error?.status === 'FAILED_PRECONDITION'
  ) {
    return false;
  }
  throw new Error(
    `Could not create Firestore lock (${path}): ${res.status} ${JSON.stringify(error)}`
  );
}

async function appendUserHistory(uid, entry, token) {
  try {
    const baseHistPath = `users/${uid}/transactions/history`;
    const histDoc = await fsGetDoc(baseHistPath, token);
    const baseList = Array.isArray(histDoc?.list) ? [...histDoc.list] : [];
    const activePart = Math.max(0, Number(histDoc?.activePart || 0));

    let targetPath = baseHistPath;
    let targetList = baseList;
    let nextActivePart = activePart;

    if (activePart === 0) {
      if (baseList.length >= 2500) {
        nextActivePart = 1;
        targetPath = `users/${uid}/transactions/history1`;
        const partDoc = await fsGetDoc(targetPath, token);
        targetList = Array.isArray(partDoc?.list) ? [...partDoc.list] : [];
      }
    } else {
      targetPath = `users/${uid}/transactions/history${activePart}`;
      const partDoc = await fsGetDoc(targetPath, token);
      targetList = Array.isArray(partDoc?.list) ? [...partDoc.list] : [];
      if (targetList.length >= 2500) {
        nextActivePart = activePart + 1;
        targetPath = `users/${uid}/transactions/history${nextActivePart}`;
        const nextDoc = await fsGetDoc(targetPath, token);
        targetList = Array.isArray(nextDoc?.list) ? [...nextDoc.list] : [];
      }
    }

    targetList.unshift(entry);
    const nowIso = new Date().toISOString();
    await fsSetDoc(
      targetPath,
      {
        list: targetList,
        schema: 'compact_v1',
        ...(targetPath === baseHistPath ? { activePart: nextActivePart } : {}),
        lastUpdated: nowIso,
      },
      token,
      targetPath === baseHistPath
        ? ['list', 'schema', 'activePart', 'lastUpdated']
        : ['list', 'schema', 'lastUpdated']
    );

    if (targetPath !== baseHistPath) {
      await fsSetDoc(
        baseHistPath,
        { activePart: nextActivePart, lastUpdated: nowIso },
        token,
        ['activePart', 'lastUpdated']
      );
    }
  } catch (e) {
    console.error('[offline-payment] appendUserHistory error:', e);
  }
}

async function appendAdminOfflineLog(logEntry, token) {
  try {
    const logDoc = await fsGetDoc('app_config/offline_payment_logs', token);
    const list = Array.isArray(logDoc?.list) ? [...logDoc.list] : [];
    list.unshift(logEntry);
    await fsSetDoc(
      'app_config/offline_payment_logs',
      {
        list: list.slice(0, 100),
        updatedAt: new Date().toISOString(),
      },
      token,
      ['list', 'updatedAt']
    );
  } catch (e) {
    console.error('[offline-payment] appendAdminOfflineLog error:', e);
  }
}

async function findUserByPhone(phone9, token) {
  for (const fieldName of ['phoneNumber', 'phone']) {
    const res = await fetch(FIRESTORE_RUN_QUERY, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'users' }],
          where: {
            fieldFilter: {
              field: { fieldPath: fieldName },
              op: 'EQUAL',
              value: { stringValue: phone9 },
            },
          },
          limit: 1,
        },
      }),
    });
    if (res.ok) {
      const rows = await res.json();
      const hit = rows.find((r) => r.document);
      if (hit) {
        return {
          uid: hit.document.name.split('/').pop(),
          ...fromFsFields(hit.document.fields || {}),
        };
      }
    }
  }
  if (text.toUpperCase().startsWith('WF*')) {
    const parts = text.split('*').map((p) => p.trim());
    if (parts.length >= 4) {
      const code = parts[1].toUpperCase();
      const target = normalizePhone9(parts[2]);
      const amount = Number(parts[3]);
      const offerId = parts.length >= 5 ? parts[4] : '';
      if (!target || !Number.isFinite(amount) || amount <= 0) return null;

      let service = 'yemen';
      let label = 'يمن موبايل';
      let isPackage = false;
      let isNorth = false;
      let isFawry = false;
      let itemCategory = 'رصيد';

      if (code === 'YM' || code === 'YMP' || code === 'YMF') {
        service = 'yemen';
        isPackage = code === 'YMP';
        isFawry = code === 'YMF';
        label = 'يمن موبايل';
        itemCategory = isPackage ? 'باقة' : (isFawry ? 'فوري' : 'رصيد');
      } else if (code === 'YMN' || code === 'YMNP' || code === 'YMNF') {
        service = 'yemen_north';
        isPackage = code === 'YMNP';
        isNorth = true;
        isFawry = code === 'YMNF';
        label = 'يمن موبايل (بوابة الشمال)';
        itemCategory = isPackage ? 'باقة' : (isFawry ? 'فوري' : 'رصيد');
      } else if (code === '4G' || code === '4GP') {
        service = 'yem4g';
        isPackage = code === '4GP';
        label = 'يمن فورجي';
        itemCategory = isPackage ? 'باقة' : 'رصيد';
      } else if (code === 'NET') {
        service = 'post';
        label = 'الإنترنت الأرضي';
        itemCategory = 'سداد فاتورة';
      } else {
        return null;
      }

      return {
        kind: 'telecom',
        isShortOffline: true,
        service,
        label,
        itemCategory,
        target,
        amount,
        isPackage,
        isNorth,
        isFawry,
        offerId,
        timestamp: 0,
      };
    }
  }

  return null;
}

function normalizePhone9(raw) {
  let d = String(raw || '').replace(/[^\d]/g, '');
  if (d.startsWith('00967')) d = d.slice(5);
  else if (d.startsWith('967') && d.length > 9) d = d.slice(3);
  if (d.startsWith('0') && d.length === 10) d = d.slice(1);
  return d;
}

function formatOfflineAmount(amount) {
  return amount === Math.floor(amount) ? String(amount) : amount.toFixed(2);
}

function signOfflinePayload(fields) {
  return crypto
    .createHmac('sha256', TOKEN_SECRET)
    .update(fields.join('@'))
    .digest('hex');
}

async function issueOfflineToken(authUser, request, token) {
  const user = await fsGetDoc(`users/${authUser.uid}`, token);
  if (!user) {
    return { status: 404, body: { success: false, error: 'User not found' } };
  }
  if (user.isSuspended === true || user.status === 'suspended') {
    return { status: 403, body: { success: false, error: 'Account suspended' } };
  }

  const senderPhone = normalizePhone9(user.phoneNumber || user.phone || '');
  if (senderPhone.length < 8) {
    return {
      status: 400,
      body: { success: false, error: 'A registered account phone is required' },
    };
  }

  const timestamp = Date.now();
  const nonce = crypto.randomBytes(16).toString('hex');
  const amount = Number(request.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { status: 400, body: { success: false, error: 'Invalid amount' } };
  }
  const cleanAmount = formatOfflineAmount(amount);

  if (request.kind === 'card') {
    const target = String(request.targetPhone || '').replace(/[^\d]/g, '');
    const extFlag = request.isExternal === true ? 'Y' : 'N';
    const networkId = String(request.networkId || '')
      .trim()
      .replace(/^local_/, '');
    const classId = String(request.classId || '').trim();
    if (!networkId || !classId || /[@*]/.test(networkId + classId)) {
      return { status: 400, body: { success: false, error: 'Invalid card data' } };
    }

    const fields = [
      String(timestamp),
      target,
      cleanAmount,
      'CARD',
      extFlag,
      networkId,
      classId,
      senderPhone,
      nonce,
    ];
    const code = `##@${signOfflinePayload(fields)}@${fields.join('@')}`;
    return { status: 200, body: { success: true, code } };
  }

  if (request.kind !== 'telecom') {
    return { status: 400, body: { success: false, error: 'Invalid token type' } };
  }
  const target = String(request.phone || '').replace(/[^\d]/g, '');
  const service = String(request.service || '').toUpperCase();
  if (!target || !['YM', '4G', 'NET'].includes(service)) {
    return { status: 400, body: { success: false, error: 'Invalid service data' } };
  }
  const pkgFlag = request.isPackage === true ? 'Y' : 'N';
  const northFlag = request.isNorth === true ? 'Y' : 'N';
  const fawryFlag = request.isFawry === true ? 'Y' : 'N';
  const offerId = String(request.offerId || '').trim();
  if (/@/.test(offerId)) {
    return { status: 400, body: { success: false, error: 'Invalid offer' } };
  }

  const fields = [
    String(timestamp),
    target,
    cleanAmount,
    service,
    pkgFlag,
    northFlag,
    fawryFlag,
    offerId,
    senderPhone,
    nonce,
  ];
  const code = `##@${signOfflinePayload(fields)}@${fields.join('@')}`;
  return { status: 200, body: { success: true, code } };
}

const OFFLINE_V2_HMAC_KEY = 'WFQ_SMS_V2_9f4c2a8e7b1d5036';

function parseOfflinePayload(raw) {
  const text = String(raw || '').trim();

  // الصيغة الموحدة الجديدة V2 (بدون إنترنت على جوال العميل):
  // ##@{32-char md5}@{timestamp}@{phone}@{amount}@{offerId}@{service}@{flags}
  if (text.startsWith('##@')) {
    const parts = text.split('@');
    if (parts.length === 8 && /^[a-f0-9]{32}$/i.test(parts[1])) {
      const hash = parts[1].toLowerCase();
      const tsStr = String(parts[2] || '').trim();
      const timestamp = Number(tsStr);
      const cleanPhone = String(parts[3] || '').replace(/[^\d]/g, '');
      const amtStr = String(parts[4] || '').trim();
      const amount = Number(amtStr);
      const offerId = String(parts[5] || '').trim();
      const svcCode = String(parts[6] || '').trim().toUpperCase();
      const rawFlags = String(parts[7] || '').trim();
      const flags = rawFlags.toUpperCase();

      const rawToSign = `${OFFLINE_V2_HMAC_KEY}|${tsStr}|${cleanPhone}|${amtStr}|${offerId}|${svcCode}|${rawFlags}`;
      const expectedMd5 = crypto.createHash('md5').update(rawToSign, 'utf8').digest('hex').toLowerCase();
      if (
        expectedMd5.length !== hash.length ||
        !crypto.timingSafeEqual(Buffer.from(hash, 'utf8'), Buffer.from(expectedMd5, 'utf8'))
      ) {
        return { error: 'invalid_signature' };
      }

      if (!Number.isFinite(timestamp) || timestamp <= 0 || !cleanPhone || !Number.isFinite(amount) || amount <= 0) {
        return null;
      }

      if (svcCode === 'CARD') {
        const isExternal = flags.startsWith('Y_');
        const classId = rawFlags.length > 2 ? rawFlags.slice(2).trim() : '';
        const networkId = offerId.replace(/^local_/, '').trim();
        const target = cleanPhone === '0' ? '' : normalizePhone9(cleanPhone);
        if (!networkId || !classId) return null;
        return {
          kind: 'card',
          isShortOffline: true,
          isExternal,
          networkId,
          classId,
          amount,
          target,
          label: 'شراء كرت شبكة',
          timestamp,
        };
      }

      if (svcCode === 'Y') {
        const target = normalizePhone9(cleanPhone);
        const isNorth = flags.startsWith('N');
        const isBalanceActivation = flags.endsWith('B');
        const isPackage = flags.endsWith('P') || isBalanceActivation;
        const isFawry = flags.endsWith('F');
        const service = isNorth ? 'yemen_north' : 'yemen';
        const label = isNorth ? 'يمن موبايل (بوابة الشمال)' : 'يمن موبايل';
        const opName = isNorth
          ? 'تسديد يمن موبايل (بوابة الشمال)'
          : (isPackage ? 'تسديد باقات يمن موبايل' : 'تسديد رصيد يمن موبايل');
        const itemCategory = isBalanceActivation
          ? 'تفعيل باقة من الرصيد'
          : (isPackage ? 'باقة' : 'رصيد');
        return {
          kind: 'telecom',
          isShortOffline: true,
          service,
          label,
          opName,
          itemCategory,
          target,
          amount,
          isPackage,
          isNorth,
          isFawry,
          isBalanceActivation,
          offerId,
          timestamp,
        };
      }

      if (svcCode === '4G') {
        const target = normalizePhone9(cleanPhone);
        const isPackage = flags === 'P';
        return {
          kind: 'telecom',
          isShortOffline: true,
          service: 'yem4g',
          label: 'يمن فورجي',
          opName: 'تسديد يمن فورجي',
          itemCategory: isPackage ? 'باقة' : 'رصيد',
          target,
          amount,
          isPackage,
          isNorth: false,
          isFawry: false,
          isBalanceActivation: false,
          offerId,
          timestamp,
        };
      }

      if (svcCode === 'NET' || svcCode === 'TEL') {
        const isLandline = svcCode === 'TEL';
        return {
          kind: 'telecom',
          isShortOffline: true,
          service: 'post',
          postType: isLandline ? 'line' : 'adsl',
          label: isLandline ? 'الهاتف الثابت' : 'الإنترنت الأرضي',
          opName: isLandline ? 'تسديد الهاتف الثابت' : 'تسديد الانترنت الأرضي',
          itemCategory: 'رصيد',
          target: cleanPhone,
          amount,
          isPackage: false,
          isNorth: false,
          isFawry: false,
          isBalanceActivation: false,
          offerId: '',
          timestamp,
        };
      }

      return null;
    }

    if (parts.length >= 8) {
      const hash = parts[1];
      const timestamp = Number(parts[2]);
      const rawTarget = String(parts[3] || '');
      const target = normalizePhone9(rawTarget);
      const amount = Number(parts[4]);
      const serviceKey = String(parts[5] || '').toUpperCase();

      if (serviceKey === 'CARD' && parts.length >= 11) {
        const extFlag = parts[6] === 'Y' ? 'Y' : 'N';
        const networkId = String(parts[7] || '').trim().replace(/^local_/, '');
        const classId = String(parts[8] || '').trim();
        const cleanTarget = rawTarget.replace(/[^\d]/g, '');
        const senderPhone = normalizePhone9(parts[9]);
        const nonce = String(parts[10] || '');
        const signedFields = parts.slice(2);
        const expectedHash = signOfflinePayload(signedFields);
        if (
          !/^[a-f0-9]{64}$/i.test(hash) ||
          !crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(expectedHash, 'hex'))
        ) {
          return { error: 'invalid_signature' };
        }
        if (!networkId || !classId || senderPhone.length < 8 || !nonce ||
          !Number.isFinite(amount) || amount <= 0) return null;
        return {
          kind: 'card',
          isExternal: extFlag === 'Y',
          networkId,
          classId,
          amount,
          target,
          label: 'شراء كرت شبكة',
          timestamp,
          senderPhone,
          nonce,
        };
      }

      const isPackage = parts[6] === 'Y';
      const isNorth = parts[7] === 'Y';
      const isFawry = parts[8] === 'Y';
      const offerId = String(parts[9] || '').trim();

      if (serviceKey === 'YOU') {
        return { error: 'disabled_service' };
      }

      const pkgFlag = isPackage ? 'Y' : 'N';
      const northFlag = isNorth ? 'Y' : 'N';
      const fawryFlag = isFawry ? 'Y' : 'N';
      if (parts.length < 12) return { error: 'invalid_signature' };
      const senderPhone = normalizePhone9(parts[10]);
      const nonce = String(parts[11] || '');
      const expectedHash = signOfflinePayload(parts.slice(2));
      if (
        !/^[a-f0-9]{64}$/i.test(hash) ||
        !crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(expectedHash, 'hex'))
      ) {
        return { error: 'invalid_signature' };
      }
      if (senderPhone.length < 8 || !nonce) return null;

      let label = 'يمن موبايل';
      let itemCategory = isPackage ? 'باقة' : (isFawry ? 'فوري' : 'رصيد');
      let service = 'yemen';
      if (serviceKey === 'YM') {
        service = isNorth ? 'yemen_north' : 'yemen';
        label = isNorth ? 'يمن موبايل (بوابة الشمال)' : 'يمن موبايل';
      } else if (serviceKey === '4G') {
        service = 'yem4g';
        label = 'يمن فورجي';
        itemCategory = isPackage ? 'باقة' : 'رصيد';
      } else if (serviceKey === 'NET') {
        service = 'post';
        label = 'الإنترنت الأرضي';
        itemCategory = 'سداد فاتورة';
      } else {
        return null;
      }

      return {
        kind: 'telecom',
        service,
        label,
        itemCategory,
        target,
        amount,
        isPackage,
        isNorth,
        isFawry,
        offerId,
        timestamp,
        senderPhone,
        nonce,
      };
    }
  }

  if (text.toUpperCase().startsWith('WF*')) {
    const parts = text.split('*').map((p) => p.trim());
    if (parts.length >= 4) {
      const code = parts[1].toUpperCase();
      const target = normalizePhone9(parts[2]);
      const amount = Number(parts[3]);
      const offerId = parts.length >= 5 ? parts[4] : '';
      if (!target || !Number.isFinite(amount) || amount <= 0) return null;

      let service = 'yemen';
      let label = 'يمن موبايل';
      let isPackage = false;
      let isNorth = false;
      let isFawry = false;
      let itemCategory = 'رصيد';

      if (code === 'YM' || code === 'YMP' || code === 'YMF') {
        service = 'yemen';
        isPackage = code === 'YMP';
        isFawry = code === 'YMF';
        label = 'يمن موبايل';
        itemCategory = isPackage ? 'باقة' : (isFawry ? 'فوري' : 'رصيد');
      } else if (code === 'YMN' || code === 'YMNP' || code === 'YMNF') {
        service = 'yemen_north';
        isPackage = code === 'YMNP';
        isNorth = true;
        isFawry = code === 'YMNF';
        label = 'يمن موبايل (بوابة الشمال)';
        itemCategory = isPackage ? 'باقة' : (isFawry ? 'فوري' : 'رصيد');
      } else if (code === '4G' || code === '4GP') {
        service = 'yem4g';
        isPackage = code === '4GP';
        label = 'يمن فورجي';
        itemCategory = isPackage ? 'باقة' : 'رصيد';
      } else if (code === 'NET') {
        service = 'post';
        label = 'الإنترنت الأرضي';
        itemCategory = 'سداد فاتورة';
      } else {
        return null;
      }

      return {
        kind: 'telecom',
        isShortOffline: true,
        service,
        label,
        itemCategory,
        target,
        amount,
        isPackage,
        isNorth,
        isFawry,
        offerId,
        timestamp: 0,
      };
    }
  }

  return null;
}

async function queryYemenMobileSolfa(mobile, serviceName = 'yemen') {
  try {
    const res = await handleYrbsoTelecom({
      service: serviceName,
      action: 'solfa',
      mobile: mobile.trim(),
    });
    const json = res?.data || {};
    if (json.isLoan === false) return 0;
    const loanAmt = json.loan_amount ?? json.loanAmount ?? json.solfa_amount ?? json.solfa;
    if (loanAmt && Number(loanAmt) > 0 && (json.isLoan === true || String(loanAmt) !== '0')) {
      return Number(loanAmt);
    }
    return 0;
  } catch (_) {
    return 0;
  }
}

async function queryYemenMobilePhoneBalance(mobile, serviceName = 'yemen') {
  try {
    const res = await handleYrbsoTelecom({
      service: serviceName,
      action: 'query',
      mobile: mobile.trim(),
    });
    const json = res?.data || {};
    if (String(json.resultCode ?? '') !== '0') return null;
    const match = String(json.balance ?? '')
      .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
      .replace(/,/g, '')
      .match(/-?\d+(?:\.\d+)?/);
    if (!match) return null;
    const val = Number(match[0]);
    return Number.isFinite(val) && val >= 0 ? val : null;
  } catch (_) {
    return null;
  }
}

function resolveCatalogPackageInfo(appConfig, companyKey, offerId, fallbackPrice) {
  if (!appConfig || typeof appConfig !== 'object') {
    return { price: fallbackPrice, name: '' };
  }
  const catalog =
    appConfig.telecom_catalog?.[companyKey] ||
    (companyKey === 'yem4g' ? appConfig.telecom_catalog?.yemen_4g : null);
  if (!catalog || typeof catalog !== 'object') {
    return { price: fallbackPrice, name: '' };
  }
  const categories = Array.isArray(catalog.categories) ? catalog.categories : [];
  const cleanId = String(offerId || '').trim().toLowerCase();
  const targetPrice = Number(fallbackPrice || 0);

  for (const cat of categories) {
    const offers = Array.isArray(cat?.offers) ? cat.offers : [];
    for (const o of offers) {
      const code = String(o?.offertype ?? o?.offerId ?? o?.code ?? o?.id ?? '').trim().toLowerCase();
      const p = Number(o?.price ?? 0);
      const offerName = String(o?.name ?? o?.title ?? o?.offerName ?? o?.label ?? '').trim();
      if (cleanId && code && code === cleanId) {
        return {
          price: Number.isFinite(p) && p > 0 ? p : fallbackPrice,
          name: offerName,
        };
      }
    }
  }

  // Fallback by price when offerId is absent (e.g. 4G packages)
  if (!cleanId && Number.isFinite(targetPrice) && targetPrice > 0) {
    for (const cat of categories) {
      const offers = Array.isArray(cat?.offers) ? cat.offers : [];
      for (const o of offers) {
        const p = Number(o?.price ?? 0);
        const offerName = String(o?.name ?? o?.title ?? o?.offerName ?? o?.label ?? '').trim();
        if (Number.isFinite(p) && Math.abs(p - targetPrice) < 0.01 && offerName) {
          return { price: p, name: offerName };
        }
      }
    }
  }

  return { price: fallbackPrice, name: '' };
}

async function handleNetworkCardSms({ parsed, user, senderPhone, rawCode, token }) {
  const basePrice = Number(parsed.amount);
  const appConfig = await getAppConfigCached(token);
  const rate = getRateForService(appConfig, parsed.isExternal ? 'baity_networks' : 'local_networks', senderPhone);
  const price = rate > 0 ? Math.round(basePrice * rate * 100) / 100 : basePrice;
  const prevBalance = Number(user.balance || 0);
  const transid = `${Date.now().toString().slice(-8)}${Math.floor(1000 + Math.random() * 9000)}`;

  const netDoc = parsed.isExternal
    ? null
    : await fsGetDoc(`users/${parsed.networkId}/local_networks/${parsed.networkId}`, token);
  const networkName = String(netDoc?.name || netDoc?.networkName || (parsed.isExternal ? 'شبكة المزود' : 'شبكة محلية'));
  const netClasses = Array.isArray(netDoc?.classes) ? netDoc.classes : (Array.isArray(netDoc?.categories) ? netDoc.categories : []);
  const matchedClassObj = netClasses.find((cl) =>
    (parsed.classId && String(cl?.id || '') === parsed.classId) || Number(cl?.price ?? 0) === basePrice
  );
  const defaultClassName = String(matchedClassObj?.name || `فئة ${basePrice}`);
  const matchingClassIds = new Set([
    ...(parsed.classId ? [parsed.classId] : []),
    ...netClasses
      .filter((cl) => Number(cl?.price ?? 0) === basePrice)
      .map((cl) => String(cl?.id || cl?.name || '').trim())
      .filter(Boolean),
  ]);

  if (prevBalance < price || prevBalance <= 0) {
    const msg = `عذراً، رصيدك الحالي (${prevBalance} ر.ي) غير كافٍ لشراء بطاقة ${networkName} بقيمة ${price} ر.ي.`;
    await appendUserHistory(user.uid, {
      id: transid,
      t: 'شراء كرت شبكة',
      a: price,
      pb: prevBalance,
      nb: prevBalance,
      d: yemenIsoNow(),
      s: 'failed',
      r: 'غير جاهز',
      net: networkName,
      cat: defaultClassName,
      ph: parsed.target || senderPhone,
      note: `${networkName} - ${defaultClassName} (فشل: الرصيد غير كافٍ)`,
    }, token);
    await appendAdminOfflineLog({
      senderPhone,
      rawCode,
      service: `${networkName} - ${defaultClassName}`,
      target: parsed.target || senderPhone,
      amount: price,
      success: false,
      reason: 'الرصيد غير كافٍ',
      time: yemenReadableNow(),
      transid,
    }, token);
    await dispatchSmsViaAdmin({
      templateKey: 'insufficient_balance',
      phone: senderPhone,
      customMessage: msg,
    }).catch(() => null);
    return { status: 200, body: { success: false, reason: 'insufficient_balance' } };
  }

  if (parsed.isExternal) {
    const newBalance = Math.round((prevBalance - price) * 100) / 100;
    await fsSetDoc(`users/${user.uid}`, { balance: newBalance }, token, ['balance']);

    let extOk = false;
    let extCardNo = '';
    let extNetName = networkName;
    let extClassName = defaultClassName;
    let extErrMsg = 'تعذر شراء الكرت من مزود شبكات بيتي.';

    const classNum = Number(parsed.classId);
    if (!Number.isInteger(classNum) || classNum <= 0) {
      extErrMsg = 'رقم الفئة غير صالح لشبكات بيتي.';
    } else {
      const baityRes = await handleOrderWithRetry({
        classId: classNum,
        idempotencyKey: transid,
        externalRef: transid,
      });
      const bBody = baityRes?.body || {};
      if (bBody.ok === true && bBody.order) {
        extOk = true;
        const cardObj = bBody.order.card || {};
        const cid = String(cardObj.cardID || '').trim();
        const cpass = String(cardObj.cardPass || '').trim();
        extCardNo = cpass ? `${cid} / ${cpass}` : cid;
        extNetName = String(bBody.order.networkName || networkName);
        extClassName = String(bBody.order.className || defaultClassName);
      } else if (bBody.canRefundCustomer === false) {
        const pendingMsg = bBody.message || 'طلب الكرت قيد المعالجة من المزود.';
        await appendUserHistory(user.uid, {
          id: transid,
          t: 'شراء كرت شبكة',
          op: 'شراء كرت شبكة',
          rateServiceKey: 'baity_networks',
          a: price,
          pb: prevBalance,
          nb: newBalance,
          d: yemenIsoNow(),
          s: 'pending',
          r: 'قيد الانتظار',
          net: extNetName,
          cat: extClassName,
          ph: parsed.target || senderPhone,
          note: `${extNetName} - ${extClassName} (${pendingMsg})`,
        }, token);
        await appendAdminOfflineLog({
          senderPhone,
          rawCode,
          service: `${extNetName} - ${extClassName}`,
          target: parsed.target || senderPhone,
          amount: price,
          success: false,
          pending: true,
          reason: pendingMsg,
          time: yemenReadableNow(),
          newBalance,
          transid,
        }, token);
        await dispatchSmsViaAdmin({
          templateKey: 'offline_pending',
          phone: senderPhone,
          customMessage: `طلب كرت شبكة (${extClassName}) قيد المعالجة لدى المزود وسيتم تأكيده قريباً.`,
        }).catch(() => null);
        return { status: 200, body: { success: false, pending: true, error: pendingMsg } };
      } else if (bBody.message) {
        extErrMsg = String(bBody.message);
      }
    }

    if (!extOk) {
      await fsSetDoc(`users/${user.uid}`, { balance: prevBalance }, token, ['balance']);
      await appendUserHistory(user.uid, {
        id: transid,
        t: 'شراء كرت شبكة',
        a: price,
        pb: prevBalance,
        nb: prevBalance,
        d: yemenIsoNow(),
        s: 'failed',
        r: 'غير جاهز',
        net: extNetName,
        cat: extClassName,
        ph: parsed.target || senderPhone,
        note: `${extNetName} - ${extClassName} (${extErrMsg})`,
      }, token);
      await appendAdminOfflineLog({
        senderPhone,
        rawCode,
        service: `${extNetName} - ${extClassName}`,
        target: parsed.target || senderPhone,
        amount: price,
        success: false,
        reason: extErrMsg,
        time: yemenReadableNow(),
        transid,
      }, token);
      await dispatchSmsViaAdmin({
        templateKey: 'offline_failed',
        phone: senderPhone,
        customMessage: `تعذر شراء كرت شبكة (${extClassName}). ${extErrMsg} (تم إرجاع المبلغ لرصيدك).`,
      }).catch(() => null);
      return { status: 200, body: { success: false, refunded: true, error: extErrMsg } };
    }

    await appendUserHistory(user.uid, {
      id: transid,
      t: 'شراء كرت شبكة',
      op: 'شراء كرت شبكة',
      rateServiceKey: 'baity_networks',
      a: price,
      pb: prevBalance,
      nb: newBalance,
      d: yemenIsoNow(),
      s: 'completed',
      r: 'جاهز',
      net: extNetName,
      cat: extClassName,
      card: extCardNo,
      ph: parsed.target || senderPhone,
      note: `${extNetName} - ${extClassName}`,
    }, token);
    await appendAdminOfflineLog({
      senderPhone,
      rawCode,
      service: `${extNetName} - ${extClassName}`,
      target: parsed.target || senderPhone,
      amount: price,
      success: true,
      pending: false,
      reason: `تم تسليم الكرت: ${extCardNo}`,
      time: yemenReadableNow(),
      newBalance,
      transid,
    }, token);
    const smsRecipient = parsed.target || senderPhone;
    await dispatchSmsViaAdmin({
      templateKey: 'network_card',
      phone: smsRecipient,
      vars: {
        network: extNetName,
        card: extCardNo,
        amount: price,
        balance: newBalance,
      },
    }).catch(() => null);

    return {
      status: 200,
      body: {
        success: true,
        transid,
        service: extNetName,
        target: smsRecipient,
        amount: price,
        cardNumber: extCardNo,
        newBalance,
      },
    };
  }

  const cardsDocPath = `users/${parsed.networkId}/local_networks/${parsed.networkId}/cards_data/cards`;
  const cardsDoc = await fsGetDoc(cardsDocPath, token);
  const cards = Array.isArray(cardsDoc?.cards) ? [...cardsDoc.cards] : [];

  const idx = cards.findIndex((c) => {
    if (!c || typeof c !== 'object') return false;
    const isAvail = c.u !== true && c.isUsed !== true;
    if (!isAvail) return false;
    const cPrice = Number(c.p ?? c.price ?? 0);
    if (cPrice === basePrice) return true;
    const cCat = String(c.cat ?? c.categoryId ?? c.categoryName ?? '').trim();
    return cCat && matchingClassIds.has(cCat);
  });

  if (idx === -1) {
    await appendUserHistory(user.uid, {
      id: transid,
      t: 'شراء كرت شبكة',
      a: price,
      pb: prevBalance,
      nb: prevBalance,
      d: yemenIsoNow(),
      s: 'failed',
      r: 'غير جاهز',
      net: networkName,
      cat: defaultClassName,
      ph: parsed.target || senderPhone,
      note: `${networkName} - ${defaultClassName} (نفذت الكروت)`,
    }, token);
    await appendAdminOfflineLog({
      senderPhone,
      rawCode,
      service: `${networkName} - ${defaultClassName}`,
      target: parsed.target || senderPhone,
      amount: price,
      success: false,
      reason: 'نفذت الكروت من هذه الفئة',
      time: yemenReadableNow(),
      transid,
    }, token);
    await dispatchSmsViaAdmin({
      templateKey: 'offline_failed',
      phone: senderPhone,
      customMessage: `عذراً، نفذت كروت شبكة ${networkName} (${defaultClassName}) حالياً.`,
    }).catch(() => null);
    return { status: 200, body: { success: false, reason: 'out_of_stock' } };
  }

  const card = { ...cards[idx] };
  const cardNo = String(card.c ?? card.cardNo ?? '');
  const className = String(card.categoryName ?? card.name ?? defaultClassName);
  const cardFacePrice = Number(card.p ?? card.price ?? basePrice) || basePrice;
  const rawFeePct = Number(appConfig?.network_owner_fee_percent ?? 10);
  const feePct = Number.isFinite(rawFeePct) && rawFeePct >= 0 && rawFeePct <= 100 ? rawFeePct : 10;
  card.u = true;
  card.isUsed = true;
  card.soldAt = yemenIsoNow();
  card.net = Math.round(cardFacePrice * ((100 - feePct) / 100) * 100) / 100;
  card.feePct = feePct;
  cards[idx] = card;

  const newBalance = Math.round((prevBalance - price) * 100) / 100;
  await fsSetDoc(cardsDocPath, { cards, updatedAt: new Date().toISOString() }, token, ['cards', 'updatedAt']);
  await fsSetDoc(`users/${user.uid}`, { balance: newBalance }, token, ['balance']);

  const localCardTx = {
    id: transid,
    t: 'شراء كرت شبكة',
    op: 'شراء كرت شبكة',
    rateServiceKey: 'local_networks',
    a: price,
    pb: prevBalance,
    nb: newBalance,
    d: yemenIsoNow(),
    s: 'completed',
    r: 'جاهز',
    net: networkName,
    cat: className,
    card: cardNo,
    ph: parsed.target || senderPhone,
    note: `${networkName} - ${className}`,
  };
  await appendUserHistory(user.uid, localCardTx, token);
  await recordCommissionEntryIfEligible(user.uid, localCardTx, token).catch(() => null);
  await appendAdminOfflineLog({
    senderPhone,
    rawCode,
    service: `${networkName} - ${className}`,
    target: parsed.target || senderPhone,
    amount: price,
    success: true,
    pending: false,
    reason: `تم تسليم الكرت: ${cardNo}`,
    time: yemenReadableNow(),
    newBalance,
    transid,
  }, token);

  const smsRecipient = parsed.target || senderPhone;
  await dispatchSmsViaAdmin({
    templateKey: 'network_card',
    phone: smsRecipient,
    vars: {
      network: networkName,
      card: cardNo,
      amount: price,
      balance: newBalance,
    },
  }).catch(() => null);

  return {
    status: 200,
    body: {
      success: true,
      transid,
      service: networkName,
      target: smsRecipient,
      amount: price,
      cardNumber: cardNo,
      newBalance,
    },
  };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ success: false });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    if (body.action === 'issue_token') {
      const authUser = await verifyFirebaseIdToken(req);
      if (!authUser?.uid) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
      }
      const token = await getAccessToken();
      const result = await issueOfflineToken(authUser, body, token);
      return res.status(result.status).json(result.body);
    }

    if (!await verifyAdminFirebaseIdToken(req)) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    const senderPhone = normalizePhone9(body.senderPhone || '');
    const rawCode = String(body.code || '').trim();
    const smsTimestampMs = Number(body.smsTimestampMs || 0);

    if (!senderPhone || senderPhone.length < 8 || !rawCode) {
      return res.status(400).json({ success: false, error: 'Invalid input' });
    }

    const parsed = parseOfflinePayload(rawCode);
    if (!parsed) {
      return res.status(200).json({ success: false, reason: 'unsupported_code' });
    }
    if (parsed.error === 'disabled_service') {
      await dispatchSmsViaAdmin({
        templateKey: 'offline_failed',
        phone: senderPhone,
        customMessage: 'عذراً، خدمة التسديد بدون إنترنت غير متاحة لشركة YOU حالياً.',
      }).catch(() => null);
      return res.status(200).json({ success: false, reason: 'disabled_service' });
    }
    if (parsed.error === 'invalid_signature') {
      return res.status(200).json({ success: false, reason: 'invalid_signature' });
    }
    if (!parsed.isShortOffline && parsed.senderPhone !== senderPhone) {
      return res.status(200).json({ success: false, reason: 'sender_mismatch' });
    }

    const nowMs = Date.now();
    const isExpiredByToken =
      parsed.timestamp && Math.abs(nowMs - Number(parsed.timestamp)) > 5 * 60 * 1000;
    const isExpiredBySms =
      smsTimestampMs > 0 && (nowMs - smsTimestampMs) > 5 * 60 * 1000;
    if (isExpiredByToken || isExpiredBySms) {
      await dispatchSmsViaAdmin({
        templateKey: 'offline_expired',
        phone: senderPhone,
        customMessage:
          'عذراً، انتهت صلاحية رسالة التسديد بدون إنترنت (تجاوزت 5 دقائق). لم يتم خصم أي مبلغ، يرجى إرسال طلب جديد.',
      }).catch(() => null);
      return res.status(200).json({ success: false, reason: 'stale_token' });
    }

    const token = await getAccessToken();

    const lockSource = parsed.timestamp
      ? `${senderPhone}_${rawCode}`
      : `${senderPhone}_${rawCode}_${smsTimestampMs || Math.floor(nowMs / 60000)}`;
    const lockId = crypto
      .createHash('sha256')
      .update(lockSource)
      .digest('hex');
    const lockCreated = await fsCreateDoc(
      `offline_sms_locks/${lockId}`,
      { senderPhone, rawCode, createdAtMs: Date.now() },
      token
    );
    if (!lockCreated) {
      return res.status(200).json({ success: false, reason: 'duplicate_request' });
    }

    const user = await findUserByPhone(senderPhone, token);
    if (!user) {
      return res.status(200).json({ success: false, reason: 'unregistered_phone' });
    }

    if (parsed.kind === 'card') {
      const cardResult = await handleNetworkCardSms({
        parsed,
        user,
        senderPhone,
        rawCode,
        token,
      });
      return res.status(cardResult.status).json(cardResult.body);
    }

    if (parsed.isPackage && (parsed.service === 'yemen' || parsed.service === 'yemen_north') && !parsed.offerId) {
      const prevBal = Number(user.balance || 0);
      await appendUserHistory(user.uid, {
        id: `${Date.now().toString().slice(-8)}${Math.floor(1000 + Math.random() * 9000)}`,
        t: 'سداد فاتورة',
        op: parsed.opName || parsed.label,
        net: parsed.label,
        cat: parsed.itemCategory || 'باقة',
        a: parsed.amount,
        pb: prevBal,
        nb: prevBal,
        d: yemenIsoNow(),
        s: 'failed',
        r: 'غير جاهز',
        ph: parsed.target,
        note: 'فشل التسديد بالرسائل: معرّف الباقة غير متوفر في الطلب',
      }, token);
      await dispatchSmsViaAdmin({
        templateKey: 'offline_failed',
        phone: senderPhone,
        customMessage: `تعذر تسديد ${parsed.label} للرقم ${parsed.target}. معرّف الباقة غير متوفر، يرجى تحديث التطبيق والمحاولة مجدداً.`,
      }).catch(() => null);
      return res.status(200).json({ success: false, reason: 'missing_offer_id' });
    }

    let liveSolfa = 0;
    if (parsed.isPackage && (parsed.service === 'yemen' || parsed.service === 'yemen_north')) {
      liveSolfa = await queryYemenMobileSolfa(parsed.target, parsed.service);
    }

    const appConfig = await getAppConfigCached(token);
    const catalogKey = parsed.service === 'yem4g' ? 'yem4g' : 'yemen_mobile';
    const catalogPkgInfo = parsed.isPackage
      ? resolveCatalogPackageInfo(appConfig, catalogKey, parsed.offerId, parsed.amount)
      : { price: parsed.amount, name: '' };
    const officialPkgAmount =
      parsed.isPackage && (parsed.service === 'yemen' || parsed.service === 'yemen_north')
        ? catalogPkgInfo.price
        : parsed.amount;

    let baseAmount = officialPkgAmount;
    let phoneSimBalance = null;
    if (parsed.isBalanceActivation && (parsed.service === 'yemen' || parsed.service === 'yemen_north')) {
      phoneSimBalance = await queryYemenMobilePhoneBalance(parsed.target, parsed.service);
      if (phoneSimBalance === null) {
        await dispatchSmsViaAdmin({
          templateKey: 'offline_failed',
          phone: senderPhone,
          customMessage: `تعذر قراءة رصيد الرقم ${parsed.target} من المزود لتفعيل الباقة عبر الرصيد. لم يتم خصم أي مبلغ.`,
        }).catch(() => null);
        return res.status(200).json({ success: false, reason: 'sim_balance_query_failed' });
      }
      const requiredNet = officialPkgAmount * 0.826;
      const shortfall = requiredNet - phoneSimBalance;
      baseAmount = shortfall <= 0 ? 0 : Math.ceil(shortfall / 0.826 - 1e-8);
    }

    const rateKey = resolveRateServiceKey(parsed.service);
    const commissionRateKey = resolveCommissionRateKey(parsed);
    const rate = getRateForService(appConfig, rateKey, senderPhone);
    const calculatedBase =
      baseAmount > 0
        ? (rate > 0 ? Math.round(baseAmount * rate * 100) / 100 : baseAmount)
        : 0;
    const effectiveSolfa =
      parsed.isNorth && rate > 0
        ? Math.round(liveSolfa * rate * 100) / 100
        : liveSolfa;
    const totalRequiredAmount =
      Math.round((calculatedBase + effectiveSolfa) * 100) / 100;
    const prevBalance = Number(user.balance || 0);
    const transid = String(Math.floor(10000000 + Math.random() * 90000000));

    if (totalRequiredAmount > 0 && (prevBalance < totalRequiredAmount || prevBalance <= 0)) {
      const msg = parsed.isBalanceActivation
        ? `عذراً، رصيد محفظتك (${prevBalance} ر.ي) غير كافٍ لإكمال تفعيل الباقة عبر الرصيد. رصيد الرقم (${phoneSimBalance} ر.ي) والمطلوب تكملته (${totalRequiredAmount} ر.ي${effectiveSolfa > 0 ? ` شامل سلفة ${effectiveSolfa}` : ''}).`
        : (effectiveSolfa > 0
          ? `عذراً، رصيدك الحالي (${prevBalance} ر.ي) غير كافٍ. المطلوب لتفعيل الباقة مع السلفة (${totalRequiredAmount} ر.ي = باقة ${calculatedBase} + سلفة ${effectiveSolfa}).`
          : `عذراً، رصيدك الحالي (${prevBalance} ر.ي) غير كافٍ لإتمام العملية بمبلغ ${calculatedBase} ر.ي.`);
      await appendUserHistory(user.uid, {
        id: transid,
        t: 'سداد فاتورة',
        op: parsed.opName || parsed.label,
        net: parsed.label,
        cat: parsed.isPackage ? (catalogPkgInfo.name || parsed.itemCategory || 'باقة') : (parsed.itemCategory || 'رصيد'),
        a: totalRequiredAmount,
        pb: prevBalance,
        nb: prevBalance,
        d: yemenIsoNow(),
        s: 'failed',
        r: 'غير جاهز',
        ph: parsed.target,
        note: 'فشل التسديد بالرسائل: الرصيد غير كافٍ',
      }, token);
      await dispatchSmsViaAdmin({
        templateKey: 'insufficient_balance',
        phone: senderPhone,
        customMessage: msg,
      }).catch(() => null);
      return res.status(200).json({ success: false, reason: 'insufficient_balance' });
    }

    const newBalance = totalRequiredAmount > 0
      ? Math.round((prevBalance - totalRequiredAmount) * 100) / 100
      : prevBalance;
    if (totalRequiredAmount > 0) {
      await fsSetDoc(`users/${user.uid}`, { balance: newBalance }, token, ['balance']);
    }

    const payload = {
      service: parsed.service,
      mobile: parsed.target,
      transid,
      backurl: `https://star2-admin.vercel.app/api/webhook?userId=${user.uid}&uid=${user.uid}&transid=${transid}`,
    };

    let topupDelivered = false;
    let topupDeliveredAmount = 0;

    if (parsed.service === 'yemen' || parsed.service === 'yemen_north') {
      if (parsed.isBalanceActivation) {
        payload.action = 'billoffer';
        payload.packageid = parsed.offerId;
        payload.offerid = parsed.offerId;
        payload.offertype = parsed.offerId;
        if (baseAmount === 0 && liveSolfa === 0) {
          payload.activationFromPhoneBalance = true;
          payload.packageAmount = officialPkgAmount;
        } else {
          // تفعيل من الرصيد مع مبلغ تكميلي و/أو سلفة
          const topupSendAmount = baseAmount + (liveSolfa > 0 ? liveSolfa : 0);
          payload.topUpBeforeOffer = true;
          payload.amount = String(topupSendAmount);
        }
      } else if (parsed.isPackage) {
        payload.action = 'billoffer';
        payload.packageid = parsed.offerId;
        payload.offerid = parsed.offerId;
        payload.offertype = parsed.offerId;
        payload.solfa = liveSolfa > 0 ? 'Y' : 'N';
        payload.amount = String(officialPkgAmount);
      } else {
        payload.action = 'bill';
        const billSendAmount = baseAmount + (liveSolfa > 0 ? liveSolfa : 0);
        payload.amount = String(billSendAmount);
        if (parsed.isFawry) {
          payload.israsid = '1';
        }
      }
    } else if (parsed.service === 'yem4g') {
      payload.action = 'bill';
      payload.type = parsed.isPackage ? '1' : '2';
      payload.amount = String(baseAmount);
    } else if (parsed.service === 'post') {
      payload.action = 'bill';
      payload.type = parsed.postType === 'line' ? 'line' : 'adsl';
      payload.amount = String(baseAmount);
    } else {
      payload.action = 'bill';
      payload.amount = String(baseAmount);
    }

    let providerOk = false;
    let providerPending = false;
    let providerDesc = '';
    let providerRes = null;
    try {
      const yRes = await handleYrbsoTelecom(payload);
      providerRes = yRes;
      const provJson = yRes?.data || {};
      const code = String(provJson.resultCode ?? '');
      providerDesc = String(provJson.resultDesc || provJson.message || '');
      providerOk = code === '0';
      providerPending = code === '1' || code === '2' || code === '100' || providerDesc.includes('قيد');
    } catch (e) {
      providerPending = true;
      providerDesc = e.message || 'تم إرسال الطلب وجاري التحقق من حالته لدى المزود';
    }

    const itemCat = parsed.isPackage
      ? (parsed.isBalanceActivation
          ? (catalogPkgInfo.name ? `${catalogPkgInfo.name} (من الرصيد)` : 'تفعيل باقة من الرصيد')
          : (catalogPkgInfo.name || parsed.itemCategory || 'باقة'))
      : (parsed.itemCategory || 'رصيد');
    const opName = parsed.opName || parsed.label;
    const opTitle = 'سداد فاتورة';

    const isTopUpDeliveredOnly =
      !providerOk &&
      !providerPending &&
      (topupDelivered || providerRes?.data?.topUpDelivered === true);

    if (isTopUpDeliveredOnly) {
      const deliveredAmt = topupDeliveredAmount || Number(providerRes?.data?.deliveredAmount || baseAmount || 0);
      const deliveredMsg = `تم تسديد الرصيد (${deliveredAmt} ر.ي) للرقم ${parsed.target} بنجاح، لكن تعذر تفعيل الباقة: ${providerDesc || 'الرصيد المتبقي غير كافٍ'}.`;
      const deliveredTx = {
        id: transid,
        transid,
        t: opTitle,
        op: opName,
        rateServiceKey: parsed.isNorth ? 'yemen_mobile_north' : 'yemen_mobile_balance',
        net: parsed.label,
        cat: itemCat,
        a: totalRequiredAmount,
        pb: prevBalance,
        nb: newBalance,
        d: yemenIsoNow(),
        s: 'completed',
        r: 'جاهز',
        readiness: 'جاهز',
        ph: parsed.target,
        solfaAmount: effectiveSolfa > 0 ? effectiveSolfa : null,
        note: deliveredMsg,
      };
      await appendUserHistory(user.uid, deliveredTx, token);
      await recordCommissionEntryIfEligible(user.uid, deliveredTx, token).catch(() => null);
      await appendAdminOfflineLog({
        senderPhone,
        rawCode,
        service: `${parsed.label} - ${itemCat}`,
        target: parsed.target,
        amount: totalRequiredAmount,
        success: true,
        pending: false,
        reason: deliveredMsg,
        time: yemenReadableNow(),
        transid,
      }, token);
      await dispatchSmsViaAdmin({
        templateKey: 'offline_success',
        phone: senderPhone,
        customMessage: deliveredMsg,
      }).catch(() => null);
      return res.status(200).json({ success: true, topUpDelivered: true, message: deliveredMsg });
    }

    if (!providerOk && !providerPending) {
      if (totalRequiredAmount > 0) {
        await fsSetDoc(`users/${user.uid}`, { balance: prevBalance }, token, ['balance']);
      }
      await appendUserHistory(user.uid, {
        id: transid,
        t: opTitle,
        op: opName,
        rateServiceKey: commissionRateKey,
        net: parsed.label,
        cat: itemCat,
        a: totalRequiredAmount,
        pb: prevBalance,
        nb: prevBalance,
        d: yemenIsoNow(),
        s: 'failed',
        r: 'غير جاهز',
        ph: parsed.target,
        note: `${parsed.label} - ${itemCat} - ${parsed.target} (${providerDesc || 'فشل التنفيذ'})`,
      }, token);
      await appendAdminOfflineLog({
        senderPhone,
        rawCode,
        service: `${parsed.label} - ${itemCat}`,
        target: parsed.target,
        amount: totalRequiredAmount,
        success: false,
        pending: false,
        reason: providerDesc || 'فشل من المزود (تم إرجاع المبلغ)',
        time: yemenReadableNow(),
        transid,
      }, token);
      await dispatchSmsViaAdmin({
        templateKey: 'offline_failed',
        phone: senderPhone,
        customMessage: `تعذر تسديد ${parsed.label} للرقم ${parsed.target}. ${providerDesc} (تم إرجاع المبلغ لرصيدك).`,
      }).catch(() => null);
      return res.status(200).json({ success: false, refunded: true, error: providerDesc });
    }

    const txStatus = providerPending ? 'pending' : 'completed';
    const txReadiness = providerPending ? 'قيد الانتظار' : 'جاهز';

    const finalSmsTx = {
      id: transid,
      transid,
      t: opTitle,
      op: opName,
      rateServiceKey: commissionRateKey,
      net: parsed.label,
      cat: itemCat,
      a: totalRequiredAmount,
      pb: prevBalance,
      nb: newBalance,
      d: yemenIsoNow(),
      s: txStatus,
      r: txReadiness,
      readiness: txReadiness,
      ph: parsed.target,
      solfaAmount: effectiveSolfa > 0 ? effectiveSolfa : null,
      note: `${parsed.label} - ${itemCat} - ${parsed.target}`,
    };
    await appendUserHistory(user.uid, finalSmsTx, token);
    if (!providerPending) {
      await recordCommissionEntryIfEligible(user.uid, finalSmsTx, token).catch(() => null);
    }
    await appendAdminOfflineLog({
      senderPhone,
      rawCode,
      service: `${parsed.label} - ${itemCat}`,
      target: parsed.target,
      amount: totalRequiredAmount,
      success: true,
      pending: providerPending,
      reason: providerPending ? 'قيد الانتظار' : 'تم التسديد بنجاح',
      time: yemenReadableNow(),
      newBalance,
      transid,
    }, token);

    if (providerPending) {
      await dispatchSmsViaAdmin({
        templateKey: 'telecom_payment',
        phone: senderPhone,
        customMessage: `ستار موبايل | طلبك قيد التنفيذ لمبلغ ${totalRequiredAmount} ريال للرقم ${parsed.target}. رصيدك الحالي: ${newBalance} ريال.`,
      }).catch(() => null);
    } else {
      const successSms = parsed.isBalanceActivation
        ? (totalRequiredAmount > 0
          ? `ستار موبايل | تم تفعيل الباقة عبر الرصيد بنجاح (خصم تكملة ${totalRequiredAmount} ريال${effectiveSolfa > 0 ? ` شاملة سلفة ${effectiveSolfa}` : ''})\nتـ : ${parsed.target} رصيدك الحالي: ${newBalance} ريال.`
          : `ستار موبايل | تم تفعيل الباقة من رصيد الرقم ${parsed.target} بنجاح بدون خصم من محفظتك. رصيدك الحالي: ${newBalance} ريال.`)
        : (effectiveSolfa > 0
          ? `ستار موبايل | تم تسديد باقة بمبلغ ${calculatedBase} ريال + سلفة ${effectiveSolfa} ريال بنجاح\nتـ : ${parsed.target} رصيدك الحالي: ${newBalance} ريال.`
          : `ستار موبايل | تم تسديد مبلغ ${totalRequiredAmount} ريال بنجاح\nتـ : ${parsed.target} رصيدك الحالي: ${newBalance} ريال.`);
      await dispatchSmsViaAdmin({
        templateKey: 'telecom_payment',
        phone: senderPhone,
        customMessage: successSms,
        vars: {
          amount: totalRequiredAmount,
          phone: parsed.target,
          balance: newBalance,
        },
      }).catch(() => null);
    }

    return res.status(200).json({
      success: true,
      pending: providerPending,
      transid,
      service: parsed.label,
      target: parsed.target,
      amount: totalRequiredAmount,
      solfa: liveSolfa,
      newBalance,
    });
  } catch (err) {
    console.error('[offline-payment] Error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
}
