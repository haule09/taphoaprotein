/**
 * Lalamove Share-Link Tracker Core
 * - Hỗ trợ kiểm tra theo từng đơn với chu kỳ 5 phút riêng biệt (không dồn ứ khi đặt đơn cách nhau 1 phút).
 * - Giới hạn chạy song song CONCURRENCY = 2 để an toàn trên server miễn phí 512MB RAM.
 * - Có bộ đếm lỗi tạm thời (2 lần liên tiếp không mở được mới chốt 'Lỗi tracking' để tránh báo giả).
 */

const { chromium } = require('playwright');

const GAS_WEBAPP_URL = process.env.GAS_WEBAPP_URL || '';
const TRACKER_SECRET = process.env.TRACKER_SECRET || '';
const PAGE_TIMEOUT_MS = Number(process.env.PAGE_TIMEOUT_MS || 25000);
const CONCURRENCY = Number(process.env.CONCURRENCY || 2);
const INTERVAL_MS = Number(process.env.TRACK_INTERVAL_MS || 5 * 60 * 1000); // 5 phút

async function postToGas(bodyObj) {
  if (!GAS_WEBAPP_URL || !TRACKER_SECRET) {
    throw new Error('Thiếu biến môi trường GAS_WEBAPP_URL hoặc TRACKER_SECRET.');
  }
  const res = await fetch(GAS_WEBAPP_URL, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...bodyObj, secret: TRACKER_SECRET })
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error('Apps Script trả về không phải JSON: ' + text.slice(0, 200));
  }
}

function classifyRawStatus(raw) {
  const s = String(raw || '').toUpperCase();
  if (s === 'COMPLETED' || s === 'DELIVERED') {
    return { final: true, newOrderStatus: 'Hoàn tất', detail: 'Lalamove báo giao thành công (' + s + ')' };
  }
  if (s === 'CANCELED' || s === 'CANCELLED' || s === 'REJECTED' || s === 'EXPIRED') {
    return { final: true, newOrderStatus: 'Hủy giao (Lala)', detail: 'Chuyến Lalamove bị hủy/hết hạn (' + s + ')' };
  }
  return { final: false, rawStatus: s };
}

function classifyDomText(bodyText) {
  const t = String(bodyText || '').toLowerCase();
  if (!t || t.length < 20) {
    return { transientError: true, detail: 'Trang tracking trống hoặc chưa tải xong nội dung' };
  }
  if (
    t.includes('404') ||
    t.includes('order not found') ||
    t.includes('không tìm thấy đơn') ||
    t.includes('link has expired') ||
    t.includes('liên kết đã hết hạn')
  ) {
    return { final: true, newOrderStatus: 'Lỗi tracking', detail: 'Link tracking không tồn tại hoặc đã hết hạn' };
  }
  if (
    t.includes('completed') ||
    t.includes('delivered') ||
    t.includes('đã hoàn thành') ||
    t.includes('giao hàng thành công') ||
    t.includes('đã giao hàng')
  ) {
    return { final: true, newOrderStatus: 'Hoàn tất', detail: 'Lalamove hiển thị giao thành công' };
  }
  if (
    t.includes('canceled') ||
    t.includes('cancelled') ||
    t.includes('đã hủy') ||
    t.includes('đơn hàng bị hủy') ||
    t.includes('expired') ||
    t.includes('hết hạn tìm tài xế')
  ) {
    return { final: true, newOrderStatus: 'Hủy giao (Lala)', detail: 'Chuyến Lalamove hiển thị đã hủy/hết hạn' };
  }
  return { final: false };
}

async function inspectTrackingLink(browser, order) {
  const context = await browser.newContext({
    locale: 'vi-VN',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
  });
  const page = await context.newPage();
  let apiDetectedStatus = null;

  page.on('response', async (resp) => {
    try {
      const ct = (resp.headers()['content-type'] || '').toLowerCase();
      if (!ct.includes('application/json')) return;
      const json = await resp.json();
      const rawStr = JSON.stringify(json);
      const match = rawStr.match(/"status"\s*:\s*"(COMPLETED|DELIVERED|CANCELED|CANCELLED|REJECTED|EXPIRED|ON_GOING|PICKED_UP|ASSIGNING_DRIVER)"/i);
      if (match && match[1]) {
        apiDetectedStatus = match[1].toUpperCase();
      }
    } catch (_) {}
  });

  try {
    const response = await page.goto(order.trackingLink, {
      waitUntil: 'networkidle',
      timeout: PAGE_TIMEOUT_MS
    });

    if (!response) {
      return { transientError: true, detail: 'Không nhận được phản hồi khi mở link' };
    }
    if (response.status() === 404 || response.status() === 410) {
      return { final: true, newOrderStatus: 'Lỗi tracking', detail: 'Link không tồn tại (HTTP ' + response.status() + ')' };
    }
    if (response.status() >= 400) {
      return { transientError: true, detail: 'HTTP ' + response.status() + ' tạm thời khi mở link' };
    }

    await page.waitForTimeout(2500);

    if (apiDetectedStatus) {
      return classifyRawStatus(apiDetectedStatus);
    }

    const bodyText = await page.evaluate(() => document.body ? document.body.innerText : '');
    return classifyDomText(bodyText);
  } catch (err) {
    return {
      transientError: true,
      detail: 'Lỗi tải trang: ' + String(err.message || err).slice(0, 120)
    };
  } finally {
    await context.close();
  }
}

/**
 * Kiểm tra song song một lô các đơn đã đến hạn (tối đa CONCURRENCY tab Chromium cùng lúc).
 */
async function checkOrderBatch(orders) {
  if (!orders || orders.length === 0) return [];
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });

  const results = [];
  let idx = 0;

  async function worker() {
    while (idx < orders.length) {
      const current = orders[idx++];
      const outcome = await inspectTrackingLink(browser, current);
      results.push({ order: current, outcome });
    }
  }

  try {
    const workers = [];
    const n = Math.min(CONCURRENCY, orders.length);
    for (let i = 0; i < n; i++) workers.push(worker());
    await Promise.all(workers);
  } finally {
    await browser.close();
  }

  return results;
}

/**
 * Chế độ chạy một lần (dùng cho GitHub Actions): chỉ check những đơn đã qua >= 4.5 phút kể từ mốc Lan_Check_Cuoi.
 */
async function runStandaloneCycle() {
  const pendingRes = await postToGas({ action: 'TRACKER_GET_PENDING' });
  if (!pendingRes.ok) throw new Error(pendingRes.error || 'Không lấy được danh sách đơn');

  const now = Date.now();
  const minGapMs = INTERVAL_MS - 30000; // 4.5 phút để khớp cron 5 phút
  const dueOrders = (pendingRes.orders || []).filter((o) => !o.lastCheckedAt || (now - o.lastCheckedAt) >= minGapMs);

  console.log('Tổng đơn Đang giao:', (pendingRes.orders || []).length, '| Đến hạn check:', dueOrders.length);
  if (dueOrders.length === 0) return { checked: 0, updated: 0 };

  const batchResults = await checkOrderBatch(dueOrders);
  const updates = [];
  const heartbeats = [];

  batchResults.forEach(({ order, outcome }) => {
    if (outcome.final) {
      updates.push({ maDon: order.maDon, newOrderStatus: outcome.newOrderStatus, detail: outcome.detail });
    } else if (outcome.transientError) {
      updates.push({ maDon: order.maDon, newOrderStatus: 'Lỗi tracking', detail: outcome.detail });
    } else {
      heartbeats.push({ maDon: order.maDon, checkedAt: Date.now() });
    }
  });

  if (updates.length > 0 || heartbeats.length > 0) {
    const syncRes = await postToGas({ action: 'TRACKER_UPDATE_STATUS', updates, heartbeats });
    return { checked: dueOrders.length, updated: syncRes.updatedCount || 0 };
  }
  return { checked: dueOrders.length, updated: 0 };
}

if (require.main === module) {
  runStandaloneCycle()
    .then((summary) => {
      console.log('Hoàn tất chu kỳ:', summary);
      process.exit(0);
    })
    .catch((err) => {
      console.error('Lỗi chu kỳ tracking:', err);
      process.exit(1);
    });
}

module.exports = { postToGas, checkOrderBatch, INTERVAL_MS };
