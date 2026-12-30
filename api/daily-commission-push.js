import crypto from 'crypto';
import { getFirebaseConfig, getFcmConfig } from './_env.js';
import { isAdminAuthorized } from './_auth.js';
import { getMessagesConfig, resolveNotificationTemplate } from './_messages-config.js';
import { collectUserFcmTokens } from './_notify.js';
import {
  matchRate,
  resolveEffectiveRate,
  isTxCompletedStrict,
  isNorthGatewayTx,
  toYemenYmdAndMonthKey,
  appendCommissionEntriesToMonthDoc,
  getAppConfigForCommissions,
  resolveCommissionableAmount,
} from './_commissions-ledger.js';

const FIREBASE_CONFIG = getFirebaseConfig();
const FCM_CONFIG = getFcmConfig();

let cachedAccessToken = null;
let cachedTokenExpiry = 0;

async function getAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedAccessToken && now < cachedTokenExpiry - 300) {
    return cachedAccessToken;
  }
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: FCM_CONFIG.clientEmail,
    scope:
      'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now
  };
  const b64url = (v) =>
    Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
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
  if (!res.ok) throw new Error(`OAuth error ${res.status}`);
  const tok = await res.json();
  cachedAccessToken = tok.access_token;
  cachedTokenExpiry = now + (tok.expires_in || 3600);
  return cachedAccessToken;
}

function fromFsValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromFsValue);
  if ('mapValue' in v) {
    const out = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) {
      out[k] = fromFsValue(val);
    }
    return out;
  }
  return null;
}

function toFsValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val)
      ? { integerValue: String(val) }
      : { doubleValue: val };
  }
  if (Array.isArray(val)) return { arrayValue: { values: val.map(toFsValue) } };
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) fields[k] = toFsValue(v);
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function formatNum(v) {
  const r = Math.round(Number(v || 0) * 10000) / 10000;
  return String(r);
}

function getYesterdayYemenYmd() {
  const yemenNow = new Date(Date.now() + 3 * 3600 * 1000);
  const yest = new Date(yemenNow.getTime() - 86400000);
  return yest.toISOString().slice(0, 10);
}

async function sendFcm(accessToken, fcmTokenOrList, title, body) {
  const tokens = collectUserFcmTokens(fcmTokenOrList);
  if (!tokens.length) return false;
  const results = await Promise.all(
    tokens.map(async (tok) => {
      try {
        const res = await fetch(
          `https://fcm.googleapis.com/v1/projects/${FCM_CONFIG.projectId}/messages:send`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              message: {
                token: tok,
                notification: { title, body },
                android: {
                  priority: 'high',
                  notification: {
                    channel_id: 'alqahoum_high_importance',
                    sound: 'default'
                  }
                },
                data: { title, body, type: 'daily_commission' }
              }
            })
          }
        );
        return res.ok;
      } catch (_) {
        return false;
      }
    })
  );
  return results.some(Boolean);
}

export default async function handler(req, res) {
  try {
    const cronSecret = String(process.env.CRON_SECRET || '').trim();
    const authHeader = String(req.headers?.authorization || '').trim();
    const expectedCronAuth = cronSecret ? `Bearer ${cronSecret}` : '';
    const cronValid =
      Boolean(expectedCronAuth) &&
      authHeader.length === expectedCronAuth.length &&
      crypto.timingSafeEqual(Buffer.from(authHeader), Buffer.from(expectedCronAuth));
    if (!cronValid && !isAdminAuthorized(req)) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
    const accessToken = await getAccessToken();
    const targetYmd = (req.query?.date || '').trim() || getYesterdayYemenYmd();

    let rates = [];
    const ratesRes = await fetch(
      `${FIREBASE_CONFIG.baseUrl}/settings/advanced_commissions`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (ratesRes.ok) {
      const rDoc = await ratesRes.json();
      const parsed = fromFsValue(rDoc.fields?.rates);
      if (Array.isArray(parsed) && parsed.length > 0) rates = parsed;
    }
    if (rates.length === 0) {
      return res.status(200).json({ ok: true, targetYmd, sentCount: 0, reason: 'no_rates_configured' });
    }
    const appConfig = await getAppConfigForCommissions(accessToken);

    const userDocs = [];
    let pageToken = '';
    do {
      const url = `${FIREBASE_CONFIG.baseUrl}/users?pageSize=300${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const usersRes = await fetch(url, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (!usersRes.ok) throw new Error(`Users fetch failed ${usersRes.status}`);
      const usersJson = await usersRes.json();
      if (Array.isArray(usersJson.documents)) {
        userDocs.push(...usersJson.documents);
      }
      pageToken = usersJson.nextPageToken || '';
    } while (pageToken);

    const childrenByAgent = new Map();
    for (const uDoc of userDocs) {
      const childUid = uDoc.name.split('/').pop();
      const parentId = String(fromFsValue(uDoc.fields?.parentAgentId) || '').trim();
      if (parentId) {
        if (!childrenByAgent.has(parentId)) childrenByAgent.set(parentId, []);
        childrenByAgent.get(parentId).push(childUid);
      }
    }

    let sentCount = 0;

    for (const uDoc of userDocs) {
      const uid = uDoc.name.split('/').pop();
      const isAgent =
        fromFsValue(uDoc.fields?.agentEnabled) === true ||
        fromFsValue(uDoc.fields?.isAgent) === true;
      if (!isAgent) continue;

      const fcmToken = collectUserFcmTokens(uDoc.fields);

      const agentActivatedAt = String(
        fromFsValue(uDoc.fields?.agentActivatedAt) || ''
      ).trim();
      const activatedMs = agentActivatedAt ? Date.parse(agentActivatedAt) : NaN;

      const targetUids = [uid, ...(childrenByAgent.get(uid) || [])];
      const monthKey = `${targetYmd.slice(5, 7)}-${targetYmd.slice(0, 4)}`;
      const entriesToSync = [];

      for (const targetId of targetUids) {
        const baseHistRes = await fetch(
          `${FIREBASE_CONFIG.baseUrl}/users/${targetId}/transactions/history`,
          { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        if (!baseHistRes.ok) continue;
        const baseHistJson = await baseHistRes.json();
        const activePart = Math.max(0, Number(fromFsValue(baseHistJson.fields?.activePart) || 0));
        const allLists = [fromFsValue(baseHistJson.fields?.list)];
        for (let part = activePart; part >= 1; part--) {
          const pRes = await fetch(
            `${FIREBASE_CONFIG.baseUrl}/users/${targetId}/transactions/history${part}`,
            { headers: { Authorization: `Bearer ${accessToken}` } }
          );
          if (pRes.ok) {
            const pJson = await pRes.json();
            allLists.push(fromFsValue(pJson.fields?.list));
          }
        }

        for (const list of allLists) {
          if (!Array.isArray(list)) continue;
          for (const tx of list) {
            if (!isTxCompletedStrict(tx)) continue;
            const dir = String(tx.dir || tx.direction || '').toLowerCase();
            const typeStr = String(tx.t || tx.transactionType || '');
            if (dir === 'credit' || typeStr.includes('إيداع') || typeStr.includes('تغذية') || typeStr.includes('تحويل لمشترك')) continue;

            const rawDate = String(tx.d || tx.date || tx.createdAt || '');
            const { ymd } = toYemenYmdAndMonthKey(rawDate);
            if (ymd !== targetYmd) continue;
            if (!Number.isNaN(activatedMs)) {
              const txMs = Date.parse(rawDate);
              if (!Number.isNaN(txMs) && txMs < activatedMs) continue;
            }

            const matched = matchRate(tx, rates);
            if (!matched) continue;
            const effRate = resolveEffectiveRate(matched, rawDate);
            if (effRate <= 0) continue;
            const rawPaidAmt = Math.abs(Number(tx.a ?? tx.amount ?? 0));
            if (!rawPaidAmt) continue;
            const commissionBaseAmt = resolveCommissionableAmount(rawPaidAmt, matched.service, appConfig);

            const txId = String(tx.transid || tx.id || tx.operationId || tx.transactionId || `${ymd}_${rawPaidAmt}_${entriesToSync.length}`).trim();
            entriesToSync.push({
              id: txId,
              d: ymd,
              s: String(matched.service || ''),
              r: effRate,
              a: rawPaidAmt,
              c: Math.round(commissionBaseAmt * effRate * 10000) / 10000,
            });
          }
        }
      }

      if (entriesToSync.length > 0) {
        await appendCommissionEntriesToMonthDoc(uid, monthKey, entriesToSync, accessToken).catch(() => null);
      }

      let totalCol = 0;
      let totalCom = 0;
      const monthRes = await fetch(
        `${FIREBASE_CONFIG.baseUrl}/users/${uid}/commissions/${monthKey}`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (monthRes.ok) {
        const mDoc = await monthRes.json();
        const mEntries = fromFsValue(mDoc.fields?.entries);
        if (Array.isArray(mEntries)) {
          for (const e of mEntries) {
            if (String(e?.d || e?.ymd || '') === targetYmd) {
              totalCol += Number(e?.a ?? e?.amount ?? 0);
              totalCom += Number(e?.c ?? e?.commission ?? 0);
            }
          }
        }
      }

      if (totalCom <= 0) continue;

      const arabicDays = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
      const dObj = new Date(`${targetYmd}T12:00:00Z`);
      const dayName = Number.isNaN(dObj.getTime()) ? '' : arabicDays[dObj.getUTCDay()];
      const dayDateFull = dayName ? `${dayName} ${targetYmd}` : targetYmd;

      const msgCfg = await getMessagesConfig();
      const comTpl = resolveNotificationTemplate(
        msgCfg,
        'daily_commission',
        {
          commission: formatNum(totalCom),
          totalCollections: formatNum(totalCol),
          dayDate: dayDateFull,
        },
        {
          title: 'تم اضافة مبلغ عمولة',
          body: `تم اضافة ${formatNum(totalCom)} ليوم ${dayDateFull} اجمالي تحصيلاتكم ${formatNum(totalCol)} الى قسم العمولات اليومية ،للتفاصيل زور قسم العمولات المتقدم في التطبيق`,
        }
      );
      if (!comTpl.enabled) continue;
      const title = comTpl.title;
      const body = comTpl.body;

      if (fcmToken.length) {
        const ok = await sendFcm(accessToken, fcmToken, title, body);
        if (ok) sentCount++;
      }

      try {
        const pUrl = `${FIREBASE_CONFIG.baseUrl}/users/${uid}/notifications/${uid}`;
        const pRes = await fetch(pUrl, {
          headers: { Authorization: `Bearer ${accessToken}` }
        });
        let existingNotifs = [];
        if (pRes.ok) {
          const pData = await pRes.json();
          const parsed = fromFsValue(pData.fields?.notifications);
          if (Array.isArray(parsed)) existingNotifs = parsed;
        }
        const newNotif = {
          id: `com_${targetYmd}_${Date.now()}`,
          title,
          body,
          type: 'daily_commission',
          createdAt: new Date(Date.now() + 3 * 3600 * 1000)
            .toISOString()
            .replace('Z', '+03:00'),
          isRead: false
        };
        const updatedNotifs = [newNotif, ...existingNotifs].slice(0, 35);
        const unreadCount = updatedNotifs.filter((n) => n?.isRead !== true).length;
        await fetch(pUrl, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            fields: {
              userId: toFsValue(uid),
              notifications: toFsValue(updatedNotifs),
              unreadCount: toFsValue(unreadCount),
              updatedAt: toFsValue(new Date().toISOString())
            }
          })
        });
      } catch (_) {}
    }

    return res.status(200).json({ ok: true, date: targetYmd, sentCount });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
}
