export default async function whatsappHandler(req, res) {
  if (req.method === 'GET') {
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

    // تجاهل إشعارات الحالة (delivered/read) أو أي حدث ليس رسالة واردة من عميل
    if (!msg || !msg.from) {
      return res.status(200).json({ ok: true, ignored: true });
    }

    const from = String(msg.from).trim();
    const senderName = String(
      value?.contacts?.[0]?.profile?.name || ''
    ).trim();

    const waToken = (process.env.WHATSAPP_TOKEN || '').trim();
    const phoneId = (
      process.env.WHATSAPP_PHONE_ID || '1219230364616595'
    ).trim();

    if (!waToken || !phoneId) {
      console.warn('[whatsapp-bot] Missing WHATSAPP_TOKEN or WHATSAPP_PHONE_ID');
      return res.status(200).json({ ok: true, configured: false });
    }

    const replyText =
      `أهلاً بك${senderName ? ' ' + senderName : ''} في خدمة واتساب الرسمي لتطبيق ستار موبايل 🌟\n` +
      `تم استلام رسالتك بنجاح، كيف نقدر نخدمك اليوم؟`;

    const graphRes = await fetch(
      `https://graph.facebook.com/v22.0/${encodeURIComponent(phoneId)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${waToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: from,
          type: 'text',
          text: { body: replyText },
        }),
      }
    );

    if (!graphRes.ok) {
      const errTxt = await graphRes.text().catch(() => '');
      console.warn('[whatsapp-bot] Graph API error:', graphRes.status, errTxt);
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[whatsapp-bot] Error:', err?.message || err);
    return res.status(200).json({ ok: true });
  }
}
