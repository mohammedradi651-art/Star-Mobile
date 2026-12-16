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
  if (!uid || !accessToken || !firestoreBase) return;

  let fcmToken = '';
  try {
    const uRes = await fetch(`${firestoreBase}/users/${encodeURIComponent(uid)}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (uRes.ok) {
      const uJson = await uRes.json();
      fcmToken = String(uJson.fields?.fcmToken?.stringValue || '').trim();
    }
  } catch (_) {}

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
      id: `n_${Date.now()}`,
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

  if (!fcmToken || !projectId) return;
  try {
    const uniqueTag = String(
      data?.tag || `${type || 'notif'}_${Date.now()}_${Math.floor(Math.random() * 1000)}`
    );
    const strData = {
      title: String(title || ''),
      body: String(body || ''),
      type: String(type || 'device_approved'),
      tag: uniqueTag,
      click_action: 'FLUTTER_NOTIFICATION_CLICK',
    };
    for (const [k, v] of Object.entries(data || {})) {
      if (v !== undefined && v !== null) strData[k] = String(v);
    }

    const fcmRes = await fetch(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token: fcmToken,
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
    );
    if (!fcmRes.ok) {
      console.warn('[_notify] FCM error:', fcmRes.status, await fcmRes.text().catch(() => ''));
    }
  } catch (e) {
    console.warn('[_notify] Failed sending FCM push:', e?.message || e);
  }
}
