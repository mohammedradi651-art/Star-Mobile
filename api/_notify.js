import crypto from 'crypto';
import { getFirebaseConfig, getFcmConfig } from './_env.js';

let _cachedNotifyToken = null;
let _cachedNotifyTokenExp = 0;

async function getDefaultNotifyContext() {
  const fb = getFirebaseConfig();
  const now = Math.floor(Date.now() / 1000);
  if (_cachedNotifyToken && now < _cachedNotifyTokenExp - 300) {
    return {
      accessToken: _cachedNotifyToken,
      projectId: fb.projectId,
      firestoreBase: fb.baseUrl,
    };
  }
  const fcm = getFcmConfig();
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: fcm.clientEmail,
    scope: 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  };
  const b64url = (obj) =>
    Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)).toString('base64url');
  const data = `${b64url(header)}.${b64url(claim)}`;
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
  if (!res.ok) return {};
  const tok = await res.json();
  _cachedNotifyToken = tok.access_token || null;
  _cachedNotifyTokenExp = now + (tok.expires_in || 3600);
  return {
    accessToken: _cachedNotifyToken,
    projectId: fb.projectId,
    firestoreBase: fb.baseUrl,
  };
}

function toFsVal(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val)
      ? { integerValue: String(val) }
      : { doubleValue: val };
  }
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map((v) => toFsVal(v)) } };
  }
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFsVal(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function collectUserFcmTokens(userDataOrFields) {
  const out = new Set();
  const add = (t) => {
    const s = String(t || '').trim();
    if (s.length >= 10) out.add(s);
  };
  if (!userDataOrFields) return [];
  if (typeof userDataOrFields === 'string') {
    add(userDataOrFields);
    return [...out];
  }
  if (Array.isArray(userDataOrFields)) {
    userDataOrFields.forEach(add);
    return [...out];
  }
  const f = userDataOrFields;
  if (f.fcmToken?.stringValue !== undefined || f.deviceTokens?.mapValue !== undefined) {
    const revoked = new Set(
      (f.revokedDeviceIds?.arrayValue?.values || []).map((v) => String(v?.stringValue || '').trim())
    );
    for (const [devId, v] of Object.entries(f.deviceTokens?.mapValue?.fields || {})) {
      if (!revoked.has(devId)) add(v?.stringValue);
    }
    add(f.fcmToken?.stringValue);
  } else {
    const revoked = new Set(
      Array.isArray(f.revokedDeviceIds) ? f.revokedDeviceIds.map((v) => String(v || '').trim()) : []
    );
    if (f.deviceTokens && typeof f.deviceTokens === 'object') {
      for (const [devId, v] of Object.entries(f.deviceTokens)) {
        if (!revoked.has(devId)) add(v);
      }
    }
    add(f.fcmToken);
  }
  return [...out];
}

function fromFsVal(val) {
  if (!val || typeof val !== 'object') return null;
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('timestampValue' in val) return val.timestampValue;
  if ('nullValue' in val) return null;
  if ('arrayValue' in val) {
    return (val.arrayValue?.values || []).map((v) => fromFsVal(v));
  }
  if ('mapValue' in val) {
    const out = {};
    const fields = val.mapValue?.fields || {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = fromFsVal(v);
    }
    return out;
  }
  return null;
}

function yemenIsoNow() {
  const d = new Date(Date.now() + 3 * 60 * 60 * 1000);
  return d.toISOString().replace('Z', '+03:00');
}

export async function sendUserDeviceNotification({
  accessToken,
  projectId,
  firestoreBase,
  uid,
  title,
  body,
  type = 'device_approved',
  data = {},
}) {
  if (!uid) return;
  if (!accessToken || !projectId || !firestoreBase) {
    try {
      const ctx = await getDefaultNotifyContext();
      accessToken = accessToken || ctx.accessToken;
      projectId = projectId || ctx.projectId;
      firestoreBase = firestoreBase || ctx.firestoreBase;
    } catch (_) {}
  }
  if (!uid || !accessToken || !firestoreBase) return;

  let fcmTokens = [];
  try {
    const uRes = await fetch(`${firestoreBase}/users/${encodeURIComponent(uid)}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (uRes.ok) {
      const uJson = await uRes.json();
      fcmTokens = collectUserFcmTokens(uJson.fields);
    }
  } catch (_) {}

  const notifId = String(
    data?.notifId || `n_${Date.now()}_${Math.floor(Math.random() * 1000)}`
  );

  try {
    const notifUrl = `${firestoreBase}/users/${encodeURIComponent(uid)}/notifications/${encodeURIComponent(uid)}`;
    let list = [];
    const nRes = await fetch(notifUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (nRes.ok) {
      const nJson = await nRes.json();
      const parsed = fromFsVal(nJson.fields?.notifications);
      if (Array.isArray(parsed)) list = parsed.filter(Boolean);
    }

    list.unshift({
      id: notifId,
      title: String(title || '').trim(),
      body: String(body || '').trim(),
      type,
      isRead: false,
      createdAt: yemenIsoNow(),
      data,
    });
    if (list.length > 35) list = list.slice(0, 35);
    const unreadCount = list.filter((n) => !n.isRead).length;

    await fetch(
      `${notifUrl}?updateMask.fieldPaths=userId&updateMask.fieldPaths=notifications&updateMask.fieldPaths=unreadCount&updateMask.fieldPaths=updatedAt`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fields: {
            userId: { stringValue: uid },
            notifications: toFsVal(list),
            unreadCount: { integerValue: String(unreadCount) },
            updatedAt: { timestampValue: new Date().toISOString() },
          },
        }),
      }
    );
  } catch (e) {
    console.warn('[_notify] Failed saving in-app notification:', e?.message || e);
  }

  if (!fcmTokens.length || !projectId) return;
  try {
    const uniqueTag = String(
      data?.tag || `${type || 'notif'}_${Date.now()}_${Math.floor(Math.random() * 1000)}`
    );
    const strData = {
      title: String(title || ''),
      body: String(body || ''),
      type: String(type || 'device_approved'),
      tag: uniqueTag,
      notifId,
      targetUid: String(uid || ''),
      click_action: 'FLUTTER_NOTIFICATION_CLICK',
    };
    for (const [k, v] of Object.entries(data || {})) {
      if (v !== undefined && v !== null) strData[k] = String(v);
    }

    await Promise.all(
      fcmTokens.map((tok) =>
        fetch(
          `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              message: {
                token: tok,
                notification: {
                  title: String(title || ''),
                  body: String(body || ''),
                },
                android: {
                  priority: 'HIGH',
                  notification: {
                    channel_id: 'starmobile_notifications_channel',
                    icon: 'ic_notification',
                    sound: 'default',
                    tag: uniqueTag,
                    notification_priority: 'PRIORITY_MAX',
                    default_sound: true,
                    default_vibrate_timings: true,
                    visibility: 'PUBLIC',
                    click_action: 'FLUTTER_NOTIFICATION_CLICK',
                  },
                },
                data: strData,
              },
            }),
          }
        ).catch(() => null)
      )
    );
  } catch (e) {
    console.warn('[_notify] Failed sending FCM push:', e?.message || e);
  }
}
