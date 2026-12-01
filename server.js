/**
 * Server Tracking Lalamove theo chu kỳ 5 PHÚT RIÊNG CHO TỪNG ĐƠN (v2.0)
 * - Tự động chạy vòng lặp nội bộ mỗi 60 giây (không bị đứng im ở checkCount: 0 khi server đang bật).
 * - POST /enqueue: Admin Page đẩy đơn ngay khi đặt Lalamove -> hẹn check lần đầu sau đúng 5 phút.
 * - GET  /tick   : cron-job.org gọi mỗi 1 PHÚT -> trả 200 OK ngay để không bao giờ bị timeout 30s,
 *                  đồng thời chạy kiểm tra nền. Thêm &wait=1 nếu muốn mở trình duyệt xem kết quả trực tiếp.
 * - GET  /status : Xem hàng đợi, số giây đếm ngược, chi tiết lần check gần nhất và lỗi (nếu có).
 */

const express = require('express');
const { postToGas, checkOrderBatch, INTERVAL_MS } = require('./tracker');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const TRACKER_SECRET = process.env.TRACKER_SECRET || '';
const MAX_TRANSIENT_RETRIES = 2; // Chịu 2 lần lỗi tạm thời trước khi chốt 'Lỗi tracking'

// Hàng đợi theo từng mã đơn: maDon -> { maDon, trackingLink, nextCheckAt, failCount, checkCount, lastDetail }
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
        existing.nextCheckAt = now + INTERVAL_MS;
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
    lastTickError = String(err && err.message || err);
    console.error('[TICK ERROR]', lastTickError);
    return { ok: false, error: lastTickError };
  } finally {
    isTickRunning = false;
  }
}

app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'lalamove-per-order-tracker-v2',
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

app.post('/enqueue', (req, res) => {
  if (!checkAuth(req)) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  const maDon = String(req.body.maDon || '').trim();
  const trackingLink = String(req.body.trackingLink || '').trim();
  const dispatchedAt = Number(req.body.dispatchedAt || Date.now());

  if (!maDon || !/^https?:\/\//i.test(trackingLink)) {
    return res.status(400).json({ ok: false, error: 'Thiếu maDon hoặc trackingLink hợp lệ' });
  }

  orderQueue.set(maDon, {
    maDon,
    trackingLink,
    nextCheckAt: dispatchedAt + INTERVAL_MS,
    failCount: 0,
    checkCount: 0,
    lastDetail: 'Đã nhận từ Admin Page, chờ mốc 5 phút'
  });

  console.log('[ENQUEUE]', maDon, '-> sẽ kiểm tra lần đầu sau 5 phút');
  res.json({ ok: true, maDon, nextCheckAt: dispatchedAt + INTERVAL_MS });
});

app.get('/tick', async (req, res) => {
  if (!checkAuth(req)) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  const shouldWait = req.query.wait === '1' || req.query.wait === 'true';
  const forceAll = req.query.force === '1' || req.query.force === 'true';

  if (shouldWait) {
    const result = await runTick('http-wait', forceAll);
    return res.status(result.ok ? 200 : 500).json(result);
  }

  // Mặc định cho cron-job.org: trả 200 OK ngay lập tức để không bao giờ bị timeout 30s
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
  console.log('Lalamove Per-Order Tracker Server v2 running on port ' + PORT);
  // Đồng bộ ngay khi khởi động và tự chạy kiểm tra lần đầu sau 5 giây
  syncPendingFromGas(true)
    .then(() => setTimeout(() => runTick('startup', false), 5000))
    .catch((e) => {
      lastTickError = 'Initial sync error: ' + e.message;
      console.error(lastTickError);
    });

  // Vòng lặp nội bộ mỗi 60 giây để đơn không bao giờ bị kẹt ở nextCheckInSec: 0
  setInterval(() => {
    runTick('interval', false).catch((e) => console.error('[INTERVAL ERR]', e.message));
  }, 60 * 1000);
});
