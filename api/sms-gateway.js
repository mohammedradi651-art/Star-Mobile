import crypto from 'crypto';
import { getFirebaseConfig, getFcmConfig } from './_env.js';
import { verifyFirebaseIdToken, isAdminAuthorized, signOtpResetToken } from './_auth.js';

const { projectId: FIREBASE_PROJECT_ID, baseUrl: FIRESTORE_BASE } = getFirebaseConfig();
const FCM_CONFIG = getFcmConfig();

export const DEFAULT_SMS_TEMPLATES = {
  signup_otp: {
    enabled: true,
    label: 'رمز التحقق — إنشاء حساب جديد',
    text: 'رمز التحقق الخاص بك هو: {code}\nيرجى عدم مشاركة الرمز مع أي شخص',
  },
  forgot_otp: {
    enabled: true,
    label: 'رمز التحقق — نسيت كلمة السر',
    text: 'رمز التحقق الخاص بك هو: {code}\nيرجى عدم مشاركة الرمز مع أي شخص',
  },
  device_verify_otp: {
    enabled: true,
    label: 'رمز التحقق — تأكيد جهاز جديد',
    text: 'رمز التحقق الخاص بك هو: {code}\nيرجى عدم مشاركة الرمز مع أي شخص',
  },
  agent_enabled: {
    enabled: false,
    label: 'تفعيل خدمة الوكيل',
    text: 'تم تفعيل صلاحية الوكيل ونظام العمولات المتقدم لحسابك، يمكنك الآن متابعة النسب وعمولاتك اليومية والشهرية من التطبيق',
  },
  agent_disabled: {
    enabled: false,
    label: 'إلغاء خدمة الوكيل',
    text: 'تم إلغاء تفعيل صلاحية الوكيل ونظام العمولات المتقدم من حسابك، للمزيد من التفاصيل يرجى التواصل مع الإدارة',
  },
  telecom_payment: {
    enabled: true,
    label: 'تسديدات الاتصالات (عند التفعيل بالرسائل)',
    text: 'ستار موبايل | تم تسديد مبلغ {amount} ريال بنجاح\nتـ : {phone} رصيدك الحالي: {balance} ريال.',
  },
  transfer_sender: {
    enabled: false,
    label: 'تحويل لمشترك — رسالة المُحوِّل',
    text: 'تم تحويل مبلغ {amount} ريال بنجاح إلى المشترك {name}\nرصيدك الحالي: {balance} ريال',
  },
  transfer_receiver: {
    enabled: false,
    label: 'تحويل لمشترك — رسالة المستلِم',
    text: 'تم إيداع مبلغ {amount} ريال في حسابكم من {name} بنجاح.\nرصيدكم الحالي: {balance} ريال.',
  },
  network_card: {
    enabled: true,
    label: 'شراء كرت شبكة (عند إدخال رقم هاتف)',
    text: 'تم شراء كرت {network} بنجاح، رقم الكرت: {card}، قيمة الكرت: {amount} ريال',
  },
  admin_credit: {
    enabled: false,
    label: 'إضافة رصيد من لوحة التحكم',
    text: 'ستار موبايل | تم إيداع مبلغ {amount} ريال يمني إلى حسابكم بواسطة الإدارة، رصيدكم الحالي: {balance} ريال.',
  },
  deposit_approved: {
    enabled: false,
    label: 'تغذية الحساب (إيداع مباشر أو موافقة الإدارة)',
    text: 'تم إيداع مبلغ {amount} ريال يمني إلى حسابكم عبر {bank} بنجاح، رصيدكم الحالي: {balance} ريال.',
  },
};

let cachedToken = null;
let cachedTokenExp = 0;
let cachedTemplates = null;
let cachedTemplatesAt = 0;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

async function getAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && now < cachedTokenExp - 300) {
    return cachedToken;
  }
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: FCM_CONFIG.clientEmail,
    scope:
      'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  };
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const data = `${b64(header)}.${b64(claim)}`;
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
  if (!res.ok) throw new Error(`OAuth failed: ${res.status}`);
  const json = await res.json();
  cachedToken = json.access_token;
  cachedTokenExp = now + (json.expires_in || 3600);
  return cachedToken;
}

function fromFsValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('mapValue' in v) {
    const out = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) {
      out[k] = fromFsValue(val);
    }
    return out;
  }
  return null;
}

let templatesRefreshPromise = null;

async function fetchAndCacheTemplates(token) {
  const merged = JSON.parse(JSON.stringify(DEFAULT_SMS_TEMPLATES));
  try {
    const res = await fetch(`${FIRESTORE_BASE}/app_config/sms_templates`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    });
    if (res.ok) {
      const doc = await res.json();
      const fields = doc.fields || {};
      const remoteTemplates = fromFsValue(fields.templates) || {};
      for (const [key, val] of Object.entries(remoteTemplates)) {
        if (val && typeof val === 'object') {
          merged[key] = {
            ...(merged[key] || {}),
            enabled: val.enabled !== false,
            text: String(val.text || merged[key]?.text || ''),
          };
        }
      }
    }
  } catch (_) {}
  cachedTemplates = merged;
  cachedTemplatesAt = Date.now();
  return merged;
}

async function getTemplatesCached(token, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedTemplates && now - cachedTemplatesAt < CACHE_TTL_MS) {
    return cachedTemplates;
  }
  if (!forceRefresh) {
    if (!templatesRefreshPromise) {
      templatesRefreshPromise = fetchAndCacheTemplates(token).finally(() => {
        templatesRefreshPromise = null;
      });
    }
    if (cachedTemplates) return cachedTemplates;

    return await templatesRefreshPromise;
  }
  return fetchAndCacheTemplates(token);
}

function normalizeYemenPhone(raw) {
  let digits = String(raw || '').replace(/[^\d]/g, '');
  if (digits.startsWith('00967')) digits = digits.slice(5);
  else if (digits.startsWith('967') && digits.length > 9) digits = digits.slice(3);
  if (digits.startsWith('0') && digits.length === 10) digits = digits.slice(1);
  return digits;
}

function formatTemplateText(templateText, vars = {}) {
  let out = String(templateText || '');
  const nextVars = { ...vars };
  if (nextVars.card !== undefined && nextVars.card !== null) {
    const cards = String(nextVars.card)
      .split(/[,،\n]+|\s+-\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (cards.length >= 2) {
      const multiBlock = cards.map((c) => `الكرت : ${c}`).join('\n');
      if (/رقم\s*الكرت\s*:\s*\{card\}/.test(out)) {
        out = out.replace(/رقم\s*الكرت\s*:\s*\{card\}\s*[،,]?\s*/g, `\n${multiBlock}\n`);
      } else {
        nextVars.card = `\n${multiBlock}`;
      }
    }
  }
  for (const [k, v] of Object.entries(nextVars)) {
    const replacement = v === undefined || v === null ? '' : String(v);
    out = out.replaceAll(`{${k}}`, replacement);
  }
  return out.trim();
}

const DISABLED_SMS_TEMPLATES = new Set([
  'transfer_sender',
  'transfer_receiver',
  'deposit_approved',
  'admin_credit',
  'agent_enabled',
  'agent_disabled',
]);

export async function dispatchSmsViaAdmin({
  templateKey,
  phone,
  vars = {},
  customMessage = '',
  accessToken = null,
}) {
  if (DISABLED_SMS_TEMPLATES.has(String(templateKey || '').trim())) {
    return { success: false, skipped: true, reason: 'template_disabled' };
  }
  const to = normalizeYemenPhone(phone);
  if (!to || to.length < 8) {
    return { success: false, skipped: true, reason: 'invalid_phone' };
  }

  const token = accessToken || (await getAccessToken());
  const templates = await getTemplatesCached(token);
  const tpl = templates[templateKey];

  if (tpl && tpl.enabled === false) {
    return { success: false, skipped: true, reason: 'template_disabled' };
  }

  const message = customMessage
    ? String(customMessage).trim()
    : formatTemplateText(tpl?.text || '', vars);

  if (!message) {
    return { success: false, skipped: true, reason: 'empty_message' };
  }

  const sendUrl = `https://fcm.googleapis.com/v1/projects/${FCM_CONFIG.projectId}/messages:send`;
  const requestId = `sms_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const queueUrl = `${FIRESTORE_BASE}/sms_queue?documentId=${encodeURIComponent(requestId)}`;

  const queuePromise = fetch(queueUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      fields: {
        requestId: { stringValue: requestId },
        templateKey: { stringValue: String(templateKey || '') },
        to: { stringValue: to },
        message: { stringValue: message },
        status: { stringValue: 'pending' },
        createdAtMs: { integerValue: String(Date.now()) },
      },
    }),
  });

  const fcmPromise = fetch(sendUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      message: {
        topic: 'sms_gateway',
        android: { priority: 'HIGH' },
        data: {
          type: 'send_sms_command',
          requestId,
          templateKey: String(templateKey || ''),
          to,
          message,
        },
      },
    }),
  });

  const [queueRes, fcmRes] = await Promise.allSettled([queuePromise, fcmPromise]);
  const queueOk = queueRes.status === 'fulfilled' && queueRes.value.ok;
  const fcmOk = fcmRes.status === 'fulfilled' && fcmRes.value.ok;

  if (!queueOk && !fcmOk) {
    const errText =
      fcmRes.status === 'fulfilled'
        ? await fcmRes.value.text()
        : String(fcmRes.reason || 'dispatch_failed');
    throw new Error(`SMS dispatch failed: ${errText}`);
  }

  return { success: true, requestId, to, message };
}

const otpRateMap = new Map();

function checkOtpRateLimit(phone) {
  const key = normalizeYemenPhone(phone);
  if (!key) return false;
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const timestamps = (otpRateMap.get(key) || []).filter((ts) => now - ts < windowMs);
  if (timestamps.length >= 4) return false;
  timestamps.push(now);
  otpRateMap.set(key, timestamps);
  return true;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-webhook-secret');
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    const token = await getAccessToken();
    const body =
      typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};

    if (req.method === 'GET' || body.action === 'get_templates') {
      const adminOk = isAdminAuthorized(req);
      const userOk = adminOk ? true : Boolean(await verifyFirebaseIdToken(req));
      if (!userOk) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
      }
      const templates = await getTemplatesCached(token, req.query?.refresh === '1');
      return res.status(200).json({ success: true, templates });
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ success: false, error: 'Method Not Allowed' });
    }

    if (body.action === 'refresh_cache') {
      if (!isAdminAuthorized(req)) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
      }
      const templates = await getTemplatesCached(token, true);
      return res.status(200).json({ success: true, refreshed: true, templates });
    }

    const templateKey = String(body.templateKey || '').trim();
    const customMessage = String(body.customMessage || '').trim();
    const isOtpTemplate =
      (templateKey === 'signup_otp' || templateKey === 'forgot_otp') &&
      !customMessage &&
      /^\d{4,6}$/.test(String(body.vars?.code || ''));

    if (!isOtpTemplate) {
      const adminOk = isAdminAuthorized(req);
      const userOk = adminOk ? true : Boolean(await verifyFirebaseIdToken(req));
      if (!userOk) {
        return res.status(401).json({ success: false, error: 'Unauthorized SMS dispatch' });
      }
    }

    const targetPhone = String(body.phone || body.to || '').trim();
    if (isOtpTemplate && !isAdminAuthorized(req) && !checkOtpRateLimit(targetPhone)) {
      return res.status(429).json({
        success: false,
        error: 'تم تجاوز الحد المسموح لطلبات رمز التحقق. يرجى المحاولة بعد دقائق.',
      });
    }

    const varsObj = body.vars && typeof body.vars === 'object' ? { ...body.vars } : {};
    let serverForgotOtp = '';
    if (templateKey === 'forgot_otp') {
      serverForgotOtp = String(crypto.randomInt(1000, 10000));
      varsObj.code = serverForgotOtp;
    }

    const result = await dispatchSmsViaAdmin({
      templateKey,
      phone: targetPhone,
      vars: varsObj,
      customMessage,
      accessToken: token,
    });

    if (result?.success && templateKey === 'forgot_otp') {
      result.otpToken = signOtpResetToken({
        phone: result.to,
        code: serverForgotOtp,
      });
    }

    return res.status(200).json(result);
  } catch (err) {
    console.error('[sms-gateway] Error:', err);
    return res.status(500).json({
      success: false,
      error: err.message || 'Internal Server Error',
    });
  }
}
