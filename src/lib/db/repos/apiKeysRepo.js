import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { keyAccessFromColumns, keyAccessToColumns } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";
import { isKeyExpired, limitPeriodBounds } from "@/shared/utils/keyLimits.js";

function limitFromColumns(row) {
  if (!row.limitType || !(row.limitValue > 0)) return null;
  return { type: row.limitType, value: row.limitValue, reset: row.limitReset || "never" };
}

function limitToColumns(limit) {
  return limit ? [limit.type, limit.value, limit.reset] : [null, null, null];
}

function parseList(value) {
  if (!value) return null;
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function rowToKey(row) {
  if (!row) return null;
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    note: row.note || null,
    machineId: row.machineId,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    access: keyAccessFromColumns(row.accessRestricted, row.accessAllow),
    limit: limitFromColumns(row),
    expiresAt: row.expiresAt || null,
    allowedProviders: parseList(row.allowedProviders),
    limitTpm: row.limitTpm || null,
    limitRpd: row.limitRpd || null,
    limitConcurrency: row.limitConcurrency || null,
  };
}

function normalizeLimit(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export async function getApiKeys() {
  const db = await getAdapter();
  const rows = db.all(`SELECT * FROM apiKeys ORDER BY createdAt ASC`);
  return rows.map(rowToKey);
}

export async function getApiKeyById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
  return rowToKey(row);
}

// Used by the /v1 handlers to read the presented key's access settings.
export async function getApiKeyByKey(key) {
  if (!key) return null;
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE key = ?`, [key]);
  return rowToKey(row);
}

export async function createApiKey(name, machineId, options = {}) {
  if (!machineId) throw new Error("machineId is required");
  const db = await getAdapter();
  const { generateApiKeyWithMachine } = await import("@/shared/utils/apiKey");

  // Optional human-readable key id, e.g. customPrefix="team" -> keyId "team_1234".
  let customKeyId = null;
  if (options.customPrefix) {
    const cleanPrefix = String(options.customPrefix).replace(/[^a-zA-Z0-9_]/g, "").toLowerCase().slice(0, 24);
    if (cleanPrefix) {
      let random4 = "";
      for (let i = 0; i < 4; i++) random4 += Math.floor(Math.random() * 10);
      customKeyId = `${cleanPrefix}_${random4}`;
    }
  }

  const result = generateApiKeyWithMachine(machineId, customKeyId);
  const allowedProviders = Array.isArray(options.allowedProviders) && options.allowedProviders.length
    ? options.allowedProviders
    : null;
  const apiKey = {
    id: uuidv4(),
    name,
    note: null,
    key: result.key,
    machineId,
    isActive: true,
    createdAt: new Date().toISOString(),
    access: { restricted: false, allow: [] },
    limit: options.limit || null,
    expiresAt: options.expiresAt || null,
    allowedProviders,
    limitTpm: normalizeLimit(options.limitTpm),
    limitRpd: normalizeLimit(options.limitRpd),
    limitConcurrency: normalizeLimit(options.limitConcurrency),
  };
  const cols = keyAccessToColumns(KEY_ACCESS_UNRESTRICTED);
  db.run(
    `INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt, accessRestricted, accessAllow, note, limitType, limitValue, limitReset, expiresAt, allowedProviders, limitTpm, limitRpd, limitConcurrency) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      apiKey.id, apiKey.key, apiKey.name, apiKey.machineId, 1, apiKey.createdAt,
      cols.accessRestricted, cols.accessAllow, apiKey.note,
      ...limitToColumns(apiKey.limit), apiKey.expiresAt,
      apiKey.allowedProviders ? JSON.stringify(apiKey.allowedProviders) : null,
      apiKey.limitTpm, apiKey.limitRpd, apiKey.limitConcurrency,
    ]
  );
  return apiKey;
}

export async function updateApiKey(id, data) {
  const db = await getAdapter();
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
    if (!row) return;
    const merged = { ...rowToKey(row), ...data };
    const cols = keyAccessToColumns(merged.access);
    if ("allowedProviders" in data) {
      merged.allowedProviders = Array.isArray(data.allowedProviders) && data.allowedProviders.length
        ? data.allowedProviders
        : null;
    }
    for (const field of ["limitTpm", "limitRpd", "limitConcurrency"]) {
      if (field in data) merged[field] = normalizeLimit(data[field]);
    }
    db.run(
      `UPDATE apiKeys SET key = ?, name = ?, machineId = ?, isActive = ?, accessRestricted = ?, accessAllow = ?, note = ?, limitType = ?, limitValue = ?, limitReset = ?, expiresAt = ?, allowedProviders = ?, limitTpm = ?, limitRpd = ?, limitConcurrency = ? WHERE id = ?`,
      [
        merged.key, merged.name, merged.machineId, merged.isActive ? 1 : 0,
        cols.accessRestricted, cols.accessAllow, merged.note || null,
        ...limitToColumns(merged.limit), merged.expiresAt || null,
        merged.allowedProviders ? JSON.stringify(merged.allowedProviders) : null,
        merged.limitTpm || null, merged.limitRpd || null, merged.limitConcurrency || null, id,
      ]
    );
    result = rowToKey(db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]));
  });
  return result;
}

export async function deleteApiKey(id) {
  const db = await getAdapter();
  const res = db.run(`DELETE FROM apiKeys WHERE id = ?`, [id]);
  return (res?.changes ?? 0) > 0;
}

export async function validateApiKey(key) {
  const db = await getAdapter();
  const row = db.get(`SELECT isActive, expiresAt FROM apiKeys WHERE key = ?`, [key]);
  if (!row || isKeyExpired(row)) return false;
  return row.isActive === 1 || row.isActive === true;
}

/** Spend of `key` in its limit's current reset period: { cost, tokens }. */
export async function getApiKeyPeriodUsage(key, reset, now = new Date()) {
  const db = await getAdapter();
  const { start } = limitPeriodBounds(reset, now);
  const row = db.get(
    `SELECT COALESCE(SUM(cost), 0) AS cost, COALESCE(SUM(promptTokens + completionTokens), 0) AS tokens
     FROM usageHistory WHERE apiKey = ?${start ? " AND timestamp >= ?" : ""}`,
    start ? [key, start.toISOString()] : [key]
  );
  return { cost: row?.cost || 0, tokens: row?.tokens || 0 };
}
