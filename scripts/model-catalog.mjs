/**
 * Live model catalog normalization + free-model selection helpers.
 *
 * DSH's ACP `session/new` returns provider-grouped `configOptions.model`
 * choices. This module turns them into a uniform catalog with:
 *   - provider id / display name
 *   - model id / display name
 *   - current multiplier (倍率) when DSH/connector exposes it
 *   - isFree flag (multiplier === 0 or known free model)
 *
 * Multiplier sources:
 *   - connectors such as trae / workbuddy / qwenwork embed `· x0.06` in the
 *     model display name (or description), which is read directly from DSH.
 *   - dsh-opencode-go exposes no multiplier in ACP, so we compute its current
 *     multiplier from the connector's refreshed catalog cache
 *     (~/.dsh/cache/dsh-opencode-go/go.models.json) using its pricing rules.
 *   - llm-pi-ai providers (opencode-go-extra, commandcode-goat, ...) do not
 *     carry credit multipliers; models whose id/name explicitly says `free`
 *     are still recognised as free.
 */

import fs from 'node:fs';
import path from 'node:path';

const OPENCODE_GO_PROVIDER_IDS = new Set(['dsh-opencode-go']);
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export function parseModelValue(value) {
  try {
    const arr = JSON.parse(value);
    if (Array.isArray(arr) && arr.length === 2) {
      return { provider: String(arr[0]), model: String(arr[1]) };
    }
  } catch {}
  return null;
}

function safeNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function formatMultiplier(n) {
  if (!Number.isFinite(n)) return '';
  if (n === 0) return '免费';
  if (n < 0.01) return 'x<0.01';
  if (n < 9.995) return `x${n.toFixed(2)}`;
  if (n < 99.95) return `x${n.toFixed(1)}`;
  return `x${Math.round(n)}`;
}

function extractMultiplierInfoFromText(text) {
  if (typeof text !== 'string' || !text) return null;
  let m = text.match(/·\s*x\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (!m) m = text.match(/(?:^|[\s(（])x\s*([0-9]+(?:\.[0-9]+)?)(?=$|[\s)）·,，;；])/i);
  if (m) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) return { value: n, source: 'dsh-display-multiplier' };
  }
  if (/(^|[\s(（])免费(?=$|[\s)）·,，;；])/.test(text)) {
    return { value: 0, source: 'dsh-display-free-word' };
  }
  if (/(^|[\s(（])free(?=$|[\s)）·,，;；])/i.test(text)) {
    return { value: 0, source: 'dsh-display-free-word' };
  }
  return null;
}

function stripMultiplierSuffix(name) {
  if (typeof name !== 'string') return '';
  let s = name;
  // Remove "· x0.06" / "· 免费" tokens embedded by connectors.
  s = s.replace(/\s*·\s*(?:x\s*[0-9]+(?:\.[0-9]+)?|免费|free)\s*/gi, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

export function freeByModelName(id, name) {
  const hayId = String(id || '');
  const hayName = String(name || '');
  if (/(?:^|[-_:/ ])free(?:$|[-_:/ ])/i.test(hayId)) return true;
  if (/:free\b/i.test(hayId)) return true;
  if (/\bfree\b/i.test(hayName) || /免费/.test(hayName)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// dsh-opencode-go multiplier calculation (ported from connector 0.7.12)
// ---------------------------------------------------------------------------

function compareValue(value, cond) {
  if (!cond || typeof cond !== 'object') return true;
  if (cond.in !== undefined && !cond.in.includes(value)) return false;
  if (cond.eq !== undefined && value !== cond.eq) return false;
  if (cond.gt !== undefined && !(value > cond.gt)) return false;
  if (cond.gte !== undefined && !(value >= cond.gte)) return false;
  if (cond.lt !== undefined && !(value < cond.lt)) return false;
  if (cond.lte !== undefined && !(value <= cond.lte)) return false;
  return true;
}

function matchesCondition(cond, day, hour, date) {
  if (!cond || typeof cond !== 'object') return false;
  if (cond.all !== undefined && !cond.all.every((c) => matchesCondition(c, day, hour, date))) return false;
  if (cond.any !== undefined && !cond.any.some((c) => matchesCondition(c, day, hour, date))) return false;
  if (cond.utc_days !== undefined && !compareValue(day, cond.utc_days)) return false;
  if (cond.utc_hours !== undefined && !compareValue(hour, cond.utc_hours)) return false;
  if (cond.date !== undefined && !compareValue(date, cond.date)) return false;
  return true;
}

function isRecurringCondition(cond) {
  if (!cond || typeof cond !== 'object') return false;
  return Boolean(
    cond.utc_days !== undefined ||
      cond.utc_hours !== undefined ||
      cond.all?.some(isRecurringCondition) ||
      cond.any?.some(isRecurringCondition)
  );
}

function matchesDateConstraint(cond, date) {
  if (!cond || typeof cond !== 'object') return true;
  if (cond.all !== undefined && !cond.all.every((c) => matchesDateConstraint(c, date))) return false;
  if (cond.any !== undefined && !cond.any.some((c) => matchesDateConstraint(c, date))) return false;
  if (cond.date !== undefined && !compareValue(date, cond.date)) return false;
  return true;
}

function utcClockParts(nowMs) {
  const d = new Date(nowMs);
  return {
    day: DAY_NAMES[d.getUTCDay()],
    hour: `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`,
    date: d.toISOString().slice(0, 10),
  };
}

function evaluateMultiplierSchedule(multipliers, nowMs) {
  if (!Array.isArray(multipliers) || multipliers.length === 0) return { recurring: 1, dated: 1 };
  const { day, hour, date } = utcClockParts(nowMs);
  let recurring = 1;
  let dated = 1;
  for (const item of multipliers) {
    if (!item || typeof item.when !== 'object') continue;
    const factor = safeNumber(item.factor);
    if (factor === undefined) continue;
    const matches = matchesCondition(item.when, day, hour, date);
    if (isRecurringCondition(item.when)) {
      if (matches && matchesDateConstraint(item.when, date)) recurring *= factor;
    } else if (matches) {
      dated *= factor;
    }
  }
  return { recurring, dated };
}

function parseCacheWriteWrite(v) {
  if (v === undefined) return { rate: 0, nonzero: false };
  if (typeof v === 'number') {
    const n = safeNumber(v) ?? 0;
    return { rate: n, nonzero: n !== 0 };
  }
  if (v && typeof v === 'object') {
    let nonzero = false;
    let rate = 0;
    let bestTtl = Number.POSITIVE_INFINITY;
    const unit = { s: 1, m: 60, h: 3600, d: 86400 };
    for (const [ttl, price] of Object.entries(v)) {
      const m = /^(\d+)([smhd])$/.exec(ttl);
      if (!m) continue;
      const seconds = Number(m[1]) * unit[m[2]];
      const n = safeNumber(price) ?? 0;
      if (n !== 0) nonzero = true;
      if (seconds < bestTtl) {
        bestTtl = seconds;
        rate = n;
      }
    }
    return { rate, nonzero };
  }
  return { rate: 0, nonzero: false };
}

function parseOverrides(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const ctx = item.when?.context;
    if (!ctx || typeof ctx !== 'object') continue;
    const keys = Object.keys(ctx);
    if (keys.length !== 1) continue;
    const key = keys[0];
    if (key !== 'gt' && key !== 'gte') continue;
    const raw = safeNumber(ctx[key]);
    if (raw === undefined || raw < 0) continue;
    const threshold = raw - (key === 'gte' ? 1 : 0);
    if (threshold < 0) continue;
    out.push({ threshold, item });
  }
  out.sort((a, b) => a.threshold - b.threshold);
  return out;
}

function computeOpencodeGoModel(model, nowMs) {
  try {
    const text = model?.cost?.text;
    if (!text || typeof text !== 'object') return null;
    const inObj = text.input || {};
    const outObj = text.output || {};
    let input = safeNumber(inObj.price);
    let output = safeNumber(outObj.price);
    if (input === undefined || output === undefined) return null;

    let cacheRead = 0;
    let cacheWrite = 0;
    let cacheWriteNonZero = false;
    if (inObj.cache && typeof inObj.cache === 'object') {
      cacheRead = safeNumber(inObj.cache.read) ?? 0;
      const cw = parseCacheWriteWrite(inObj.cache.write);
      cacheWrite = cw.rate;
      cacheWriteNonZero = cw.nonzero;
    }
    let free = !cacheWriteNonZero && input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0;

    let baseInput = input;
    let baseOutput = output;
    let baseCacheRead = cacheRead;
    let baseCacheWrite = cacheWrite;
    let freeCheck = { input, output, cacheRead, cacheWrite };
    const effectiveFree = free && freeCheck.input === 0 && freeCheck.output === 0 && freeCheck.cacheRead === 0 && freeCheck.cacheWrite === 0;
    if (effectiveFree) return { multiplier: 0, free: true };

    // Apply context overrides at the connector's chosen weighted token count
    // (1000 input + 44000 cache-read units = 45000).
    const weighted = 1000 + 44000;
    const inOverrides = parseOverrides(inObj.overrides);
    for (const o of inOverrides) {
      if (weighted > o.threshold) {
        const item = o.item;
        if (item.price !== undefined) baseInput = safeNumber(item.price) ?? baseInput;
        if (item.cache && typeof item.cache === 'object') {
          if (item.cache.read !== undefined) baseCacheRead = safeNumber(item.cache.read) ?? baseCacheRead;
          const cw = parseCacheWriteWrite(item.cache.write);
          if (item.cache.write !== undefined) baseCacheWrite = cw.rate;
        }
      }
    }
    const outOverrides = parseOverrides(outObj.overrides);
    for (const o of outOverrides) {
      if (weighted > o.threshold) {
        if (o.item.price !== undefined) baseOutput = safeNumber(o.item.price) ?? baseOutput;
      }
    }
    if (baseInput === undefined || baseOutput === undefined) return null;

    const o = safeNumber(model?.go?.monthly_usage?.go);
    if (o === undefined || o <= 0) return null;

    const usedCacheRead = baseCacheRead || baseInput;
    const i = 1000 * baseInput + 44000 * usedCacheRead + 450 * baseOutput;
    if (!Number.isFinite(i) || i <= 0) return null;
    const base = i * 50000 / (1e6 * o);
    const { recurring, dated } = evaluateMultiplierSchedule(model?.cost?.multipliers, nowMs);
    const multiplier = base * dated * recurring;
    if (!Number.isFinite(multiplier) || multiplier < 0) return null;
    return { multiplier, free: multiplier === 0 };
  } catch {
    return null;
  }
}

export function loadOpencodeGoCatalog(paths, nowMs = Date.now()) {
  const map = new Map();
  const file = path.join(paths.dshCacheDir, 'dsh-opencode-go', 'go.models.json');
  try {
    if (!fs.existsSync(file)) return { map, savedAt: null, path: file };
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const arr = Array.isArray(raw?.body?.data) ? raw.body.data : [];
    for (const model of arr) {
      if (!model || typeof model.id !== 'string') continue;
      map.set(model.id, { model, computed: computeOpencodeGoModel(model, nowMs) });
    }
    return { map, savedAt: safeNumber(raw?.savedAtMs) ?? null, path: file };
  } catch {
    return { map, savedAt: null, path: file };
  }
}

// ---------------------------------------------------------------------------
// Catalog normalization
// ---------------------------------------------------------------------------

function cleanDisplayName(name) {
  const s = stripMultiplierSuffix(name);
  return s || String(name || '').trim();
}

export function normalizeCatalog(configOptions, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const go = loadOpencodeGoCatalog(opts.paths || { dshCacheDir: path.join(process.cwd(), '.none') }, nowMs);
  const modelOpt = (configOptions || []).find((o) => o.id === 'model');
  const providers = [];
  const models = [];

  for (const g of modelOpt?.options ?? []) {
    const providerId = String(g.group ?? '');
    const providerName = String(g.name || providerId);
    const groupModels = [];
    for (const o of g.options ?? []) {
      const parsed = parseModelValue(o.value) || { provider: providerId, model: o.name ?? o.value };
      const provider = parsed.provider || providerId;
      const modelId = parsed.model;
      const rawName = String(o.name ?? modelId);
      const description = o.description ? String(o.description) : '';

      let multiplier = null;
      let multiplierSource = '';
      let freeReason = null;
      let isFree = false;

      if (OPENCODE_GO_PROVIDER_IDS.has(provider)) {
        const entry = go.map.get(modelId);
        if (entry?.computed) {
          multiplier = entry.computed.multiplier;
          multiplierSource = 'opencode-go-cache';
          if (entry.computed.free || multiplier === 0) {
            isFree = true;
            freeReason = 'opencode-go-zero-price';
            multiplier = 0;
          }
        }
      }

      if (multiplier === null) {
        const fromText = extractMultiplierInfoFromText(rawName);
        const alt = fromText === null ? extractMultiplierInfoFromText(description) : null;
        const info = fromText !== null ? fromText : alt;
        if (info !== null) {
          multiplier = info.value;
          multiplierSource = info.source;
          if (multiplier === 0) {
            isFree = true;
            freeReason = 'multiplier-zero';
          }
        }
      }

      if (multiplier === null && freeByModelName(modelId, rawName)) {
        multiplier = 0;
        multiplierSource = 'model-name-free';
        isFree = true;
        freeReason = 'model-name-free';
      }

      const multiplierText =
        multiplier === null ? '—' : formatMultiplier(multiplier);
      const item = {
        provider,
        providerName,
        id: modelId,
        model: modelId,
        value: o.value,
        name: rawName,
        displayName: cleanDisplayName(rawName),
        description,
        multiplier,
        multiplierText,
        isFree,
        freeReason,
        multiplierSource: multiplierSource || null,
      };
      groupModels.push(item);
      models.push(item);
    }
    providers.push({
      id: providerId,
      name: providerName,
      models: groupModels,
      modelCount: groupModels.length,
    });
  }

  const reOpt = (configOptions || []).find((o) => o.id === 'reasoning_effort');
  const current = parseModelValue(modelOpt?.currentValue);
  const freeModels = models.filter((m) => m.isFree);

  return {
    fetchedAt: new Date(nowMs).toISOString(),
    current,
    providers,
    models,
    freeModels,
    choiceCount: models.length,
    reasoningEffort: reOpt
      ? {
          currentValue: reOpt.currentValue,
          options: (reOpt.options || []).map((o) => ({
            value: String(o.value),
            name: o.name || String(o.value),
            description: o.description,
          })),
        }
      : null,
    opencodeGoCache: {
      path: go.path,
      savedAt: go.savedAt ? new Date(go.savedAt).toISOString() : null,
      models: go.map.size,
    },
  };
}

export function modelSummary(m) {
  if (!m) return null;
  return {
    provider: m.provider,
    providerName: m.providerName,
    id: m.id,
    model: m.model,
    displayName: m.displayName,
    name: m.name,
    multiplier: m.multiplier,
    multiplierText: m.multiplierText,
    isFree: m.isFree,
    freeReason: m.freeReason,
    multiplierSource: m.multiplierSource,
  };
}

function normalizeCandidateToken(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s_\-·:：]+/g, '');
}

export function candidateMatches(m, candidate) {
  const p = String(candidate || '').trim().toLowerCase();
  if (!p) return false;
  if (p.includes('/')) {
    if (`${m.provider}/${m.id}`.toLowerCase() === p) return true;
    if (`${m.providerName}/${m.id}`.toLowerCase() === p) return true;
  }
  if (m.id.toLowerCase() === p) return true;
  if (m.displayName && m.displayName.toLowerCase() === p) return true;
  if (m.name && m.name.toLowerCase() === p) return true;
  const nc = normalizeCandidateToken(p);
  if (normalizeCandidateToken(m.id) === nc) return true;
  if (m.displayName && normalizeCandidateToken(m.displayName) === nc) return true;
  return false;
}

/**
 * Decide which free models to use given the current settings + live catalog.
 * Returns ordered candidates (preferred matches first, then other free models)
 * and warnings when nothing is free or preferred candidates are not free.
 */
export function planAutoFree(catalog, settings) {
  const allFree = (catalog?.models || []).filter((m) => m.isFree);
  const prefs = Array.isArray(settings?.preferredFreeModels)
    ? settings.preferredFreeModels.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const enabled = Boolean(settings?.autoSelectFreeModel);
  if (!enabled) {
    return {
      enabled: false,
      availableFreeCount: allFree.length,
      preferred: prefs,
      matchedPreferred: [],
      missingPreferred: [],
      selected: null,
      candidates: [],
      warnings: [],
    };
  }

  const warnings = [];
  const seen = new Set();
  const ordered = [];
  const add = (m) => {
    const key = `${m.provider}::${m.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push(m);
  };
  // Prefer free models whose 0 multiplier is explicit in connector display
  // (`· x0.00`) or computed from the opencode-go price cache; fall back to
  // models that merely contain "free" in their name/id later.
  const sourceRank = (m) => {
    if (
      m.multiplierSource === 'dsh-display-multiplier' ||
      m.multiplierSource === 'opencode-go-cache' ||
      m.freeReason === 'opencode-go-zero-price'
    ) {
      return 0;
    }
    if (m.multiplierSource === 'dsh-display-free-word') return 1;
    return 2;
  };
  const bySource = (a, b) => sourceRank(a) - sourceRank(b);

  const matchedPreferred = [];
  const missingPreferred = [];
  for (const pref of prefs) {
    const matches = allFree.filter((m) => candidateMatches(m, pref)).sort(bySource);
    if (matches.length === 0) missingPreferred.push(pref);
    else {
      matchedPreferred.push(pref);
      for (const m of matches) add(m);
    }
  }
  const rest = allFree.filter((m) => !seen.has(`${m.provider}::${m.id}`)).sort(bySource);
  for (const m of rest) add(m);

  if (allFree.length === 0) {
    warnings.push(
      prefs.length
        ? `当前没有可用的免费模型（倍率为 0），无法匹配优先候选模型 ${prefs.join('、')}；将回退到默认模型。`
        : '当前没有可用的免费模型（倍率为 0）；将回退到默认模型。'
    );
  } else if (missingPreferred.length > 0) {
    const other = ordered.slice(0, 3).map((m) => `${m.provider}/${m.id}（${m.multiplierText}）`).join('、');
    if (matchedPreferred.length > 0) {
      warnings.push(
        `优先候选模型 ${missingPreferred.join('、')} 当前没有免费（倍率为 0）的匹配项；已保留匹配到的免费模型 ${matchedPreferred.join('、')}。`
      );
    } else {
      warnings.push(
        `指定的优先候选模型 ${missingPreferred.join('、')} 当前都没有倍率为 0 的免费匹配；将使用其他免费模型：${other}${ordered.length > 3 ? ' 等' : ''}。`
      );
    }
  }

  const selected = ordered[0] || null;
  return {
    enabled: true,
    availableFreeCount: allFree.length,
    preferred: prefs,
    matchedPreferred,
    missingPreferred,
    selected: modelSummary(selected),
    candidates: ordered.map(modelSummary),
    warnings,
  };
}
