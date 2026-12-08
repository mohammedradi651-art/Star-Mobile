import { getFirebaseConfig } from './_env.js';
import { getGoogleCloudAccessToken } from './_messages-config.js';

function decodeFsValue(val) {
  if (!val || typeof val !== 'object') return val;
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return val.booleanValue;
  if ('nullValue' in val) return null;
  if ('arrayValue' in val) {
    return (val.arrayValue.values || []).map(decodeFsValue);
  }
  if ('mapValue' in val) {
    const out = {};
    for (const [k, v] of Object.entries(val.mapValue.fields || {})) {
      out[k] = decodeFsValue(v);
    }
    return out;
  }
  return val;
}

function encodeFsValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val)
      ? { integerValue: String(val) }
      : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(encodeFsValue) } };
  }
  if (val instanceof Date) {
    return { timestampValue: val.toISOString() };
  }
  if (typeof val === 'object') {
    return {
      mapValue: {
        fields: Object.fromEntries(
          Object.entries(val).map(([k, v]) => [k, encodeFsValue(v)])
        ),
      },
    };
  }
  return { stringValue: String(val) };
}

export async function syncAgentCustomerBalance({
  agentUid = '',
  customerUid = '',
  newBalance,
  isDisabled,
} = {}) {
  const aUid = String(agentUid || '').trim();
  const cUid = String(customerUid || '').trim();
  if (!aUid || !cUid) return;

  try {
    const accessToken = await getGoogleCloudAccessToken();
    if (!accessToken) return;
    const { baseUrl } = getFirebaseConfig();
    const docUrl = `${baseUrl}/users/${encodeURIComponent(aUid)}/agent_data/customers`;

    const res = await fetch(docUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return;

    const json = await res.json();
    const customers = decodeFsValue(json.fields?.customers);
    if (!Array.isArray(customers) || customers.length === 0) return;

    let changed = false;
    const updated = customers.map((c) => {
      if (!c || typeof c !== 'object' || String(c.uid || '') !== cUid) {
        return c;
      }
      const next = { ...c };
      if (Number.isFinite(Number(newBalance))) {
        next.balance = Number(newBalance);
        changed = true;
      }
      if (typeof isDisabled === 'boolean') {
        next.isDisabled = isDisabled;
        changed = true;
      }
      return next;
    });

    if (!changed) return;

    await fetch(`${docUrl}?updateMask.fieldPaths=customers&updateMask.fieldPaths=updatedAt`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fields: {
          customers: encodeFsValue(updated),
          updatedAt: { stringValue: new Date().toISOString() },
        },
      }),
    });
  } catch (e) {
    console.warn('[AgentSync Error]:', e?.message || e);
  }
}
