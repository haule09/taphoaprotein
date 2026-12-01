/**
 * Server Tracking Lalamove theo chu kỳ 5 PHÚT RIÊNG CHO TỪNG ĐƠN (v2.1)
 * - Khi vừa POST /enqueue: kiểm tra nhanh ngay sau 2 giây để nếu link 404/lỗi thì báo ngược Apps Script LIỀN!
 *   Nếu link hợp lệ & đang giao -> tiếp tục hẹn đúng chu kỳ 5 phút như bình thường.
 * - Tự chạy vòng lặp nội bộ mỗi 60 giây + hỗ trợ GET /tick?secret=... cho cron-job.org.
 * - Thêm GET /debug?secret=...&maDon=... để soi trực tiếp HTTP status, API 404 và nội dung trang Lalamove.
 */

const express = require('express');
const { postToGas, checkOrderBatch, INTERVAL_MS } = require('./tracker');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const TRACKER_SECRET = process.env.TRACKER_SECRET || '';
const MAX_TRANSIENT_RETRIES = 2;

const orderQueue = new Map();
let isTickRunning = false;
let lastSyncFromGasAt = 0;
let lastTickAt = null;
let lastTickError = null;
let lastTickSummary = null;

function checkAuth(req) {
  const secret = (req.body && req.body.secret) || req.query.secret || req.headers['x-tracker-secret'];
  return Boolean(TRACKER_SECRET && secret === TRACKER_SECRET);
}

async function syncPendingFromGas(force) {
  const now = Date.now();
  if (!force && (now - lastSyncFromGasAt) < 3 * 60 * 1000) return;

  const res = await postToGas({ action: 'TRACKER_GET_PENDING' });
  if (!res.ok) throw new Error(res.error || 'TRACKER_GET_PENDING thất bại');

  lastSyncFromGasAt = now;
  const activeIds = new Set();

  (res.orders || []).forEach((o) => {
    activeIds.add(o.maDon);
    if (!orderQueue.has(o.maDon)) {
      const baseTime = o.lastCheckedAt > 0 ? o.lastCheckedAt : now;
      const nextAt = o.lastCheckedAt > 0 ? Math.max(now, baseTime + INTERVAL_MS) : now;
      orderQueue.set(o.maDon, {
        maDon: o.maDon,
        trackingLink: o.trackingLink,
        nextCheckAt: nextAt,
        failCount: 0,
        checkCount: 0,
        lastDetail: 'Đã đồng bộ từ Sheet, chờ đến hạn check'
      });
    } else {
      const existing = orderQueue.get(o.maDon);
      if (existing.trackingLink !== o.trackingLink) {
        existing.trackingLink = o.trackingLink;
        existing.failCount = 0;
        existing.nextCheckAt = now; // Link mới -> kiểm tra ngay để phát hiện 404 liền
        existing.lastDetail = 'Cập nhật link tracking mới';
      }
    }
  });

  for (const maDon of orderQueue.keys()) {
    if (!activeIds.has(maDon)) {
      orderQueue.delete(maDon);
    }
  }
}

async function runTick(triggerSource, forceCheckAll) {
  if (isTickRunning) {
    return { ok: true, skipped: true, queued: orderQueue.size };
  }

  isTickRunning = true;
  lastTickAt = new Date().toISOString();
  try {
    await syncPendingFromGas(orderQueue.size === 0 || Boolean(forceCheckAll));

    const now = Date.now();
    const dueOrders = Array.from(orderQueue.values()).filter((o) => forceCheckAll || o.nextCheckAt <= now);

    if (dueOrders.length === 0) {
      lastTickError = null;
      lastTickSummary = { trigger: triggerSource, checked: 0, updated: 0, remainingInQueue: orderQueue.size };
      return { ok: true, ...lastTickSummary };
    }

    console.log('[TICK:' + triggerSource + ']', lastTickAt, '| Check:', dueOrders.map((o) => o.maDon).join(', '));
    const batchResults = await checkOrderBatch(dueOrders);

    const updates = [];
    const heartbeats = [];
    const details = [];

    batchResults.forEach(({ order, outcome }) => {
      const entry = orderQueue.get(order.maDon);
      if (!entry) return;
      entry.checkCount++;
      entry.lastDetail = outcome.detail || '';

      if (outcome.final) {
        updates.push({
          maDon: order.maDon,
          newOrderStatus: outcome.newOrderStatus,
          detail: outcome.detail
        });
        details.push({ maDon: order.maDon, action: 'FINAL', status: outcome.newOrderStatus, detail: outcome.detail });
        orderQueue.delete(order.maDon);
      } else if (outcome.transientError) {
        entry.failCount++;
        if (entry.failCount >= MAX_TRANSIENT_RETRIES) {
          const finalDetail = outcome.detail + ' (thất bại ' + entry.failCount + ' lần liên tiếp)';
          updates.push({
            maDon: order.maDon,
            newOrderStatus: 'Lỗi tracking',
            detail: finalDetail
          });
          details.push({ maDon: order.maDon, action: 'FINAL_ERROR', status: 'Lỗi tracking', detail: finalDetail });
          orderQueue.delete(order.maDon);
        } else {
          entry.nextCheckAt = Date.now() + INTERVAL_MS;
          heartbeats.push({ maDon: order.maDon, checkedAt: Date.now() });
          details.push({ maDon: order.maDon, action: 'RETRY', failCount: entry.failCount, detail: outcome.detail });
        }
      } else {
        entry.failCount = 0;
        entry.nextCheckAt = Date.now() + INTERVAL_MS;
        heartbeats.push({ maDon: order.maDon, checkedAt: Date.now() });
        details.push({ maDon: order.maDon, action: 'CONTINUE', detail: outcome.detail || 'Đang giao' });
      }
    });

    let updatedCount = 0;
    if (updates.length > 0 || heartbeats.length > 0) {
      const syncRes = await postToGas({ action: 'TRACKER_UPDATE_STATUS', updates, heartbeats });
      if (!syncRes.ok) {
        throw new Error('TRACKER_UPDATE_STATUS lỗi: ' + (syncRes.error || 'Unknown'));
      }
      updatedCount = syncRes.updatedCount || 0;
    }

    lastTickError = null;
    lastTickSummary = {
      trigger: triggerSource,
      checked: dueOrders.length,
      updated: updatedCount,
      remainingInQueue: orderQueue.size,
      details
    };
    return { ok: true, ...lastTickSummary };
  } catch (err) {
    lastTickError = String((err && err.message) || err);
    console.error('[TICK ERROR]', lastTickError);
    return { ok: false, error: lastTickError };
  } finally {
    isTickRunning = false;
  }
}

app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'lalamove-per-order-tracker-v2.1',
    queuedOrders: orderQueue.size,
    running: isTickRunning,
    lastTickAt,
    lastTickError
  });
});

app.get('/status', (req, res) => {
  if (!checkAuth(req)) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  const now = Date.now();
  const list = Array.from(orderQueue.values()).map((o) => ({
    maDon: o.maDon,
    checkCount: o.checkCount,
    failCount: o.failCount,
    nextCheckInSec: Math.max(0, Math.round((o.nextCheckAt - now) / 1000)),
    lastDetail: o.lastDetail || ''
  }));
  res.json({
    ok: true,
    running: isTickRunning,
    lastTickAt,
    lastTickError,
    lastTickSummary,
    queuedCount: list.length,
    orders: list
  });
});

/**
 * Debug 1 mã đơn hoặc 1 URL bất kỳ để xem chính xác HTTP status, API response và nội dung trang trả về.
 * VD: GET /debug?secret=...&maDon=DH-20261201-002
 */
app.get('/debug', async (req, res) => {
  if (!checkAuth(req)) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  const maDon = String(req.query.maDon || '').trim();
  let trackingLink = String(req.query.url || '').trim();
  if (!trackingLink && maDon && orderQueue.has(maDon)) {
    trackingLink = orderQueue.get(maDon).trackingLink;
  }
  if (!trackingLink) {
    return res.status(400).json({ ok: false, error: 'Cần truyền ?maDon=... hoặc ?url=...' });
  }
  try {
    const out = await checkOrderBatch([{ maDon: maDon || 'DEBUG', trackingLink }], true);
    res.json({ ok: true, result: out[0] || null });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err.message || err) });
  }
});

app.post('/enqueue', (req, res) => {
  if (!checkAuth(req)) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  const maDon = String(req.body.maDon || '').trim();
  const trackingLink = String(req.body.trackingLink || '').trim();
  const now = Date.now();

  if (!maDon || !/^https?:\/\//i.test(trackingLink)) {
    return res.status(400).json({ ok: false, error: 'Thiếu maDon hoặc trackingLink hợp lệ' });
  }

  // Đặt nextCheckAt = now để kiểm tra ngay link hợp lệ/404 trong vài giây; nếu đang giao sẽ tự hẹn tiếp +5 phút
  orderQueue.set(maDon, {
    maDon,
    trackingLink,
    nextCheckAt: now,
    failCount: 0,
    checkCount: 0,
    lastDetail: 'Vừa nhận đơn, đang kiểm tra link lần đầu...'
  });

  console.log('[ENQUEUE]', maDon, '-> kiểm tra ngay lần đầu để bắt lỗi 404 sớm');
  setTimeout(() => {
    runTick('enqueue-instant', false).catch((e) => console.error('[ENQUEUE CHECK ERR]', e.message));
  }, 1500);

  res.json({ ok: true, maDon, immediateCheck: true });
});

app.get('/tick', async (req, res) => {
  if (!checkAuth(req)) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  const shouldWait = req.query.wait === '1' || req.query.wait === 'true';
  const forceAll = req.query.force === '1' || req.query.force === 'true';

  if (shouldWait) {
    const result = await runTick('http-wait', forceAll);
    return res.status(result.ok ? 200 : 500).json(result);
  }

  if (!isTickRunning) {
    runTick('cron-tick', forceAll).catch((e) => console.error('[BG TICK ERR]', e.message));
  }
  return res.json({
    ok: true,
    accepted: true,
    running: isTickRunning,
    queuedOrders: orderQueue.size,
    lastTickAt,
    lastTickError
  });
});

app.listen(PORT, () => {
  console.log('Lalamove Per-Order Tracker Server v2.1 running on port ' + PORT);
  syncPendingFromGas(true)
    .then(() => setTimeout(() => runTick('startup', false), 3000))
    .catch((e) => {
      lastTickError = 'Initial sync error: ' + e.message;
      console.error(lastTickError);
    });

  setInterval(() => {
    runTick('interval', false).catch((e) => console.error('[INTERVAL ERR]', e.message));
  }, 60 * 1000);
});
