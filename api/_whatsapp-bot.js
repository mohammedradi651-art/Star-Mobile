import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getFirebaseConfig, getFcmConfig } from './_env.js';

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
  return null;
}

async function findUserByPhone(waFrom) {
  const digits = String(waFrom || '').replace(/\D/g, '');
  const localPhone = digits.startsWith('967') ? digits.slice(3) : digits;
  const candidates = Array.from(
    new Set([localPhone, digits, `+${digits}`].filter(Boolean))
  );

  const { runQueryUrl } = getFirebaseConfig();
  const token = await getFirestoreAccessToken();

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
      return {
        name: String(readFsValue(f.fullName) || readFsValue(f.name) || '').trim(),
        phone: String(
          readFsValue(f.phoneNumber) ||
            readFsValue(f.phone) ||
            readFsValue(f.mobile) ||
            localPhone
        ).trim(),
        balance: Number(readFsValue(f.balance) ?? 0),
      };
    }
  }
  return null;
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
                description: 'طرق شحن وتغذية رصيدك في التطبيق',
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

    // 1. الاستعلام عن الرصيد حسب رقم المرسل
    if (
      listReplyId === 'menu_balance' ||
      /رصيد|استعلام|حسابي|balance/i.test(text)
    ) {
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
        'تغذية الحساب: يمكنك الشحن عبر التحويل البنكي أو المحافظ الإلكترونية المعتمدة داخل التطبيق، أو التواصل مع الدعم: 770326828';
    } else if (listReplyId === 'menu_support') {
      replyText = 'خدمة العملاء - للتواصل مع الدعم الفني: 770326828';
    } else if (text) {
      // 2. الرد بالذكاء الاصطناعي (Gemini)
      const aiReply = await askGemini(text, senderName);
      if (aiReply) {
        replyText = aiReply;
      }
    }

    // 3. رد افتراضي إذا لم تتوفر إجابة
    if (!replyText) {
      replyText = `أهلاً بك${senderName ? ' ' + senderName : ''} في ستار موبايل. اختر من القائمة أدناه:`;
    }

    await sendMenuWithText(phoneId, waToken, from, replyText);

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[whatsapp-bot] Error:', err?.message || err);
    return res.status(200).json({ ok: true });
  }
}
