/**
 * api/daily-commission-push.js
 * مهمة مجدولة يومياً الساعة 6:00 صباحاً بتوقيت اليمن (03:00 UTC)
 * تحسب عمولة أمس لكل عميل وترسل إشعاراً سحابياً رسمياً (FCM V1) + تحفظه في إشعاراته الشخصية.
 */

import crypto from 'crypto';
import { getFirebaseConfig, getFcmConfig } from './_env.js';

const FIREBASE_CONFIG = getFirebaseConfig();
const FCM_CONFIG = getFcmConfig();

const DEFAULT_RATES = [
  { service: 'تسديد رصيد يمن موبايل', rate: 0.02 },
  { service: 'باقات يمن موبايل', rate: 0.02 },
  { service: 'شحن فوري يمن موبايل', rate: 0.02 },
  { service: 'شحن فوري يو', rate: 0.04 },
  { service: 'شحن فوري سبأفون', rate: 0.03 },
  { service: 'شحن فوري واي', rate: 0.05 },
  { service: 'رصيد يو', rate: 0.04 },
  { service: 'باقات يو', rate: 0.04 },
  { service: 'باقات يو الموحدة جنوب', rate: 0.015 },
  { service: 'رصيد سبأفون', rate: 0.03 },
  { service: 'باقات سبأفون', rate: 0.03 },
  { service: 'الإنترنت الأرضي', rate: 0.02 },
  { service: 'الهاتف الثابت', rate: 0.02 },
  { service: 'عدن نت', rate: 0.02 },
  { service: 'يمن فورجي', rate: 0.02 },
  { service: 'شدات ببجي موبايل', rate: 0.03 },
  { service: 'جواهر فري فاير', rate: 0.03 }
];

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

function matchRate(tx, rates) {
  const text = `${tx.t || ''} ${tx.transactionType || ''} ${tx.op || ''} ${tx.net || ''} ${tx.cat || ''} ${tx.note || ''} ${tx.networkName || ''}`.toLowerCase();
  for (const r of rates) {
    if (text.includes(String(r.service || '').toLowerCase())) return r;
  }
  const hasCard = String(tx.cardNumber || '').trim().length > 0 || String(tx.networkName || '').trim().length > 0;
  if (hasCard || text.includes('كرت') || text.includes('كروت') || text.includes('شبك') || text.includes('وايرلس') || text.includes('واي فاي') || text.includes('wifi')) {
    const cardMatch = rates.find(r => {
      const s = String(r.service || '').toLowerCase();
      return s.includes('شبك') || s.includes('كرت') || s.includes('كروت');
    });
    if (cardMatch) return cardMatch;
  }
  const netOp = `${tx.net || ''} ${tx.op || ''} ${tx.operatorName || ''}`.toLowerCase();
  let kw = null;
  if (netOp.includes('يمن فورجي') || netOp.includes('يمن 4g') || text.includes('يمن فورجي') || text.includes('يمن 4g')) {
    kw = 'فورجي';
  } else if (text.includes('موبايل') || text.includes('yemen')) {
    if (text.includes('فوري')) kw = 'فوري';
    else if (text.includes('باقة') || text.includes('باقات') || String(tx.cat || '').trim().length > 0) kw = 'باقات يمن موبايل';
    else kw = 'يمن موبايل';
  } else if (text.includes('فورجي') || text.includes('4g')) kw = 'فورجي';
  else if (text.includes('سبأ') || text.includes('سبا')) kw = 'سبأفون';
  else if (text.includes('يو') || text.includes('you')) kw = 'يو';
  else if (text.includes('واي') || text.includes('why')) kw = 'واي';
  else if (text.includes('عدن') || text.includes('aden')) kw = 'عدن نت';
  else if (text.includes('انترنت') || text.includes('adsl')) kw = 'الإنترنت';
  else if (text.includes('ثابت') || text.includes('هاتف')) kw = 'الثابت';
  else if (text.includes('ببجي') || text.includes('pubg')) kw = 'ببجي';
  else if (text.includes('فري فاير') || text.includes('freefire')) kw = 'فري فاير';
  if (kw) {
    const found = rates.find(r => String(r.service || '').toLowerCase().includes(kw));
    if (found) return found;
    if (text.includes('موبايل') || text.includes('yemen')) {
      return rates.find(r => String(r.service || '').toLowerCase().includes('موبايل')) || null;
    }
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
    const accessToken = await getAccessToken();
    const targetYmd = (req.query?.date || '').trim() || getYesterdayYemenYmd();

    // 1. جلب نسب الخدمات
    let rates = DEFAULT_RATES;
    const ratesRes = await fetch(
      `${FIREBASE_CONFIG.baseUrl}/settings/advanced_commissions`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (ratesRes.ok) {
      const rDoc = await ratesRes.json();
      const parsed = fromFsValue(rDoc.fields?.rates);
      if (Array.isArray(parsed) && parsed.length > 0) rates = parsed;
    }

    // 2. جلب قائمة العملاء
    const usersRes = await fetch(`${FIREBASE_CONFIG.baseUrl}/users?pageSize=300`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!usersRes.ok) throw new Error(`Users fetch failed ${usersRes.status}`);
    const usersJson = await usersRes.json();
    const userDocs = usersJson.documents || [];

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

      const histRes = await fetch(
        `${FIREBASE_CONFIG.baseUrl}/users/${uid}/transactions/history`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!histRes.ok) continue;
      const histJson = await histRes.json();
      const list = fromFsValue(histJson.fields?.list);
      if (!Array.isArray(list)) continue;

      let totalCol = 0;
      let totalCom = 0;
      for (const tx of list) {
        if (!isTxCompletedStrict(tx)) continue;
        if (isNorthGatewayTx(tx)) continue;
        const dir = String(tx.dir || tx.direction || '').toLowerCase();
        const typeStr = String(tx.t || tx.transactionType || '');
        if (dir === 'credit' || typeStr.includes('إيداع') || typeStr.includes('تغذية')) continue;

        const rawDate = String(tx.d || tx.date || tx.createdAt || '');
        if (!rawDate.startsWith(targetYmd)) continue;
        if (!Number.isNaN(activatedMs)) {
          const txMs = Date.parse(rawDate);
          if (!Number.isNaN(txMs) && txMs < activatedMs) continue;
        }

        const matched = matchRate(tx, rates);
        if (!matched || matched.rate <= 0) continue;
        const amt = Math.abs(Number(tx.a ?? tx.amount ?? 0));
        if (!amt) continue;

        totalCol += amt;
        totalCom += amt * Number(matched.rate);
      }

      if (totalCom <= 0) continue;

      const arabicDays = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
      const dObj = new Date(`${targetYmd}T12:00:00Z`);
      const dayName = Number.isNaN(dObj.getTime()) ? '' : arabicDays[dObj.getUTCDay()];
      const dayDateFull = dayName ? `${dayName} ${targetYmd}` : targetYmd;

      const title = 'تم اضافة مبلغ عمولة';
      const body = `تم اضافة ${formatNum(totalCom)} ليوم ${dayDateFull} اجمالي تحصيلاتكم ${formatNum(totalCol)} الى قسم العمولات اليومية ،للتفاصيل زور قسم العمولات المتقدم في التطبيق`;

      const ok = await sendFcm(accessToken, fcmToken, title, body);
      if (ok) sentCount++;

      // حفظ الإشعار في مصفوفة الإشعارات الموحدة للعميل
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
          createdAt: new Date(Date.now() + 3 * 3600 * 1000).toISOString(),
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
