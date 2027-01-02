import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import jsQR from 'jsqr';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { getFirebaseConfig, getFcmConfig } from './_env.js';
import { pushRecentTransaction } from './_customers-directory.js';

const greetedUsers = new Map();
const GREET_TTL_MS = 12 * 60 * 60 * 1000;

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
    if (!namesMatch(bankSender, user.name)) {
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
    note: `تم قبول وتغذية الرصيد تلقائياً عبر واتساب بمبلغ ${depositAmount} ريال عبر ${bankName} (مرجع: ${normRef})`,
    notes: `تم قبول وتغذية الرصيد تلقائياً عبر واتساب بمبلغ ${depositAmount} ريال عبر ${bankName} (مرجع: ${normRef})`,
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

async function askGemini(userText, senderName) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;

  const systemInstruction =
    'أنت المساعد الرسمي لتطبيق "ستار موبايل" (Star Mobile) في اليمن لخدمات الاتصالات والرصيد والباقات والألعاب. ' +
    'أجب باللغة العربية بأسلوب عملي ومباشر ومختصر جداً (جملة أو جملتين فقط، لا تطوّل أبداً). ' +
    'لا تستخدم الإيموجي، ولا تطلب من العميل كتابة كلمة رصيدي.';

  const models = ['gemini-3.5-flash-lite', 'gemini-3.5-flash'];
  for (const model of models) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemInstruction }] },
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    text: senderName
                      ? `العميل (${senderName}): ${userText}`
                      : userText,
                  },
                ],
              },
            ],
            generationConfig: {
              temperature: 0.5,
              maxOutputTokens: 180,
            },
          }),
        }
      );

      if (!res.ok) {
        const errTxt = await res.text().catch(() => '');
        console.warn(`[whatsapp-bot] Gemini (${model}) error:`, res.status, errTxt);
        continue;
      }
      const data = await res.json();
      const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (reply) return reply;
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

async function sendWaPayload(phoneId, waToken, payload) {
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

    const waToken = (process.env.WHATSAPP_TOKEN || '').trim();
    const phoneId = (
      process.env.WHATSAPP_PHONE_ID || '1219230364616595'
    ).trim();

    if (!waToken || !phoneId) {
      console.warn('[whatsapp-bot] Missing WHATSAPP_TOKEN or WHATSAPP_PHONE_ID');
      return res.status(200).json({ ok: true, configured: false });
    }

    // إظهار علامة "يكتب..." + قراءة الرسالة فوراً
    await sendTypingIndicator(phoneId, waToken, msg.id);

    const now = Date.now();
    const lastGreet = greetedUsers.get(from) || 0;
    const isFirstContact = now - lastGreet > GREET_TTL_MS;

    const isGreeting =
      !listReplyId &&
      msg.type === 'text' &&
      (!text ||
        /^(السلام|سلام|مرحبا|اهلا|أهلا|هلا|هاي|hi|hello|القائمة|قائمة|ابدأ|بداية|start|menu)$/i.test(
          text
        ));

    if (isFirstContact || isGreeting) {
      greetedUsers.set(from, now);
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
      if (isGreeting) {
        await sendMenuWithText(
          phoneId,
          waToken,
          from,
          'اختر الخدمة المطلوبة من القائمة:'
        );
        return res.status(200).json({ ok: true });
      }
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
          replyText = buildDepositReply(matchResult);
          if (matchResult.ok) sendPlainTextOnly = true;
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
          replyText = buildDepositReply(matchResult);
          if (matchResult.ok) sendPlainTextOnly = true;
        } catch (depErr) {
          console.error('[whatsapp-bot] Text deposit error:', depErr?.message || depErr);
          replyText = 'تعذر التحقق من المرجع حالياً. يرجى المحاولة بعد قليل.';
        }
      } else {
        // 4. الرد بالذكاء الاصطناعي (Gemini)
        const aiReply = await askGemini(text, senderName);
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
