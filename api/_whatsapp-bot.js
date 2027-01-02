import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import jsQR from 'jsqr';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { Resvg } from '@resvg/resvg-js';
import { getFirebaseConfig, getFcmConfig } from './_env.js';
import { pushRecentTransaction } from './_customers-directory.js';
import { isAdminAuthorized } from './_auth.js';

const ALWAADI_DIRECT_URL = 'https://api.alwaadi.net';
let alwaadiSessionCache = null;

function calculateDaysLeft(expiryStr) {
  if (!expiryStr || expiryStr === 'غير محدد') return 0;
  const parsed = new Date(expiryStr);
  if (Number.isNaN(parsed.getTime())) return 0;
  const diff = Math.ceil((parsed.getTime() - Date.now()) / 86400000);
  return diff > 0 ? diff : 0;
}

function cleanSubscriberName(rawName) {
  if (typeof rawName !== 'string' || !rawName.trim()) return 'مشترك معروف';
  return rawName.includes('|') ? rawName.split('|')[1].trim() : rawName.trim();
}

async function getAlwaadiDirectSession(forceRefresh = false) {
  if (
    !forceRefresh &&
    alwaadiSessionCache &&
    Date.now() - alwaadiSessionCache.createdAt < 25 * 60 * 1000
  ) {
    return alwaadiSessionCache;
  }
  const db = String(process.env.ALWAADI_DB || 'alwaadi_DB_19').trim();
  const login = String(
    process.env.ALWAADI_USERNAME || '770326M'
  ).trim();
  const password = String(
    process.env.ALWAADI_PASSWORD || '770326828moh'
  ).trim();

  if (!login || !password) {
    throw new Error('Missing ALWAADI credentials in env');
  }

  const resp = await fetch(`${ALWAADI_DIRECT_URL}/web/session/authenticate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Origin: ALWAADI_DIRECT_URL,
      Referer: `${ALWAADI_DIRECT_URL}/web`,
      'X-Requested-With': 'XMLHttpRequest',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'call',
      params: { db, login, password },
      id: Date.now(),
    }),
  });
  const setCookie = resp.headers.get('set-cookie') || '';
  const cookie = setCookie
    .split(/,(?=[^;]+?=)/)
    .map((c) => c.split(';')[0].trim())
    .filter(Boolean)
    .join('; ');
  const data = await resp.json();
  const uid = data?.result?.uid;
  if (!uid || typeof uid !== 'number') {
    throw new Error(data?.error?.data?.message || 'فشل تسجيل الدخول في منظومة الوادي');
  }
  alwaadiSessionCache = { uid, cookie, createdAt: Date.now() };
  return alwaadiSessionCache;
}

async function callAlwaadiDirectKw(model, method, args = [], kwargs = {}, includeUid = false) {
  const run = async (sess) => {
    const finalKwargs = includeUid
      ? { ...kwargs, context: { ...(kwargs.context || {}), uid: sess.uid } }
      : kwargs;
    const resp = await fetch(
      `${ALWAADI_DIRECT_URL}/web/dataset/call_kw/${model}/${method}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Origin: ALWAADI_DIRECT_URL,
          Referer: `${ALWAADI_DIRECT_URL}/web`,
          'X-Requested-With': 'XMLHttpRequest',
          ...(sess.cookie ? { Cookie: sess.cookie } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'call',
          params: { model, method, args, kwargs: finalKwargs },
          id: Date.now(),
        }),
      }
    );
    const json = await resp.json();
    if (json?.error) {
      const msg = String(json.error?.data?.message || json.error?.message || '');
      const err = new Error(msg || 'Odoo RPC Error');
      err.isSessionExpired = /session expired|not found|access denied/i.test(msg);
      throw err;
    }
    return json.result;
  };

  let sess = await getAlwaadiDirectSession();
  try {
    return await run(sess);
  } catch (e) {
    if (e?.isSessionExpired) {
      alwaadiSessionCache = null;
      sess = await getAlwaadiDirectSession(true);
      return await run(sess);
    }
    throw e;
  }
}

async function alwadiDirectLookup(cardNumber) {
  const pageContext = { action: 371, menu_id: 269, allowed_company_ids: [1] };
  const subscribers = await callAlwaadiDirectKw(
    'subscribers',
    'search_read',
    [[['num_card', '=', cardNumber], ['is_replaced', '=', false]]],
    {
      fields: ['id', 'name', 'name_subscriber', 'num_card', 'mobile', 'expiry_date'],
      limit: 1,
      context: pageContext,
    },
    true
  );
  if (Array.isArray(subscribers) && subscribers.length > 0) {
    const sub = subscribers[0];
    const expiryDate = sub.expiry_date || 'غير محدد';
    return {
      success: true,
      data: {
        subscriberId: sub.id,
        name: cleanSubscriberName(sub.name || sub.name_subscriber),
        cardNumber: String(sub.num_card || cardNumber).trim(),
        expiryDate,
        daysLeft: calculateDaysLeft(expiryDate),
        mobile: sub.mobile || '',
        status: 'نشط',
      },
    };
  }
  const proc = await callAlwaadiDirectKw(
    'renewal.proces',
    'search_read',
    [['|', ['num_card', '=', cardNumber], ['number', '=', cardNumber]]],
    {
      fields: ['subscriber', 'expiry_date', 'num_card', 'mobile'],
      limit: 1,
      order: 'id desc',
      context: pageContext,
    },
    true
  );
  if (Array.isArray(proc) && proc.length > 0) {
    const item = proc[0];
    const subId = Array.isArray(item.subscriber) ? item.subscriber[0] : 0;
    const rawName = Array.isArray(item.subscriber) ? item.subscriber[1] : item.subscriber;
    const expiryDate = item.expiry_date || 'غير محدد';
    return {
      success: true,
      data: {
        subscriberId: subId || 0,
        name: cleanSubscriberName(rawName),
        cardNumber: String(item.num_card || cardNumber).trim(),
        expiryDate,
        daysLeft: calculateDaysLeft(expiryDate),
        mobile: item.mobile || '',
        status: 'نشط',
      },
    };
  }
  return { success: false, data: null };
}

async function alwadiDirectRenew({ cardNumber, categoryId, subscriberId }) {
  const createData = {
    num_card: String(cardNumber).trim(),
    renewal_categories: parseInt(categoryId, 10),
  };
  if (Number(subscriberId) > 0) {
    createData.subscriber = parseInt(subscriberId, 10);
  }
  const createId = await callAlwaadiDirectKw('renewal.proces', 'create', [createData]);
  if (!createId) {
    return { success: false, message: 'فشل إنشاء سجل التجديد في منظومة الوادي.' };
  }
  let newExpiryDate = '';
  try {
    const created = await callAlwaadiDirectKw(
      'renewal.proces',
      'read',
      [[createId]],
      { fields: ['expiry_date'] }
    );
    newExpiryDate = created?.[0]?.expiry_date || '';
  } catch {}
  return { success: true, data: { id: createId, newExpiryDate } };
}

const ALWADI_PACKAGES = [
  { id: 1, title: 'تجديد شهرين', price: 3000 },
  { id: 3, title: 'تجديد 4 أشهر', price: 6000 },
  { id: 7, title: 'تجديد 6 أشهر', price: 9000 },
  { id: 9, title: 'تجديد سنة كاملة', price: 15000 },
];
const ALWADI_SESSION_TTL_MS = 60 * 60 * 1000; // ساعة كاملة
const PENDING_RECEIPTS_DOC = 'whatsapp_pending_receipts/all';
const PENDING_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;

async function hasEverGreeted(waFrom) {
  try {
    const token = await getFirestoreAccessToken();
    const { baseUrl } = getFirebaseConfig();
    const url = `${baseUrl}/${GREETED_DOC}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    const doc = res.ok ? await res.json() : {};
    const phones = Array.isArray(readFsValue(doc.fields?.phones))
      ? readFsValue(doc.fields.phones)
      : [];
    if (phones.includes(waFrom)) return true;
    const next = [...phones, waFrom].slice(-5000);
    await fetch(url, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { phones: toFsValue(next) } }),
    }).catch(() => {});
    return false;
  } catch {
    return true;
  }
}

async function savePendingWhatsAppReceipt(entry) {
  try {
    const token = await getFirestoreAccessToken();
    const { baseUrl } = getFirebaseConfig();
    const url = `${baseUrl}/${PENDING_RECEIPTS_DOC}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    const doc = res.ok ? await res.json() : {};
    const existing = Array.isArray(readFsValue(doc.fields?.items))
      ? readFsValue(doc.fields.items)
      : [];
    const now = Date.now();
    const normRef = normalizeRef(entry.ref || '');
    const filtered = existing.filter(
      (it) =>
        it &&
        typeof it === 'object' &&
        now - Number(it.createdAt || 0) < PENDING_RECEIPT_TTL_MS &&
        !(normalizeRef(it.ref) === normRef && it.waFrom === entry.waFrom)
    );
    filtered.push({ ...entry, ref: normRef, createdAt: now });
    await fetch(url, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { items: toFsValue(filtered.slice(-200)) } }),
    });
  } catch (e) {
    console.warn('[whatsapp-bot] savePendingWhatsAppReceipt error:', e?.message || e);
  }
}

export async function processPendingWhatsAppReceipts(incomingItem) {
  if (!incomingItem || Number(incomingItem.st) === 1) return null;
  const incomingRef = normalizeRef(incomingItem.r || '');
  if (!incomingRef) return null;

  const waToken = (process.env.WHATSAPP_TOKEN || '').trim();
  const phoneId = (process.env.WHATSAPP_PHONE_ID || '1219230364616595').trim();
  const token = await getFirestoreAccessToken();
  const { baseUrl } = getFirebaseConfig();
  const url = `${baseUrl}/${PENDING_RECEIPTS_DOC}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return null;
  const doc = await res.json();
  const items = readFsValue(doc.fields?.items);
  if (!Array.isArray(items) || items.length === 0) return null;

  const now = Date.now();
  const validItems = items.filter(
    (it) => it && typeof it === 'object' && now - Number(it.createdAt || 0) < PENDING_RECEIPT_TTL_MS
  );
  const idx = validItems.findIndex((it) => {
    if (normalizeRef(it.ref) !== incomingRef) return false;
    if (it.bank === 'kuraimi' && incomingItem.b !== 'k') return false;
    if (it.bank === 'mashqas' && incomingItem.b !== 'm') return false;
    if (it.amount && Math.abs(Number(it.amount) - Number(incomingItem.a || 0)) >= 0.01) {
      return false;
    }
    return true;
  });

  if (idx === -1) return null;
  const pending = validItems[idx];
  const remaining = validItems.filter((_, i) => i !== idx);
  await fetch(url, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: { items: toFsValue(remaining) } }),
  }).catch(() => {});

  if (pending.mode === 'alwadi') {
    const payRes = await payAlwadiWithBankReceipt({
      waFrom: pending.waFrom,
      senderName: pending.senderName,
      session: pending.session,
      receipt: { bank: pending.bank || null, reference: incomingRef, amount: pending.amount || null },
    });
    if (waToken && phoneId) {
      if (payRes.ok) {
        await clearAlwadiSession(pending.waFrom);
        const daysLeft = payRes.newExpiryDate ? calculateDaysLeft(payRes.newExpiryDate) : 0;
        const okMsg =
          `تم تسديد وتجديد كرت منظومة الوادي بنجاح.\n\n` +
          `رقم الكرت: ${payRes.cardNumber}\n` +
          `المشترك: ${payRes.subscriberName}\n` +
          `الباقة: ${payRes.packageTitle}\n` +
          `المبلغ: ${Number(payRes.price).toLocaleString('en-US')} ريال\n` +
          `المرجع: ${payRes.reference}\n` +
          (payRes.newExpiryDate ? `الانتهاء الجديد: ${payRes.newExpiryDate}\n` : '') +
          (daysLeft ? `الأيام المتبقية: ${daysLeft} يوم\n` : '') +
          `التاريخ: ${payRes.dateText}`;
        let sentImg = false;
        try {
          const pngBuf = generateAlwadiReceiptPng(payRes);
          const mediaId = await uploadWhatsAppMedia(phoneId, waToken, pngBuf);
          if (mediaId) {
            sentImg = await sendWaPayload(phoneId, waToken, {
              messaging_product: 'whatsapp',
              to: pending.waFrom,
              type: 'image',
              image: { id: mediaId, caption: okMsg },
            });
          }
        } catch {}
        if (!sentImg) {
          await sendWaPayload(phoneId, waToken, {
            messaging_product: 'whatsapp',
            to: pending.waFrom,
            type: 'text',
            text: { body: okMsg },
          });
        }
      } else {
        await sendWaPayload(phoneId, waToken, {
          messaging_product: 'whatsapp',
          to: pending.waFrom,
          type: 'text',
          text: { body: `وصل إشعار البنك للمرجع (${incomingRef}) لكن تعذر تجديد الوادي: ${payRes.message || payRes.reason}` },
        });
      }
    }
    return payRes;
  }

  // mode === 'deposit'
  const depRes = await matchAndCreditBankDeposit({
    waFrom: pending.waFrom,
    senderName: pending.senderName,
    receipt: { bank: pending.bank || null, reference: incomingRef, amount: pending.amount || null },
  });
  if (waToken && phoneId) {
    await sendWaPayload(phoneId, waToken, {
      messaging_product: 'whatsapp',
      to: pending.waFrom,
      type: 'text',
      text: { body: buildDepositReply(depRes) },
    });
  }
  return depRes;
}

const aiChatHistory = new Map(); // آخر 20 رسالة في الذاكرة بدون تخزين Firestore
const MAX_AI_HISTORY = 20;
const processedMsgIds = new Set();
const GREETED_DOC = 'whatsapp_greeted/all';
const INBOX_CONTACTS_DOC = 'whatsapp_inbox/contacts';

async function getInboxContacts() {
  try {
    const token = await getFirestoreAccessToken();
    const { baseUrl } = getFirebaseConfig();
    const res = await fetch(`${baseUrl}/${INBOX_CONTACTS_DOC}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return [];
    const doc = await res.json();
    const items = readFsValue(doc.fields?.items);
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

async function saveInboxContacts(items) {
  const token = await getFirestoreAccessToken();
  const { baseUrl } = getFirebaseConfig();
  await fetch(`${baseUrl}/${INBOX_CONTACTS_DOC}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: { items: toFsValue(items) } }),
  });
}

async function getCustomerChatMessages(phone) {
  try {
    const token = await getFirestoreAccessToken();
    const { baseUrl } = getFirebaseConfig();
    const res = await fetch(
      `${baseUrl}/whatsapp_chats/${encodeURIComponent(phone)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!res.ok) return [];
    const doc = await res.json();
    const msgs = readFsValue(doc.fields?.messages);
    return Array.isArray(msgs) ? msgs : [];
  } catch {
    return [];
  }
}

async function recordWhatsAppChatMessage(phone, senderName, dir, text, type = 'text') {
  try {
    const token = await getFirestoreAccessToken();
    const { baseUrl } = getFirebaseConfig();
    const nowIso = new Date().toISOString();
    const chatUrl = `${baseUrl}/whatsapp_chats/${encodeURIComponent(phone)}`;
    const [chatRes, contacts] = await Promise.all([
      fetch(chatUrl, { headers: { Authorization: `Bearer ${token}` } }),
      getInboxContacts(),
    ]);
    const chatDoc = chatRes.ok ? await chatRes.json() : {};
    const existingMsgs = Array.isArray(readFsValue(chatDoc.fields?.messages))
      ? readFsValue(chatDoc.fields.messages)
      : [];
    const msgObj = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      dir,
      text: String(text || '').slice(0, 2000),
      type,
      at: nowIso,
    };
    const nextMsgs = [...existingMsgs, msgObj].slice(-1500);
    await fetch(chatUrl, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          phone: toFsValue(phone),
          name: toFsValue(senderName || ''),
          messages: toFsValue(nextMsgs),
          updatedAt: toFsValue(nowIso),
        },
      }),
    });

    const idx = contacts.findIndex((c) => c && c.phone === phone);
    const prev = idx >= 0 ? contacts[idx] : {};
    const updatedContact = {
      phone,
      name: senderName || prev.name || phone,
      lastMessage: String(text || '').slice(0, 120),
      lastAt: nowIso,
      lastInboundAt: dir === 'in' ? nowIso : (prev.lastInboundAt || ''),
      unread: dir === 'in' ? Number(prev.unread || 0) + 1 : 0,
      blocked: Boolean(prev.blocked),
    };
    const nextContacts = [
      updatedContact,
      ...contacts.filter((c) => c && c.phone !== phone),
    ];
    await saveInboxContacts(nextContacts);
  } catch (e) {
    console.warn('[whatsapp-bot] recordWhatsAppChatMessage error:', e?.message || e);
  }
}

function base64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

async function getFirestoreAccessToken() {
  const { clientEmail, privateKey } = getFcmConfig();
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64url(
    JSON.stringify({
      iss: clientEmail,
      scope: 'https://www.googleapis.com/auth/datastore',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  );
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${claim}`);
  const signature = signer
    .sign(privateKey, 'base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${header}.${claim}.${signature}`,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data?.access_token) {
    throw new Error('Failed to get Firestore token');
  }
  return data.access_token;
}

function readFsValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(readFsValue);
  if ('mapValue' in v) {
    const out = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) {
      out[k] = readFsValue(val);
    }
    return out;
  }
  return null;
}

function toFsValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map((v) => toFsValue(v)) } };
  }
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFsValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function formatYemenDateTime(dateInput) {
  const d = dateInput ? new Date(dateInput) : new Date();
  const y = new Date(d.getTime() + 3 * 3600000);
  const months = [
    'يناير',
    'فبراير',
    'مارس',
    'أبريل',
    'مايو',
    'يونيو',
    'يوليو',
    'أغسطس',
    'سبتمبر',
    'أكتوبر',
    'نوفمبر',
    'ديسمبر',
  ];
  const pad2 = (n) => String(n).padStart(2, '0');
  return `${y.getUTCDate()}-${months[y.getUTCMonth()]}-${y.getUTCFullYear()} - ${pad2(y.getUTCHours())}:${pad2(y.getUTCMinutes())}:${pad2(y.getUTCSeconds())}`;
}

async function findUserByPhone(waFrom, tokenOverride = null) {
  const digits = String(waFrom || '').replace(/\D/g, '');
  const localPhone = digits.startsWith('967') ? digits.slice(3) : digits;
  const candidates = Array.from(
    new Set([localPhone, digits, `+${digits}`].filter(Boolean))
  );

  const { runQueryUrl } = getFirebaseConfig();
  const token = tokenOverride || (await getFirestoreAccessToken());

  for (const fieldPath of ['phoneNumber', 'phone', 'mobile']) {
    const qRes = await fetch(runQueryUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'users' }],
          where: {
            fieldFilter: {
              field: { fieldPath },
              op: 'IN',
              value: {
                arrayValue: {
                  values: candidates.map((s) => ({ stringValue: s })),
                },
              },
            },
          },
          limit: 1,
        },
      }),
    });

    if (!qRes.ok) {
      throw new Error(`Firestore query failed: ${qRes.status}`);
    }
    const rows = await qRes.json();
    const doc = Array.isArray(rows) ? rows.find((r) => r?.document)?.document : null;
    if (doc?.fields) {
      const f = doc.fields;
      const uid = doc.name.split('/').pop();
      return {
        uid,
        name: String(readFsValue(f.fullName) || readFsValue(f.name) || '').trim(),
        phone: String(
          readFsValue(f.phoneNumber) ||
            readFsValue(f.phone) ||
            readFsValue(f.mobile) ||
            localPhone
        ).trim(),
        balance: Number(readFsValue(f.balance) ?? 0),
        updateTime: doc.updateTime || '',
      };
    }
  }
  return null;
}

function normalizeRef(raw) {
  let s = String(raw || '').trim().replace(/\s+/g, '');
  if (/^\d+-/.test(s)) {
    s = s.replace(/^\d+-/, '');
  }
  return s;
}

function parseDepositFromText(text) {
  const t = String(text || '').trim();
  if (!t) return null;

  const hasDepositKeyword =
    /المرجع|مرجع|رقم الإشعار|رقم العملية|إيداع|ايداع|حوالة|YER|الكريمي|المشقاص|العمقي/i.test(
      t
    );
  const refMatch =
    t.match(/(?:المرجع|مرجع|رقم الإشعار|رقم الاشعار|رقم العملية)\s*[:：]?\s*(\d{1,3}-)?(\d{6,12})/i) ||
    (hasDepositKeyword ? t.match(/\b(?:\d{1,3}-)?(\d{7,10})\b/) : null);

  if (!refMatch) return null;
  const reference = normalizeRef(refMatch[2] || refMatch[1] || refMatch[0]);
  if (!reference || reference.length < 6) return null;

  let amount = null;
  const amtMatch =
    t.match(/(?:مبلغ|المبلغ)\s*[:：]?\s*(?:YER|ر\.ي)?\s*([\d,]+(?:\.\d+)?)/i) ||
    t.match(/([\d,]+(?:\.\d+)?)\s*(?:YER|ريال|ر\.ي)/i);
  if (amtMatch) {
    const num = Number(String(amtMatch[1]).replace(/,/g, ''));
    if (Number.isFinite(num) && num > 0) amount = num;
  }

  let bank = null;
  if (/كريمي|حاسب|kuraimi/i.test(t)) bank = 'kuraimi';
  else if (/مشقاص|عمقي|mishqas/i.test(t)) bank = 'mashqas';

  return { isReceipt: true, bank, reference, amount };
}

async function downloadWhatsAppMedia(mediaId, waToken) {
  const metaRes = await fetch(
    `https://graph.facebook.com/v22.0/${encodeURIComponent(mediaId)}`,
    {
      headers: { Authorization: `Bearer ${waToken}` },
    }
  );
  if (!metaRes.ok) throw new Error('Failed to fetch media URL');
  const meta = await metaRes.json();
  if (!meta?.url) throw new Error('Missing media URL');

  const binRes = await fetch(meta.url, {
    headers: { Authorization: `Bearer ${waToken}` },
  });
  if (!binRes.ok) throw new Error('Failed to download media bytes');
  const arrBuf = await binRes.arrayBuffer();
  const buffer = Buffer.from(arrBuf);
  return {
    buffer,
    base64: buffer.toString('base64'),
    mimeType: meta.mime_type || 'image/jpeg',
  };
}

function decodeQrFromImage(buffer, mimeType) {
  try {
    let width = 0;
    let height = 0;
    let data = null;
    const mt = String(mimeType || '').toLowerCase();
    if (mt.includes('png')) {
      const png = PNG.sync.read(buffer);
      width = png.width;
      height = png.height;
      data = new Uint8ClampedArray(png.data);
    } else if (mt.includes('jpeg') || mt.includes('jpg')) {
      const decoded = jpeg.decode(buffer, { useTArray: true });
      width = decoded.width;
      height = decoded.height;
      data = new Uint8ClampedArray(decoded.data);
    }
    if (!data || !width || !height) return null;
    const code = jsQR(data, width, height);
    if (!code?.data) return null;
    const qrStr = String(code.data).trim();
    console.log('[whatsapp-bot] Decoded QR:', qrStr);

    // محاولة استخراج المرجع والمبلغ من نص الـ QR (قد يكون JSON أو رابط أو أرقام)
    const parsedFromText = parseDepositFromText(qrStr);
    if (parsedFromText?.reference) return parsedFromText;

    const numMatch = qrStr.match(/\b(?:\d{1,3}-)?(\d{7,10})\b/);
    if (numMatch) {
      return {
        isReceipt: true,
        bank: null,
        reference: normalizeRef(numMatch[1]),
        amount: null,
      };
    }
  } catch (e) {
    console.warn('[whatsapp-bot] QR decode error:', e?.message || e);
  }
  return null;
}

function normalizeArabicName(raw) {
  return String(raw || '')
    .replace(/[-–_/\\:،,.]/g, ' ')
    .replace(/بطاقة|بط|رقم|\d+/g, ' ')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[\u064B-\u065F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function namesMatch(bankSenderRaw, accountNameRaw) {
  const sNorm = normalizeArabicName(bankSenderRaw);
  const aNorm = normalizeArabicName(accountNameRaw);
  if (!sNorm || !aNorm) return false;
  if (sNorm === aNorm || sNorm.includes(aNorm) || aNorm.includes(sNorm)) {
    return true;
  }
  const sTokens = sNorm.split(' ').filter((w) => w.length >= 2);
  const aTokens = aNorm.split(' ').filter((w) => w.length >= 2);
  if (sTokens.length === 0 || aTokens.length === 0) return false;
  const matches = aTokens.filter((tok) => sTokens.includes(tok));
  return matches.length >= Math.min(2, aTokens.length);
}

async function extractReceiptWithGemini(base64Data, mimeType) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;

  const prompt =
    'افحص هذا الإيصال البنكي أو صورة التحويل (قد يكون بنك الكريمي/حاسب أو شركة المشقاص/العمقي). ' +
    'أرجع JSON فقط بدون أي شرح إضافي بهذه الصيغة:\n' +
    '{"isReceipt": true/false, "bank": "kuraimi"|"mashqas"|null, "reference": "رقم المرجع أو الإشعار بدون البادئة 8- مثل 252598795 أو 70264913", "amount": رقم المبلغ أو null}';

  const models = ['gemini-3.5-flash-lite', 'gemini-3.5-flash'];
  for (const model of models) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts: [
                  { text: prompt },
                  { inlineData: { mimeType, data: base64Data } },
                ],
              },
            ],
            generationConfig: {
              temperature: 0.1,
              maxOutputTokens: 200,
              responseMimeType: 'application/json',
            },
          }),
        }
      );
      if (!res.ok) continue;
      const data = await res.json();
      const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (!raw) continue;
      const cleaned = raw.replace(/^```json\s*|\s*```$/g, '').trim();
      const parsed = JSON.parse(cleaned);
      if (parsed && typeof parsed === 'object') {
        return {
          isReceipt: Boolean(parsed.isReceipt),
          bank:
            parsed.bank === 'kuraimi' || parsed.bank === 'mashqas'
              ? parsed.bank
              : null,
          reference: normalizeRef(parsed.reference || ''),
          amount:
            parsed.amount !== null &&
            parsed.amount !== undefined &&
            Number(parsed.amount) > 0
              ? Number(parsed.amount)
              : null,
        };
      }
    } catch (e) {
      console.warn(`[whatsapp-bot] Gemini receipt (${model}):`, e?.message || e);
    }
  }
  return null;
}

async function matchAndCreditBankDeposit({
  waFrom,
  senderName,
  receipt,
}) {
  const normRef = normalizeRef(receipt?.reference || '');
  if (!normRef) {
    return { ok: false, reason: 'missing_ref' };
  }

  const token = await getFirestoreAccessToken();
  const { projectId, baseUrl } = getFirebaseConfig();

  // 1. التحقق من أن المرسل مسجل في ستار موبايل
  const user = await findUserByPhone(waFrom, token);
  if (!user) {
    const digits = String(waFrom || '').replace(/\D/g, '');
    const localPhone = digits.startsWith('967') ? digits.slice(3) : digits;
    return { ok: false, reason: 'unregistered_user', localPhone };
  }

  // 2. قراءة سجل الإيداعات البنكية الواردة (bank_incoming_deposits/all)
  const bankDocUrl = `${baseUrl}/bank_incoming_deposits/all`;
  const bankRes = await fetch(bankDocUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!bankRes.ok) {
    throw new Error(`Failed to fetch bank_incoming_deposits: ${bankRes.status}`);
  }
  const bankDoc = await bankRes.json();
  const compactItems = readFsValue(bankDoc.fields?.items) || [];
  if (!Array.isArray(compactItems)) {
    return { ok: false, reason: 'not_found' };
  }

  // البحث عن مرجع مطابق (سواء متاح أو مستخدم مسبقاً لإعطاء رسالة واضحة)
  const candidateIdx = compactItems.findIndex((item) => {
    if (!item || typeof item !== 'object') return false;
    const itemRef = normalizeRef(item.r || '');
    const refMatch =
      (itemRef && itemRef === normRef) ||
      item.k === `k_${normRef}` ||
      item.k === `m_${normRef}`;
    if (!refMatch) return false;
    if (receipt.bank === 'kuraimi' && item.b !== 'k') return false;
    if (receipt.bank === 'mashqas' && item.b !== 'm') return false;
    return true;
  });

  if (candidateIdx === -1) {
    return { ok: false, reason: 'not_found', reference: normRef };
  }

  const matchedItem = compactItems[candidateIdx];
  if (Number(matchedItem.st) === 1) {
    return { ok: false, reason: 'already_matched', reference: normRef };
  }

  const depositAmount = Number(matchedItem.a || 0);
  if (depositAmount <= 0) {
    return { ok: false, reason: 'invalid_amount', reference: normRef };
  }
  if (
    receipt.amount &&
    Math.abs(depositAmount - Number(receipt.amount)) >= 0.01
  ) {
    return {
      ok: false,
      reason: 'amount_mismatch',
      reference: normRef,
      expected: depositAmount,
      got: receipt.amount,
    };
  }

  const isMashqas = matchedItem.b === 'm';
  if (isMashqas) {
    const bankSender = String(matchedItem.sn || '').trim();
    const isManual = !bankSender || bankSender === 'إضافة يدوية';
    if (!isManual && !namesMatch(bankSender, user.name)) {
      return {
        ok: false,
        reason: 'sender_mismatch',
        reference: normRef,
        bankSender: bankSender || 'غير معروف',
        accountName: user.name || user.phone,
      };
    }
  }

  const bankName = isMashqas ? 'المشقاص للصرافة' : 'بنك الكريمي';
  const opId = String(Math.floor(10000000 + Math.random() * 90000000));
  const nowIso = new Date().toISOString();

  // قراءة أحدث رصيد وسجل عمليات للعميل
  const [userRes, histRes] = await Promise.all([
    fetch(`${baseUrl}/users/${user.uid}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
    fetch(`${baseUrl}/users/${user.uid}/transactions/history`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  ]);
  const freshUserDoc = userRes.ok ? await userRes.json() : null;
  const freshBalance = Number(
    readFsValue(freshUserDoc?.fields?.balance) ?? user.balance ?? 0
  );
  const newBalance = Math.round((freshBalance + depositAmount) * 100) / 100;

  const histDoc = histRes.ok ? await histRes.json() : {};
  const histList = Array.isArray(readFsValue(histDoc?.fields?.list))
    ? [...readFsValue(histDoc.fields.list)]
    : [];

  const txEntry = {
    id: opId,
    t: `تغذية حساب عبر ${bankName}`,
    a: depositAmount,
    pb: freshBalance,
    nb: newBalance,
    d: nowIso,
    s: 'completed',
    r: 'موافق عليه',
    readiness: 'تمت الموافقة',
    net: bankName,
    cat: 'إيداع',
    type: 'customer_deposit',
    ph: user.phone,
    note: `تم قبول وتغذية الرصيد بنجاح بمبلغ ${depositAmount} ريال عبر ${bankName}`,
    notes: `تم قبول وتغذية الرصيد بنجاح بمبلغ ${depositAmount} ريال عبر ${bankName}`,
    rcpt: normRef,
  };
  histList.push(txEntry);

  const updatedCompactItems = [...compactItems];
  updatedCompactItems[candidateIdx] = {
    ...matchedItem,
    st: 1,
    mu: user.name || senderName || user.phone,
    mr: opId,
  };

  // تنفيذ ذري (Atomic Commit) بشرط updateTime لمنع استخدام نفس الإشعار مرتين
  const commitUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents:commit`;
  const commitBody = {
    writes: [
      {
        update: {
          name: `projects/${projectId}/databases/(default)/documents/bank_incoming_deposits/all`,
          fields: {
            items: toFsValue(updatedCompactItems),
          },
        },
        updateMask: { fieldPaths: ['items'] },
        currentDocument: bankDoc.updateTime
          ? { updateTime: bankDoc.updateTime }
          : { exists: true },
      },
      {
        update: {
          name: `projects/${projectId}/databases/(default)/documents/users/${user.uid}`,
          fields: {
            balance: toFsValue(newBalance),
          },
        },
        updateMask: { fieldPaths: ['balance'] },
      },
      {
        update: {
          name: `projects/${projectId}/databases/(default)/documents/users/${user.uid}/transactions/history`,
          fields: {
            list: toFsValue(histList),
            lastUpdated: { timestampValue: nowIso },
            schema: { stringValue: 'compact_v1' },
          },
        },
        updateMask: { fieldPaths: ['list', 'lastUpdated', 'schema'] },
      },
    ],
  };

  const commitRes = await fetch(commitUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commitBody),
  });

  if (!commitRes.ok) {
    const errText = await commitRes.text().catch(() => '');
    throw new Error(`Atomic commit failed (${commitRes.status}): ${errText}`);
  }

  await pushRecentTransaction({
    ...txEntry,
    uid: user.uid,
    customerId: user.uid,
    customerUid: user.uid,
    customerName: user.name || senderName || user.phone,
    customerPhone: user.phone,
    referenceNumber: normRef,
  }).catch(() => null);

  return {
    ok: true,
    amount: depositAmount,
    reference: normRef,
    bankName,
    newBalance,
    userName: user.name || senderName || user.phone,
    dateText: formatYemenDateTime(nowIso),
  };
}

async function executeGeminiTool(name, args, { waFrom, senderName }) {
  if (name === 'check_balance') {
    const user = await findUserByPhone(waFrom);
    if (!user) {
      return { ok: false, error: 'رقم الواتساب غير مسجل في تطبيق ستار موبايل.' };
    }
    return {
      ok: true,
      name: user.name || senderName,
      phone: user.phone,
      balance: user.balance,
    };
  }

  if (name === 'alwadi_lookup') {
    const cardNumber = normalizeAlwadiCard(args?.cardNumber || '');
    if (!cardNumber || !/^\d+$/.test(cardNumber)) {
      return { ok: false, error: 'رقم الكرت غير صحيح.' };
    }
    const lookup = await alwadiDirectLookup(cardNumber);
    const sub = lookup?.data;
    if (!lookup?.success || !sub) {
      return { ok: false, error: `رقم الكرت ${cardNumber} غير موجود في منظومة الوادي.` };
    }
    return {
      ok: true,
      cardNumber: String(sub.cardNumber || cardNumber).trim(),
      subscriberName: String(sub.name || '').trim(),
      expiryDate: String(sub.expiryDate || '').trim(),
      daysLeft: sub.daysLeft ?? 0,
      packages: ALWADI_PACKAGES,
    };
  }

  if (name === 'alwadi_start_payment') {
    const cardNumber = normalizeAlwadiCard(args?.cardNumber || '');
    const months = Number(args?.months || 0);
    const pkgMap = { 2: 1, 4: 3, 6: 7, 12: 9 };
    const pkgId = pkgMap[months] || pkgMap[2];
    const pkg = ALWADI_PACKAGES.find((p) => p.id === pkgId);
    if (!cardNumber || !pkg) {
      return { ok: false, error: 'بيانات الكرت أو الفئة غير مكتملة.' };
    }
    const lookup = await alwadiDirectLookup(cardNumber);
    const sub = lookup?.data;
    if (!lookup?.success || !sub) {
      return { ok: false, error: `رقم الكرت ${cardNumber} غير موجود في منظومة الوادي.` };
    }
    await saveAlwadiSession(waFrom, {
      step: 'awaiting_receipt',
      cardNumber: String(sub.cardNumber || cardNumber).trim(),
      subscriberId: Number(sub.subscriberId || 0),
      subscriberName: String(sub.name || '').trim(),
      mobile: String(sub.mobile || '').trim(),
      categoryId: pkg.id,
      packageTitle: pkg.title,
      packagePrice: pkg.price,
    });
    const banksText = await fetchDepositBanksText();
    return {
      ok: true,
      cardNumber: String(sub.cardNumber || cardNumber).trim(),
      subscriberName: String(sub.name || '').trim(),
      packageTitle: pkg.title,
      price: pkg.price,
      banksText,
      instruction: 'اطلب من العميل إرسال صورة إيصال التحويل أو PDF أو نص الإشعار بهذا المبلغ بالضبط.',
    };
  }

  if (name === 'get_bank_accounts') {
    const banksText = await fetchDepositBanksText();
    return { ok: true, banksText: banksText || 'لا توجد حسابات متاحة حالياً.' };
  }

  return { ok: false, error: 'أداة غير معروفة' };
}

async function askGemini(userText, senderName, waFrom) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;

  const systemInstruction =
    'أنت المساعد الرسمي لتطبيق "ستار موبايل" (Star Mobile) في اليمن. ' +
    'أجب باللغة العربية بأسلوب عملي ومباشر ومختصر بدون إيموجي. ' +
    'ممنوع تماماً ادعاء استلام طلب أو تنفيذ أي سداد أو شحن من خيالك؛ استخدم الأدوات (Tools) المتاحة فقط لتنفيذ الاستعلام أو تحضير السداد. ' +
    'إذا أرسل العميل رقماً غامضاً بدون توضيح، اسأله هل يريد الاستعلام عنه في منظومة الوادي أو شيء آخر، ولا تدّعِ أنك نفذت له عملية.';

  const tools = [
    {
      functionDeclarations: [
        {
          name: 'check_balance',
          description: 'الاستعلام عن رصيد العميل الحالي في تطبيق ستار موبايل حسب رقم الواتساب.',
          parameters: { type: 'OBJECT', properties: {} },
        },
        {
          name: 'alwadi_lookup',
          description: 'الاستعلام عن كرت في منظومة الوادي ومعرفة اسم المشترك وتاريخ الانتهاء والباقات المتاحة.',
          parameters: {
            type: 'OBJECT',
            properties: {
              cardNumber: { type: 'STRING', description: 'رقم كرت منظومة الوادي' },
            },
            required: ['cardNumber'],
          },
        },
        {
          name: 'alwadi_start_payment',
          description: 'بدء طلب تسديد/تجديد كرت منظومة الوادي بفئة محددة (2 أو 4 أو 6 أو 12 شهر) وعرض حسابات البنك لإرسال الإيصال.',
          parameters: {
            type: 'OBJECT',
            properties: {
              cardNumber: { type: 'STRING', description: 'رقم كرت منظومة الوادي' },
              months: { type: 'INTEGER', description: 'عدد الأشهر: 2 أو 4 أو 6 أو 12' },
            },
            required: ['cardNumber', 'months'],
          },
        },
        {
          name: 'get_bank_accounts',
          description: 'عرض أرقام حسابات التحويل المعتمدة (بنك الكريمي والمشقاص للصرافة).',
          parameters: { type: 'OBJECT', properties: {} },
        },
      ],
    },
  ];

  let history = aiChatHistory.get(waFrom) || [];
  if (history.length === 0) {
    const dbMsgs = await getCustomerChatMessages(waFrom);
    history = dbMsgs
      .filter((m) => m && m.text)
      .slice(-30)
      .map((m) => ({
        role: m.dir === 'in' ? 'user' : 'model',
        parts: [{ text: String(m.text) }],
      }));
  }
  const userTurn = {
    role: 'user',
    parts: [{ text: senderName ? `(${senderName}): ${userText}` : userText }],
  };
  const contents = [...history, userTurn];

  const models = ['gemini-3.5-flash-lite', 'gemini-3.5-flash'];
  for (const model of models) {
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          tools,
          contents,
          generationConfig: { temperature: 0.4, maxOutputTokens: 280 },
        }),
      });

      if (!res.ok) continue;
      const data = await res.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const fnCallPart = parts.find((p) => p?.functionCall);

      let finalReply = '';
      if (fnCallPart?.functionCall) {
        const { name, args } = fnCallPart.functionCall;
        const toolResult = await executeGeminiTool(name, args || {}, { waFrom, senderName });
        const followContents = [
          ...contents,
          { role: 'model', parts: [fnCallPart] },
          {
            role: 'user',
            parts: [{ functionResponse: { name, response: { result: toolResult } } }],
          },
        ];
        const res2 = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemInstruction }] },
            tools,
            contents: followContents,
            generationConfig: { temperature: 0.4, maxOutputTokens: 320 },
          }),
        });
        if (res2.ok) {
          const data2 = await res2.json();
          finalReply = data2?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
        }
      } else {
        finalReply = parts.find((p) => p?.text)?.text?.trim() || '';
      }

      if (finalReply) {
        const updated = [
          ...history,
          userTurn,
          { role: 'model', parts: [{ text: finalReply }] },
        ].slice(-MAX_AI_HISTORY);
        aiChatHistory.set(waFrom, updated);
        return finalReply;
      }
    } catch (e) {
      console.warn(`[whatsapp-bot] Gemini (${model}) exception:`, e?.message || e);
    }
  }
  return null;
}

async function sendTypingIndicator(phoneId, waToken, messageId) {
  if (!messageId) return;
  try {
    await fetch(
      `https://graph.facebook.com/v22.0/${encodeURIComponent(phoneId)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${waToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          status: 'read',
          message_id: messageId,
          typing_indicator: { type: 'text' },
        }),
      }
    );
  } catch {
    // ignore typing indicator errors
  }
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function generateAlwadiReceiptPng(payRes) {
  const daysLeft = payRes.newExpiryDate
    ? calculateDaysLeft(payRes.newExpiryDate)
    : 0;
  const rows = [
    ['رقم الكرت', payRes.cardNumber || '-'],
    ['المشترك', payRes.subscriberName || '-'],
    ['الباقة', payRes.packageTitle || '-'],
    ['المبلغ', `${Number(payRes.price || 0).toLocaleString('en-US')} ريال`],
    ['المرجع', payRes.reference || '-'],
    ['تاريخ التجديد', payRes.dateText || '-'],
    ['الانتهاء الجديد', payRes.newExpiryDate || '-'],
    ['الأيام المتبقية', daysLeft ? `${daysLeft} يوم` : '-'],
  ];

  const rowsSvg = rows
    .map(([label, val], idx) => {
      const y = 265 + idx * 62;
      const bg = idx % 2 === 0 ? '#f8fafc' : '#ffffff';
      return `
        <rect x="40" y="${y - 36}" width="520" height="54" rx="10" fill="${bg}" />
        <text x="540" y="${y}" text-anchor="end" font-family="Arial, sans-serif" font-size="20" font-weight="700" fill="#475569">${escapeXml(label)}</text>
        <text x="60" y="${y}" text-anchor="start" font-family="Arial, sans-serif" font-size="21" font-weight="700" fill="#0f172a">${escapeXml(val)}</text>
      `;
    })
    .join('');

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800" viewBox="0 0 600 800">
  <rect width="600" height="800" fill="#eef2f6" />
  <rect x="20" y="20" width="560" height="760" rx="24" fill="#ffffff" stroke="#cbd5e1" stroke-width="2" />
  <rect x="20" y="20" width="560" height="130" rx="24" fill="#0f3d7a" />
  <rect x="20" y="120" width="560" height="30" fill="#0f3d7a" />
  <text x="300" y="74" text-anchor="middle" font-family="Arial, sans-serif" font-size="30" font-weight="800" fill="#ffffff">ستار موبايل - منظومة الوادي</text>
  <text x="300" y="114" text-anchor="middle" font-family="Arial, sans-serif" font-size="18" fill="#bfdbfe">إيصال تسديد وتجديد كرت</text>
  <rect x="170" y="170" width="260" height="42" rx="21" fill="#dcfce7" />
  <text x="300" y="198" text-anchor="middle" font-family="Arial, sans-serif" font-size="20" font-weight="700" fill="#166534">تم التسديد بنجاح</text>
  ${rowsSvg}
  <text x="300" y="758" text-anchor="middle" font-family="Arial, sans-serif" font-size="16" fill="#64748b">شكراً لاختياركم ستار موبايل</text>
</svg>`;

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: 600 },
  });
  return resvg.render().asPng();
}

async function uploadWhatsAppMedia(phoneId, waToken, pngBuffer, filename = 'receipt.png') {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', 'image/png');
  form.append('file', new Blob([pngBuffer], { type: 'image/png' }), filename);

  const res = await fetch(
    `https://graph.facebook.com/v22.0/${encodeURIComponent(phoneId)}/media`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${waToken}` },
      body: form,
    }
  );
  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    throw new Error(`Media upload failed: ${res.status} ${errTxt}`);
  }
  const data = await res.json();
  return data?.id || null;
}

async function sendWaPayload(phoneId, waToken, payload, logName = '') {
  const graphRes = await fetch(
    `https://graph.facebook.com/v22.0/${encodeURIComponent(phoneId)}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${waToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    }
  );
  if (!graphRes.ok) {
    const errTxt = await graphRes.text().catch(() => '');
    console.warn('[whatsapp-bot] Graph API error:', graphRes.status, errTxt);
  } else if (payload?.to) {
    let outText = '';
    if (payload.type === 'text') outText = payload.text?.body || '';
    else if (payload.type === 'image') outText = payload.image?.caption || '[صورة]';
    else if (payload.type === 'interactive') {
      outText = payload.interactive?.body?.text || '[قائمة خيارات]';
    }
    if (outText) {
      recordWhatsAppChatMessage(payload.to, logName, 'out', outText, payload.type || 'text').catch(() => {});
    }
  }
  return graphRes.ok;
}

async function sendMenuWithText(phoneId, waToken, to, bodyText, { includeDownload = false } = {}) {
  await sendWaPayload(phoneId, waToken, {
    messaging_product: 'whatsapp',
    to,
    type: 'interactive',
    interactive: {
      type: 'list',
      header: {
        type: 'text',
        text: 'ستار موبايل - Star Mobile',
      },
      body: {
        text: bodyText,
      },
      footer: {
        text: 'خدمة العملاء الرسمية',
      },
      action: {
        button: 'عرض الخيارات',
        sections: [
          {
            title: 'الخدمات الرئيسية',
            rows: [
              {
                id: 'menu_alwadi',
                title: 'تسديد منظومة الوادي',
                description: 'استعلام وتجديد كروت منظومة الوادي بسند بنكي',
              },
              {
                id: 'menu_balance',
                title: 'الاستعلام عن الرصيد',
                description: 'معرفة رصيدك الحالي في تطبيق ستار موبايل',
              },
              {
                id: 'menu_ai',
                title: 'تحدث مع المساعد الذكي',
                description: 'اسأل عن أي استفسار أو خدمة',
              },
              {
                id: 'menu_deposit',
                title: 'تغذية الحساب',
                description: 'أرسل سند الكريمي أو المشقاص للتغذية الفورية',
              },
              {
                id: 'menu_support',
                title: 'خدمة العملاء',
                description: 'التواصل مع فريق الدعم الفني مباشرة',
              },
            ],
          },
        ],
      },
    },
  });

  if (includeDownload) {
    await sendWaPayload(phoneId, waToken, {
      messaging_product: 'whatsapp',
      to,
      type: 'interactive',
      interactive: {
        type: 'cta_url',
        body: {
          text: 'حمل التطبيق أو تصفح موقعنا:',
        },
        action: {
          name: 'cta_url',
          parameters: {
            display_text: 'تحميل التطبيق',
            url: 'https://play.google.com/store/apps/details?id=com.starmobile.app',
          },
        },
      },
    });
  }
}

function buildDepositReply(result) {
  if (result.ok) {
    return (
      `تم تأكيد حوالتك وإضافة المبلغ إلى رصيدك في ستار موبايل بنجاح.\n\n` +
      `البنك: ${result.bankName}\n` +
      `المبلغ: ${Number(result.amount).toLocaleString('en-US')} ريال\n` +
      `المرجع: ${result.reference}\n` +
      `رصيدك الحالي: ${Number(result.newBalance).toLocaleString('en-US')} ريال\n` +
      `التاريخ: ${result.dateText}`
    );
  }
  if (result.reason === 'unregistered_user') {
    return `عذراً، الرقم (${result.localPhone}) غير مسجل في تطبيق ستار موبايل. يرجى التواصل من نفس الرقم المسجل في حسابك.`;
  }
  if (result.reason === 'already_matched') {
    return `تنبيه: السند/المرجع (${result.reference}) تم استخدامه واعتماده مسبقاً ولا يمكن تكراره.`;
  }
  if (result.reason === 'amount_mismatch') {
    return `المبلغ في السند لا يطابق المبلغ الوارد للبنك للمرجع (${result.reference}). يرجى مراجعة الدعم الفني: 770326828`;
  }
  if (result.reason === 'sender_mismatch') {
    return (
      `عذراً، اسم المرسل في إشعار المشقاص (${result.bankSender}) لا يتطابق مع اسم صاحب الحساب المسجل (${result.accountName}).\n` +
      `يرجى مراجعة الإدارة لاعتماد الإيداع: 770326828`
    );
  }
  if (result.reason === 'not_found') {
    return `لم يتم العثور على إشعار بنكي متاح للمرجع (${result.reference}) حتى الآن. انتظر لحظات حتى يصل إشعار البنك ثم أرسل السند مجدداً، أو تواصل مع الدعم: 770326828`;
  }
  return 'تعذر التحقق من السند حالياً. يرجى التأكد من وضوح الصورة أو إرسال رقم المرجع نصاً.';
}

function normalizeAlwadiCard(raw) {
  const ascii = String(raw || '')
    .replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
    .replace(/[۰-۹]/g, (d) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d))
    .replace(/\s+/g, '')
    .trim();
  return ascii.replace(/^0/, '');
}

async function getAlwadiSession(waFrom) {
  try {
    const token = await getFirestoreAccessToken();
    const { baseUrl } = getFirebaseConfig();
    const res = await fetch(
      `${baseUrl}/whatsapp_sessions/${encodeURIComponent(waFrom)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!res.ok) return null;
    const doc = await res.json();
    const f = doc.fields || {};
    const expiresAt = Number(readFsValue(f.expiresAt) || 0);
    if (!expiresAt || Date.now() > expiresAt) return null;
    return {
      step: String(readFsValue(f.step) || ''),
      cardNumber: String(readFsValue(f.cardNumber) || ''),
      subscriberId: Number(readFsValue(f.subscriberId) || 0),
      subscriberName: String(readFsValue(f.subscriberName) || ''),
      mobile: String(readFsValue(f.mobile) || ''),
      categoryId: Number(readFsValue(f.categoryId) || 0),
      packageTitle: String(readFsValue(f.packageTitle) || ''),
      packagePrice: Number(readFsValue(f.packagePrice) || 0),
      expiresAt,
    };
  } catch {
    return null;
  }
}

async function saveAlwadiSession(waFrom, sessionData) {
  const token = await getFirestoreAccessToken();
  const { baseUrl } = getFirebaseConfig();
  const payload = {
    ...sessionData,
    expiresAt: Date.now() + ALWADI_SESSION_TTL_MS,
  };
  await fetch(`${baseUrl}/whatsapp_sessions/${encodeURIComponent(waFrom)}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields: toFsValue(payload).mapValue.fields }),
  });
}

async function clearAlwadiSession(waFrom) {
  try {
    const token = await getFirestoreAccessToken();
    const { baseUrl } = getFirebaseConfig();
    await fetch(`${baseUrl}/whatsapp_sessions/${encodeURIComponent(waFrom)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {}
}

async function fetchDepositBanksText() {
  try {
    const token = await getFirestoreAccessToken();
    const { baseUrl } = getFirebaseConfig();
    const res = await fetch(`${baseUrl}/banks/all_banks`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return '';
    const doc = await res.json();
    const f = doc.fields || {};
    const list =
      readFsValue(f.banksList) || readFsValue(f.banks) || [];
    if (!Array.isArray(list) || list.length === 0) return '';

    const lines = [];
    for (const b of list) {
      if (!b || typeof b !== 'object') continue;
      const name = String(b.name || b.bankName || '').trim();
      const acc = String(b.accountNumber || b.account || '').trim();
      const holder = String(b.accountHolder || b.holderName || '').trim();
      if (!name || !acc) continue;
      if (/كريمي|حاسب|مشقاص|عمقي/i.test(name)) {
        lines.push(
          `• ${name}${holder ? ` (${holder})` : ''}:\n  \`${acc}\``
        );
      }
    }
    return lines.join('\n');
  } catch {
    return '';
  }
}

async function sendAlwadiBackButton(phoneId, waToken, to, text) {
  await sendWaPayload(phoneId, waToken, {
    messaging_product: 'whatsapp',
    to,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text },
      action: {
        buttons: [
          {
            type: 'reply',
            reply: { id: 'alwadi_back', title: 'عودة للقائمة' },
          },
        ],
      },
    },
  });
}

async function sendAlwadiPackagesList(phoneId, waToken, to, subInfo) {
  const bodyText =
    `بيانات الكرت (${subInfo.cardNumber}):\n` +
    `المشترك: ${subInfo.subscriberName || '-'}\n` +
    `تاريخ الانتهاء: ${subInfo.expiryDate || '-'}\n` +
    `الأيام المتبقية: ${subInfo.daysLeft ?? 0}\n\n` +
    `اختر فئة التجديد المطلوبة:`;

  await sendWaPayload(phoneId, waToken, {
    messaging_product: 'whatsapp',
    to,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: bodyText },
      action: {
        buttons: [
          { type: 'reply', reply: { id: 'alwadi_pkg_1', title: 'شهرين - 3,000' } },
          { type: 'reply', reply: { id: 'alwadi_pkg_3', title: '4 شهور - 6,000' } },
          { type: 'reply', reply: { id: 'alwadi_pkg_7', title: '6 شهور - 9,000' } },
        ],
      },
    },
  });

  await sendWaPayload(phoneId, waToken, {
    messaging_product: 'whatsapp',
    to,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: 'أو اختر:' },
      action: {
        buttons: [
          { type: 'reply', reply: { id: 'alwadi_pkg_9', title: 'سنة كاملة - 15,000' } },
          { type: 'reply', reply: { id: 'alwadi_back', title: 'عودة للقائمة' } },
        ],
      },
    },
  });
}

async function payAlwadiWithBankReceipt({ waFrom, senderName, session, receipt }) {
  const normRef = normalizeRef(receipt?.reference || '');
  if (!normRef) return { ok: false, reason: 'missing_ref' };

  const token = await getFirestoreAccessToken();
  const { projectId, baseUrl } = getFirebaseConfig();
  const bankDocUrl = `${baseUrl}/bank_incoming_deposits/all`;
  const bankRes = await fetch(bankDocUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!bankRes.ok) throw new Error('Failed to fetch bank_incoming_deposits');
  const bankDoc = await bankRes.json();
  const compactItems = readFsValue(bankDoc.fields?.items) || [];
  if (!Array.isArray(compactItems)) return { ok: false, reason: 'not_found', reference: normRef };

  const candidateIdx = compactItems.findIndex((item) => {
    if (!item || typeof item !== 'object') return false;
    const itemRef = normalizeRef(item.r || '');
    const refMatch =
      (itemRef && itemRef === normRef) ||
      item.k === `k_${normRef}` ||
      item.k === `m_${normRef}`;
    if (!refMatch) return false;
    if (receipt.bank === 'kuraimi' && item.b !== 'k') return false;
    if (receipt.bank === 'mashqas' && item.b !== 'm') return false;
    return true;
  });

  if (candidateIdx === -1) return { ok: false, reason: 'not_found', reference: normRef };
  const matchedItem = compactItems[candidateIdx];
  if (Number(matchedItem.st) === 1) return { ok: false, reason: 'already_matched', reference: normRef };

  const depositAmount = Number(matchedItem.a || 0);
  if (Math.abs(depositAmount - Number(session.packagePrice)) >= 0.01) {
    return {
      ok: false,
      reason: 'price_mismatch',
      reference: normRef,
      expected: session.packagePrice,
      got: depositAmount,
    };
  }

  const requestId = `WA-ALWADI-${Date.now()}-${session.cardNumber}`;
  const updatedCompactItems = [...compactItems];
  updatedCompactItems[candidateIdx] = {
    ...matchedItem,
    st: 1,
    mu: `الوادي (${session.cardNumber}) - ${session.subscriberName || senderName || waFrom}`,
    mr: requestId,
  };

  // قفل الإشعار البنكي أولاً بمعاملة ذرية لمنع التكرار
  const commitUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents:commit`;
  const lockRes = await fetch(commitUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      writes: [
        {
          update: {
            name: `projects/${projectId}/databases/(default)/documents/bank_incoming_deposits/all`,
            fields: { items: toFsValue(updatedCompactItems) },
          },
          updateMask: { fieldPaths: ['items'] },
          currentDocument: bankDoc.updateTime ? { updateTime: bankDoc.updateTime } : { exists: true },
        },
      ],
    }),
  });
  if (!lockRes.ok) throw new Error('Failed to lock bank deposit');

  // تنفيذ التجديد في مزود الوادي
  try {
    const renewRes = await alwadiDirectRenew({
      cardNumber: session.cardNumber,
      categoryId: session.categoryId,
      subscriberId: session.subscriberId,
    });
    if (renewRes?.success) {
      return {
        ok: true,
        cardNumber: session.cardNumber,
        subscriberName: session.subscriberName,
        packageTitle: session.packageTitle,
        price: session.packagePrice,
        reference: normRef,
        newExpiryDate: renewRes?.data?.newExpiryDate || '',
        dateText: formatYemenDateTime(),
      };
    }
    throw new Error(renewRes?.message || 'فشل التجديد من المزود');
  } catch (renewErr) {
    // إرجاع الإشعار البنكي إلى متاح إذا فشل التجديد في المزود
    await fetch(`${baseUrl}/bank_incoming_deposits/all?updateMask.fieldPaths=items`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { items: toFsValue(compactItems) } }),
    }).catch(() => {});
    return {
      ok: false,
      reason: 'provider_failed',
      message: renewErr?.message || 'تعذر تنفيذ التجديد من المزود حالياً.',
    };
  }
}

export default async function whatsappHandler(req, res) {
  if (req.method === 'GET') {
    if (String(req.query?.logo || '') === '1') {
      try {
        const logoPath = path.resolve(process.cwd(), 'logo.jpg');
        const buf = fs.readFileSync(logoPath);
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.status(200).send(buf);
      } catch {
        return res.status(404).send('Not Found');
      }
    }

    const mode = String(req.query?.['hub.mode'] || '');
    const token = String(req.query?.['hub.verify_token'] || '');
    const challenge = String(req.query?.['hub.challenge'] || '');
    const expectedToken = (
      process.env.WHATSAPP_VERIFY_TOKEN || 'starmobile_wa_2026'
    ).trim();

    if (mode === 'subscribe' && token && token === expectedToken) {
      return res.status(200).send(challenge);
    }
    return res.status(403).send('Forbidden');
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  }

  try {
    const body =
      typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};

    // أوامر لوحة التحكم (صندوق وارد واتساب API)
    if (body?.adminAction) {
      if (!(await isAdminAuthorized(req))) {
        return res.status(401).json({ ok: false, error: 'Unauthorized' });
      }
      const waToken = (process.env.WHATSAPP_TOKEN || '').trim();
      const phoneId = (process.env.WHATSAPP_PHONE_ID || '1219230364616595').trim();
      const act = String(body.adminAction).trim();

      if (act === 'list_contacts') {
        const contacts = await getInboxContacts();
        return res.status(200).json({ ok: true, contacts });
      }

      if (act === 'get_chat') {
        const phone = String(body.phone || '').trim();
        if (!phone) return res.status(400).json({ ok: false, error: 'Missing phone' });
        const [messages, contacts] = await Promise.all([
          getCustomerChatMessages(phone),
          getInboxContacts(),
        ]);
        const idx = contacts.findIndex((c) => c && c.phone === phone);
        if (idx >= 0 && Number(contacts[idx].unread || 0) > 0) {
          contacts[idx] = { ...contacts[idx], unread: 0 };
          await saveInboxContacts(contacts).catch(() => {});
        }
        return res.status(200).json({
          ok: true,
          messages,
          contact: idx >= 0 ? contacts[idx] : { phone, name: phone },
        });
      }

      if (act === 'send_manual') {
        const phone = String(body.phone || '').trim();
        const messageText = String(body.text || '').trim();
        if (!phone || !messageText) {
          return res.status(400).json({ ok: false, error: 'Missing phone or text' });
        }
        if (!waToken || !phoneId) {
          return res.status(500).json({ ok: false, error: 'WhatsApp credentials missing' });
        }
        const ok = await sendWaPayload(
          phoneId,
          waToken,
          {
            messaging_product: 'whatsapp',
            to: phone,
            type: 'text',
            text: { body: messageText },
          },
          ''
        );
        if (!ok) {
          return res.status(502).json({
            ok: false,
            error: 'تعذر الإرسال (قد تكون نافذة 24 ساعة انتهت لهذا العميل).',
          });
        }
        return res.status(200).json({ ok: true });
      }

      if (act === 'toggle_block') {
        const phone = String(body.phone || '').trim();
        if (!phone) return res.status(400).json({ ok: false, error: 'Missing phone' });
        const contacts = await getInboxContacts();
        const idx = contacts.findIndex((c) => c && c.phone === phone);
        if (idx === -1) return res.status(404).json({ ok: false, error: 'Contact not found' });
        const nextBlocked = !Boolean(contacts[idx].blocked);
        contacts[idx] = { ...contacts[idx], blocked: nextBlocked };
        await saveInboxContacts(contacts);
        return res.status(200).json({ ok: true, blocked: nextBlocked });
      }

      if (act === 'clear_chat') {
        const phone = String(body.phone || '').trim();
        if (!phone) return res.status(400).json({ ok: false, error: 'Missing phone' });
        const token = await getFirestoreAccessToken();
        const { baseUrl } = getFirebaseConfig();
        await fetch(`${baseUrl}/whatsapp_chats/${encodeURIComponent(phone)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        }).catch(() => {});
        const contacts = await getInboxContacts();
        const idx = contacts.findIndex((c) => c && c.phone === phone);
        if (idx >= 0) {
          contacts[idx] = { ...contacts[idx], lastMessage: '', unread: 0 };
          await saveInboxContacts(contacts).catch(() => {});
        }
        aiChatHistory.delete(phone);
        return res.status(200).json({ ok: true });
      }

      return res.status(400).json({ ok: false, error: 'Unknown adminAction' });
    }

    const value = body?.entry?.[0]?.changes?.[0]?.value;
    const msg = value?.messages?.[0];

    if (!msg || !msg.from) {
      return res.status(200).json({ ok: true, ignored: true });
    }

    const from = String(msg.from).trim();
    const senderName = String(
      value?.contacts?.[0]?.profile?.name || ''
    ).trim();
    const text = String(msg.text?.body || '').trim();
    const listReplyId =
      msg.type === 'interactive' && msg.interactive?.type === 'list_reply'
        ? String(msg.interactive.list_reply?.id || '').trim()
        : '';
    const buttonReplyId =
      msg.type === 'interactive' && msg.interactive?.type === 'button_reply'
        ? String(msg.interactive.button_reply?.id || '').trim()
        : '';
    const interactiveId = listReplyId || buttonReplyId;

    const waToken = (process.env.WHATSAPP_TOKEN || '').trim();
    const phoneId = (
      process.env.WHATSAPP_PHONE_ID || '1219230364616595'
    ).trim();

    if (!waToken || !phoneId) {
      console.warn('[whatsapp-bot] Missing WHATSAPP_TOKEN or WHATSAPP_PHONE_ID');
      return res.status(200).json({ ok: true, configured: false });
    }

    const msgId = String(msg.id || '').trim();
    if (msgId) {
      if (processedMsgIds.has(msgId)) {
        return res.status(200).json({ ok: true, duplicate: true });
      }
      processedMsgIds.add(msgId);
      if (processedMsgIds.size > 500) {
        const firstKey = processedMsgIds.values().next().value;
        processedMsgIds.delete(firstKey);
      }
    }

    // تسجيل الرسالة الواردة وفحص حالة الحظر
    const inboundLogText =
      text ||
      (interactiveId ? `[اختيار: ${interactiveId}]` : '') ||
      (msg.type === 'image' ? '[صورة مرسلة]' : msg.type === 'document' ? '[ملف PDF مرسل]' : `[${msg.type}]`);
    await recordWhatsAppChatMessage(from, senderName, 'in', inboundLogText, msg.type || 'text');

    const contactsList = await getInboxContacts();
    const contactEntry = contactsList.find((c) => c && c.phone === from);
    if (contactEntry?.blocked) {
      return res.status(200).json({ ok: true, blocked: true });
    }

    // إظهار علامة "يكتب..." بدون تأخير الرد
    sendTypingIndicator(phoneId, waToken, msg.id);

    // زر العودة أو إلغاء جلسة منظومة الوادي
    if (
      interactiveId === 'alwadi_back' ||
      /^(عودة|رجوع|الغاء|إلغاء|خروج)$/i.test(text)
    ) {
      await clearAlwadiSession(from);
      await sendMenuWithText(
        phoneId,
        waToken,
        from,
        'تمت العودة إلى القائمة الرئيسية. اختر الخدمة المطلوبة:'
      );
      return res.status(200).json({ ok: true });
    }

    // بدء جلسة منظومة الوادي (خارج نطاق التطبيق - لمدة ساعة)
    if (interactiveId === 'menu_alwadi') {
      await saveAlwadiSession(from, { step: 'awaiting_card' });
      await sendAlwadiBackButton(
        phoneId,
        waToken,
        from,
        'أهلاً بك في خدمة تسديد كروت منظومة الوادي.\nأدخل رقم الكرت للاستعلام:'
      );
      return res.status(200).json({ ok: true });
    }

    // التحقق من وجود جلسة نشطة لمنظومة الوادي (مدتها ساعة)
    const alwadiSession = await getAlwadiSession(from);
    if (alwadiSession) {
      const maybeNewCard = text ? normalizeAlwadiCard(text) : '';
      const isCardInput =
        (alwadiSession.step === 'awaiting_card' && Boolean(text)) ||
        (alwadiSession.step === 'awaiting_package' &&
          Boolean(maybeNewCard) &&
          /^\d+$/.test(maybeNewCard));

      if (isCardInput) {
        const cardNumber = maybeNewCard;
        if (!cardNumber || !/^\d+$/.test(cardNumber)) {
          await sendAlwadiBackButton(
            phoneId,
            waToken,
            from,
            'يرجى إدخال رقم كرت صحيح (أرقام فقط):'
          );
          return res.status(200).json({ ok: true });
        }
        try {
          const lookup = await alwadiDirectLookup(cardNumber);
          const sub = lookup?.data;
          if (!lookup?.success || !sub) {
            await sendAlwadiBackButton(
              phoneId,
              waToken,
              from,
              `عذراً، رقم الكرت (${cardNumber}) غير موجود في منظومة الوادي.\nأدخل رقم كرت آخر أو اضغط عودة:`
            );
            return res.status(200).json({ ok: true });
          }
          const subInfo = {
            cardNumber: String(sub.cardNumber || cardNumber).trim(),
            subscriberId: Number(sub.subscriberId || 0),
            subscriberName: String(sub.name || '').trim(),
            mobile: String(sub.mobile || '').trim(),
            expiryDate: String(sub.expiryDate || '').trim(),
            daysLeft: sub.daysLeft ?? 0,
            status: String(sub.status || '').trim(),
          };
          await saveAlwadiSession(from, {
            step: 'awaiting_package',
            ...subInfo,
          });
          await sendAlwadiPackagesList(phoneId, waToken, from, subInfo);
          return res.status(200).json({ ok: true });
        } catch {
          await sendAlwadiBackButton(
            phoneId,
            waToken,
            from,
            'تعذر الاستعلام من منظومة الوادي حالياً. حاول مجدداً أو اضغط عودة:'
          );
          return res.status(200).json({ ok: true });
        }
      }

      if (alwadiSession.step === 'awaiting_package') {
        if (interactiveId.startsWith('alwadi_pkg_')) {
          const pkgId = Number(interactiveId.replace('alwadi_pkg_', ''));
          const pkg = ALWADI_PACKAGES.find((p) => p.id === pkgId);
          if (pkg) {
            await saveAlwadiSession(from, {
              ...alwadiSession,
              step: 'awaiting_receipt',
              categoryId: pkg.id,
              packageTitle: pkg.title,
              packagePrice: pkg.price,
            });
            const banksText = await fetchDepositBanksText();
            await sendAlwadiBackButton(
              phoneId,
              waToken,
              from,
              `تم اختيار: *${pkg.title}* (${pkg.price.toLocaleString('en-US')} ريال) للكرت ${alwadiSession.cardNumber}.\n\n` +
                (banksText ? `حسابات التحويل المعتمدة:\n${banksText}\n\n` : '') +
                `أرسل الآن صورة إيصال التحويل أو ملف PDF أو نص الإشعار بمبلغ ${pkg.price.toLocaleString('en-US')} ريال ليتم التسديد فوراً:`
            );
            return res.status(200).json({ ok: true });
          }
        }
        await sendAlwadiPackagesList(phoneId, waToken, from, {
          cardNumber: alwadiSession.cardNumber,
          subscriberName: alwadiSession.subscriberName,
          expiryDate: '',
          daysLeft: 0,
          status: '',
        });
        return res.status(200).json({ ok: true });
      }

      if (alwadiSession.step === 'awaiting_receipt') {
        let receipt = null;
        if (
          msg.type === 'image' ||
          (msg.type === 'document' &&
            String(msg.document?.mime_type || '').toLowerCase() === 'application/pdf')
        ) {
          const mediaId = msg.type === 'image' ? msg.image?.id : msg.document?.id;
          const caption = String(
            msg.type === 'image' ? msg.image?.caption || '' : msg.document?.caption || ''
          ).trim();
          receipt = caption ? parseDepositFromText(caption) : null;
          if (!receipt && mediaId) {
            const media = await downloadWhatsAppMedia(mediaId, waToken);
            if (msg.type === 'image') {
              receipt = decodeQrFromImage(media.buffer, media.mimeType);
            }
            if (!receipt || !receipt.reference) {
              receipt = await extractReceiptWithGemini(media.base64, media.mimeType);
            }
          }
        } else if (text) {
          receipt = parseDepositFromText(text);
          if (!receipt) {
            const bareRef = text.match(/^(?:\d{1,3}-)?(\d{6,12})$/);
            if (bareRef) {
              receipt = { isReceipt: true, bank: null, reference: normalizeRef(bareRef[1]), amount: null };
            }
          }
        }

        if (!receipt || !receipt.reference) {
          await sendAlwadiBackButton(
            phoneId,
            waToken,
            from,
            'لم أتمكن من قراءة رقم المرجع من السند. أرسل صورة الإيصال الكاملة أو اكتب رقم المرجع نصاً:'
          );
          return res.status(200).json({ ok: true });
        }

        const payRes = await payAlwadiWithBankReceipt({
          waFrom: from,
          senderName,
          session: alwadiSession,
          receipt,
        });

        if (payRes.ok) {
          await clearAlwadiSession(from);
          const daysLeft = payRes.newExpiryDate
            ? calculateDaysLeft(payRes.newExpiryDate)
            : 0;
          const okMsg =
            `تم تسديد وتجديد كرت منظومة الوادي بنجاح.\n\n` +
            `رقم الكرت: ${payRes.cardNumber}\n` +
            `المشترك: ${payRes.subscriberName}\n` +
            `الباقة: ${payRes.packageTitle}\n` +
            `المبلغ: ${Number(payRes.price).toLocaleString('en-US')} ريال\n` +
            `المرجع: ${payRes.reference}\n` +
            (payRes.newExpiryDate ? `الانتهاء الجديد: ${payRes.newExpiryDate}\n` : '') +
            (daysLeft ? `الأيام المتبقية: ${daysLeft} يوم\n` : '') +
            `التاريخ: ${payRes.dateText}`;

          let sentImage = false;
          try {
            const pngBuf = generateAlwadiReceiptPng(payRes);
            const mediaId = await uploadWhatsAppMedia(phoneId, waToken, pngBuf);
            if (mediaId) {
              sentImage = await sendWaPayload(phoneId, waToken, {
                messaging_product: 'whatsapp',
                to: from,
                type: 'image',
                image: { id: mediaId, caption: okMsg },
              });
            }
          } catch (imgErr) {
            console.warn('[whatsapp-bot] Receipt image error:', imgErr?.message || imgErr);
          }

          if (!sentImage) {
            await sendWaPayload(phoneId, waToken, {
              messaging_product: 'whatsapp',
              to: from,
              type: 'text',
              text: { body: okMsg },
            });
          }
        } else {
          let errMsg = 'تعذر التحقق من الإيصال حالياً.';
          if (payRes.reason === 'already_matched') {
            errMsg = `السند/المرجع (${payRes.reference}) مستخدم مسبقاً ولا يمكن تكراره.`;
          } else if (payRes.reason === 'price_mismatch') {
            errMsg = `مبلغ الإشعار (${payRes.got} ريال) لا يطابق سعر الباقة المطلوبة (${payRes.expected} ريال).`;
          } else if (payRes.reason === 'not_found') {
            await savePendingWhatsAppReceipt({
              mode: 'alwadi',
              waFrom: from,
              senderName,
              bank: receipt.bank || null,
              ref: payRes.reference,
              amount: alwadiSession.packagePrice,
              session: alwadiSession,
            });
            await clearAlwadiSession(from);
            errMsg =
              `تم استلام طلبك للكرت (${alwadiSession.cardNumber}) والمرجع (${payRes.reference}) وحفظه للمراقبة.\n` +
              `بمجرد وصول إشعار البنك سيتم التسديد وإرسال الإيصال تلقائياً هنا في واتساب.`;
          } else if (payRes.reason === 'provider_failed') {
            errMsg = `${payRes.message}\nلم يتم خصم سندك، يمكنك المحاولة مجدداً.`;
          }
          await sendAlwadiBackButton(phoneId, waToken, from, errMsg);
        }
        return res.status(200).json({ ok: true });
      }
    }

    const isGreeting =
      !listReplyId &&
      msg.type === 'text' &&
      (!text ||
        /^(السلام|سلام|مرحبا|اهلا|أهلا|هلا|هاي|hi|hello|القائمة|قائمة|ابدأ|بداية|start|menu)$/i.test(
          text
        ));

    const firstEver = !(await hasEverGreeted(from));
    if (firstEver) {
      await sendWaPayload(phoneId, waToken, {
        messaging_product: 'whatsapp',
        to: from,
        type: 'interactive',
        interactive: {
          type: 'cta_url',
          header: {
            type: 'image',
            image: {
              link: 'https://star2-admin.vercel.app/api/whatsapp-webhook?logo=1',
            },
          },
          body: {
            text: `مرحباً بك${senderName ? ' ' + senderName : ''} في ستار موبايل - Star Mobile`,
          },
          action: {
            name: 'cta_url',
            parameters: {
              display_text: 'تحميل التطبيق',
              url: 'https://play.google.com/store/apps/details?id=com.starmobile.app',
            },
          },
        },
      });
    }
    if (isGreeting) {
      await sendMenuWithText(
        phoneId,
        waToken,
        from,
        'اختر الخدمة المطلوبة من القائمة:'
      );
      return res.status(200).json({ ok: true });
    }

    let replyText = '';
    let sendPlainTextOnly = false;

    // 1. فحص السندات (صورة أو PDF) للتغذية الآلية عبر الكريمي والمشقاص
    if (
      msg.type === 'image' ||
      (msg.type === 'document' &&
        String(msg.document?.mime_type || '').toLowerCase() === 'application/pdf')
    ) {
      try {
        const mediaId =
          msg.type === 'image' ? msg.image?.id : msg.document?.id;
        const caption = String(
          msg.type === 'image' ? msg.image?.caption || '' : msg.document?.caption || ''
        ).trim();

        let receipt = caption ? parseDepositFromText(caption) : null;
        if (!receipt && mediaId) {
          const media = await downloadWhatsAppMedia(mediaId, waToken);
          if (msg.type === 'image') {
            receipt = decodeQrFromImage(media.buffer, media.mimeType);
          }
          if (!receipt || !receipt.reference) {
            receipt = await extractReceiptWithGemini(media.base64, media.mimeType);
          }
        }

        if (receipt && receipt.reference) {
          const matchResult = await matchAndCreditBankDeposit({
            waFrom: from,
            senderName,
            receipt,
          });
          if (matchResult.reason === 'not_found') {
            await savePendingWhatsAppReceipt({
              mode: 'deposit',
              waFrom: from,
              senderName,
              bank: receipt.bank || null,
              ref: receipt.reference,
              amount: receipt.amount || null,
            });
            replyText =
              `تم استلام طلبك للمرجع (${receipt.reference}) وحفظه للمراقبة.\n` +
              `بمجرد وصول إشعار البنك سيتم تغذية حسابك وإبلاغك تلقائياً هنا في واتساب.`;
            sendPlainTextOnly = true;
          } else {
            replyText = buildDepositReply(matchResult);
            if (matchResult.ok) sendPlainTextOnly = true;
          }
        } else {
          replyText =
            'لم أتمكن من قراءة رقم المرجع من السند. يرجى إرسال صورة أوضح أو كتابة رقم المرجع والمبلغ نصاً.';
        }
      } catch (depErr) {
        console.error('[whatsapp-bot] Media deposit error:', depErr?.message || depErr);
        replyText = 'تعذر معالجة السند حالياً. يرجى المحاولة بعد قليل أو إرسال رقم المرجع نصاً.';
      }
    } else if (
      listReplyId === 'menu_balance' ||
      /رصيد|استعلام|حسابي|balance/i.test(text)
    ) {
      // 2. الاستعلام عن الرصيد حسب رقم المرسل
      try {
        const user = await findUserByPhone(from);
        if (user) {
          const formattedBalance = Number.isFinite(user.balance)
            ? user.balance.toLocaleString('en-US')
            : '0';
          replyText =
            `مرحباً ${user.name || senderName || 'عميلنا العزيز'}\n` +
            `الرقم: ${user.phone}\n` +
            `رصيدك الحالي: *${formattedBalance} ريال*`;
        } else {
          const digits = from.replace(/\D/g, '');
          const localPhone = digits.startsWith('967') ? digits.slice(3) : digits;
          replyText =
            `الرقم (${localPhone}) غير مسجل في تطبيق ستار موبايل.\n` +
            `يرجى التواصل من نفس الرقم المسجل في حسابك.`;
        }
      } catch (dbErr) {
        console.error('[whatsapp-bot] Balance lookup error:', dbErr?.message || dbErr);
        replyText = 'تعذر الاستعلام عن الرصيد حالياً. يرجى المحاولة بعد قليل.';
      }
    } else if (listReplyId === 'menu_ai') {
      replyText = 'تفضل بكتابة سؤالك أو استفسارك وسأجيبك فوراً.';
    } else if (listReplyId === 'menu_deposit') {
      replyText =
        'لتغذية حسابك فوراً: أرسل صورة سند التحويل أو ملف PDF (الكريمي / المشقاص) أو أرسل نص الإشعار المتضمن رقم المرجع والمبلغ.';
    } else if (listReplyId === 'menu_support') {
      replyText = 'خدمة العملاء - للتواصل مع الدعم الفني: 770326828';
    } else if (text) {
      // 3. فحص هل النص المرسل عبارة عن إشعار/مرجع إيداع (بدون استهلاك Gemini)
      const textDeposit = parseDepositFromText(text);
      if (textDeposit && textDeposit.reference) {
        try {
          const matchResult = await matchAndCreditBankDeposit({
            waFrom: from,
            senderName,
            receipt: textDeposit,
          });
          if (matchResult.reason === 'not_found') {
            await savePendingWhatsAppReceipt({
              mode: 'deposit',
              waFrom: from,
              senderName,
              bank: receipt.bank || null,
              ref: receipt.reference,
              amount: receipt.amount || null,
            });
            replyText =
              `تم استلام طلبك للمرجع (${receipt.reference}) وحفظه للمراقبة.\n` +
              `بمجرد وصول إشعار البنك سيتم تغذية حسابك وإبلاغك تلقائياً هنا في واتساب.`;
            sendPlainTextOnly = true;
          } else {
            replyText = buildDepositReply(matchResult);
            if (matchResult.ok) sendPlainTextOnly = true;
          }
        } catch (depErr) {
          console.error('[whatsapp-bot] Text deposit error:', depErr?.message || depErr);
          replyText = 'تعذر التحقق من المرجع حالياً. يرجى المحاولة بعد قليل.';
        }
      } else {
        // 4. الرد بالذكاء الاصطناعي (Gemini) مع الذاكرة والأدوات الحقيقية
        const aiReply = await askGemini(text, senderName, from);
        if (aiReply) {
          replyText = aiReply;
        }
      }
    }

    // 5. رد افتراضي إذا لم تتوفر إجابة
    if (!replyText) {
      replyText = `أهلاً بك${senderName ? ' ' + senderName : ''} في ستار موبايل. اختر من القائمة أدناه:`;
    }

    if (sendPlainTextOnly) {
      await sendWaPayload(phoneId, waToken, {
        messaging_product: 'whatsapp',
        to: from,
        type: 'text',
        text: { body: replyText },
      });
    } else {
      await sendMenuWithText(phoneId, waToken, from, replyText);
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[whatsapp-bot] Error:', err?.message || err);
    return res.status(200).json({ ok: true });
  }
}
