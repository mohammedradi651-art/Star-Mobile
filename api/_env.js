function requireEnv(name) {
  const val = process.env[name];
  if (!val || !String(val).trim()) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return String(val).trim();
}

export function getFirebaseConfig() {
  const projectId = process.env.FIREBASE_PROJECT_ID || 'wafaq-40a74';
  return {
    projectId,
    apiKey: process.env.FIREBASE_WEB_API_KEY || '',
    baseUrl: `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`,
    runQueryUrl: `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents:runQuery`,
  };
}

export function getFcmConfig() {
  const projectId = process.env.FIREBASE_PROJECT_ID || 'wafaq-40a74';
  const rawKey = requireEnv('FIREBASE_PRIVATE_KEY');
  return {
    projectId,
    clientEmail: requireEnv('FIREBASE_CLIENT_EMAIL'),
    privateKey: rawKey.replace(/\\n/g, '\n'),
  };
}

export function getStarMobileConfig() {
  return {
    baseUrl: process.env.STAR_MOBILE_BASE_URL || 'https://star26.vercel.app',
    telecomUrl:
      process.env.STAR_MOBILE_TELECOM_URL || 'https://star26.vercel.app/api/telecom',
    apiKey: requireEnv('STAR_MOBILE_API_KEY'),
  };
}

export function getYrbsoConfig() {
  return {
    baseUrl: (process.env.PROVIDER_BASE_URL || 'https://echehanly.yrbso.net/api/yr').trim().replace(/\/+$/, ''),
    fallbackUrl: (process.env.PROVIDER_FALLBACK_URL || 'https://apiext.yemoney.net/bsr/echehanly.yrbso.net').trim().replace(/\/+$/, ''),
    domain: (process.env.PROVIDER_DOMAIN || 'echehanlyw.yrbso.net').trim(),
    userid: requireEnv('PROVIDER_USERID'),
    username: requireEnv('PROVIDER_USERNAME'),
    password: requireEnv('PROVIDER_PASSWORD'),
    backpassSecret: process.env.PROVIDER_BACKPASS_SECRET || process.env.ADMIN_WEBHOOK_SECRET || 'wefaq_yrbso_backpass_2026',
  };
}

export function getSecrets() {
  return {
    bankWebhookSecret: requireEnv('BANK_WEBHOOK_SECRET'),
    offlineSmsTokenSecret: requireEnv('OFFLINE_SMS_TOKEN_SECRET'),
    adminWebhookSecret: process.env.ADMIN_WEBHOOK_SECRET || '',
  };
}
