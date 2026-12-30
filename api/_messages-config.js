import crypto from 'crypto';
import { getFirebaseConfig, getFcmConfig } from './_env.js';
import { collectUserFcmTokens } from './_notify.js';

const CACHE_TTL_MS = 180 * 1000;
let cachedConfig = null;
let cachedAtMs = 0;
let cachedToken = null;
let cachedTokenExpiry = 0;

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

function decodeFirestoreFields(fields = {}) {
  return Object.fromEntries(
    Object.entries(fields).map(([k, v]) => [k, decodeFirestoreValue(v)])
  );
}

function toFsValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val)
      ? { integerValue: String(val) }
      : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFsValue) } };
  }
  if (val instanceof Date) {
    return { timestampValue: val.toISOString() };
  }
  if (typeof val === 'object') {
    return {
      mapValue: {
        fields: Object.fromEntries(
          Object.entries(val).map(([k, v]) => [k, toFsValue(v)])
        ),
      },
    };
  }
  return { stringValue: String(val) };
}

export async function getGoogleCloudAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && now < cachedTokenExpiry - 300) {
    return cachedToken;
  }
  const fcm = getFcmConfig();
  if (!fcm.clientEmail || !fcm.privateKey) return '';
  const b64url = (v) =>
    Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
  const header = b64url({ alg: 'RS256', typ: 'JWT' });
  const claim = b64url({
    iss: fcm.clientEmail,
    scope:
      'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  });
  const data = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(data);
  const jwt = `${data}.${signer.sign(fcm.privateKey, 'base64url')}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  if (!res.ok) return '';
  const tokenData = await res.json();
  cachedToken = tokenData.access_token || '';
  cachedTokenExpiry = now + (tokenData.expires_in || 3600);
  return cachedToken;
}

export async function getMessagesConfig({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedConfig && now - cachedAtMs < CACHE_TTL_MS) {
    return cachedConfig;
  }
  try {
    const accessToken = await getGoogleCloudAccessToken();
    if (!accessToken) return cachedConfig || {};
    const { baseUrl } = getFirebaseConfig();
    const res = await fetch(`${baseUrl}/Lineage/app_config`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return cachedConfig || {};
    const doc = await res.json();
    const decoded = decodeFirestoreFields(doc.fields || {});
    cachedConfig =
      decoded.messages_config && typeof decoded.messages_config === 'object'
        ? decoded.messages_config
        : {};
    cachedAtMs = now;
    return cachedConfig;
  } catch (_) {
    return cachedConfig || {};
  }
}

export function shortenProviderError(raw) {
  let text = String(raw || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  if (/error\s*desc\s*:/i.test(text)) {
    const parts = text.split(/error\s*desc\s*:/i).map((s) => s.trim()).filter(Boolean);
    const last = (parts[parts.length - 1] || '')
      .replace(/error\s*code\s*:\s*\d+/gi, '')
      .replace(/خطأ من نظام المزود\.?/g, '')
      .replace(/^تعذر التنفيذ\s*[:\-]?\s*/g, '')
      .trim();
    if (last) return last;
  }
  text = text
    .replace(/error\s*code\s*:\s*\d+/gi, '')
    .replace(/(خطأ من نظام المزود\.?\s*)+/g, '')
    .replace(/(تعذر التنفيذ\s*[:\-]?\s*)+/g, '')
    .replace(/^[\s\-:\.]+/, '')
    .trim();
  return text || 'فشلت العملية لدى المزود';
}

export function applyProviderErrorRules(rawMessage, rules = []) {
  const msg = String(rawMessage || '').trim();
  if (!msg) return msg;
  if (!Array.isArray(rules) || rules.length === 0) return shortenProviderError(msg);
  const lower = msg.toLowerCase();
  for (const rule of rules) {
    if (!rule || rule.enabled === false) continue;
    const pattern = String(rule.pattern || '').trim();
    const replacement = String(rule.replacement || '').trim();
    if (!pattern || !replacement) continue;
    const matchType = String(rule.matchType || 'contains').toLowerCase();
    if (matchType === 'exact') {
      if (lower === pattern.toLowerCase()) return replacement;
    } else if (matchType === 'regex') {
      try {
        if (new RegExp(pattern, 'i').test(msg)) return replacement;
      } catch (_) {}
    } else {
      if (lower.includes(pattern.toLowerCase())) return replacement;
    }
  }
  return shortenProviderError(msg);
}

export function interpolateTemplate(text, vars = {}) {
  let out = String(text || '');
  for (const [k, v] of Object.entries(vars)) {
    out = out.split(`{${k}}`).join(v === undefined || v === null ? '' : String(v));
  }
  return out;
}

export function resolveNotificationTemplate(
  msgCfg,
  templateKey,
  vars = {},
  fallback = { title: '', body: '', enabled: true }
) {
  const tpl = msgCfg?.notification_templates?.[templateKey];
  if (tpl && tpl.enabled === false) {
    return { enabled: false, title: '', body: '' };
  }
  const titleTpl =
    typeof tpl?.title === 'string' && tpl.title.trim()
      ? tpl.title
      : fallback.title;
  const bodyTpl =
    typeof tpl?.body === 'string' && tpl.body.trim()
      ? tpl.body
      : fallback.body;
  return {
    enabled: true,
    title: interpolateTemplate(titleTpl, vars).trim(),
    body: interpolateTemplate(bodyTpl, vars).trim(),
  };
}

export async function dispatchMatchingServiceNotifications({
  uid,
  serviceKey,
  trigger,
  vars = {},
  transid = '',
  fcmToken = '',
} = {}) {
  if (!uid || !trigger) return;
  try {
    const msgCfg = await getMessagesConfig();
    const rules = Array.isArray(msgCfg?.service_notifications)
      ? msgCfg.service_notifications
      : [];
    const normalizedService = String(serviceKey || '').trim().toLowerCase();
    const matches = rules.filter((r) => {
      if (!r || r.enabled === false) return false;
      if (String(r.trigger || '') !== trigger) return false;
      const target = String(r.serviceKey || 'all').trim().toLowerCase();
      return target === 'all' || (normalizedService && target === normalizedService);
    });
    if (matches.length === 0) return;

    const accessToken = await getGoogleCloudAccessToken();
    if (!accessToken) return;
    const { baseUrl } = getFirebaseConfig();
    const fcm = getFcmConfig();

    let resolvedTokens = collectUserFcmTokens(fcmToken);
    if (!resolvedTokens.length) {
      const userRes = await fetch(`${baseUrl}/users/${encodeURIComponent(uid)}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (userRes.ok) {
        const userDoc = await userRes.json();
        resolvedTokens = collectUserFcmTokens(userDoc.fields);
      }
    }

    const toStore = [];
    for (const rule of matches) {
      const title = interpolateTemplate(rule.title, vars).trim();
      const body = interpolateTemplate(rule.body, vars).trim();
      if (!title && !body) continue;

      if (resolvedTokens.length && fcm.projectId) {
        await Promise.all(
          resolvedTokens.map((tok) =>
            fetch(
              `https://fcm.googleapis.com/v1/projects/${fcm.projectId}/messages:send`,
              {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${accessToken}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  message: {
                    token: tok,
                    notification: { title, body },
                    android: {
                      priority: 'HIGH',
                      notification: {
                        channel_id: 'starmobile_notifications_channel',
                        icon: 'ic_notification',
                        sound: 'default',
                        notification_priority: 'PRIORITY_MAX',
                        click_action: 'FLUTTER_NOTIFICATION_CLICK',
                      },
                    },
                    data: {
                      title,
                      body,
                      type: 'service_notification',
                      transid: String(transid || ''),
                      click_action: 'FLUTTER_NOTIFICATION_CLICK',
                    },
                  },
                }),
              }
            ).catch(() => null)
          )
        );
      }

      if (rule.storeInApp !== false) {
        const yemenIso = new Date(Date.now() + 3 * 60 * 60 * 1000)
          .toISOString()
          .replace('Z', '+03:00');
        toStore.push({
          id: `sn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          title,
          body,
          type: 'service_notification',
          transid: String(transid || ''),
          isRead: false,
          createdAt: yemenIso,
        });
      }
    }

    if (toStore.length > 0) {
      const notifUrl = `${baseUrl}/users/${encodeURIComponent(uid)}/notifications/${encodeURIComponent(uid)}`;
      const existingRes = await fetch(notifUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      let existingList = [];
      if (existingRes.ok) {
        const existingDoc = await existingRes.json();
        const parsed = decodeFirestoreValue(existingDoc.fields?.notifications);
        if (Array.isArray(parsed)) existingList = parsed;
      }
      const updatedList = [...toStore, ...existingList].slice(0, 35);
      const unreadCount = updatedList.filter((n) => n && n.isRead !== true).length;
      const params = ['userId', 'notifications', 'unreadCount', 'updatedAt']
        .map((f) => `updateMask.fieldPaths=${f}`)
        .join('&');
      await fetch(`${notifUrl}?${params}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fields: {
            userId: { stringValue: uid },
            notifications: toFsValue(updatedList),
            unreadCount: { integerValue: String(unreadCount) },
            updatedAt: { stringValue: new Date().toISOString() },
          },
        }),
      }).catch(() => null);
    }
  } catch (e) {
    console.warn('[ServiceNotifications Error]:', e?.message || e);
  }
}

export async function sendCustomerPushAndRecord({
  uid,
  fcmToken = '',
  title,
  body,
  type = 'operation_status',
  transid = '',
  storeInApp = true,
} = {}) {
  if (!uid || (!title && !body)) return;
  try {
    const accessToken = await getGoogleCloudAccessToken();
    if (!accessToken) return;
    const { baseUrl } = getFirebaseConfig();
    const fcm = getFcmConfig();

    let resolvedTokens = collectUserFcmTokens(fcmToken);
    if (!resolvedTokens.length) {
      const userRes = await fetch(`${baseUrl}/users/${encodeURIComponent(uid)}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (userRes.ok) {
        const userDoc = await userRes.json();
        resolvedTokens = collectUserFcmTokens(userDoc.fields);
      }
    }

    if (resolvedTokens.length && fcm.projectId) {
      await Promise.all(
        resolvedTokens.map((tok) =>
          fetch(
            `https://fcm.googleapis.com/v1/projects/${fcm.projectId}/messages:send`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                message: {
                  token: tok,
                  notification: { title: String(title || '').trim(), body: String(body || '').trim() },
                  android: {
                    priority: 'HIGH',
                    notification: {
                      channel_id: 'starmobile_notifications_channel',
                      tag: `alqahoum_tx_${transid || Date.now()}`,
                      icon: 'ic_notification',
                      sound: 'default',
                      notification_priority: 'PRIORITY_MAX',
                      click_action: 'FLUTTER_NOTIFICATION_CLICK',
                    },
                  },
                  data: {
                    title: String(title || '').trim(),
                    body: String(body || '').trim(),
                    type,
                    transid: String(transid || ''),
                    click_action: 'FLUTTER_NOTIFICATION_CLICK',
                  },
                },
              }),
            }
          ).catch(() => null)
        )
      );
    }

    if (storeInApp) {
      const notifUrl = `${baseUrl}/users/${encodeURIComponent(uid)}/notifications/${encodeURIComponent(uid)}`;
      const existingRes = await fetch(notifUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      let existingList = [];
      if (existingRes.ok) {
        const existingDoc = await existingRes.json();
        const parsed = decodeFirestoreValue(existingDoc.fields?.notifications);
        if (Array.isArray(parsed)) existingList = parsed;
      }
      const yemenIso = new Date(Date.now() + 3 * 60 * 60 * 1000)
        .toISOString()
        .replace('Z', '+03:00');
      const updatedList = [
        {
          id: `n_${Date.now()}`,
          title: String(title || '').trim(),
          body: String(body || '').trim(),
          type,
          transid: String(transid || ''),
          isRead: false,
          createdAt: yemenIso,
        },
        ...existingList,
      ].slice(0, 35);
      const unreadCount = updatedList.filter((n) => n && n.isRead !== true).length;
      const params = ['userId', 'notifications', 'unreadCount', 'updatedAt']
        .map((f) => `updateMask.fieldPaths=${f}`)
        .join('&');
      await fetch(`${notifUrl}?${params}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fields: {
            userId: { stringValue: uid },
            notifications: toFsValue(updatedList),
            unreadCount: { integerValue: String(unreadCount) },
            updatedAt: { stringValue: new Date().toISOString() },
          },
        }),
      }).catch(() => null);
    }
  } catch (e) {
    console.warn('[sendCustomerPushAndRecord Error]:', e?.message || e);
  }
}
