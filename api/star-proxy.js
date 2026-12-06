import { verifyFirebaseIdToken, isAdminAuthorized } from './_auth.js';
import { handleYrbsoTelecom } from './_yrbso.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, x-webhook-secret, x-admin-session'
  );
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method Not Allowed' });
  }

  try {
    const user = await verifyFirebaseIdToken(req);
    const adminOk = isAdminAuthorized(req);
    if (!user && !adminOk) {
      return res.status(401).json({
        success: false,
        message: 'غير مصرح. يرجى تسجيل الدخول أولاً.',
      });
    }

    const reqBody =
      typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};

    const target = String(reqBody.target || 'external').trim();
    const upstreamBody = reqBody.body;

    if (target === 'telecom') {
      const result = await handleYrbsoTelecom(upstreamBody);
      return res.status(result.httpStatus).json(result.data);
    }

    return res.status(503).json({
      success: false,
      message: 'هذه الخدمة غير متاحة حالياً وسيتم ربطها بالمزود الجديد قريباً.',
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message || 'Internal Server Error',
    });
  }
}
