import whatsappHandler from './_whatsapp-bot.js';

export default async function handler(req, res) {
  if (req.query?.__whatsapp === '1') {
    return whatsappHandler(req, res);
  }
  res.status(200).json({
    success: true,
    service: "AlQahoum Webhook Receiver",
    description: "سيرفر استقبال إشعارات العمليات لتطبيق ستار موبايل",
    status: "active",
    webhookEndpoint: "/api/webhook",
    timestamp: new Date().toISOString()
  });
}
