import crypto from 'crypto';
import { getFirebaseConfig, getFcmConfig } from './_env.js';
import {
  verifyFirebaseIdToken,
  signOtpResetToken,
  verifyOtpResetToken,
} from './_auth.js';
import { dispatchSmsViaAdmin } from './sms-gateway.js';
import { getMessagesConfig, resolveNotificationTemplate } from './_messages-config.js';
import { collectUserFcmTokens, sendUserDeviceNotification } from './_notify.js';

const FIREBASE_CONFIG = getFirebaseConfig();
const FCM_CONFIG = getFcmConfig();

let cachedToken = null;
let cachedTokenExp = 0;

async function getGoogleAccessToken() {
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

  const b64url = (obj) =>
    Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)).toString(
      'base64url'
    );
  const data = `${b64url(header)}.${b64url(claim)}`;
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

  if (!res.ok) {
    throw new Error(`OAuth failed: ${res.status} ${await res.text()}`);
  }

  const tokenData = await res.json();
  cachedToken = tokenData.access_token;
  cachedTokenExp = now + (tokenData.expires_in || 3600);
  return cachedToken;
}

function toFsValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (val instanceof Date) return { timestampValue: val.toISOString() };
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

function fromFsValue(val) {
  if (!val || typeof val !== 'object') return null;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('timestampValue' in val) return val.timestampValue;
  if ('stringValue' in val) return val.stringValue;
  if ('arrayValue' in val) return (val.arrayValue?.values || []).map(fromFsValue);
  if ('mapValue' in val) return fromFsFields(val.mapValue?.fields || {});
  return null;
}

function fromFsFields(fields = {}) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = fromFsValue(v);
  }
  return out;
}

async function getDoc(accessToken, docPath) {
  const res = await fetch(`${FIREBASE_CONFIG.baseUrl}/${docPath}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`getDoc failed (${docPath}): ${res.status} ${await res.text()}`);
  }
  const json = await res.json();
  return fromFsFields(json.fields || {});
}

async function patchDoc(accessToken, docPath, dataObj, updateMaskFields = null) {
  const fields = {};
  for (const [k, v] of Object.entries(dataObj)) {
    if (v !== undefined) fields[k] = toFsValue(v);
  }
  let url = `${FIREBASE_CONFIG.baseUrl}/${docPath}`;
  if (Array.isArray(updateMaskFields) && updateMaskFields.length > 0) {
    const params = updateMaskFields
      .map((f) => `updateMask.fieldPaths=${encodeURIComponent(f)}`)
      .join('&');
    url += `?${params}`;
  }
  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) {
    throw new Error(`patchDoc failed (${docPath}): ${res.status} ${await res.text()}`);
  }
  return res.json();
}

async function createDoc(accessToken, collectionPath, dataObj) {
  const fields = {};
  for (const [k, v] of Object.entries(dataObj)) {
    if (v !== undefined) fields[k] = toFsValue(v);
  }
  const res = await fetch(`${FIREBASE_CONFIG.baseUrl}/${collectionPath}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) {
    throw new Error(`createDoc failed (${collectionPath}): ${res.status}`);
  }
}

function maskPhone(phone) {
  const digits = String(phone || '').replace(/[^\d]/g, '');
  if (digits.length < 5) return digits;
  return `${digits.slice(0, 2)}*****${digits.slice(-2)}`;
}

async function sendPrimaryLoginPush(accessToken, fcmTokenOrList, bodyText) {
  const tokens = collectUserFcmTokens(fcmTokenOrList);
  if (!tokens.length) {
    return false;
  }
  const sendUrl = `https://fcm.googleapis.com/v1/projects/${FCM_CONFIG.projectId}/messages:send`;
  const tag = `alqahoum_login_${Date.now()}`;
  const title = 'تطبيق ستار موبايل';

  const results = await Promise.all(
    tokens.map(async (tok) => {
      try {
        const res = await fetch(sendUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            message: {
              token: tok,
              notification: {
                title,
                body: bodyText,
              },
              android: {
                priority: 'HIGH',
                notification: {
                  channel_id: 'starmobile_notifications_channel',
                  tag,
                  icon: 'ic_notification',
                  sound: 'default',
                  notification_priority: 'PRIORITY_MAX',
                  default_sound: true,
                  default_vibrate_timings: true,
                  visibility: 'PUBLIC',
                  click_action: 'FLUTTER_NOTIFICATION_CLICK',
                },
              },
              data: {
                title,
                body: bodyText,
                type: 'security_login_alert',
                tag,
                click_action: 'FLUTTER_NOTIFICATION_CLICK',
              },
            },
          }),
        });
        return res.ok;
      } catch (_) {
        return false;
      }
    })
  );
  return results.some(Boolean);
}

async function handleNotifyLogin(uid, body) {
  const accessToken = await getGoogleAccessToken();
  const userData = await getDoc(accessToken, `users/${uid}`);
  if (!userData) {
    return { ok: false, error: 'الحساب غير موجود.' };
  }

  const os = String(body.os || '').trim();
  const model = String(body.model || '').trim();
  const deviceLabel = [os, model].filter(Boolean).join('; ') || 'جهاز غير معروف';

  const msgCfg = await getMessagesConfig();
  const loginTpl = resolveNotificationTemplate(
    msgCfg,
    'security_login_alert',
    { deviceLabel },
    {
      title: 'تنبيه دخول للحساب',
      body:
        `دخول للحساب الخاص بك بواسطة: ${deviceLabel}\n` +
        `إذا لم يكن أنت، قم بتغيير كلمة المرور الخاصة بالحساب، أو تواصل مع الإدارة.`,
    }
  );
  if (!loginTpl.enabled) {
    return { ok: true, fcmSent: false };
  }
  const alertTitle = loginTpl.title;
  const alertBody = loginTpl.body;

  const fcmSent = await sendPrimaryLoginPush(
    accessToken,
    collectUserFcmTokens(userData),
    alertBody
  );

  try {
    const notifDocPath = `users/${uid}/notifications/${uid}`;
    const existing = await getDoc(accessToken, notifDocPath);
    const existingList = Array.isArray(existing?.notifications)
      ? existing.notifications
      : [];
    const notification = {
      id: `n_${Date.now()}`,
      title: alertTitle,
      body: alertBody,
      type: 'security_login_alert',
      isRead: false,
      createdAt: new Date(Date.now() + 3 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, -1),
    };
    const updatedList = [notification, ...existingList].slice(0, 35);
    await patchDoc(accessToken, notifDocPath, {
      userId: uid,
      notifications: updatedList,
      unreadCount: updatedList.filter((item) => item.isRead !== true).length,
      updatedAt: new Date(),
    });
  } catch (_) {}

  return { ok: true, fcmSent };
}

async function handleSendDeviceOtp(uid) {
  const accessToken = await getGoogleAccessToken();
  const userData = await getDoc(accessToken, `users/${uid}`);
  if (!userData) {
    return { status: 404, ok: false, error: 'بيانات الحساب غير موجودة.' };
  }

  const phone = String(userData.phoneNumber || userData.phone || '').trim();
  if (phone.length < 8) {
    return {
      status: 400,
      ok: false,
      error: 'لا يوجد رقم هاتف مسجل في هذا الحساب لإرسال رمز التحقق.',
    };
  }

  const code = String(100000 + Math.floor(Math.random() * 900000));
  const smsRes = await dispatchSmsViaAdmin({
    templateKey: 'device_verify_otp',
    phone,
    vars: { code },
    accessToken,
  });

  if (!smsRes?.success) {
    return {
      status: 500,
      ok: false,
      error: 'تعذر إرسال رسالة التحقق النصية حالياً، يرجى المحاولة أو التواصل مع الإدارة.',
    };
  }

  const otpToken = signOtpResetToken({ phone, code });
  return {
    status: 200,
    ok: true,
    otpToken,
    maskedPhone: maskPhone(phone),
  };
}

async function handleVerifyDeviceOtp(uid, body) {
  const code = String(body.code || '').trim();
  const otpToken = String(body.otpToken || '').trim();
  const deviceId = String(body.deviceId || '').trim();
  const hardwareId = String(body.hardwareId || '').trim().toLowerCase();
  const model = String(body.model || 'جهاز جوال').trim();
  const os = String(body.os || 'Android').trim();

  if (!code || !otpToken || !deviceId) {
    return { status: 400, ok: false, error: 'بيانات التحقق غير مكتملة.' };
  }

  const accessToken = await getGoogleAccessToken();
  const userData = await getDoc(accessToken, `users/${uid}`);
  if (!userData) {
    return { status: 404, ok: false, error: 'بيانات الحساب غير موجودة.' };
  }

  const phone = String(userData.phoneNumber || userData.phone || '').trim();
  const valid = verifyOtpResetToken({ token: otpToken, phone, code });
  if (!valid) {
    return {
      status: 400,
      ok: false,
      error: 'رمز التحقق غير صحيح أو منتهي الصلاحية.',
    };
  }

  const devicesDocPath = `users/${uid}/user_devices/${uid}`;
  const devicesDoc = await getDoc(accessToken, devicesDocPath);
  const devices = Array.isArray(devicesDoc?.devices)
    ? [...devicesDoc.devices]
    : [];

  const nowMs = Date.now();
  let updated = false;
  for (let i = 0; i < devices.length; i++) {
    const d = devices[i];
    if (!d || typeof d !== 'object') continue;
    const dHw = String(d.hardwareId || '').toLowerCase().trim();
    if (
      d.deviceId === deviceId ||
      (hardwareId && hardwareId !== 'unknown_hardware' && dHw === hardwareId)
    ) {
      if (d.status === 'blocked') {
        return {
          status: 403,
          ok: false,
          error: 'هذا الجهاز محظور من الإدارة ولا يمكن تفعيله.',
        };
      }
      devices[i] = {
        ...d,
        deviceId,
        hardwareId: hardwareId || d.hardwareId || '',
        model,
        os,
        status: 'approved',
        verifiedVia: 'sms_otp',
        lastActive: nowMs,
      };
      updated = true;
      break;
    }
  }

  if (!updated) {
    devices.push({
      deviceId,
      hardwareId,
      model,
      os,
      isPrimary: devices.length === 0,
      status: 'approved',
      verifiedVia: 'sms_otp',
      lastActive: nowMs,
    });
  }

  await patchDoc(
    accessToken,
    devicesDocPath,
    { devices, updatedAt: new Date() },
    ['devices', 'updatedAt']
  );

  await patchDoc(
    accessToken,
    `users/${uid}`,
    { mustVerifyAccount: false },
    ['mustVerifyAccount']
  );

  const msgCfg = await getMessagesConfig();
  const devTpl = resolveNotificationTemplate(
    msgCfg,
    'device_approved_sms',
    { deviceId },
    {
      title: 'تم تفعيل جهازك بنجاح',
      body: 'تم تأكيد جهازك عبر رمز التحقق النصي بنجاح، يمكنك الآن استخدام حسابك بأمان.',
    }
  );
  if (devTpl.enabled !== false) {
    await sendUserDeviceNotification({
      accessToken,
      projectId: FIREBASE_CONFIG.projectId,
      firestoreBase: FIREBASE_CONFIG.baseUrl,
      uid,
      title: devTpl.title,
      body: devTpl.body,
      type: 'device_approved',
      data: { deviceId, approvedBy: 'sms' },
    });
  }

  return { status: 200, ok: true, approved: true };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  try {
    const authUser = await verifyFirebaseIdToken(req);
    if (!authUser?.uid) {
      return res.status(401).json({
        ok: false,
        error: 'غير مصرح. يرجى تسجيل الدخول أولاً.',
      });
    }

    const body =
      typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const action = String(body.action || '').trim();

    if (action === 'notify_login') {
      const result = await handleNotifyLogin(authUser.uid, body);
      return res.status(200).json(result);
    }
    if (action === 'send_device_otp') {
      const result = await handleSendDeviceOtp(authUser.uid);
      return res.status(result.status || 200).json(result);
    }
    if (action === 'verify_device_otp') {
      const result = await handleVerifyDeviceOtp(authUser.uid, body);
      return res.status(result.status || 200).json(result);
    }

    return res.status(400).json({ ok: false, error: 'إجراء غير مدعوم.' });
  } catch (err) {
    console.error('[device-auth] Error:', err);
    return res.status(500).json({
      ok: false,
      error: 'حدث خطأ داخلي في الخادم.',
    });
  }
}
