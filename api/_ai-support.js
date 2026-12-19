import { getFirebaseConfig } from './_env.js';
import { verifyFirebaseIdToken } from './_auth.js';
import { getFirestoreAccessToken } from './_commissions-ledger.js';

const FIREBASE_CONFIG = getFirebaseConfig();
const APP_NAME = 'ستار موبايل';
const GEMINI_MODEL = 'gemini-3.5-flash-lite';

let cachedConfig = null;
let cachedConfigAt = 0;

function extractFsString(field) {
  if (!field) return '';
  if (typeof field.stringValue === 'string') return field.stringValue;
  return '';
}

function extractFsBool(field) {
  if (!field) return false;
  if (typeof field.booleanValue === 'boolean') return field.booleanValue;
  return false;
}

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

async function getAiSupportSettings(accessToken) {
  const now = Date.now();
  if (cachedConfig && now - cachedConfigAt < 60000) {
    return cachedConfig;
  }

  const res = await fetch(`${FIREBASE_CONFIG.baseUrl}/Lineage/app_config`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    return { aiSupportEnabled: false, geminiApiKey: '' };
  }
  const doc = await res.json();
  const f = doc.fields || {};
  cachedConfig = {
    aiSupportEnabled: extractFsBool(f.aiSupportEnabled),
    geminiApiKey: extractFsString(f.geminiApiKey).trim(),
  };
  cachedConfigAt = now;
  return cachedConfig;
}

async function generateGeminiReply({ apiKey, customerName, message, history }) {
  const systemPrompt = [
    `أنت موظف الدعم الفني الرسمي لتطبيق "${APP_NAME}".`,
    `خدمات التطبيق تشمل: تسديد الرصيد والباقات (يمن موبايل، يو، سبأفون، واي، عدن نت، يمن فورجي، الإنترنت الأرضي والهاتف الثابت)، شراء كروت شبكات الواي فاي، تغذية الحساب عبر البنوك وشبكات الصرافة، التحويل بين المشتركين، شحن الألعاب، فحص العمليات المعلقة، وإدارة الحساب والإشعارات.`,
    `قواعد الرد الصارمة:`,
    `1. خاطب العميل (${customerName || 'عميلنا العزيز'}) بأسلوب عربي لطيف، ودّي، ومرتب.`,
    `2. اجعل الرد متوسط الطول ومفيداً (من 2 إلى 4 أسطر واضحة، لا طويل ممل ولا قصير مخل).`,
    `3. استخدم من 1 إلى 3 إيموجي مناسبة فقط في كل رد.`,
    `4. أجب فقط عن استفسارات تخص تطبيق "${APP_NAME}" وخدماته، وإذا سأل العميل عن أي موضوع خارج التطبيق اعتذر بلطف ووضّح أنك مخصص لمساعدته في خدمات التطبيق فقط.`,
    `5. لا تخترع أرصدة أو أرقام عمليات أو وعود غير مؤكدة؛ إذا احتاجت مشكلة العميل فحصاً أو مراجعة رقم عملية، اطلب منه رقم العملية أو وجّهه لزر الفحص أو طمئنه أن الإدارة تتابع المحادثة.`,
  ].join('\n');

  const contents = [];
  if (Array.isArray(history)) {
    for (const item of history.slice(-10)) {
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
        temperature: 0.65,
        maxOutputTokens: 320,
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini error ${res.status}: ${errText.slice(0, 180)}`);
  }

  const data = await res.json();
  const replyText = (data?.candidates?.[0]?.content?.parts || [])
    .map((p) => p?.text || '')
    .join('')
    .trim();

  return replyText;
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
    const customerName = String(body.customerName || 'عميلنا العزيز').trim();
    const history = Array.isArray(body.history) ? body.history : [];
    const uid = authUser.uid;

    if (!message) {
      return res.status(400).json({ success: false, message: 'Message is required' });
    }

    const accessToken = await getFirestoreAccessToken();
    const settings = await getAiSupportSettings(accessToken);

    if (!settings.aiSupportEnabled || !settings.geminiApiKey) {
      return res.status(200).json({ success: true, replied: false });
    }

    const replyText = await generateGeminiReply({
      apiKey: settings.geminiApiKey,
      customerName,
      message,
      history,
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
