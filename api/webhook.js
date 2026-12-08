/**
 * api/webhook.js - سيرفر استقبال إشعارات وتحديثات العمليات من ستار موبايل
 * خاص بنظام وتطبيق وفاق للسداد الإلكتروني
 * 
 * الرابط على Vercel:
 * https://wefaq2.vercel.app/api/webhook
 */

import crypto from 'crypto';
import { getFirebaseConfig, getFcmConfig } from './_env.js';
import {
  verifyFirebaseIdToken,
  verifyAdminFirebaseIdToken,
  isAdminAuthorized,
  verifyOtpResetToken,
} from './_auth.js';
import { verifyBackpass, yrbsoRequest, normalizeYrbsoResponse } from './_yrbso.js';

const FIREBASE_CONFIG = getFirebaseConfig();
const FCM_CONFIG = getFcmConfig();

let cachedFcmToken = null;
let cachedFcmTokenExpiry = 0;

function yemenIsoNow() {
  const yemenMs = Date.now() + 3 * 60 * 60 * 1000;
  return new Date(yemenMs).toISOString().replace('Z', '+03:00');
}

// توليد توكن الوصول الآمن Google OAuth2 لسيرفرات FCM V1
async function getFcmAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedFcmToken && now < (cachedFcmTokenExpiry - 300)) {
    return cachedFcmToken;
  }

  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: FCM_CONFIG.clientEmail,
    scope: 'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now
  };

  const b64url = (str) => Buffer.from(typeof str === 'string' ? str : JSON.stringify(str)).toString('base64url');
  const data = `${b64url(header)}.${b64url(claim)}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(data);
  const jwt = `${data}.${signer.sign(FCM_CONFIG.privateKey, 'base64url')}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    })
  });

  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Failed to get OAuth token: ${res.status} ${txt}`);
  }

  const tokenData = await res.json();
  cachedFcmToken = tokenData.access_token;
  cachedFcmTokenExpiry = now + (tokenData.expires_in || 3600);
  return cachedFcmToken;
}

// دالة إرسال إشعار سحابي رسمي FCM V1 لهاتف العميل لإيقاظ الهاتف حتى لو كان التطبيق مغلقاً تماماً
async function sendFcmPushToUser(fcmToken, { title, body, transid, type = 'operation_status' }) {
  if (!fcmToken || typeof fcmToken !== 'string' || fcmToken.trim().length < 10) return false;
  try {
    const accessToken = await getFcmAccessToken();
    const sendUrl = `https://fcm.googleapis.com/v1/projects/${FCM_CONFIG.projectId}/messages:send`;

    const tag = `alqahoum_tx_${transid || Date.now()}`;
    const payload = {
      message: {
        token: fcmToken.trim(),
        notification: {
          title: title.trim(),
          body: body.trim()
        },
        android: {
          priority: 'HIGH',
          notification: {
            channel_id: 'wefaq_notifications_channel',
            tag: tag,
            icon: 'ic_notification',
            sound: 'default',
            notification_priority: 'PRIORITY_MAX',
            default_sound: true,
            default_vibrate_timings: true,
            visibility: 'PUBLIC',
            click_action: 'FLUTTER_NOTIFICATION_CLICK'
          }
        },
        data: {
          title: title.trim(),
          body: body.trim(),
          type: type || 'operation_status',
          transid: String(transid || ''),
          tag: tag,
          click_action: 'FLUTTER_NOTIFICATION_CLICK'
        }
      }
    };

    const res = await fetch(sendUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const errText = await res.text();
      console.warn(`[FCM V1 Push Error] status=${res.status}:`, errText);
      return false;
    }
    const resData = await res.json();
    console.log(`[FCM V1 Push Success] msg=${resData.name} to device token`);
    return true;
  } catch (e) {
    console.warn('[FCM V1 Push Exception]:', e);
    return false;
  }
}

// دالة إرسال إشعار سحابي رسمي لإدارة التطبيق لإيقاظ الهاتف حتى لو كان التطبيق مغلقاً تماماً
async function sendFcmPushToAdmin({ title, body, type = 'admin_alert', data = {} }) {
  try {
    const accessToken = await getFcmAccessToken();
    const sendUrl = `https://fcm.googleapis.com/v1/projects/${FCM_CONFIG.projectId}/messages:send`;
    const tag = `admin_alert_${Date.now()}`;

    // 1. إرسال إلى قناة المشتركين الإدارية topic: admin_alerts
    const topicPayload = {
      message: {
        topic: 'admin_alerts',
        notification: {
          title: title.trim(),
          body: body.trim()
        },
        android: {
          priority: 'HIGH',
          notification: {
            channel_id: 'alqahoum_admin_alerts_channel',
            tag: tag,
            icon: 'ic_launcher',
            sound: 'default',
            notification_priority: 'PRIORITY_MAX',
            default_sound: true,
            default_vibrate_timings: true,
            visibility: 'PUBLIC',
            click_action: 'FLUTTER_NOTIFICATION_CLICK'
          }
        },
        data: {
          title: title.trim(),
          body: body.trim(),
          type: type,
          tag: tag,
          click_action: 'FLUTTER_NOTIFICATION_CLICK',
          ...data
        }
      }
    };

    fetch(sendUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(topicPayload)
    }).catch(e => console.warn('[Admin Topic Push]:', e));

    // 2. إرسال إلى رموز الأجهزة المسجلة للمدراء
    const tokensDoc = await getFirestoreDoc('admin_config/fcm_tokens');
    if (tokensDoc && Array.isArray(tokensDoc.tokens)) {
      for (const t of tokensDoc.tokens) {
        if (typeof t === 'string' && t.trim().length > 10) {
          const directPayload = {
            message: {
              token: t.trim(),
              notification: {
                title: title.trim(),
                body: body.trim()
              },
              android: {
                priority: 'HIGH',
                notification: {
                  channel_id: 'alqahoum_admin_alerts_channel',
                  tag: tag,
                  icon: 'ic_launcher',
                  sound: 'default',
                  notification_priority: 'PRIORITY_MAX',
                  default_sound: true,
                  default_vibrate_timings: true,
                  visibility: 'PUBLIC',
                  click_action: 'FLUTTER_NOTIFICATION_CLICK'
                }
              },
              data: {
                title: title.trim(),
                body: body.trim(),
                type: type,
                tag: tag,
                click_action: 'FLUTTER_NOTIFICATION_CLICK',
                ...data
              }
            }
          };
          fetch(sendUrl, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${accessToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(directPayload)
          }).catch(e => console.warn('[Admin Direct Token Push]:', e));
        }
      }
    }
    return true;
  } catch (e) {
    console.warn('[Admin Push Error]:', e);
    return false;
  }
}

// دالة إرسال إشعار سحابي عام لجميع مستخدمي التطبيق عبر موضوع all_users
async function sendFcmPushToAllUsers({ title, body }) {
  try {
    const accessToken = await getFcmAccessToken();
    const sendUrl = `https://fcm.googleapis.com/v1/projects/${FCM_CONFIG.projectId}/messages:send`;
    const tag = `alqahoum_broadcast_${Date.now()}`;
    const payload = {
      message: {
        topic: 'all_users',
        notification: {
          title: title.trim(),
          body: body.trim()
        },
        android: {
          priority: 'HIGH',
          notification: {
            channel_id: 'wefaq_notifications_channel',
            tag: tag,
            icon: 'ic_notification',
            sound: 'default',
            notification_priority: 'PRIORITY_MAX',
            default_sound: true,
            default_vibrate_timings: true,
            visibility: 'PUBLIC',
            click_action: 'FLUTTER_NOTIFICATION_CLICK'
          }
        },
        data: {
          title: title.trim(),
          body: body.trim(),
          type: 'broadcast',
          tag: tag,
          click_action: 'FLUTTER_NOTIFICATION_CLICK'
        }
      }
    };
    await fetch(sendUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    return true;
  } catch (e) {
    console.warn('[Broadcast Push Exception]:', e);
    return false;
  }
}

// تحويل القيم إلى بنية Firestore REST API
function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(v => toFirestoreValue(v)) } };
  }
  if (typeof val === 'object') {
    const fields = {};
    for (const k of Object.keys(val)) {
      fields[k] = toFirestoreValue(val[k]);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

// تحويل بنية Firestore REST API إلى كائن جافاسكربت عادي
function fromFirestoreValue(val) {
  if (!val) return null;
  if (val.stringValue !== undefined) return val.stringValue;
  if (val.doubleValue !== undefined) return Number(val.doubleValue);
  if (val.integerValue !== undefined) return Number(val.integerValue);
  if (val.booleanValue !== undefined) return val.booleanValue;
  if (val.timestampValue !== undefined) return val.timestampValue;
  if (val.nullValue !== undefined) return null;
  if (val.arrayValue) {
    return (val.arrayValue.values || []).map(v => fromFirestoreValue(v));
  }
  if (val.mapValue) {
    const res = {};
    const fields = val.mapValue.fields || {};
    for (const k of Object.keys(fields)) {
      res[k] = fromFirestoreValue(fields[k]);
    }
    return res;
  }
  return null;
}

// دالة جلب مستند من فايربيس
async function getFirestoreDoc(docPath) {
  try {
    const url = `${FIREBASE_CONFIG.baseUrl}/${docPath}?key=${FIREBASE_CONFIG.apiKey}`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const json = await res.json();
    const data = {};
    const fields = json.fields || {};
    for (const k of Object.keys(fields)) {
      data[k] = fromFirestoreValue(fields[k]);
    }
    return {
      id: json.name.split('/').pop(),
      path: json.name,
      ...data,
      updateTime: json.updateTime,
    };
  } catch (e) {
    console.error(`Error fetching doc ${docPath}:`, e);
    return null;
  }
}

// دالة تحديث مستند في فايربيس (تنشئه إذا لم يكن موجوداً)
async function patchFirestoreDoc(docPath, fieldsToUpdate, updateTime = '') {
  try {
    const fieldPaths = Object.keys(fieldsToUpdate);
    const updateMaskParams = fieldPaths.map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join('&');
    const updateTimeParam = updateTime
      ? `&currentDocument.updateTime=${encodeURIComponent(updateTime)}`
      : '';
    const url = `${FIREBASE_CONFIG.baseUrl}/${docPath}?${updateMaskParams}${updateTimeParam}&key=${FIREBASE_CONFIG.apiKey}`;

    const firestoreFields = {};
    for (const k of fieldPaths) {
      firestoreFields[k] = toFirestoreValue(fieldsToUpdate[k]);
    }

    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: firestoreFields })
    });
    return res.ok;
  } catch (e) {
    console.error(`Error patching doc ${docPath}:`, e);
    return false;
  }
}

// جلب قائمة معرفات جميع العملاء
async function listAllUserIds() {
  try {
    const url = `${FIREBASE_CONFIG.baseUrl}/users?pageSize=100&key=${FIREBASE_CONFIG.apiKey}`;
    const res = await fetch(url);
    if (!res.ok) return [];
    const data = await res.json();
    return (data.documents || []).map(d => d.name.split('/').pop());
  } catch (e) {
    console.error('Error listing user IDs:', e);
    return [];
  }
}

// دالة العثور على موقع العملية في مصفوفة كشف العمليات (من الأحدث للأقدم)
function findTransactionIndex(list, transid, mobile) {
  if (!Array.isArray(list)) return -1;
  const tStr = String(transid || '').trim();
  const mStr = String(mobile || '').trim();

  // 1. أولاً: البحث الدقيق برقم العملية transid (مع استبعاد تام لعمليات التغذية والإيداع)
  if (tStr) {
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i];
      if (!item) continue;

      const sName = String(item.t || item.op || item.service || '').trim();
      const itemCat = String(item.cat || item.category || item.type || '').trim();
      if (sName.includes('تغذية') || sName.includes('إيداع') || itemCat.includes('إيداع') || itemCat.includes('deposit')) {
        continue;
      }

      const itemTransid = String(item.transid || '').trim();
      const itemId = String(item.id || '').trim();
      const itemRcpt = String(item.rcpt || '').trim();
      const itemTrxId = String(item.trxId || '').trim();

      if (itemTransid === tStr || itemId === tStr || itemRcpt === tStr || itemTrxId === tStr) {
        return i;
      }
    }
  }

  // 2. ثانياً: إذا لم يتوفر transid أو لم نجد أي تطابق، نبحث بأحدث عملية معلقة لنفس رقم الهاتف
  if (mStr) {
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i];
      if (!item) continue;

      const sName = String(item.t || item.op || item.service || '').trim();
      const itemCat = String(item.cat || item.category || item.type || '').trim();
      if (sName.includes('تغذية') || sName.includes('إيداع') || itemCat.includes('إيداع') || itemCat.includes('deposit')) {
        continue;
      }

      if (item.s === 'pending' || item.r === 'قيد الانتظار') {
        const itemPh = String(item.ph || item.phone || item.mobile || item.targetPhone || '').trim();
        if (itemPh === mStr) {
          return i;
        }
      }
    }
  }

  return -1;
}

// دالة البحث عن العميل والعملية في قاعدة البيانات
async function findUserByTransaction(transid, mobile) {
  // فحص كشف العمليات الموحد لجميع العملاء
  const userIds = await listAllUserIds();
  for (const uid of userIds) {
    const hist = await getFirestoreDoc(`users/${uid}/transactions/history`);
    if (hist && Array.isArray(hist.list)) {
      const idx = findTransactionIndex(hist.list, transid, mobile);
      if (idx !== -1) {
        return { uid, opData: hist.list[idx] };
      }
    }
  }

  return { uid: null, opData: null };
}

// دالة تحليل وقت إنشاء العملية بالملي ثانية مع مراعاة توقيت اليمن (+03:00) إذا غابت المنطقة الزمنية
function parseTxCreatedAtMs(item) {
  const raw = String(item?.d || item?.createdAt || '').trim();
  if (!raw) return 0;
  // تطبيق وفاق يحفظ d بصيغة ISO محلية بدون منطقة زمنية (توقيت اليمن +03:00)
  const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw);
  const normalized = (!hasTimezone && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw))
    ? `${raw}+03:00`
    : raw;
  const ms = new Date(normalized).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

// دالة تحديث مستند العمليات الموحد users/{uid}/transactions/history داخل معاملة ذرية (Transaction)
// لمنع الكتابة فوق عمليات متتالية خلال ثوانٍ (Race Condition)
async function updateHistoryDoc(uid, transid, mobile, newStatus, providerMessage) {
  try {
    const accessToken = await getFcmAccessToken();
    const docPath = `users/${uid}/transactions/history`;
    const fullDocName = `projects/${FIREBASE_CONFIG.projectId}/databases/(default)/documents/${docPath}`;

    for (let attempt = 0; attempt < 4; attempt++) {
      const txRes = await fetch(`${FIREBASE_CONFIG.baseUrl}:beginTransaction`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ options: { readWrite: {} } }),
      });
      if (!txRes.ok) break;
      const { transaction } = await txRes.json();

      try {
        const getRes = await fetch(
          `${FIREBASE_CONFIG.baseUrl}/${docPath}?transaction=${encodeURIComponent(transaction)}`,
          { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        if (!getRes.ok) {
          await fetch(`${FIREBASE_CONFIG.baseUrl}:rollback`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ transaction }),
          }).catch(() => {});
          return null;
        }

        const rawDoc = await getRes.json();
        const historyDoc = fromFirestoreFields(rawDoc.fields || {});
        if (!historyDoc || !Array.isArray(historyDoc.list)) {
          await fetch(`${FIREBASE_CONFIG.baseUrl}:rollback`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ transaction }),
          }).catch(() => {});
          return null;
        }

        const idx = findTransactionIndex(historyDoc.list, transid, mobile);
        if (idx === -1) {
          await fetch(`${FIREBASE_CONFIG.baseUrl}:rollback`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ transaction }),
          }).catch(() => {});
          return null;
        }

        const isSuccess = newStatus === 'completed' || newStatus === 'success';
        const isFailed = newStatus === 'failed';

        const updatedList = [...historyDoc.list];
        const targetItem = updatedList[idx];

        // حظر تعديل عمليات التغذية والإيداع من الويب هوك إطلاقاً
        const itemServiceName = String(targetItem.t || targetItem.op || targetItem.service || '');
        const itemCat = String(targetItem.cat || targetItem.type || '');
        if (
          itemServiceName.includes('تغذية') ||
          itemServiceName.includes('إيداع') ||
          itemCat.includes('إيداع') ||
          itemCat.includes('deposit')
        ) {
          await fetch(`${FIREBASE_CONFIG.baseUrl}:rollback`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ transaction }),
          }).catch(() => {});
          return null;
        }

        const prevStatus = String(targetItem.s || targetItem.status || '').trim();
        const prevReadiness = String(targetItem.r || targetItem.readiness || '').trim();
        const wasPendingBefore = prevStatus === 'pending' || prevReadiness === 'قيد الانتظار';
        const isPending = newStatus === 'pending';
        const wasTerminal =
          prevStatus === 'completed' ||
          prevStatus === 'success' ||
          prevStatus === 'failed' ||
          prevReadiness === 'جاهز' ||
          prevReadiness === 'جاهزة' ||
          prevReadiness === 'غير جاهز' ||
          prevReadiness === 'فاشلة';

        if (isPending && wasTerminal) {
          await fetch(`${FIREBASE_CONFIG.baseUrl}:rollback`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ transaction }),
          }).catch(() => {});
          return {
            item: targetItem,
            prevItem: targetItem,
            wasPendingBefore,
          };
        }

        const status = isSuccess ? 'completed' : isFailed ? 'failed' : 'pending';
        const readiness = isSuccess ? 'جاهز' : isFailed ? 'غير جاهز' : 'قيد الانتظار';
        const msg = isSuccess
          ? 'تم تسديد المبلغ بنجاح !'
          : providerMessage || (isPending ? 'استلم المزود الطلب والعملية قيد التنفيذ' : 'رفض من المزود');

        updatedList[idx] = {
          ...targetItem,
          s: status,
          r: readiness,
          readiness,
          note: msg,
          notes: msg,
          fail_reason: isFailed ? msg : (isPending ? targetItem.fail_reason : null),
          refunded: isFailed ? true : targetItem.refunded,
        };

        const commitRes = await fetch(`${FIREBASE_CONFIG.baseUrl}:commit`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            transaction,
            writes: [
              {
                update: {
                  name: fullDocName,
                  fields: {
                    list: toFirestoreValue(updatedList),
                    lastUpdated: toFirestoreValue(yemenIsoNow()),
                  },
                },
                updateMask: { fieldPaths: ['list', 'lastUpdated'] },
              },
            ],
          }),
        });

        if (commitRes.status === 409 && attempt < 3) {
          continue;
        }
        if (!commitRes.ok) {
          throw new Error(`commit failed: ${commitRes.status}`);
        }

        return {
          item: updatedList[idx],
          prevItem: targetItem,
          wasPendingBefore,
        };
      } catch (innerErr) {
        await fetch(`${FIREBASE_CONFIG.baseUrl}:rollback`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ transaction }),
        }).catch(() => {});
        if (attempt < 3) continue;
        throw innerErr;
      }
    }
    return null;
  } catch (e) {
    console.warn('Could not update history doc:', e);
    return null;
  }
}

// دالة إرسال إشعار للعميل (سحابي FCM V1، مع خيار التخزين أو عدم التخزين في سجل الإشعارات)
async function sendCustomerAppNotification(
  uid,
  title,
  body,
  type = 'info',
  transid = '',
  fcmToken = null,
  { storeInFirestore = true } = {}
) {
  try {
    // 1. تحديث مستند الإشعارات داخل التطبيق users/{uid}/notifications/{uid} عند الطلب فقط
    if (storeInFirestore) {
      const notifPath = `users/${uid}/notifications/${uid}`;
      const existingNotif = await getFirestoreDoc(notifPath);
      const notifList = Array.isArray(existingNotif?.notifications) ? existingNotif.notifications : [];

      const newNotif = {
        id: `n_${Date.now()}`,
        title: title.trim(),
        body: body.trim(),
        type: type,
        transid: String(transid || ''),
        isRead: false,
        createdAt: yemenIsoNow()
      };

      notifList.unshift(newNotif);
      if (notifList.length > 35) notifList.length = 35;

      const unreadCount = notifList.filter(n => !n.isRead).length;

      await patchFirestoreDoc(notifPath, {
        userId: uid,
        notifications: notifList,
        unreadCount: unreadCount,
        updatedAt: yemenIsoNow()
      });
    }

    // 2. إرسال إشعار سحابي رسمي FCM V1 يظهر في شريط إشعارات أندرويد حتى لو كان التطبيق مغلقاً تماماً
    let token = fcmToken;
    if (!token) {
      const userDoc = await getFirestoreDoc(`users/${uid}`);
      token = userDoc?.fcmToken || null;
    }

    if (token) {
      await sendFcmPushToUser(token, {
        title,
        body,
        transid,
        type
      });
    }
  } catch (e) {
    console.warn('Could not send app notification:', e);
  }
}

export default async function handler(req, res) {
  // تفعيل CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  try {
    // 1. استخراج البيانات من الطلب (سواء كان POST أو GET)
    const payload = req.method === 'POST' ? (req.body || {}) : (req.query || {});
    const query = req.query || {};
    const action = String(payload.action || query.action || '').trim();

    if (action === 'admin_verify_access') {
      if (req.method !== 'POST') {
        return res.status(405).json({ success: false, message: 'Method not allowed' });
      }
      if (!await verifyAdminFirebaseIdToken(req)) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
      }
      return res.status(200).json({ success: true });
    }

    // حذف حساب المستخدم نهائياً من Firebase Authentication ومسح مستنداته وسجلاته من Firestore معاً بأسرع وقت
    if (action === 'admin_delete_user') {
      if (req.method !== 'POST') {
        return res.status(405).json({ success: false, message: 'Method not allowed' });
      }
      if (!await verifyAdminFirebaseIdToken(req)) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
      }

      const deleteUid = String(payload.uid || query.uid || payload.userId || query.userId || '').trim();
      const requestId = String(payload.requestId || query.requestId || '').trim();
      if (!deleteUid || !requestId) {
        return res.status(400).json({ success: false, message: 'Missing uid or requestId parameter' });
      }

      const deletionArchive = await getFirestoreDoc('deleted_accounts/archive');
      const matchingRequest = Array.isArray(deletionArchive?.list)
        ? deletionArchive.list.find(item =>
          String(item?.requestId || '') === requestId &&
          String(item?.userId || '') === deleteUid &&
          String(item?.status || '') === 'pending')
        : null;
      if (!matchingRequest) {
        return res.status(403).json({ success: false, message: 'No matching pending deletion request' });
      }

      const claimedRequests = deletionArchive.list.map(item =>
        String(item?.requestId || '') === requestId
          ? {
              ...item,
              status: 'deleting',
              deletionStartedAt: yemenIsoNow()
            }
          : item
      );
      if (!deletionArchive.updateTime) {
        return res.status(500).json({
          success: false,
          message: 'Could not verify deletion request state',
        });
      }
      if (!await patchFirestoreDoc('deleted_accounts/archive', {
        list: claimedRequests,
        lastUpdated: yemenIsoNow()
      }, deletionArchive.updateTime)) {
        return res.status(409).json({
          success: false,
          message: 'Deletion request changed; reload and retry',
        });
      }

      console.log(`[Admin Delete User] Processing simultaneous deletion for UID: ${deleteUid}`);
      const adminToken = await getFcmAccessToken();

      // 1. مسح المستخدم من Firebase Auth بالتوازي مع مسح المجموعات والمستند
      const deleteAuthPromise = fetch(`https://identitytoolkit.googleapis.com/v1/projects/${FIREBASE_CONFIG.projectId}/accounts:delete`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${adminToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ localId: deleteUid })
      }).then(r => r.json()).catch(e => ({ error: String(e) }));

      // 2. كشف ومسح جميع المجموعات الفرعية للعميل بالكامل (ديناميكياً + قائمة شاملة لجميع المجموعات كالأجهزة user_devices وغيرها)
      const dynamicColsPromise = fetch(`${FIREBASE_CONFIG.baseUrl}/users/${deleteUid}:listCollectionIds`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${adminToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({})
      }).then(r => r.json()).then(d => d.collectionIds || []).catch(() => []);

      const deleteSubcolsPromise = dynamicColsPromise.then(async (dynamicCols) => {
        const subCollections = Array.from(new Set([
          ...dynamicCols,
          'user_devices',
          'devices',
          'deposit_requests',
          'notifications',
          'local_networks',
          'support_chats',
          'operations_updates',
          'transactions'
        ]));

        return Promise.all(subCollections.map(async (col) => {
          try {
            const listRes = await fetch(`${FIREBASE_CONFIG.baseUrl}/users/${deleteUid}/${col}?pageSize=300`, {
              headers: { 'Authorization': `Bearer ${adminToken}` }
            });
            if (listRes.ok) {
              const listData = await listRes.json();
              const docs = listData.documents || [];
              await Promise.all(docs.map(doc =>
                fetch(`https://firestore.googleapis.com/v1/${doc.name}`, {
                  method: 'DELETE',
                  headers: { 'Authorization': `Bearer ${adminToken}` }
                }).catch(() => null)
              ));
            }
          } catch (_) {}
        }));
      });

      // 3. حذف المستند الرئيسي بعد مسح المجموعات الفرعية لضمان اختفائه التام من الكونسول
      const deleteDocPromise = deleteSubcolsPromise.then(() => {
        return fetch(`${FIREBASE_CONFIG.baseUrl}/users/${deleteUid}`, {
          method: 'DELETE',
          headers: { 'Authorization': `Bearer ${adminToken}` }
        }).then(r => r.status).catch(e => String(e));
      });

      // تنفيذ كل عمليات الحذف معاً في نفس اللحظة
      const [authResult, docStatus] = await Promise.all([
        deleteAuthPromise,
        deleteDocPromise
      ]);

      console.log(`[Admin Delete User] Done simultaneously for ${deleteUid}: Auth=`, authResult, `Doc=${docStatus}`);

      return res.status(200).json({
        success: true,
        authResult,
        docStatus,
        message: `User ${deleteUid} and documents deleted simultaneously`
      });
    }

    if (action === 'admin_reset_password') {
      const targetUidInput = String(payload.uid || query.uid || payload.userId || query.userId || '').trim();
      const targetEmailInput = String(payload.email || query.email || '').trim();
      const targetPhoneInput = String(payload.phone || query.phone || '').trim();
      const newPassword = String(payload.newPassword || query.newPassword || '').trim();
      const otpCode = String(payload.otpCode || '').trim();
      const otpToken = String(payload.otpToken || '').trim();

      if (!isAdminAuthorized(req)) {
        const phoneForVerify = targetPhoneInput || targetEmailInput.split('@')[0];
        const otpOk = verifyOtpResetToken({
          token: otpToken,
          phone: phoneForVerify,
          code: otpCode,
        });
        if (!otpOk) {
          return res.status(401).json({
            success: false,
            message: 'رمز التحقق غير صالح أو منتهي الصلاحية، يرجى طلب رمز جديد.',
          });
        }
      }

      if (!newPassword || newPassword.length < 6) {
        return res.status(400).json({ success: false, message: 'New password must be at least 6 characters' });
      }

      const adminToken = await getFcmAccessToken();
      let resolvedUid = targetUidInput;

      // Resolve UID via email lookup if UID is missing
      if (!resolvedUid && (targetEmailInput || targetPhoneInput)) {
        const lookupEmail = targetEmailInput || `${targetPhoneInput}@wefaq.com`;
        const lookupRes = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${FIREBASE_CONFIG.projectId}/accounts:lookup`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${adminToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ email: [lookupEmail] })
        });
        const lookupData = await lookupRes.json().catch(() => ({}));
        if (lookupData?.users?.[0]?.localId) {
          resolvedUid = String(lookupData.users[0].localId);
        }
      }

      if (!resolvedUid) {
        return res.status(404).json({ success: false, message: 'User not found in Firebase Auth' });
      }

      const updateAuthPassword = async (localId) => {
        const updRes = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${FIREBASE_CONFIG.projectId}/accounts:update`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${adminToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            localId,
            password: newPassword
          })
        });
        const updData = await updRes.json().catch(() => ({}));
        return { ok: updRes.ok, data: updData };
      };

      let result = await updateAuthPassword(resolvedUid);

      // Fallback: if passed Firestore UID didn't match Auth localId, look up by email
      if (!result.ok && (targetEmailInput || targetPhoneInput)) {
        const fallbackEmail = targetEmailInput || `${targetPhoneInput}@wefaq.com`;
        const lookupRes = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${FIREBASE_CONFIG.projectId}/accounts:lookup`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${adminToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ email: [fallbackEmail] })
        });
        const lookupData = await lookupRes.json().catch(() => ({}));
        const authUid = lookupData?.users?.[0]?.localId ? String(lookupData.users[0].localId) : '';
        if (authUid && authUid !== resolvedUid) {
          resolvedUid = authUid;
          result = await updateAuthPassword(resolvedUid);
        }
      }

      if (!result.ok) {
        return res.status(400).json({
          success: false,
          message: result.data?.error?.message || 'Failed to update Firebase Auth password',
          details: result.data
        });
      }

      return res.status(200).json({
        success: true,
        uid: result.data?.localId || resolvedUid,
        email: result.data?.email || targetEmailInput || '',
        message: 'Password updated successfully'
      });
    }

    if (action === 'admin_account_deletion_request') {
      const userName = String(payload.userName || 'عميل').trim();
      const accountNumber = String(payload.accountNumber || '').trim();
      await sendFcmPushToAdmin({
        title: 'طلب حذف حساب جديد',
        body: `طلب حذف حساب من ${userName}${accountNumber ? ` (${accountNumber})` : ''}`,
        type: 'account_deletion_request',
        data: {
          userId: String(payload.userId || ''),
          requestId: String(payload.requestId || ''),
          accountNumber,
        },
      });
      return res.status(200).json({ success: true, message: 'Deletion request alert sent' });
    }

    // توجيه التنبيهات الفورية المباشرة للإدارة (دعم فني / إيداعات / شبكات)
    if (action === 'admin_alert' || action === 'admin_support_message' || action === 'admin_deposit_alert' || action === 'admin_network_alert') {
      const alertTitle = String(payload.title || query.title || 'تنبيه إداري جديد').trim();
      const alertBody = String(payload.body || query.body || '').trim();
      const alertType = action === 'admin_deposit_alert' ? 'deposit_alert' : (action === 'admin_network_alert' ? 'network_alert' : 'support_message');
      await sendFcmPushToAdmin({
        title: alertTitle,
        body: alertBody,
        type: alertType,
        data: {
          userId: String(payload.userId || query.userId || ''),
          accountNumber: String(payload.accountNumber || query.accountNumber || ''),
          senderName: String(payload.senderName || query.senderName || ''),
        }
      });
      return res.status(200).json({ success: true, message: 'Admin alert sent' });
    }

    if (action === 'broadcast_to_users') {
      if (!isAdminAuthorized(req)) {
        return res.status(401).json({ success: false, message: 'Unauthorized broadcast' });
      }
      const bTitle = String(payload.title || query.title || 'إشعار عام').trim();
      const bBody = String(payload.body || query.body || '').trim();
      await sendFcmPushToAllUsers({ title: bTitle, body: bBody });
      return res.status(200).json({ success: true, message: 'Broadcast push sent' });
    }

    if (action === 'send_user_push') {
      const adminOk = isAdminAuthorized(req);
      const userOk = adminOk ? true : Boolean(await verifyFirebaseIdToken(req));
      if (!userOk) {
        return res.status(401).json({ success: false, message: 'Unauthorized push' });
      }
      const pToken = String(payload.token || query.token || '').trim();
      const pTitle = String(payload.title || query.title || 'إشعار جديد').trim();
      const pBody = String(payload.body || query.body || '').trim();
      const pType = String(payload.type || query.type || 'info').trim();
      if (pToken) {
        await sendFcmPushToUser(pToken, {
          title: pTitle,
          body: pBody,
          type: pType,
          transid: String(payload.requestId || Date.now())
        });
      }
      return res.status(200).json({ success: true, message: 'User push sent' });
    }

    let transid = String(payload.transid || query.transid || payload.order_id || payload.id || '').trim();
    let mobile = String(payload.mobile || query.mobile || payload.phone || '').trim();
    let status = String(payload.status || query.status || '').toLowerCase().trim();
    let readiness = String(payload.readiness || query.readiness || '').trim();
    let amount = Number(payload.amount || query.amount || 0);
    const message = String(payload.message || query.message || payload.providerMessage || '').trim();
    let serviceName = String(payload.service || query.service || payload.op || 'عملية إلكترونية').trim();

    // دعم تحديثات مزود إشحن لي (Yrbso) عبر GET: ?action=done|ban&backpass=...&transid=...&message=...
    if (action === 'done' || action === 'ban') {
      const backpass = String(query.backpass || payload.backpass || '').trim();
      if (!verifyBackpass(transid, backpass)) {
        console.warn(`[Yrbso Webhook] Invalid backpass for transid=${transid}`);
        return res.status(401).send('Unauthorized (Invalid backpass)');
      }
      status = action === 'done' ? 'success' : 'failed';
      readiness = action === 'done' ? 'جاهز' : 'فاشلة';
    }

    // حظر واستبعاد عمليات الإيداع وتغذية الحساب تماماً من الويب هوك (تعتمد حصرياً وبشكل يدوي من تطبيق الإدارة)
    if (serviceName.includes('تغذية') || serviceName.includes('إيداع') || serviceName.includes('deposit') ||
        String(payload.t || query.t || '').includes('تغذية') || String(payload.t || query.t || '').includes('إيداع')) {
      console.log(`[AlQahoum Webhook] Deposit request ignored (${serviceName}) - strictly handled by Admin App.`);
      return res.status(200).send('OK (Deposit handled by admin)');
    }

    // استخراج معرّف العميل إذا تم تمريره في الرابط أو في البودي
    let targetUid = String(query.userId || payload.userId || query.uid || payload.uid || '').trim();

    // إذا تم تمرير رقم العملية كـ uid بالخطأ (أرقام فقط وطويلة)
    if (/^\d{9,}$/.test(targetUid)) {
      if (!transid) transid = targetUid;
      targetUid = '';
    }

    // إذا لم تتوفر حالة صريحة في الطلب، نستعلم عن الحالة من مزود إشحن لي مباشرة
    if ((!status && !readiness) && transid) {
      try {
        const { data: statusData } = await yrbsoRequest('/info', {
          action: 'status',
          transid,
          mobile,
        });
        const norm = normalizeYrbsoResponse(statusData, 'status', transid);
        status = String(norm.status || '').toLowerCase();
        readiness = String(norm.readiness || '');
        if (!amount && norm.price) amount = Number(norm.price);
      } catch (e) {
        console.warn('Error querying Yrbso status in webhook:', e);
      }
    }

    console.log(`[AlQahoum Webhook] Incoming: transid=${transid}, mobile=${mobile}, status=${status}, uid=${targetUid}`);

    // 2. العثور على حساب العميل وبيانات العملية إن لم يكن targetUid متوفراً
    let matchedOpData = null;
    if (!targetUid) {
      const searchRes = await findUserByTransaction(transid, mobile);
      targetUid = searchRes.uid;
      matchedOpData = searchRes.opData;
    }

    if (!targetUid) {
      console.warn(`[AlQahoum Webhook] Could not resolve user for transid=${transid}, mobile=${mobile}`);
      return res.status(200).send('OK (User not found)');
    }

    if (matchedOpData) {
      const s = String(matchedOpData.t || matchedOpData.op || matchedOpData.service || '');
      const c = String(matchedOpData.cat || matchedOpData.type || '');
      if (s.includes('تغذية') || s.includes('إيداع') || c.includes('إيداع') || c.includes('deposit')) {
        console.log(`[AlQahoum Webhook] Matched item is a deposit (${s}) - strictly handled by Admin App.`);
        return res.status(200).send('OK (Deposit handled by admin)');
      }
    }

    const isSuccess = status === 'success' || status === 'completed' || readiness === 'جاهزة' || readiness === 'جاهز';
    const isFailed = status === 'failed' || status === 'ban' || status === 'error' || readiness === 'فاشلة' || readiness === 'غير جاهز';
    const newStatusStr = isSuccess ? 'completed' : (isFailed ? 'failed' : 'pending');

    // 3. تحديث مستند history الموحد للعميل فقط (تغيير الحالة من قيد الانتظار إلى جاهز أو غير جاهز مع الملاحظة)
    const historyResult = await updateHistoryDoc(targetUid, transid, mobile, newStatusStr, message);
    const matchedHistoryItem = historyResult?.item || null;
    const prevHistoryItem = historyResult?.prevItem || matchedOpData || null;
    const resolvedItem = matchedHistoryItem || matchedOpData;

    // استخراج المبلغ والخدمة من كشف العمليات إن لم يصلا من المزود
    if (amount <= 0 && resolvedItem) {
      amount = Number(resolvedItem.a || resolvedItem.amount || 0);
    }
    if ((!serviceName || serviceName === 'عملية إلكترونية') && resolvedItem) {
      serviceName = resolvedItem.op || resolvedItem.t || resolvedItem.service || serviceName;
    }
    const finalTransid = transid || resolvedItem?.transid || resolvedItem?.id || `${Date.now()}`;

    // لا يُرسل إشعار سحابي إلا إذا كانت العملية فعلاً قيد الانتظار قبل الويب هوك ومضى على إنشائها أكثر من 30 ثانية
    const DELAY_THRESHOLD_SECONDS = 30;
    const wasPendingBefore = historyResult
      ? Boolean(historyResult.wasPendingBefore)
      : Boolean(
          matchedOpData &&
          (matchedOpData.s === 'pending' || matchedOpData.r === 'قيد الانتظار')
        );
    const txDateMs = parseTxCreatedAtMs(prevHistoryItem || resolvedItem);
    const elapsedSeconds = txDateMs > 0 ? (Date.now() - txDateMs) / 1000 : 0;
    const shouldSendNotification = wasPendingBefore && elapsedSeconds > DELAY_THRESHOLD_SECONDS;

    // 4. معالجة حالة النجاح
    if (isSuccess) {
      if (serviceName.includes('تغذية') || serviceName.includes('إيداع') || serviceName.includes('deposit')) {
        return res.status(200).send('OK (Deposit ignored in success notification)');
      }
      if (shouldSendNotification) {
        await sendCustomerAppNotification(
          targetUid,
          'اكتمال عملية سداد',
          `تم اكتمال وتنفيذ عمليتك المعلقة بنجاح (الخدمة: ${serviceName} - رقم: ${finalTransid}).`,
          'operation_success',
          finalTransid,
          null,
          { storeInFirestore: false }
        );
      }
      console.log(`[AlQahoum Webhook] Transaction ${finalTransid} marked SUCCESS for user ${targetUid} (wasPending=${wasPendingBefore}, elapsed=${elapsedSeconds.toFixed(1)}s, cloudPush=${shouldSendNotification})`);
      return res.status(200).send('OK');
    }

    // 5. معالجة حالة الفشل واسترجاع الرصيد للعميل
    if (isFailed) {
      let userFcmToken = null;
      // إرجاع الرصيد فقط إن لم تكن المعاملة قد استرجعت مسبقاً
      if (amount > 0 && !resolvedItem?.refunded) {
        const userDoc = await getFirestoreDoc(`users/${targetUid}`);
        if (userDoc) {
          userFcmToken = userDoc.fcmToken || null;
          const currentBalance = Number(userDoc.balance || 0);
          const newBalance = Number((currentBalance + amount).toFixed(2));

          await patchFirestoreDoc(`users/${targetUid}`, { balance: newBalance });
          console.log(`[AlQahoum Webhook] Refunded ${amount} YER to ${targetUid}. New balance: ${newBalance}`);
        }
      }

      if (shouldSendNotification) {
        await sendCustomerAppNotification(
          targetUid,
          'تعذر تنفيذ العملية واسترجاع الرصيد',
          `تعذر تنفيذ عمليتك رقم ${finalTransid} (${serviceName}) - السبب: ${message || 'رفض من المزود'}. تم استرجاع مبلغ ${amount} ريال وإضافته إلى رصيدك.`,
          'operation_failed',
          finalTransid,
          userFcmToken,
          { storeInFirestore: false }
        );
      }
      console.log(`[AlQahoum Webhook] Transaction ${finalTransid} marked FAILED and REFUNDED for user ${targetUid} (wasPending=${wasPendingBefore}, elapsed=${elapsedSeconds.toFixed(1)}s, cloudPush=${shouldSendNotification})`);
      return res.status(200).send('OK');
    }

    return res.status(200).send('OK');

  } catch (error) {
    console.error('[AlQahoum Webhook Error]:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
}
