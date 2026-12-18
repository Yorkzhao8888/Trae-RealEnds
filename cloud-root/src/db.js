// 云根参考实现的库层：事件幂等接收、冲突判定、商品读模型。
// 与 edge-store 一样用 Node 24 内置 SQLite，零第三方依赖。
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cloud_events (tenant_id TEXT NOT NULL DEFAULT '', store_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, store_id, seq));
CREATE TABLE IF NOT EXISTS stock (tenant_id TEXT NOT NULL DEFAULT '', sku TEXT NOT NULL, on_hand INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id, sku));
CREATE TABLE IF NOT EXISTS catalog (tenant_id TEXT NOT NULL DEFAULT '', sku TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', price INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'on', updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id, sku));
CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL, plan TEXT NOT NULL DEFAULT 'starter', seats INTEGER NOT NULL DEFAULT 5, stores INTEGER NOT NULL DEFAULT 1, expires INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS grants (tenant_id TEXT NOT NULL, brand TEXT NOT NULL, ends TEXT NOT NULL DEFAULT '[]', at INTEGER NOT NULL, PRIMARY KEY (tenant_id, brand));
CREATE TABLE IF NOT EXISTS activations (tenant_id TEXT NOT NULL, device_id TEXT NOT NULL, platform TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL, revoked_at INTEGER, PRIMARY KEY (tenant_id, device_id));
CREATE TABLE IF NOT EXISTS stores (tenant_id TEXT NOT NULL, store_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL, PRIMARY KEY (tenant_id, store_id));
CREATE TABLE IF NOT EXISTS downloads (item_id TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'stable', version TEXT NOT NULL DEFAULT '', tenant_id TEXT NOT NULL DEFAULT '', device_id TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rollouts (item_id TEXT PRIMARY KEY, percent INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_catalog_tenant_updated ON catalog (tenant_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_events_tenant_store ON cloud_events (tenant_id, store_id, at);
`;

// 多租户迁移：旧库的业务表没有 tenant_id，重建成带租户主键的表，旧行归入 '' 租户。
function migrate(db) {
  const cols = db.prepare('PRAGMA table_info(cloud_events)').all().map((c) => c.name);
  if (cols.includes('tenant_id')) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE cloud_events_new (tenant_id TEXT NOT NULL DEFAULT '', store_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, store_id, seq));
      INSERT INTO cloud_events_new (tenant_id, store_id, seq, type, payload, at) SELECT '', store_id, seq, type, payload, at FROM cloud_events;
      DROP TABLE cloud_events; ALTER TABLE cloud_events_new RENAME TO cloud_events;
      CREATE TABLE stock_new (tenant_id TEXT NOT NULL DEFAULT '', sku TEXT NOT NULL, on_hand INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id, sku));
      INSERT INTO stock_new (tenant_id, sku, on_hand) SELECT '', sku, on_hand FROM stock;
      DROP TABLE stock; ALTER TABLE stock_new RENAME TO stock;
      CREATE TABLE catalog_new (tenant_id TEXT NOT NULL DEFAULT '', sku TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', price INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'on', updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id, sku));
      INSERT INTO catalog_new (tenant_id, sku, name, price, status, updated_at) SELECT '', sku, name, price, status, updated_at FROM catalog;
      DROP TABLE catalog; ALTER TABLE catalog_new RENAME TO catalog;`);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function openDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/** 租户必须先在 tenants 落库；空串 '' 表示未标租户（兼容旧数据）。 */
export function tenantExists(db, tenantId = '') {
  if (!tenantId) return true;
  return Boolean(db.prepare('SELECT 1 FROM tenants WHERE id = ?').get(tenantId));
}

function lastSeq(db, storeId, tenantId = '') {
  const row = db.prepare('SELECT MAX(seq) AS m FROM cloud_events WHERE tenant_id = ? AND store_id = ?').get(tenantId, storeId);
  return Number(row && row.m) || 0;
}

// 云根权威判定：库存不足、对账不符都返回冲突（对应 409）。
function checkConflict(db, ev, tenantId = '') {
  const d = ev.data || {};
  if (ev.type === 'stock.dec') {
    const sku = String(d.sku || '');
    const row = db.prepare('SELECT on_hand FROM stock WHERE tenant_id = ? AND sku = ?').get(tenantId, sku);
    const onHand = row ? Number(row.on_hand) : 0;
    const qty = Number(d.qty);
    if (onHand < qty) return { reason: `云根库存不足：${sku} 现有 ${onHand}，需 ${qty}`, onHand };
  }
  if (ev.type === 'money.settle' && d.expected != null) {
    if (Number(d.expected) !== Number(d.amount)) {
      return { reason: `对账不符：本地实收 ${d.amount} ≠ 云根应收 ${d.expected}` };
    }
  }
  return null;
}

function applyEffect(db, ev, tenantId = '') {
  const d = ev.data || {};
  if (ev.type !== 'stock.dec' && ev.type !== 'stock.inc') return;
  const sku = String(d.sku || '');
  const qty = Number(d.qty) || 0;
  const delta = ev.type === 'stock.dec' ? -qty : qty;
  const row = db.prepare('SELECT on_hand FROM stock WHERE tenant_id = ? AND sku = ?').get(tenantId, sku);
  if (row) db.prepare('UPDATE stock SET on_hand = on_hand + ? WHERE tenant_id = ? AND sku = ?').run(delta, tenantId, sku);
  else db.prepare('INSERT INTO stock (tenant_id, sku, on_hand) VALUES (?, ?, ?)').run(tenantId, sku, delta);
}

/**
 * 收一批上行事件。按 (storeId, seq) 幂等；遇到冲突就停在冲突事件之前。
 * 返回 { ok, applied, replayed, cursor } 或 { ok:false, conflict:{seq, reason, onHand?}, applied, replayed, cursor }
 */
export function applyEvents(db, storeId, events = [], tenantId = '') {
  let applied = 0;
  let replayed = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const ev of events) {
      const seq = Number(ev && ev.seq);
      if (!Number.isInteger(seq) || seq <= 0) continue;
      const seen = db.prepare('SELECT 1 FROM cloud_events WHERE tenant_id = ? AND store_id = ? AND seq = ?').get(tenantId, storeId, seq);
      if (seen) { replayed++; continue; }

      const hit = checkConflict(db, ev, tenantId);
      if (hit) {
        // 冲突前已应用的事件必须落库，不能因为一条冲突整批回滚
        const cursor = lastSeq(db, storeId, tenantId);
        db.exec('COMMIT');
        return { ok: false, conflict: { seq, reason: hit.reason, ...(hit.onHand !== undefined ? { onHand: hit.onHand } : {}) }, applied, replayed, cursor };
      }

      applyEffect(db, ev, tenantId);
      const at = Number(ev.at) || Date.now();
      db.prepare('INSERT INTO cloud_events (tenant_id, store_id, seq, type, payload, at) VALUES (?, ?, ?, ?, ?, ?)').run(tenantId, storeId, seq, String(ev.type), JSON.stringify(ev.data ?? null), at);
      applied++;
    }

    const cursor = lastSeq(db, storeId, tenantId);
    db.exec('COMMIT');
    return { ok: true, applied, replayed, cursor };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function catalogSince(db, since = 0, limit = 200, tenantId = '') {
  const rows = db.prepare('SELECT sku, name, price, status, updated_at FROM catalog WHERE tenant_id = ? AND updated_at > ? ORDER BY updated_at, sku LIMIT ?')
    .all(tenantId, Number(since) || 0, limit);
  return {
    cursor: rows.length ? Number(rows[rows.length - 1].updated_at) : Number(since) || 0,
    items: rows.map((r) => ({ sku: r.sku, name: r.name, price: Number(r.price), status: r.status, updatedAt: Number(r.updated_at) })),
  };
}

export function upsertCatalog(db, items = [], tenantId = '') {
  let n = 0;
  for (const it of items) {
    const sku = String((it && it.sku) || '').trim();
    if (!sku) continue;
    const price = Number(it.price);
    if (!Number.isFinite(price)) continue;
    const status = it.status === 'deleted' ? 'deleted' : it.status === 'off' ? 'off' : 'on';
    const updatedAt = Number(it.updatedAt) || Date.now();
    db.prepare(`INSERT INTO catalog (tenant_id, sku, name, price, status, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, sku) DO UPDATE SET name = excluded.name, price = excluded.price, status = excluded.status, updated_at = excluded.updated_at`)
      .run(tenantId, sku, String(it.name ?? ''), price, status, updatedAt);
    n++;
  }
  return n;
}

export function setStock(db, sku, onHand, tenantId = '') {
  const s = String(sku || '').trim();
  if (!s) return false;
  const v = Number(onHand);
  if (!Number.isFinite(v)) return false;
  db.prepare(`INSERT INTO stock (tenant_id, sku, on_hand) VALUES (?, ?, ?) ON CONFLICT(tenant_id, sku) DO UPDATE SET on_hand = excluded.on_hand`).run(tenantId, s, v);
  return true;
}

export function listEvents(db, storeId, limit = 100, tenantId = '') {
  return db.prepare('SELECT seq, type, payload, at FROM cloud_events WHERE tenant_id = ? AND store_id = ? ORDER BY seq DESC LIMIT ?')
    .all(tenantId, storeId, limit)
    .map((r) => ({ seq: Number(r.seq), type: r.type, data: JSON.parse(r.payload), at: Number(r.at) }));
}

/** 商店 M2：下载计数。缺 itemId 直接拒，其余字段只做留痕。 */
export function recordDownload(db, { itemId, channel = 'stable', version = '', tenantId = '', deviceId = '' } = {}) {
  const id = String(itemId || '').trim();
  if (!id) return { ok: false, code: 'bad_item' };
  const ch = String(channel) === 'beta' ? 'beta' : 'stable';
  db.prepare('INSERT INTO downloads (item_id, channel, version, tenant_id, device_id, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, ch, String(version || ''), String(tenantId || ''), String(deviceId || ''), Date.now());
  return { ok: true, itemId: id, channel: ch };
}

/** 下载聚合：按条目 + 通道计数；给定 itemId 只看该条目。 */
export function downloadStats(db, itemId = '') {
  const id = String(itemId || '');
  const rows = id
    ? db.prepare('SELECT item_id, channel, COUNT(*) AS n FROM downloads WHERE item_id = ? GROUP BY item_id, channel').all(id)
    : db.prepare('SELECT item_id, channel, COUNT(*) AS n FROM downloads GROUP BY item_id, channel ORDER BY item_id').all();
  const items = rows.map((r) => ({ itemId: r.item_id, channel: r.channel, count: Number(r.n) }));
  return { total: items.reduce((n, r) => n + r.count, 0), items };
}

// ── 商店 M2：按租户/设备的分桶灰度 ────────────────────────

/** itemId + 身份 稳定散列到 0..99，同一身份永远同一个桶。 */
function bucketOf(itemId, identity) {
  const hex = createHash('sha256').update(`${itemId}|${identity}`).digest('hex').slice(0, 8);
  return parseInt(hex, 16) % 100;
}

/** 设灰度比例 0..100；越界夹紧，非数字返回 null。 */
export function setRollout(db, itemId, percent) {
  const id = String(itemId || '').trim();
  if (!id) return null;
  const n = Number(percent);
  if (!Number.isFinite(n)) return null;
  const p = Math.max(0, Math.min(100, Math.round(n)));
  db.prepare('INSERT INTO rollouts (item_id, percent, at) VALUES (?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET percent = excluded.percent, at = excluded.at')
    .run(id, p, Date.now());
  return { itemId: id, percent: p };
}

/**
 * 判定某条目对某身份是否放量。
 * 身份优先用租户（同一租户所有设备结果一致），没有租户才退回设备；
 * 两者都没有且比例 <100 时一律不命中（不拿 IP 猜身份）。
 */
export function rolloutOf(db, itemId, { tenantId = '', deviceId = '' } = {}) {
  const id = String(itemId || '').trim();
  if (!id) return { itemId: id, percent: 0, bucket: null, eligible: false, reason: 'bad_item' };
  const row = db.prepare('SELECT percent FROM rollouts WHERE item_id = ?').get(id);
  const percent = row ? Number(row.percent) : 0;
  if (percent >= 100) return { itemId: id, percent, bucket: null, eligible: true, reason: 'percent_100' };
  if (percent <= 0) return { itemId: id, percent, bucket: null, eligible: false, reason: 'percent_0' };

  const identity = tenantId ? `tenant:${tenantId}` : deviceId ? `device:${deviceId}` : '';
  if (!identity) return { itemId: id, percent, bucket: null, eligible: false, reason: 'no_identity' };

  const bucket = bucketOf(id, identity);
  const eligible = bucket < percent;
  return { itemId: id, percent, bucket, eligible, reason: eligible ? 'in' : 'out' };
}

export function rolloutMany(db, itemIds = [], who = {}) {
  return itemIds.map((id) => rolloutOf(db, id, who));
}

export function listRollouts(db) {
  return db.prepare('SELECT item_id, percent, at FROM rollouts ORDER BY item_id').all()
    .map((r) => ({ itemId: r.item_id, percent: Number(r.percent), at: Number(r.at) }));
}
