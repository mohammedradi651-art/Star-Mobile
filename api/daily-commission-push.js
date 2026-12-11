import crypto from 'crypto';
import { getFirebaseConfig, getFcmConfig } from './_env.js';
import { isAdminAuthorized } from './_auth.js';
import { getMessagesConfig, resolveNotificationTemplate } from './_messages-config.js';
import {
  matchRate,
  resolveEffectiveRate,
  isTxCompletedStrict,
  isNorthGatewayTx,
  toYemenYmdAndMonthKey,
  appendCommissionEntriesToMonthDoc,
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

function isTxCompletedStrict(tx) {
  const s = String(tx.s || tx.status || '').toLowerCase().trim();
  return (
    s === 'completed' ||
    s === 'success' ||
    s === 'ناجحة' ||
    s === 'مكتملة' ||
    s === 'جاهز' ||
    s === 'جاهزة'
  );
}

function isNorthGatewayTx(tx) {
  const text = `${tx.t || ''} ${tx.transactionType || ''} ${tx.op || ''} ${tx.net || ''} ${tx.cat || ''} ${tx.note || ''} ${tx.service || ''}`.toLowerCase();
  return (
    text.includes('بوابة الشمال') ||
    text.includes('الشمال') ||
    text.includes('yemen_north') ||
    text.includes('yemen_mobile_north')
  );
}

function parseIsoWithYemenFallbackMs(raw) {
  const str = String(raw || '').trim();
  if (!str) return NaN;
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(str);
  const norm = (!hasTz && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(str)) ? `${str}+03:00` : str;
  return Date.parse(norm);
}

function resolveEffectiveRate(matched, rawTxDate) {
  if (!matched) return 0;
  const history = Array.isArray(matched.history) ? matched.history : [];
  if (history.length === 0) return Number(matched.rate || 0);
  const txMs = parseIsoWithYemenFallbackMs(rawTxDate);
  if (Number.isNaN(txMs)) return Number(matched.rate || 0);
  let chosen = null;
  for (const h of history) {
    const effMs = parseIsoWithYemenFallbackMs(h?.effectiveFrom);
    if (!Number.isNaN(effMs) && effMs <= txMs) {
      chosen = Number(h.rate || 0);
    }
  }
  return chosen === null ? 0 : chosen;
}

function matchRate(tx, rates) {
  const rateServiceKey = String(tx.rateServiceKey || '').trim().toLowerCase();
  const text = `${tx.t || ''} ${tx.transactionType || ''} ${tx.op || ''} ${tx.operationType || ''} ${tx.net || ''} ${tx.network || ''} ${tx.cat || ''} ${tx.category || ''} ${tx.itemType || ''} ${tx.serviceName || ''} ${tx.note || ''} ${tx.notes || ''} ${tx.networkName || ''}`.toLowerCase();
  const findByKeywords = (mustAll) =>
    rates.find((r) => {
      const s = String(r.service || '').toLowerCase();
      return mustAll.every((k) => s.includes(k));
    }) || null;

  if (
    rateServiceKey === 'you_unified' ||
    text.includes('الربط الموحد') ||
    text.includes('الموحد') ||
    text.includes('موحدة') ||
    text.includes('unified')
  ) {
    const unified = findByKeywords(['الربط الموحد']) || findByKeywords(['الموحد']);
    if (unified) return unified;
  }

  for (const r of rates) {
    const svc = String(r.service || '').trim().toLowerCase();
    if (svc && text.includes(svc)) return r;
  }

  if (rateServiceKey === 'baity_networks' || text.includes('بيتي') || text.includes('baity')) {
    const baityMatch = findByKeywords(['شبكات بيتي']) || findByKeywords(['بيتي']);
    if (baityMatch) return baityMatch;
  }

  const hasCard = String(tx.cardNumber || '').trim().length > 0 || String(tx.networkName || '').trim().length > 0;
  if (
    !text.includes('الوادي') &&
    (hasCard || text.includes('كرت') || text.includes('كروت') || text.includes('شبك') || text.includes('وايرلس') || text.includes('واي فاي') || text.includes('wifi'))
  ) {
    const cardMatch = rates.find(r => String(r.service || '').trim() === 'الشبكات') || findByKeywords(['شبك']) || findByKeywords(['كرت']);
    if (cardMatch) return cardMatch;
  }

  if (text.includes('موبايل') || text.includes('yemen') || text.includes('مزايا')) {
    if (text.includes('فوري')) return findByKeywords(['موبايل', 'فوري']) || findByKeywords(['فوري']);
    if (text.includes('باقة') || text.includes('باقات') || String(tx.cat || tx.category || '').trim().length > 0) {
      return findByKeywords(['موبايل', 'باقات']) || findByKeywords(['موبايل']);
    }
    return findByKeywords(['موبايل', 'رصيد']) || findByKeywords(['موبايل']);
  }
  if (text.includes('يمن فورجي') || text.includes('يمن 4g') || text.includes('yem4g') || text.includes('فورجي') || text.includes('4g')) {
    return findByKeywords(['فورجي']) || findByKeywords(['4g']);
  }
  if (text.includes('عدن نت') || text.includes('عدن') || text.includes('aden')) {
    return findByKeywords(['عدن']);
  }
  if (text.includes('منظومة الوادي') || text.includes('الوادي')) {
    return findByKeywords(['الوادي']);
  }
  if (text.includes('كهرباء')) {
    return findByKeywords(['كهرباء']);
  }
  if (text.includes('مياه') || text.includes('ماء')) {
    return findByKeywords(['ماء']) || findByKeywords(['مياه']);
  }
  if (text.includes('ببجي') || text.includes('pubg')) {
    return findByKeywords(['ببجي']);
  }
  if (text.includes('فري فاير') || text.includes('freefire') || text.includes('free fire')) {
    return findByKeywords(['فري فاير']);
  }
  if (
    rateServiceKey === 'games' ||
    text.includes('لعب') ||
    text.includes('ألعاب') ||
    text.includes('العاب') ||
    text.includes('جواهر') ||
    text.includes('شدات') ||
    text.includes('تيك توك') ||
    text.includes('لودو')
  ) {
    return rates.find(r => String(r.service || '').trim() === 'الألعاب') || findByKeywords(['الألعاب']) || findByKeywords(['العاب']);
  }
  if (rateServiceKey.startsWith('sabafon') || text.includes('سبأفون') || text.includes('سبافون') || text.includes('sabafon')) {
    if (rateServiceKey === 'sabafon_units' || text.includes('وحدات')) {
      return findByKeywords(['سبأفون', 'وحدات']) || findByKeywords(['سبافون', 'وحدات']) || findByKeywords(['وحدات']);
    }
    if (rateServiceKey === 'sabafon_south' || text.includes('جنوب')) {
      return findByKeywords(['سبأفون', 'جنوب']) || findByKeywords(['سبافون', 'جنوب']) || findByKeywords(['باقات الجنوب']);
    }
    if (text.includes('فوري')) {
      return findByKeywords(['سبأفون', 'فوري']) || findByKeywords(['سبافون', 'فوري']);
    }
    return rates.find(r => String(r.service || '').includes('سبأفون') && String(r.service || '').includes('باقات') && !String(r.service || '').includes('جنوب')) ||
      findByKeywords(['سبأفون']) || findByKeywords(['سبافون']);
  }
  if (
    rateServiceKey === 'y_credit' ||
    rateServiceKey === 'y_packages' ||
    text.includes('تسديد واي') ||
    text.includes('رصيد واي') ||
    text.includes('فوري واي') ||
    text.includes('باقات واي') ||
    text.includes('باقة واي') ||
    text.includes('واي -') ||
    String(tx.net || '').trim() === 'واي' ||
    /\bwhy\b/.test(text)
  ) {
    if (text.includes('فوري')) return findByKeywords(['واي', 'فوري']) || findByKeywords(['واي']);
    if (rateServiceKey === 'y_packages' || text.includes('باقة') || text.includes('باقات')) {
      return findByKeywords(['واي', 'باقات']) || findByKeywords(['واي']);
    }
    return findByKeywords(['واي', 'رصيد']) || findByKeywords(['واي']);
  }
  const isYou =
    String(tx.service || '').toLowerCase() === 'you' ||
    String(tx.service || '').toLowerCase() === 'mtn' ||
    /\b(you|mtn)\b/.test(text) ||
    text.includes('تسديد يو') ||
    text.includes('رصيد يو') ||
    text.includes('فوري يو') ||
    text.includes('باقات يو') ||
    text.includes('باقة يو') ||
    text.includes('يو -');
  if (isYou) {
    if (text.includes('فوري')) return findByKeywords(['يو', 'فوري']) || findByKeywords(['يو']);
    if (text.includes('باقة') || text.includes('باقات')) return findByKeywords(['يو', 'باقات']) || findByKeywords(['يو']);
    return findByKeywords(['يو', 'رصيد']) || findByKeywords(['يو']);
  }
  if (text.includes('انترنت') || text.includes('إنترنت') || text.includes('adsl')) {
    return findByKeywords(['الإنترنت']) || findByKeywords(['انترنت']);
  }
  if (text.includes('ثابت') || text.includes('هاتف')) {
    return findByKeywords(['الثابت']);
  }
  return null;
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

async function sendFcm(accessToken, fcmToken, title, body) {
  if (!fcmToken || fcmToken.trim().length < 10) return false;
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
          token: fcmToken.trim(),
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

      const fcmToken = fromFsValue(uDoc.fields?.fcmToken) || '';
      if (!fcmToken) continue;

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
            if (isNorthGatewayTx(tx)) continue;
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
            const amt = Math.abs(Number(tx.a ?? tx.amount ?? 0));
            if (!amt) continue;

            const txId = String(tx.transid || tx.id || tx.operationId || tx.transactionId || `${ymd}_${amt}_${entriesToSync.length}`).trim();
            entriesToSync.push({
              txId,
              date: rawDate,
              ymd,
              serviceName: String(matched.service || ''),
              rate: effRate,
              amount: amt,
              commission: Math.round(amt * effRate * 10000) / 10000,
              sourceUid: targetId,
              targetPhone: String(tx.ph || tx.targetPhone || tx.recipientPhoneNumber || ''),
              net: String(tx.net || tx.network || ''),
              cat: String(tx.cat || tx.category || tx.itemType || ''),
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
            if (String(e?.ymd || '') === targetYmd) {
              totalCol += Number(e?.amount || 0);
              totalCom += Number(e?.commission || 0);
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

      const ok = await sendFcm(accessToken, fcmToken, title, body);
      if (ok) sentCount++;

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
