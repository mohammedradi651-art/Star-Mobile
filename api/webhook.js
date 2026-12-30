import crypto from 'crypto';
import { getFirebaseConfig, getFcmConfig, getYrbsoNorthConfig } from './_env.js';
import { collectUserFcmTokens } from './_notify.js';
import {
  verifyFirebaseIdToken,
  verifyAdminFirebaseIdToken,
  isAdminAuthorized,
  verifyOtpResetToken,
} from './_auth.js';
import { verifyBackpass, yrbsoRequest, normalizeYrbsoResponse } from './_yrbso.js';
import { recordCommissionEntryIfEligible } from './_commissions-ledger.js';
import { updateDirectoryBalance, updateRecentTransactionStatus } from './_customers-directory.js';
import { removePendingTransaction, markPendingTransactionFailed } from './_pending.js';
import { handleAiSupport } from './_ai-support.js';
import {
  getMessagesConfig,
  applyProviderErrorRules,
  resolveNotificationTemplate,
  dispatchMatchingServiceNotifications,
} from './_messages-config.js';

function inferServiceKeyFromName(name) {
  const s = String(name || '').toLowerCase();
  if (s.includes('ألعاب') || s.includes('العاب') || s.includes('لعبة') || s.includes('ببجي') || s.includes('بوبجي') || s.includes('فري فاير') || s.includes('pubg') || s.includes('freefire')) return 'games';
  if (s.includes('موبايل') || s.includes('yemen mobile') || s.includes('yem')) return 'yemen_mobile';
  if (/(?:^|[\s\-_/()])(يو|you|mtn)(?:$|[\s\-_/()])/.test(s)) return 'you';
  if (s.includes('سبأفون') || s.includes('سبافون') || s.includes('sabafon')) return 'sabafon';
  if (s.includes('واي') || s.includes('why')) return 'why';
  if (s.includes('عدن نت') || s.includes('aden')) return 'aden_net';
  if (s.includes('4g') || s.includes('فورجي')) return 'yemen_4g';
  if (s.includes('adsl') || s.includes('انترنت') || s.includes('إنترنت')) return 'adsl';
  if (s.includes('ثابت') || s.includes('هاتف')) return 'line';
  if (s.includes('مياه') || s.includes('ماء')) return 'water';
  if (s.includes('كهرباء')) return 'electricity';
  return 'all';
}

const FIREBASE_CONFIG = getFirebaseConfig();
const FCM_CONFIG = getFcmConfig();

let cachedFcmToken = null;
let cachedFcmTokenExpiry = 0;

function yemenIsoNow() {
  const yemenMs = Date.now() + 3 * 60 * 60 * 1000;
  return new Date(yemenMs).toISOString().replace('Z', '+03:00');
}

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

async function sendFcmPushToUser(fcmToken, { title, body, transid, type = 'operation_status' }) {
  const tokens = collectUserFcmTokens(fcmToken);
  if (!tokens.length) return false;
  try {
    const accessToken = await getFcmAccessToken();
    const sendUrl = `https://fcm.googleapis.com/v1/projects/${FCM_CONFIG.projectId}/messages:send`;
    const tag = `alqahoum_tx_${transid || Date.now()}`;

    const results = await Promise.all(
      tokens.map(async (tok) => {
        try {
          const payload = {
            message: {
              token: tok,
              notification: {
                title: title.trim(),
                body: body.trim()
              },
              android: {
                priority: 'HIGH',
                notification: {
                  channel_id: 'starmobile_notifications_channel',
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
        } catch (_) {
          return false;
        }
      })
    );
    return results.some(Boolean);
  } catch (e) {
    console.warn('[FCM V1 Push Exception]:', e);
    return false;
  }
}

async function sendFcmPushToAdmin({ title, body, type = 'admin_alert', data = {} }) {
  try {
    const accessToken = await getFcmAccessToken();
    const sendUrl = `https://fcm.googleapis.com/v1/projects/${FCM_CONFIG.projectId}/messages:send`;
    const tag = `admin_alert_${Date.now()}`;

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
            channel_id: 'starmobile_notifications_channel',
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

async function sendSilentConfigRefreshPush() {
  try {
    const accessToken = await getFcmAccessToken();
    const sendUrl = `https://fcm.googleapis.com/v1/projects/${FCM_CONFIG.projectId}/messages:send`;
    await fetch(sendUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        message: {
          topic: 'all_users',
          data: {
            type: 'refresh_config',
            ts: String(Date.now())
          },
          android: {
            priority: 'HIGH'
          }
        }
      })
    });
    return true;
  } catch (e) {
    console.warn('[Silent Config Push Exception]:', e);
    return false;
  }
}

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

async function getFirestoreDoc(docPath, existingToken = '') {
  try {
    const accessToken = existingToken || await getFcmAccessToken();
    const url = `${FIREBASE_CONFIG.baseUrl}/${docPath}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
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

async function patchFirestoreDoc(docPath, fieldsToUpdate, updateTime = '') {
  try {
    const accessToken = await getFcmAccessToken();
    const fieldPaths = Object.keys(fieldsToUpdate);
    const updateMaskParams = fieldPaths.map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join('&');
    const updateTimeParam = updateTime
      ? `&currentDocument.updateTime=${encodeURIComponent(updateTime)}`
      : '';
    const url = `${FIREBASE_CONFIG.baseUrl}/${docPath}?${updateMaskParams}${updateTimeParam}`;

    const firestoreFields = {};
    for (const k of fieldPaths) {
      firestoreFields[k] = toFirestoreValue(fieldsToUpdate[k]);
    }

    const res = await fetch(url, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields: firestoreFields })
    });
    return res.ok;
  } catch (e) {
    console.error(`Error patching doc ${docPath}:`, e);
    return false;
  }
}

async function listAllUserIds() {
  try {
    const accessToken = await getFcmAccessToken();
    const ids = [];
    let pageToken = '';
    for (let page = 0; page < 10; page++) {
      const tokenParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
      const url = `${FIREBASE_CONFIG.baseUrl}/users?pageSize=300${tokenParam}`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) break;
      const data = await res.json();
      for (const d of data.documents || []) {
        ids.push(d.name.split('/').pop());
      }
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }
    return ids;
  } catch (e) {
    console.error('Error listing user IDs:', e);
    return [];
  }
}

function findTransactionIndex(list, transid, mobile) {
  if (!Array.isArray(list)) return -1;
  const tStr = String(transid || '').trim();
  const mStr = String(mobile || '').trim();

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

async function findUserByTransaction(transid, mobile) {
  const accessToken = await getFcmAccessToken();
  const tid = String(transid || '').trim();
  if (tid) {
    for (const docPath of ['Lineage/pending_transactions', 'Lineage/recent_transactions']) {
      try {
        const doc = await getFirestoreDoc(docPath, accessToken);
        const list = Array.isArray(doc?.list) ? doc.list : [];
        const hit = list.find((it) => {
          if (!it || typeof it !== 'object') return false;
          return [it.transid, it.id, it.trxId, it.operationId, it.rcpt]
            .some((v) => String(v || '').trim() === tid);
        });
        const hitUid = String(hit?.uid || hit?.customerId || '').trim();
        if (hitUid) {
          return { uid: hitUid, opData: hit };
        }
      } catch (_) {}
    }
  }
  const userIds = await listAllUserIds();
  const BATCH_SIZE = 25;
  for (let i = 0; i < userIds.length; i += BATCH_SIZE) {
    const batch = userIds.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async (uid) => {
        const basePath = `users/${uid}/transactions/history`;
        const baseHist = await getFirestoreDoc(basePath, accessToken);
        if (!baseHist) return null;
        const activePart = Math.max(0, Number(baseHist.activePart || 0));
        for (let part = activePart; part >= 0; part--) {
          const hist = part === 0
            ? baseHist
            : await getFirestoreDoc(`${basePath}${part}`, accessToken);
          if (hist && Array.isArray(hist.list)) {
            const idx = findTransactionIndex(hist.list, transid, mobile);
            if (idx !== -1) {
              return { uid, opData: hist.list[idx] };
            }
          }
        }
        return null;
      })
    );
    const hit = results.find(Boolean);
    if (hit) return hit;
  }

  return { uid: null, opData: null };
}

function parseTxCreatedAtMs(item) {
  const raw = String(item?.d || item?.createdAt || '').trim();
  if (!raw) return 0;

  const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw);
  const normalized = (!hasTimezone && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw))
    ? `${raw}+03:00`
    : raw;
  const ms = new Date(normalized).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

async function updateHistoryDoc(uid, transid, mobile, newStatus, providerMessage) {
  try {
    const accessToken = await getFcmAccessToken();
    const baseDocPath = `users/${uid}/transactions/history`;
    let docPath = baseDocPath;
    const baseHist = await getFirestoreDoc(baseDocPath, accessToken);
    if (baseHist) {
      const activePart = Math.max(0, Number(baseHist.activePart || 0));
      for (let part = activePart; part >= 0; part--) {
        const candidatePath = part === 0 ? baseDocPath : `${baseDocPath}${part}`;
        const candidateDoc = part === 0 ? baseHist : await getFirestoreDoc(candidatePath, accessToken);
        if (candidateDoc && Array.isArray(candidateDoc.list)) {
          if (findTransactionIndex(candidateDoc.list, transid, mobile) !== -1) {
            docPath = candidatePath;
            break;
          }
        }
      }
    }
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

        const wasFailedOrRefunded =
          prevStatus === 'failed' ||
          prevReadiness === 'غير جاهز' ||
          prevReadiness === 'فاشلة' ||
          targetItem.refunded === true;

        if ((isPending && wasTerminal) || (isSuccess && wasFailedOrRefunded)) {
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
          ? 'تم تسديد عملية الرصيد بنجاح !'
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

    let token = collectUserFcmTokens(fcmToken);
    if (!token.length) {
      const userDoc = await getFirestoreDoc(`users/${uid}`);
      token = collectUserFcmTokens(userDoc);
    }

    if (token.length) {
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

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  try {

    const payload = req.method === 'POST' ? (req.body || {}) : (req.query || {});
    const query = req.query || {};
    const action = String(payload.action || query.action || '').trim();
    if (action === 'done' || action === 'ban' || query.transid || payload.transid) {
      console.log('[Webhook Hit]', req.method, req.url, 'action=', action);
    }

    if (action === 'admin_verify_access') {
      if (req.method !== 'POST') {
        return res.status(405).json({ success: false, message: 'Method not allowed' });
      }
      if (!await verifyAdminFirebaseIdToken(req)) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
      }
      return res.status(200).json({ success: true });
    }

    if (action === 'admin_record_commission') {
      if (req.method !== 'POST') {
        return res.status(405).json({ success: false, message: 'Method not allowed' });
      }
      if (!isAdminAuthorized(req) && !(await verifyAdminFirebaseIdToken(req))) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
      }
      const targetUid = String(payload.uid || '').trim();
      const txItem = payload.tx;
      if (!targetUid || !txItem || typeof txItem !== 'object') {
        return res.status(400).json({ success: false, message: 'Missing uid or tx' });
      }
      const recorded = await recordCommissionEntryIfEligible(targetUid, txItem).catch(() => false);
      return res.status(200).json({ success: true, recorded: Boolean(recorded) });
    }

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

      const deleteAuthPromise = fetch(`https://identitytoolkit.googleapis.com/v1/projects/${FIREBASE_CONFIG.projectId}/accounts:delete`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${adminToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ localId: deleteUid })
      }).then(r => r.json()).catch(e => ({ error: String(e) }));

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

      const deleteDocPromise = deleteSubcolsPromise.then(() => {
        return fetch(`${FIREBASE_CONFIG.baseUrl}/users/${deleteUid}`, {
          method: 'DELETE',
          headers: { 'Authorization': `Bearer ${adminToken}` }
        }).then(r => r.status).catch(e => String(e));
      });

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

      if (!resolvedUid && (targetEmailInput || targetPhoneInput)) {
        const lookupEmail = targetEmailInput || `${targetPhoneInput}@starmobile.com`;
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

      if (!result.ok && (targetEmailInput || targetPhoneInput)) {
        const fallbackEmail = targetEmailInput || `${targetPhoneInput}@starmobile.com`;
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
      const adminOk = isAdminAuthorized(req);
      const userOk = adminOk ? true : Boolean(await verifyFirebaseIdToken(req));
      if (!userOk) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
      }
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

    if (action === 'ai_support_reply') {
      return await handleAiSupport(req, res);
    }

    if (action === 'admin_alert' || action === 'admin_support_message' || action === 'admin_deposit_alert' || action === 'admin_network_alert') {
      const adminOk = isAdminAuthorized(req);
      const userOk = adminOk ? true : Boolean(await verifyFirebaseIdToken(req));
      if (!userOk) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
      }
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
      const adminOk = isAdminAuthorized(req) || Boolean(await verifyAdminFirebaseIdToken(req));
      if (!adminOk) {
        return res.status(401).json({ success: false, message: 'Unauthorized broadcast' });
      }
      const bTitle = String(payload.title || query.title || 'إشعار عام').trim();
      const bBody = String(payload.body || query.body || '').trim();
      await sendFcmPushToAllUsers({ title: bTitle, body: bBody });
      return res.status(200).json({ success: true, message: 'Broadcast push sent' });
    }

    if (action === 'refresh_config_push') {
      const adminOk = isAdminAuthorized(req) || Boolean(await verifyAdminFirebaseIdToken(req));
      if (!adminOk) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
      }
      await sendSilentConfigRefreshPush();
      return res.status(200).json({ success: true, message: 'Silent config refresh sent' });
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
    let message = String(
      payload.reason ||
        query.reason ||
        payload.resultDesc ||
        query.resultDesc ||
        payload.desc ||
        query.desc ||
        payload.message ||
        query.message ||
        payload.providerMessage ||
        payload.note ||
        query.note ||
        ''
    ).trim();
    let serviceName = String(payload.service || query.service || payload.op || 'عملية إلكترونية').trim();

    const backpass = String(query.backpass || payload.backpass || '').trim();
    const hasValidBackpass = isAdminAuthorized(req) || verifyBackpass(transid, backpass);
    if (!hasValidBackpass && backpass) {
      console.warn(`[Yrbso Webhook] Unauthorized callback (wrong backpass) for transid=${transid}`);
      return res.status(401).send('Unauthorized (Invalid backpass)');
    }
    if (!hasValidBackpass && !transid) {
      console.warn('[Yrbso Webhook] Unauthorized callback (no transid and no backpass)');
      return res.status(401).send('Unauthorized');
    }

    if (action === 'done' || action === 'ban') {
      status = action === 'done' ? 'success' : 'failed';
      readiness = action === 'done' ? 'جاهز' : 'فاشلة';
    }

    if (serviceName.includes('تغذية') || serviceName.includes('إيداع') || serviceName.includes('deposit') ||
        String(payload.t || query.t || '').includes('تغذية') || String(payload.t || query.t || '').includes('إيداع')) {
      console.log(`[AlQahoum Webhook] Deposit request ignored (${serviceName}) - strictly handled by Admin App.`);
      return res.status(200).send('OK (Deposit handled by admin)');
    }

    let targetUid = String(query.userId || payload.userId || query.uid || payload.uid || '').trim();
    if (!targetUid && req.url) {
      const pathPart = String(req.url).split('?')[0];
      const match = pathPart.match(/\/api\/webhook\/([^/?#]+)/);
      if (match && match[1]) {
        targetUid = decodeURIComponent(match[1]).trim();
      }
    }

    if (/^\d{9,}$/.test(targetUid)) {
      if (!transid) transid = targetUid;
      targetUid = '';
    }

    const needsProviderStatusQuery = (!status && !readiness) || (status === 'failed' && !message);
    if (needsProviderStatusQuery && transid) {
      try {
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Provider status lookup timeout')), 2500)
        );
        let statusRes = await Promise.race([
          yrbsoRequest('/info', {
            action: 'status',
            transid,
            mobile,
          }),
          timeoutPromise,
        ]);
        let norm = normalizeYrbsoResponse(statusRes.data, 'status', transid);
        if (!status && !readiness && (norm.statusUnknown || String(statusRes.data?.resultCode ?? '') !== '0') && process.env.NORTH_PROVIDER_USERID) {
          try {
            const northCfg = getYrbsoNorthConfig();
            const northRes = await Promise.race([
              yrbsoRequest(
                '/info',
                { action: 'status', transid, mobile: mobile || northCfg.username },
                northCfg
              ),
              timeoutPromise,
            ]);
            if (String(northRes.data?.resultCode ?? '') === '0') {
              statusRes = northRes;
              norm = normalizeYrbsoResponse(northRes.data, 'status', transid);
            }
          } catch (_) {}
        }
        if (!status && !readiness && !norm.statusUnknown) {
          status = String(norm.status || '').toLowerCase();
          readiness = String(norm.readiness || '');
        }
        if (!amount && norm.price) amount = Number(norm.price);
        if (!message && !norm.statusUnknown) {
          const providerMsg = String(
            norm.resultDesc ||
              statusRes.data?.reason ||
              statusRes.data?.resultDesc ||
              statusRes.data?.desc ||
              ''
          ).trim();
          if (providerMsg && providerMsg !== 'success' && providerMsg !== 'فشلت العملية') {
            message = providerMsg;
          }
        }
      } catch (e) {
        console.warn('Error querying Yrbso status in webhook:', e?.message || e);
      }
    }

    console.log(`[AlQahoum Webhook] Incoming: transid=${transid}, mobile=${mobile}, status=${status}, uid=${targetUid}`);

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

    const historyResult = await updateHistoryDoc(targetUid, transid, mobile, newStatusStr, message);
    const matchedHistoryItem = historyResult?.item || null;
    const prevHistoryItem = historyResult?.prevItem || matchedOpData || null;
    const resolvedItem = matchedHistoryItem || matchedOpData;
    const trustedItem = prevHistoryItem || resolvedItem;
    amount = Number(trustedItem?.a || trustedItem?.amount || 0);
    if ((!serviceName || serviceName === 'عملية إلكترونية') && resolvedItem) {
      serviceName = resolvedItem.op || resolvedItem.t || resolvedItem.service || serviceName;
    }
    const finalTransid = transid || resolvedItem?.transid || resolvedItem?.id || `${Date.now()}`;

    const DELAY_THRESHOLD_SECONDS = 15;
    const wasPendingBefore = historyResult
      ? Boolean(historyResult.wasPendingBefore)
      : Boolean(
          matchedOpData &&
          (matchedOpData.s === 'pending' || matchedOpData.r === 'قيد الانتظار')
        );
    const txDateMs = parseTxCreatedAtMs(prevHistoryItem || resolvedItem);
    const elapsedSeconds = txDateMs > 0 ? (Date.now() - txDateMs) / 1000 : 0;
    const shouldSendNotification = wasPendingBefore;

    const msgCfg = await getMessagesConfig();
    const translatedReason = applyProviderErrorRules(
      message || 'رفض من المزود',
      msgCfg?.provider_error_rules
    );
    const inferredServiceKey = inferServiceKeyFromName(serviceName);

    if (isSuccess) {
      if (serviceName.includes('تغذية') || serviceName.includes('إيداع') || serviceName.includes('deposit')) {
        return res.status(200).send('OK (Deposit ignored in success notification)');
      }
      await Promise.all([
        updateRecentTransactionStatus(finalTransid, 'completed', null),
        removePendingTransaction([finalTransid, resolvedItem?.id]),
      ]).catch(() => null);
      if (shouldSendNotification) {
        const tpl = resolveNotificationTemplate(
          msgCfg,
          'operation_success',
          { serviceName, transid: finalTransid, mobile, amount },
          {
            title: 'اكتمال عملية سداد',
            body: `تم اكتمال وتنفيذ عمليتك المعلقة بنجاح (الخدمة: ${serviceName} - رقم: ${finalTransid}).`,
          }
        );
        if (tpl.enabled) {
          await sendCustomerAppNotification(
            targetUid,
            tpl.title,
            tpl.body,
            'operation_success',
            finalTransid,
            null,
            { storeInFirestore: true }
          );
        }
      }
      console.log(`[AlQahoum Webhook] Transaction ${finalTransid} marked SUCCESS for user ${targetUid} (wasPending=${wasPendingBefore}, elapsed=${elapsedSeconds.toFixed(1)}s, cloudPush=${shouldSendNotification})`);
      return res.status(200).send('OK');
    }

    if (isFailed) {
      let userFcmToken = null;
      let refundedNewBalance = null;
      const alreadyRefundedBefore = Boolean(prevHistoryItem?.refunded);

      if (amount > 0 && !alreadyRefundedBefore) {
        try {
          const accessToken = await getFcmAccessToken();
          const userPath = `users/${targetUid}`;
          const fullUserName = `projects/${FIREBASE_CONFIG.projectId}/databases/(default)/documents/${userPath}`;
          for (let attempt = 0; attempt < 3; attempt++) {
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
            const getRes = await fetch(
              `${FIREBASE_CONFIG.baseUrl}/${userPath}?transaction=${encodeURIComponent(transaction)}`,
              { headers: { Authorization: `Bearer ${accessToken}` } }
            );
            if (!getRes.ok) break;
            const rawUser = await getRes.json();
            const userDoc = fromFirestoreFields(rawUser.fields || {});
            userFcmToken = collectUserFcmTokens(userDoc);
            const currentBalance = Number(userDoc.balance || 0);
            const newBalance = Number((currentBalance + amount).toFixed(2));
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
                      name: fullUserName,
                      fields: { balance: toFirestoreValue(newBalance) },
                    },
                    updateMask: { fieldPaths: ['balance'] },
                  },
                ],
              }),
            });
            if (commitRes.status === 409 && attempt < 2) continue;
            if (commitRes.ok) {
              refundedNewBalance = newBalance;
              console.log(`[AlQahoum Webhook] Refunded ${amount} YER to ${targetUid}. New balance: ${newBalance}`);
            }
            break;
          }
        } catch (refundErr) {
          console.warn('[AlQahoum Webhook] Atomic refund error:', refundErr?.message || refundErr);
        }
      }
      if (refundedNewBalance !== null) {
        await updateDirectoryBalance(targetUid, refundedNewBalance).catch(() => null);
      }
      await Promise.all([
        updateRecentTransactionStatus(finalTransid, 'failed', refundedNewBalance),
        markPendingTransactionFailed(
          [finalTransid, resolvedItem?.id],
          translatedReason,
          resolvedItem || prevHistoryItem || {
            id: finalTransid,
            transid: finalTransid,
            uid: targetUid,
            t: serviceName,
            op: serviceName,
            p: mobile,
            a: amount,
            source: 'auto',
          }
        ),
      ]).catch(() => null);

      if (!alreadyRefundedBefore) {
        const tpl = resolveNotificationTemplate(
          msgCfg,
          'operation_failed',
          { serviceName, transid: finalTransid, mobile, amount, reason: translatedReason },
          {
            title: 'تعذر تنفيذ العملية واسترجاع الرصيد',
            body: `تعذر تنفيذ عمليتك رقم ${finalTransid} (${serviceName}) - السبب: ${translatedReason}. تم استرجاع مبلغ ${amount} ريال وإضافته إلى رصيدك.`,
          }
        );
        if (tpl.enabled) {
          await sendCustomerAppNotification(
            targetUid,
            tpl.title,
            tpl.body,
            'operation_failed',
            finalTransid,
            userFcmToken,
            { storeInFirestore: true }
          );
        }
      }
      await dispatchMatchingServiceNotifications({
        uid: targetUid,
        serviceKey: inferredServiceKey,
        trigger: 'on_failed',
        transid: finalTransid,
        fcmToken: userFcmToken || '',
        vars: { serviceName, amount, mobile, transid: finalTransid, reason: translatedReason },
      });
      console.log(`[AlQahoum Webhook] Transaction ${finalTransid} marked FAILED and REFUNDED for user ${targetUid} (wasPending=${wasPendingBefore}, elapsed=${elapsedSeconds.toFixed(1)}s, cloudPush=${shouldSendNotification})`);
      return res.status(200).send('OK');
    }

    return res.status(200).send('OK');

  } catch (error) {
    console.error('[AlQahoum Webhook Error]:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
}
