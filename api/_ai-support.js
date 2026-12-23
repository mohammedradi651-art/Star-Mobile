import { getFirebaseConfig } from './_env.js';
import { verifyFirebaseIdToken } from './_auth.js';
import { getFirestoreAccessToken } from './_commissions-ledger.js';

const FIREBASE_CONFIG = getFirebaseConfig();
const APP_NAME = 'ستار موبايل';
const GEMINI_MODEL = 'gemini-3.5-flash-lite';

let cachedConfig = null;
let cachedConfigAt = 0;
let cachedBanks = null;
let cachedBanksAt = 0;
const cachedUsers = new Map();

function toFsValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFsValue) } };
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

function fromFsValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if (v.arrayValue) return (v.arrayValue.values || []).map(fromFsValue);
  if (v.mapValue) {
    const out = {};
    for (const [k, fv] of Object.entries(v.mapValue.fields || {})) {
      out[k] = fromFsValue(fv);
    }
    return out;
  }
  return null;
}

function docFieldsToObj(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    out[k] = fromFsValue(v);
  }
  return out;
}

async function getAppConfigCached(accessToken) {
  const now = Date.now();
  if (cachedConfig && now - cachedConfigAt < 300000) {
    return cachedConfig;
  }
  const res = await fetch(`${FIREBASE_CONFIG.baseUrl}/Lineage/app_config`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    return { aiSupportEnabled: false, geminiApiKey: '', raw: {} };
  }
  const doc = await res.json();
  const raw = docFieldsToObj(doc.fields);
  cachedConfig = {
    aiSupportEnabled: Boolean(raw.aiSupportEnabled),
    geminiApiKey: String(raw.geminiApiKey || '').trim(),
    raw,
  };
  cachedConfigAt = now;
  return cachedConfig;
}

async function getBanksCached(accessToken) {
  const now = Date.now();
  if (cachedBanks && now - cachedBanksAt < 600000) {
    return cachedBanks;
  }
  const res = await fetch(`${FIREBASE_CONFIG.baseUrl}/banks/all_banks`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return [];
  const doc = await res.json();
  const list = fromFsValue(doc?.fields?.banksList);
  if (!Array.isArray(list)) return [];
  cachedBanks = list
    .filter((b) => b && (String(b.status || 'active').toLowerCase() === 'active' || !b.status))
    .map((b) => ({
      name: String(b.bankName || b.name || '').trim(),
      accountNumber: String(b.accountNumber || '').trim(),
      accountHolder: String(b.accountHolder || '').trim(),
    }))
    .filter((b) => b.name);
  cachedBanksAt = now;
  return cachedBanks;
}

async function getUserProfile(accessToken, uid) {
  const now = Date.now();
  const hit = cachedUsers.get(uid);
  if (hit && now - hit.at < 120000) {
    return hit.data;
  }
  const res = await fetch(`${FIREBASE_CONFIG.baseUrl}/users/${uid}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return null;
  const doc = await res.json();
  const data = docFieldsToObj(doc.fields);
  cachedUsers.set(uid, { data, at: now });
  if (cachedUsers.size > 200) {
    const firstKey = cachedUsers.keys().next().value;
    cachedUsers.delete(firstKey);
  }
  return data;
}

async function getRecentTransactions(accessToken, uid) {
  const res = await fetch(`${FIREBASE_CONFIG.baseUrl}/users/${uid}/transactions/history`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return [];
  const doc = await res.json();
  const list = fromFsValue(doc?.fields?.list);
  if (!Array.isArray(list)) return [];
  return list.slice(-5).reverse().map((t) => ({
    title: t.t || t.net || 'عملية',
    amount: t.a,
    status: t.r || t.s || '',
    category: t.cat || '',
    date: t.d || '',
  }));
}

function resolveEffectiveRates(appRaw, user) {
  const base = (appRaw.rates && typeof appRaw.rates === 'object') ? { ...appRaw.rates } : {};
  const phoneClean = String(user?.phoneNumber || user?.phone || '').replace(/[^0-9]/g, '');

  const vipList = Array.isArray(appRaw.vip_numbers) ? appRaw.vip_numbers : [];
  const isVip = Boolean(user?.isVip || user?.vip) || (
    phoneClean.length > 0 && vipList.some((v) => {
      const vc = String(v || '').replace(/[^0-9]/g, '');
      return vc.length > 0 && phoneClean.endsWith(vc);
    })
  );

  if (isVip && appRaw.vip_rates && typeof appRaw.vip_rates === 'object') {
    Object.assign(base, appRaw.vip_rates);
  }

  const custom = appRaw.custom_rates;
  if (phoneClean && custom && typeof custom === 'object') {
    for (const [k, rules] of Object.entries(custom)) {
      const kc = String(k).replace(/[^0-9]/g, '');
      if (kc && phoneClean.endsWith(kc) && rules && typeof rules === 'object') {
        Object.assign(base, rules);
      }
    }
  }
  return base;
}

function getRateForSection(effectiveRates, sectionKey) {
  if (!effectiveRates || typeof effectiveRates !== 'object') return 0;
  const aliases = {
    yemen_4g: ['yemen_4g', 'yemen4g', '4g'],
    yemen_mobile: ['yemen_mobile', 'yemenmobile', 'ym'],
    you: ['you', 'mtn'],
    sabafon: ['sabafon'],
    why: ['why'],
    aden_net: ['aden_net', 'adennet'],
    internet: ['internet', 'adsl', 'line'],
    games: ['games'],
  };
  for (const k of (aliases[sectionKey] || [sectionKey])) {
    const val = Number(effectiveRates[k]);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return 0;
}

function extractMatchingCatalogItems(appRaw, queryText, effectiveRates) {
  const catalog = appRaw.telecom_catalog;
  if (!catalog || typeof catalog !== 'object') return [];
  const q = queryText.toLowerCase();
  const results = [];

  const serviceKeywords = [
    ['yemen_4g', ['يمن فورجي', '4g', 'فورجي', 'فور جي']],
    ['yemen_mobile', ['يمن موبايل', 'موبايل', 'مزايا', 'ثري جي']],
    ['you', ['يو', 'you', 'ام تي ان']],
    ['sabafon', ['سبأفون', 'سبافون', 'sabafon']],
    ['why', ['واي', 'why']],
    ['aden_net', ['عدن نت', 'aden']],
    ['internet', ['انترنت', 'إنترنت', 'ارضي', 'أرضي', 'adsl', 'ثابت', 'هاتف']],
    ['games', ['العاب', 'ألعاب', 'ببجي', 'فري فاير', 'شدات', 'جواهر', 'pubg']],
  ];

  const matchedKeys = new Set();
  for (const [key, kws] of serviceKeywords) {
    if (kws.some((k) => q.includes(k))) matchedKeys.add(key);
  }

  function pushItem(sectionKey, sectionLabel, item) {
    if (!item || typeof item !== 'object' || item.enabled === false) return;
    const name = String(item.offerName || item.name || item.category || item.title || '').trim();
    const baseNum = Number(item.price ?? item.amount ?? item.cost);
    if (!name || !Number.isFinite(baseNum) || baseNum <= 0) return;
    const rate = getRateForSection(effectiveRates, sectionKey);
    const finalPrice = rate > 0 ? Math.round(baseNum * rate * 100) / 100 : baseNum;
    const extra = [item.data, item.validity].filter((x) => x && x !== '-').join(' / ');
    if (matchedKeys.size > 0 || name.toLowerCase().includes(q) || q.includes(name.toLowerCase())) {
      results.push({
        section: sectionLabel,
        name: extra ? `${name} (${extra})` : name,
        finalPrice,
      });
    }
  }

  for (const [sectionKey, sectionVal] of Object.entries(catalog)) {
    if (matchedKeys.size > 0 && !matchedKeys.has(sectionKey)) continue;
    if (!sectionVal || typeof sectionVal !== 'object') continue;
    for (const [subKey, items] of Object.entries(sectionVal)) {
      if (!Array.isArray(items)) continue;
      for (const entry of items) {
        if (results.length >= 30) return results;
        if (entry && typeof entry === 'object' && Array.isArray(entry.offers)) {
          const catTitle = String(entry.title || subKey).trim();
          for (const offer of entry.offers) {
            pushItem(sectionKey, `${sectionKey}/${catTitle}`, offer);
            if (results.length >= 30) return results;
          }
        } else if (entry && typeof entry === 'object' && Array.isArray(entry.items)) {
          const catTitle = String(entry.title || subKey).trim();
          for (const offer of entry.items) {
            pushItem(sectionKey, `${sectionKey}/${catTitle}`, offer);
            if (results.length >= 30) return results;
          }
        } else {
          pushItem(sectionKey, `${sectionKey}/${subKey}`, entry);
        }
      }
    }
  }
  return results;
}

async function buildSmartContext({ accessToken, uid, message, appRaw }) {
  const q = message.toLowerCase();
  const wantsAccount = /حساب|رقم|رصيد|كم معي|بيانات|معلومات|هاتف|جوال|اسمي|vip|وكيل/.test(q);
  const wantsDeposit = /ايداع|إيداع|غذي|تغذية|بنك|مصرف|كريمي|مشقاص|عمقي|امجاد|أمجاد|بسيري|بي كاش|تحويل بنكي|حول/.test(q);
  const wantsRates = /سعر|بكم|كم|نسب|عمول|خصم|رصيد|باقة|باقات|تحويل|من|الى|إلى|شدات|جواهر|ببجي|موبايل|يو|سبأفون|سبافون|واي|عدن|انترنت|إنترنت|ثابت|فورجي|4g|لعبة|العاب|ألعاب/.test(q);
  const wantsTx = /عملية|عمليات|آخر|اخر|حوال|سجل|فحص|معلق/.test(q);

  const ctx = {};
  let user = null;
  if (wantsAccount || wantsRates || wantsTx) {
    user = await getUserProfile(accessToken, uid);
    if (user) {
      ctx.customer = {
        accountNumber: user.accountNumber || '',
        balance: user.balance ?? 0,
        phone: user.phoneNumber || user.phone || '',
        isVip: Boolean(user.isVip || user.vip),
        role: user.role || user.accountType || 'عميل',
      };
    }
  }

  if (wantsDeposit) {
    const banks = await getBanksCached(accessToken);
    if (banks.length > 0) ctx.depositBanks = banks;
    ctx.depositInstructions = 'افتح صفحة "غذي حسابك"، اختر البنك، حوّل للحساب الظاهر ثم أدخل رقم المرجع (أو رقم حسابك بالمشقاص) والمبلغ واضغط إضافة المبلغ لحسابي.';
  }

  if (wantsRates) {
    const rates = resolveEffectiveRates(appRaw, user);
    if (Object.keys(rates).length > 0) ctx.customerRates = rates;
    const pkgMatches = extractMatchingCatalogItems(appRaw, message, rates);
    if (pkgMatches.length > 0) ctx.matchingPackages = pkgMatches;
  }

  if (wantsTx) {
    const txs = await getRecentTransactions(accessToken, uid);
    if (txs.length > 0) ctx.recentTransactions = txs;
  }

  if (appRaw.support_phone) {
    ctx.supportPhone = appRaw.support_phone;
  }

  return ctx;
}

async function generateGeminiReply({ apiKey, customerName, message, history, smartContext }) {
  const firstName = String(customerName || '').trim().split(/\s+/)[0] || 'عميلنا';
  const contextJson = JSON.stringify(smartContext);

  const systemPrompt = [
    `أنت موظف الدعم الفني الذكي لتطبيق "${APP_NAME}".`,
    `خدمات التطبيق: تسديد الرصيد والباقات (يمن موبايل، يو، سبأفون، واي، عدن نت، فورجي، الإنترنت الأرضي والثابت)، كروت الواي فاي، تغذية الحساب بالبنوك، التحويل لمشترك، شحن الألعاب، وفحص العمليات المعلقة.`,
    `البيانات الحقيقية المتاحة لك الآن بصيغة JSON (اعتمد عليها حرفياً ولا تخترع أي رقم أو حساب غير موجود فيها):`,
    contextJson,
    `قواعد الرد الصارمة:`,
    `1. نادِ العميل باسمه الأول فقط (${firstName}) بأسلوب لطيف ومختصر.`,
    `2. اجعل الرد قصيراً ومباشراً (1 إلى 3 أسطر واضحة ومرتبة، بدون مقدمات طويلة).`,
    `3. ممنوع منعاً باتاً استخدام أي إيموجي أو رموز تعبيرية في الرد نهائياً (نص عربي صافي فقط).`,
    `4. اعتمد فقط على الأسعار والباقات والنسب الموجودة في البيانات أعلاه؛ إذا لم تجد الباقة في البيانات، لا تخمّن أي سعر أبداً واطلب من العميل مراجعة قسم الباقات في التطبيق.`,
    `5. أجب فقط عن خدمات "${APP_NAME}"، واعتذر باختصار عن أي سؤال خارج التطبيق.`,
  ].join('\n');

  const contents = [];
  if (Array.isArray(history)) {
    for (const item of history.slice(-4)) {
      const text = String(item?.text || '').trim();
      if (!text) continue;
      const role = item?.sender === 'user' ? 'user' : 'model';
      contents.push({ role, parts: [{ text }] });
    }
  }
  const last = contents[contents.length - 1];
  if (!last || last.role !== 'user' || last.parts[0].text !== message) {
    contents.push({ role: 'user', parts: [{ text: message }] });
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig: {
        temperature: 0.45,
        maxOutputTokens: 220,
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini error ${res.status}: ${errText.slice(0, 180)}`);
  }

  const data = await res.json();
  return (data?.candidates?.[0]?.content?.parts || [])
    .map((p) => p?.text || '')
    .join('')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export async function handleAiSupport(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method Not Allowed' });
  }

  try {
    const authUser = await verifyFirebaseIdToken(req);
    if (!authUser || !authUser.uid) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const message = String(body.message || '').trim();
    const customerName = String(body.customerName || 'عميلنا').trim();
    const history = Array.isArray(body.history) ? body.history : [];
    const uid = authUser.uid;

    if (!message) {
      return res.status(400).json({ success: false, message: 'Message is required' });
    }

    const accessToken = await getFirestoreAccessToken();
    const settings = await getAppConfigCached(accessToken);

    if (!settings.aiSupportEnabled || !settings.geminiApiKey) {
      return res.status(200).json({ success: true, replied: false });
    }

    const smartContext = await buildSmartContext({
      accessToken,
      uid,
      message,
      appRaw: settings.raw,
    });

    const replyText = await generateGeminiReply({
      apiKey: settings.geminiApiKey,
      customerName,
      message,
      history,
      smartContext,
    });

    if (!replyText) {
      return res.status(200).json({ success: true, replied: false });
    }

    const aiMsg = {
      id: `ai_${Date.now()}`,
      text: replyText,
      sender: 'admin',
      senderName: 'الدعم الفني',
      isAi: true,
      createdAt: new Date().toISOString(),
    };

    const chatUrl = `${FIREBASE_CONFIG.baseUrl}/users/${uid}/support_chats/${uid}`;
    const chatRes = await fetch(chatUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    let messages = [];
    if (chatRes.ok) {
      const chatDoc = await chatRes.json();
      const parsed = fromFsValue(chatDoc?.fields?.messages);
      if (Array.isArray(parsed)) messages = parsed;
    }

    messages.push(aiMsg);
    if (messages.length > 30) {
      messages = messages.slice(messages.length - 30);
    }

    const patchUrl = `${chatUrl}?updateMask.fieldPaths=messages&updateMask.fieldPaths=lastMessage&updateMask.fieldPaths=updatedAt&updateMask.fieldPaths=unreadByAdmin&updateMask.fieldPaths=unreadByUser`;
    await fetch(patchUrl, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fields: {
          messages: toFsValue(messages),
          lastMessage: { stringValue: replyText },
          updatedAt: { timestampValue: new Date().toISOString() },
          unreadByAdmin: { booleanValue: false },
          unreadByUser: { booleanValue: true },
        },
      }),
    });

    return res.status(200).json({
      success: true,
      replied: true,
      replyText,
      message: aiMsg,
    });
  } catch (err) {
    console.error('ai-support error:', err);
    return res.status(200).json({ success: false, replied: false, error: String(err?.message || err) });
  }
}
