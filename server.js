/**
 * Server Tracking Lalamove theo chu kỳ 5 PHÚT RIÊNG CHO TỪNG ĐƠN
 * Tối ưu cho shop đặt nhiều đơn cách nhau ~1 phút:
 * - POST /enqueue: Admin Page đẩy đơn ngay khi đặt Lalamove -> hẹn check lần đầu sau đúng 5 phút.
 * - GET  /tick   : cron-job.org gọi mỗi 1 PHÚT -> chỉ mở Playwright check những đơn đã đến hạn 5 phút
 *                  (giới hạn 2 đơn song song), lặp lại mỗi 5 phút đến khi Hoàn tất / Hủy giao / Lỗi tracking.
 * - GET  /status : Xem danh sách đơn đang trong hàng đợi và thời gian đếm ngược lần check tiếp theo.
 */

const express = require('express');
const { postToGas, checkOrderBatch, INTERVAL_MS } = require('./tracker');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const TRACKER_SECRET = process.env.TRACKER_SECRET || '';
const MAX_TRANSIENT_RETRIES = 2; // Chịu 2 lần lỗi mạng tạm thời trước khi chốt 'Lỗi tracking'

// Hàng đợi theo từng mã đơn: maDon -> { maDon, trackingLink, nextCheckAt, failCount, checkCount }
const orderQueue = new Map();
let isTickRunning = false;
let lastSyncFromGasAt = 0;

function checkAuth(req) {
  const secret = (req.body && req.body.secret) || req.query.secret || req.headers['x-tracker-secret'];
  return Boolean(TRACKER_SECRET && secret === TRACKER_SECRET);
}

/**
 * Đồng bộ lại danh sách đơn 'Đang giao' từ Apps Script (phòng trường hợp server vừa restart).
 */
async function syncPendingFromGas(force) {
  const now = Date.now();
  if (!force && (now - lastSyncFromGasAt) < 3 * 60 * 1000) return;

  const res = await postToGas({ action: 'TRACKER_GET_PENDING' });
  if (!res.ok) return;

  lastSyncFromGasAt = now;
  const activeIds = new Set();

  (res.orders || []).forEach((o) => {
    activeIds.add(o.maDon);
    if (!orderQueue.has(o.maDon)) {
      // Nếu đơn đã có mốc Lan_Check_Cuoi trên Sheet, tính tiếp +5 phút từ mốc đó
      const baseTime = o.lastCheckedAt > 0 ? o.lastCheckedAt : now;
      const nextAt = Math.max(now, baseTime + INTERVAL_MS);
      orderQueue.set(o.maDon, {
        maDon: o.maDon,
        trackingLink: o.trackingLink,
        nextCheckAt: nextAt,
        failCount: 0,
        checkCount: 0
      });
    } else {
      // Cập nhật lại link nếu Admin vừa bấm Đặt lại Lalamove với link mới
      const existing = orderQueue.get(o.maDon);
      if (existing.trackingLink !== o.trackingLink) {
        existing.trackingLink = o.trackingLink;
        existing.failCount = 0;
        existing.nextCheckAt = now + INTERVAL_MS;
      }
    }
  });

  // Dọn các đơn đã được Admin đổi trạng thái thủ công trên Sheet
  for (const maDon of orderQueue.keys()) {
    if (!activeIds.has(maDon)) {
      orderQueue.delete(maDon);
    }
  }
}

app.get('/', (req, res) => {
  res.json({ ok: true, service: 'lalamove-per-order-tracker', queuedOrders: orderQueue.size, running: isTickRunning });
});

app.get('/status', (req, res) => {
  if (!checkAuth(req)) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  const now = Date.now();
  const list = Array.from(orderQueue.values()).map((o) => ({
    maDon: o.maDon,
    checkCount: o.checkCount,
    failCount: o.failCount,
    nextCheckInSec: Math.max(0, Math.round((o.nextCheckAt - now) / 1000))
  }));
  res.json({ ok: true, queuedCount: list.length, orders: list });
});

/**
 * Admin Page gọi ngay khi bấm "Lưu & Chuyển sang Đang giao" trên mục Đặt Lalamove.
 */
app.post('/enqueue', (req, res) => {
  if (!checkAuth(req)) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  const maDon = String(req.body.maDon || '').trim();
  const trackingLink = String(req.body.trackingLink || '').trim();
  const dispatchedAt = Number(req.body.dispatchedAt || Date.now());

  if (!maDon || !/^https?:\/\//i.test(trackingLink)) {
    return res.status(400).json({ ok: false, error: 'Thiếu maDon hoặc trackingLink hợp lệ' });
  }

  // Đặt lịch check đầu tiên sau đúng 5 phút kể từ lúc đặt Lalamove
  orderQueue.set(maDon, {
    maDon,
    trackingLink,
    nextCheckAt: dispatchedAt + INTERVAL_MS,
    failCount: 0,
    checkCount: 0
  });

  console.log('[ENQUEUE]', maDon, '-> sẽ kiểm tra lần đầu sau 5 phút');
  res.json({ ok: true, maDon, nextCheckAt: dispatchedAt + INTERVAL_MS });
});

/**
 * cron-job.org gọi mỗi 1 PHÚT (GET /tick?secret=...) để:
 * 1. Giữ server miễn phí luôn tỉnh táo (không ngủ đông).
 * 2. Chỉ kiểm tra các đơn đã đến mốc 5 phút riêng của từng đơn.
 */
app.get('/tick', async (req, res) => {
  if (!checkAuth(req)) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  if (isTickRunning) {
    return res.json({ ok: true, skipped: true, queued: orderQueue.size });
  }

  isTickRunning = true;
  try {
    await syncPendingFromGas(orderQueue.size === 0);

    const now = Date.now();
    const dueOrders = Array.from(orderQueue.values()).filter((o) => o.nextCheckAt <= now);

    if (dueOrders.length === 0) {
      return res.json({ ok: true, checked: 0, updated: 0, queued: orderQueue.size });
    }

    console.log('[TICK]', new Date().toISOString(), '| Đến hạn check:', dueOrders.map((o) => o.maDon).join(', '));
    const batchResults = await checkOrderBatch(dueOrders);

    const updates = [];
    const heartbeats = [];

    batchResults.forEach(({ order, outcome }) => {
      const entry = orderQueue.get(order.maDon);
      if (!entry) return;
      entry.checkCount++;

      if (outcome.final) {
        updates.push({
          maDon: order.maDon,
          newOrderStatus: outcome.newOrderStatus,
          detail: outcome.detail
        });
        orderQueue.delete(order.maDon); // Dừng tracking vĩnh viễn cho đơn này
      } else if (outcome.transientError) {
        entry.failCount++;
        if (entry.failCount >= MAX_TRANSIENT_RETRIES) {
          updates.push({
            maDon: order.maDon,
            newOrderStatus: 'Lỗi tracking',
            detail: outcome.detail + ' (thất bại ' + entry.failCount + ' lần liên tiếp)'
          });
          orderQueue.delete(order.maDon);
        } else {
          // Thử lại sau 5 phút
          entry.nextCheckAt = Date.now() + INTERVAL_MS;
          heartbeats.push({ maDon: order.maDon, checkedAt: Date.now() });
        }
      } else {
        // Vẫn đang giao -> đặt lịch check lại sau đúng 5 phút
        entry.failCount = 0;
        entry.nextCheckAt = Date.now() + INTERVAL_MS;
        heartbeats.push({ maDon: order.maDon, checkedAt: Date.now() });
      }
    });

    let updatedCount = 0;
    if (updates.length > 0 || heartbeats.length > 0) {
      const syncRes = await postToGas({ action: 'TRACKER_UPDATE_STATUS', updates, heartbeats });
      updatedCount = syncRes.updatedCount || 0;
    }

    res.json({
      ok: true,
      checked: dueOrders.length,
      updated: updatedCount,
      remainingInQueue: orderQueue.size
    });
  } catch (err) {
    console.error('[TICK ERROR]', err);
    res.status(500).json({ ok: false, error: err.message });
  } finally {
    isTickRunning = false;
  }
});

app.listen(PORT, () => {
  console.log('Lalamove Per-Order Tracker Server running on port ' + PORT);
  syncPendingFromGas(true).catch((e) => console.error('Initial sync error:', e.message));
});
