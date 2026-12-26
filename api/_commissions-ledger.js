import crypto from 'crypto';
import { getFirebaseConfig, getFcmConfig } from './_env.js';

const FIREBASE_CONFIG = getFirebaseConfig();
const FCM_CONFIG = getFcmConfig();

let cachedToken = null;
let cachedTokenExp = 0;
let cachedRates = null;
let cachedRatesAt = 0;
let cachedAppConfig = null;
let cachedAppConfigAt = 0;

export async function getFirestoreAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && now < cachedTokenExp - 300) return cachedToken;
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: FCM_CONFIG.clientEmail,
    scope:
      'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  })}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(data);
  const jwt = `${data}.${signer.sign(FCM_CONFIG.privateKey, 'base64url')}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  if (!res.ok) throw new Error(`OAuth error ${res.status}`);
  const tok = await res.json();
  cachedToken = tok.access_token;
  cachedTokenExp = now + (tok.expires_in || 3600);
  return cachedToken;
}

export function fromFsValue(v) {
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

export function toFsValue(val) {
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

export function isTxCompletedStrict(tx) {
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

export function isNorthGatewayTx(tx) {
  const rateKey = String(tx.rateServiceKey || '').toLowerCase();
  const text = `${tx.t || ''} ${tx.transactionType || ''} ${tx.op || ''} ${tx.net || ''} ${tx.cat || ''} ${tx.note || ''} ${tx.service || ''}`.toLowerCase();
  return (
    rateKey === 'yemen_mobile_north' ||
    text.includes('بوابة الشمال') ||
    text.includes('الشمال') ||
    text.includes('yemen_north') ||
    text.includes('yemen_mobile_north')
  );
}

export function parseIsoWithYemenFallbackMs(raw) {
  const str = String(raw || '').trim();
  if (!str) return NaN;
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(str);
  const norm =
    !hasTz && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(str)
      ? `${str}+03:00`
      : str;
  return Date.parse(norm);
}

export function toYemenYmdAndMonthKey(rawDate) {
  const ms = parseIsoWithYemenFallbackMs(rawDate);
  const d = Number.isNaN(ms) ? new Date() : new Date(ms + 3 * 3600 * 1000);
  const iso = d.toISOString();
  const ymd = iso.slice(0, 10);
  const monthKey = `${iso.slice(5, 7)}-${iso.slice(0, 4)}`;
  return { ymd, monthKey };
}

export function resolveEffectiveRate(matched, rawTxDate) {
  if (!matched) return 0;
  const history = Array.isArray(matched.history) ? matched.history : [];
  if (history.length === 0) return Number(matched.rate || 0);
  const txMs = parseIsoWithYemenFallbackMs(rawTxDate);
  if (Number.isNaN(txMs)) return Number(matched.rate || 0);
  let chosen = null;
  for (const h of history) {
    const effMs = parseIsoWithYemenFallbackMs(h?.effectiveFrom);
    if (!Number.isNaN(effMs) && effMs <= txMs) {
      chosen = Number(h.rate || 0);
    }
  }
  return chosen === null ? 0 : chosen;
}

export function matchRate(tx, rates) {
  const rateServiceKey = String(tx.rateServiceKey || '').trim().toLowerCase();
  const catText = String(tx.cat || tx.category || tx.itemType || '').trim().toLowerCase();
  const text = `${tx.t || ''} ${tx.transactionType || ''} ${tx.op || ''} ${tx.operationType || ''} ${tx.net || ''} ${tx.network || ''} ${catText} ${tx.serviceName || ''} ${tx.note || ''} ${tx.notes || ''} ${tx.networkName || ''}`.toLowerCase();

  const findByKeywords = (mustAll) =>
    rates.find((r) => {
      const s = String(r.service || '').toLowerCase();
      return mustAll.every((k) => s.includes(k));
    }) || null;

  if (
    rateServiceKey === 'you_unified' ||
    text.includes('الربط الموحد') ||
    text.includes('الموحد') ||
    text.includes('موحدة') ||
    text.includes('unified')
  ) {
    const unified = findByKeywords(['الربط الموحد']) || findByKeywords(['الموحد']);
    if (unified) return unified;
  }

  const opHint = `${tx.op || ''} ${tx.operationType || ''} ${tx.t || ''} ${tx.transactionType || ''} ${tx.note || ''}`.toLowerCase();
  const netExact = String(tx.net || tx.network || '').trim().toLowerCase();
  if (
    netExact === 'الهاتف الثابت' ||
    opHint.includes('الهاتف الثابت') ||
    (opHint.includes('ثابت') && !opHint.includes('انترنت') && !opHint.includes('إنترنت'))
  ) {
    const landlineMatch = findByKeywords(['الهاتف الثابت']) || findByKeywords(['ثابت']);
    if (landlineMatch) return landlineMatch;
  }

  if (
    rateServiceKey === 'internet_telephone' ||
    text.includes('انترنت') ||
    text.includes('إنترنت') ||
    text.includes('يمن نت') ||
    text.includes('adsl')
  ) {
    const netMatch = findByKeywords(['الإنترنت']) || findByKeywords(['انترنت']) || findByKeywords(['النت']);
    if (netMatch) return netMatch;
  }

  const isGameTx =
    rateServiceKey === 'games' ||
    rateServiceKey.startsWith('games_') ||
    Boolean(tx.gameId) ||
    Boolean(tx.gameType) ||
    Boolean(tx.uniqcode);

  if (isGameTx) {
    const gameNameLower = String(tx.gameName || tx.networkName || '').trim().toLowerCase();
    if (gameNameLower) {
      const exactGameRate = rates.find(
        (r) => String(r.service || '').trim().toLowerCase() === gameNameLower
      );
      if (exactGameRate) return exactGameRate;
    }
    for (const r of rates) {
      const svc = String(r.service || '').trim().toLowerCase();
      if (!svc || svc === 'الألعاب' || svc === 'العاب') continue;
      if (gameNameLower ? gameNameLower.includes(svc) : text.includes(svc)) {
        return r;
      }
    }
    return null;
  }

  for (const r of rates) {
    const svc = String(r.service || '').trim().toLowerCase();
    if (svc && text.includes(svc)) return r;
  }

  if (rateServiceKey === 'baity_networks' || text.includes('بيتي') || text.includes('baity')) {
    const baityMatch = findByKeywords(['شبكات بيتي']) || findByKeywords(['بيتي']);
    if (baityMatch) return baityMatch;
  }

  const hasCard =
    String(tx.card || tx.cardNumber || '').trim().length > 0 ||
    String(tx.networkName || '').trim().length > 0;
  if (
    rateServiceKey === 'local_networks' ||
    (!text.includes('الوادي') &&
      (hasCard ||
        text.includes('كرت') ||
        text.includes('كروت') ||
        text.includes('شبك') ||
        text.includes('وايرلس') ||
        text.includes('واي فاي') ||
        text.includes('wifi')))
  ) {
    const cardMatch =
      rates.find((r) => String(r.service || '').trim() === 'الشبكات') ||
      findByKeywords(['شبك']) ||
      findByKeywords(['كرت']);
    if (cardMatch) return cardMatch;
  }

  if (isNorthGatewayTx(tx)) {
    return (
      findByKeywords(['موبايل', 'الشمال']) ||
      findByKeywords(['بوابة الشمال']) ||
      findByKeywords(['موبايل', 'شمال'])
    );
  }

  if (rateServiceKey.startsWith('yemen_mobile') || text.includes('موبايل') || text.includes('yemen') || text.includes('مزايا')) {
    if (rateServiceKey === 'yemen_mobile_fawry' || text.includes('فوري')) {
      return findByKeywords(['موبايل', 'فوري']) || findByKeywords(['فوري']);
    }
    if (
      rateServiceKey === 'yemen_mobile_packages' ||
      text.includes('باقة') ||
      text.includes('باقات') ||
      text.includes('من الرصيد') ||
      (catText.length > 0 && !catText.includes('رصيد') && !catText.includes('فوري'))
    ) {
      return findByKeywords(['موبايل', 'باقات']) || findByKeywords(['موبايل']);
    }
    return findByKeywords(['موبايل', 'رصيد']) || findByKeywords(['موبايل']);
  }

  if (
    rateServiceKey === 'yemen_4g' ||
    text.includes('يمن فورجي') ||
    text.includes('يمن 4g') ||
    text.includes('yem4g') ||
    (!rateServiceKey.startsWith('you') &&
      !rateServiceKey.startsWith('sabafon') &&
      !rateServiceKey.startsWith('y_') &&
      !text.includes('يو') &&
      !text.includes('سبأفون') &&
      !text.includes('سبافون') &&
      (text.includes('فورجي') || text.includes('4g')))
  ) {
    return findByKeywords(['فورجي']) || findByKeywords(['4g']);
  }
  if (text.includes('عدن نت') || text.includes('عدن') || text.includes('aden')) {
    return findByKeywords(['عدن']);
  }
  if (text.includes('منظومة الوادي') || text.includes('الوادي')) {
    return findByKeywords(['الوادي']);
  }
  if (text.includes('كهرباء')) {
    return findByKeywords(['كهرباء']);
  }
  if (text.includes('مياه') || text.includes('ماء')) {
    return findByKeywords(['ماء']) || findByKeywords(['مياه']);
  }
  if (rateServiceKey.startsWith('sabafon') || text.includes('سبأفون') || text.includes('سبافون') || text.includes('sabafon')) {
    if (rateServiceKey === 'sabafon_units' || text.includes('وحدات')) {
      return findByKeywords(['سبأفون', 'وحدات']) || findByKeywords(['سبافون', 'وحدات']) || findByKeywords(['وحدات']);
    }
    if (text.includes('فوري')) {
      return findByKeywords(['سبأفون', 'فوري']) || findByKeywords(['سبافون', 'فوري']);
    }
    if (rateServiceKey === 'sabafon_south' || text.includes('جنوب')) {
      return findByKeywords(['سبأفون', 'جنوب']) || findByKeywords(['سبافون', 'جنوب']) || findByKeywords(['باقات الجنوب']);
    }
    return (
      rates.find(
        (r) =>
          (String(r.service || '').includes('سبأفون') || String(r.service || '').includes('سبافون')) &&
          String(r.service || '').includes('باقات') &&
          !String(r.service || '').includes('جنوب')
      ) ||
      findByKeywords(['سبأفون']) ||
      findByKeywords(['سبافون'])
    );
  }
  if (
    rateServiceKey === 'y_credit' ||
    rateServiceKey === 'y_packages' ||
    text.includes('تسديد واي') ||
    text.includes('رصيد واي') ||
    text.includes('فوري واي') ||
    text.includes('باقات واي') ||
    text.includes('باقة واي') ||
    text.includes('واي -') ||
    String(tx.net || '').trim() === 'واي' ||
    /\bwhy\b/.test(text)
  ) {
    if (text.includes('فوري')) return findByKeywords(['واي', 'فوري']) || findByKeywords(['واي']);
    if (
      rateServiceKey === 'y_packages' ||
      text.includes('باقة') ||
      text.includes('باقات') ||
      (catText.length > 0 && !catText.includes('رصيد') && !catText.includes('فوري'))
    ) {
      return findByKeywords(['واي', 'باقات']) || findByKeywords(['واي']);
    }
    return findByKeywords(['واي', 'رصيد']) || findByKeywords(['واي']);
  }
  const isYou =
    String(tx.service || '').toLowerCase() === 'you' ||
    String(tx.service || '').toLowerCase() === 'mtn' ||
    String(tx.net || '').trim() === 'يو' ||
    String(tx.networkName || '').trim() === 'يو' ||
    /\b(you|mtn)\b/.test(text) ||
    text.includes('تسديد يو') ||
    text.includes('رصيد يو') ||
    text.includes('فوري يو') ||
    text.includes('باقات يو') ||
    text.includes('باقة يو') ||
    text.includes('يو -');
  if (isYou) {
    if (text.includes('فوري')) return findByKeywords(['يو', 'فوري']) || findByKeywords(['يو']);
    if (
      text.includes('باقة') ||
      text.includes('باقات') ||
      (catText.length > 0 && !catText.includes('رصيد') && !catText.includes('فوري'))
    ) {
      return findByKeywords(['يو', 'باقات']) || findByKeywords(['يو']);
    }
    return findByKeywords(['يو', 'رصيد']) || findByKeywords(['يو']);
  }
  if (rateServiceKey === 'internet_telephone' || text.includes('انترنت') || text.includes('إنترنت') || text.includes('يمن نت') || text.includes('adsl')) {
    return findByKeywords(['الإنترنت']) || findByKeywords(['انترنت']) || findByKeywords(['النت']);
  }
  if (text.includes('ثابت') || text.includes('هاتف')) {
    return findByKeywords(['الثابت']);
  }
  return null;
}

export async function getAdvancedRates(accessToken) {
  if (cachedRates && Date.now() - cachedRatesAt < 30000) return cachedRates;
  const res = await fetch(`${FIREBASE_CONFIG.baseUrl}/settings/advanced_commissions`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return cachedRates || [];
  const doc = await res.json();
  const parsed = fromFsValue(doc.fields?.rates);
  cachedRates = Array.isArray(parsed) ? parsed : [];
  cachedRatesAt = Date.now();
  return cachedRates;
}

export async function getAppConfigForCommissions(accessToken) {
  if (cachedAppConfig && Date.now() - cachedAppConfigAt < 30000) return cachedAppConfig;
  const res = await fetch(`${FIREBASE_CONFIG.baseUrl}/Lineage/app_config`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return cachedAppConfig || {};
  const doc = await res.json();
  const out = {};
  for (const [k, v] of Object.entries(doc.fields || {})) {
    out[k] = fromFsValue(v);
  }
  cachedAppConfig = out;
  cachedAppConfigAt = Date.now();
  return cachedAppConfig;
}

export function resolveCommissionableAmount(paidAmt, serviceName, appConfig, userPhone = '') {
  const s = String(serviceName || '').trim().toLowerCase();
  let configKeys = [];
  if (s.includes('كهرباء')) configKeys = ['electricity'];
  else if (s.includes('ماء') || s.includes('مياه')) configKeys = ['water'];
  else if (s.includes('ببجي') || s.includes('بوبجي') || s.includes('فري فاير') || s.includes('ألعاب') || s.includes('العاب') || s.includes('pubg') || s.includes('freefire')) configKeys = ['games'];
  else if (s.includes('ربط موحد') || s.includes('الربط الموحد')) configKeys = ['you_unified', 'you_general', 'you'];
  else if (/(?:^|[\s\-_/()])(يو|you)(?:$|[\s\-_/()])/.test(s)) configKeys = ['you_general', 'you'];
  else if (s.includes('سبأفون') || s.includes('سبافون')) {
    if (s.includes('جنوب')) configKeys = ['sabafon_south'];
    else if (!s.includes('وحدات')) configKeys = ['sabafon_general', 'sabafon'];
  }
  else if (s.includes('يمن فورجي') || s.includes('4g')) configKeys = ['yemen_4g'];
  else if (s.includes('يمن موبايل')) {
    configKeys = (s.includes('الشمال') || s.includes('شمال')) ? ['yemen_mobile_north', 'yemen_mobile'] : ['yemen_mobile'];
  }
  else if (s.includes('واي')) configKeys = s.includes('باقات') ? ['y_packages', 'y_credit', 'why'] : ['y_credit', 'y_packages', 'why'];
  else if (s.includes('عدن نت')) configKeys = ['aden_net'];
  else if (s.includes('هاتف') || s.includes('انترنت') || s.includes('إنترنت')) configKeys = ['internet_telephone', 'adsl', 'line'];
  else if (s.includes('الوادي')) configKeys = ['alwadi'];
  else if (s.includes('بيتي')) configKeys = ['baity_networks'];
  else if (s.includes('شبكات')) configKeys = ['wifi', 'local_networks'];
  else if (s.includes('ببجي') || s.includes('فري فاير') || s.includes('ألعاب') || s.includes('العاب')) configKeys = ['games'];

  if (configKeys.length === 0) return paidAmt;

  const pickPositive = (obj) => {
    if (!obj || typeof obj !== 'object') return 0;
    for (const k of configKeys) {
      const val = Number(obj[k]);
      if (val > 0) return val;
    }
    return 0;
  };

  let appRate = 0;
  const phoneDigits = String(userPhone || '').replace(/\D/g, '');
  if (phoneDigits && appConfig?.custom_rates && typeof appConfig.custom_rates === 'object') {
    for (const [rawKey, userRules] of Object.entries(appConfig.custom_rates)) {
      const keyClean = String(rawKey).replace(/\D/g, '');
      if (keyClean && phoneDigits.endsWith(keyClean)) {
        const val = pickPositive(userRules);
        if (val > 0) {
          appRate = val;
          break;
        }
      }
    }
  }
  if (!appRate && phoneDigits && Array.isArray(appConfig?.vip_numbers) && appConfig?.vip_rates) {
    const isVip = appConfig.vip_numbers.some((v) => {
      const vClean = String(v).replace(/\D/g, '');
      return vClean && phoneDigits.endsWith(vClean);
    });
    if (isVip) {
      appRate = pickPositive(appConfig.vip_rates);
    }
  }
  if (!appRate && appConfig?.rates) {
    appRate = pickPositive(appConfig.rates);
  }
  if (appRate > 1) {
    return Math.round((paidAmt / appRate) * 100) / 100;
  }
  return paidAmt;
}

export async function appendCommissionEntriesToMonthDoc(agentUid, monthKey, newEntries, accessToken) {
  if (!agentUid || !monthKey || !Array.isArray(newEntries) || newEntries.length === 0) return false;
  const url = `${FIREBASE_CONFIG.baseUrl}/users/${encodeURIComponent(agentUid)}/commissions/${encodeURIComponent(monthKey)}`;
  let existing = [];
  const getRes = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (getRes.ok) {
    const doc = await getRes.json();
    const parsed = fromFsValue(doc.fields?.entries);
    if (Array.isArray(parsed)) existing = parsed;
  }

  const seenIds = new Set(existing.map((e) => String(e?.id || e?.txId || '').trim()).filter(Boolean));
  let added = 0;
  for (const entry of newEntries) {
    const id = String(entry?.id || entry?.txId || '').trim();
    const baseId = id.replace(/_\d+$/, '');
    const isDup = !id || seenIds.has(id) || (baseId !== id && seenIds.has(baseId)) || [...seenIds].some((s) => s.startsWith(`${id}_`));
    if (isDup) continue;
    seenIds.add(id);
    existing.push(entry);
    added++;
  }
  if (added === 0) return false;

  const totalCollections = existing.reduce((s, e) => s + Number(e?.a ?? e?.amount ?? 0), 0);
  const totalCommission = existing.reduce((s, e) => s + Number(e?.c ?? e?.commission ?? 0), 0);

  const mask = ['monthKey', 'totalCollections', 'totalCommission', 'updatedAt', 'entries']
    .map((f) => `updateMask.fieldPaths=${f}`)
    .join('&');
  const patchRes = await fetch(`${url}?${mask}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      fields: {
        monthKey: toFsValue(monthKey),
        totalCollections: toFsValue(Math.round(totalCollections * 100) / 100),
        totalCommission: toFsValue(Math.round(totalCommission * 10000) / 10000),
        updatedAt: toFsValue(new Date().toISOString()),
        entries: toFsValue(existing),
      },
    }),
  });
  return patchRes.ok;
}

export async function recordCommissionEntryIfEligible(uid, tx, tokenOverride = null) {
  try {
    if (!uid || !tx || !isTxCompletedStrict(tx)) return false;
    const dir = String(tx.dir || tx.direction || '').toLowerCase();
    const typeStr = String(tx.t || tx.transactionType || '');
    if (dir === 'credit' || typeStr.includes('إيداع') || typeStr.includes('تغذية') || typeStr.includes('تحويل لمشترك')) {
      return false;
    }

    const accessToken = tokenOverride || (await getFirestoreAccessToken());
    const userRes = await fetch(`${FIREBASE_CONFIG.baseUrl}/users/${encodeURIComponent(uid)}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!userRes.ok) return false;
    const userDoc = await userRes.json();
    const fields = userDoc.fields || {};
    const isSelfAgent = fromFsValue(fields.agentEnabled) === true || fromFsValue(fields.isAgent) === true;
    const parentAgentId = String(fromFsValue(fields.parentAgentId) || '').trim();

    let agentUid = '';
    let activatedAtStr = '';
    if (isSelfAgent) {
      agentUid = uid;
      activatedAtStr = String(fromFsValue(fields.agentActivatedAt) || '').trim();
    } else if (parentAgentId) {
      const parentRes = await fetch(`${FIREBASE_CONFIG.baseUrl}/users/${encodeURIComponent(parentAgentId)}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!parentRes.ok) return false;
      const pFields = (await parentRes.json()).fields || {};
      const pIsAgent = fromFsValue(pFields.agentEnabled) === true || fromFsValue(pFields.isAgent) === true;
      if (!pIsAgent) return false;
      agentUid = parentAgentId;
      activatedAtStr = String(fromFsValue(pFields.agentActivatedAt) || '').trim();
    } else {
      return false;
    }

    const rawDate = String(tx.d || tx.date || tx.createdAt || new Date().toISOString());
    const txMs = parseIsoWithYemenFallbackMs(rawDate);
    const actMs = activatedAtStr ? parseIsoWithYemenFallbackMs(activatedAtStr) : NaN;
    if (!Number.isNaN(actMs) && !Number.isNaN(txMs) && txMs < actMs) return false;

    const rates = await getAdvancedRates(accessToken);
    if (!rates.length) return false;
    const matched = matchRate(tx, rates);
    if (!matched) return false;
    const effRate = resolveEffectiveRate(matched, rawDate);
    if (effRate <= 0) return false;

    const rawPaidAmt = Math.abs(Number(tx.a ?? tx.amount ?? 0));
    if (!rawPaidAmt) return false;
    const appConfig = await getAppConfigForCommissions(accessToken);
    const userPhone = String(fromFsValue(fields.phoneNumber) || fromFsValue(fields.phone) || '');
    const commissionBaseAmt = resolveCommissionableAmount(rawPaidAmt, matched.service, appConfig, userPhone);

    const { ymd, monthKey } = toYemenYmdAndMonthKey(rawDate);
    const txId = String(tx.transid || tx.id || tx.operationId || tx.transactionId || `${ymd}_${rawPaidAmt}_${Date.now()}`).trim();
    const commission = Math.round(commissionBaseAmt * effRate * 10000) / 10000;

    return await appendCommissionEntriesToMonthDoc(
      agentUid,
      monthKey,
      [
        {
          id: txId,
          d: ymd,
          s: String(matched.service || ''),
          r: effRate,
          a: rawPaidAmt,
          c: commission,
        },
      ],
      accessToken
    );
  } catch (e) {
    console.error('[commissions-ledger] record error:', e.message);
    return false;
  }
}
