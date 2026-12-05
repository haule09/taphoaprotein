/**
 * Lalamove Share-Link Tracker Core (v2.2)
 * - Chu kỳ kiểm tra mỗi 3 phút cho từng đơn.
 * - Bắt lỗi link tracking ở cả 4 tầng:
 *   (1) Pre-check HTTP (404/410, redirect lỗi, tên miền sai)
 *   (2) API/XHR ngầm bên trong trang SPA (HTTP 400/401/403/404/410 hoặc JSON báo lỗi)
 *   (3) Trang vỏ trống của share.lalamove.com (chỉ hiện "LALAMOVE / Tiếng Việt / Trạng thái" mà không có dữ liệu đơn)
 *   (4) Từ khóa lỗi / Hoàn tất / Hủy giao trong DOM (tiếng Việt + tiếng Anh)
 */

const path = require('path');
if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(__dirname, '.pw-browsers');
}

const { chromium } = require('playwright');

const GAS_WEBAPP_URL = process.env.GAS_WEBAPP_URL || '';
const TRACKER_SECRET = process.env.TRACKER_SECRET || '';
const PAGE_TIMEOUT_MS = Number(process.env.PAGE_TIMEOUT_MS || 25000);
const CONCURRENCY = Number(process.env.CONCURRENCY || 2);
const INTERVAL_MS = Number(process.env.TRACK_INTERVAL_MS || 3 * 60 * 1000); // 3 phút
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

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
  return { final: false, rawStatus: s, detail: 'Đang giao (' + s + ')' };
}

function classifyDomText(bodyText, title, finalUrl) {
  const urlLower = String(finalUrl || '').toLowerCase();
  if (/\/(404|not-found|notfound|error)(\/|\?|$)/i.test(urlLower)) {
    return { final: true, newOrderStatus: 'Lỗi tracking', detail: 'Link chuyển hướng sang trang lỗi (' + finalUrl + ')' };
  }

  const rawBody = String(bodyText || '').replace(/\s+/g, ' ').trim();
  const combined = (String(title || '') + ' ' + rawBody).toLowerCase().trim();

  // Kiểm tra trang vỏ trống của share.lalamove.com (chỉ có header "Tiếng Việt" + nhãn "Trạng thái", không có nội dung đơn)
  const strippedShell = rawBody
    .toLowerCase()
    .replace(/lalamove|tiếng việt|english|trạng thái|status|language|ngôn ngữ|中文|ภาษาไทย/g, '')
    .replace(/[\s\-•|:.,/()]+/g, '')
    .trim();

  if (!rawBody || strippedShell.length < 10) {
    return {
      final: true,
      newOrderStatus: 'Lỗi tracking',
      detail: 'Link Lalamove không có dữ liệu đơn ("' + (rawBody || 'Trang trống').slice(0, 60) + '")'
    };
  }

  const notFoundPatterns = [
    '404',
    'not found',
    'page not found',
    'order not found',
    'không tìm thấy',
    'không tồn tại',
    'không hợp lệ',
    'đường dẫn không đúng',
    'link has expired',
    'link expired',
    'liên kết đã hết hạn',
    'liên kết không hợp lệ',
    'invalid link',
    'invalid order',
    'invalid url',
    'cannot find',
    "can't find",
    "couldn't find",
    'unable to find',
    "doesn't exist",
    'does not exist',
    'something went wrong',
    'đã xảy ra lỗi',
    'rất tiếc',
    'oops!'
  ];
  for (const kw of notFoundPatterns) {
    if (combined.includes(kw)) {
      return { final: true, newOrderStatus: 'Lỗi tracking', detail: 'Link tracking lỗi/404 ("' + kw + '")' };
    }
  }

  if (
    combined.includes('completed') ||
    combined.includes('delivered') ||
    combined.includes('đã hoàn thành') ||
    combined.includes('giao hàng thành công') ||
    combined.includes('đã giao hàng')
  ) {
    return { final: true, newOrderStatus: 'Hoàn tất', detail: 'Lalamove hiển thị giao thành công' };
  }

  if (
    combined.includes('canceled') ||
    combined.includes('cancelled') ||
    combined.includes('đã hủy') ||
    combined.includes('đơn hàng bị hủy') ||
    combined.includes('hết hạn tìm tài xế')
  ) {
    return { final: true, newOrderStatus: 'Hủy giao (Lala)', detail: 'Chuyến Lalamove hiển thị đã hủy/hết hạn' };
  }

  return { final: false, detail: 'Đang giao (' + rawBody.slice(0, 90) + ')' };
}

/**
 * Pre-check HTTP nhanh trước khi mở Chromium -> bắt ngay 404/410 hoặc tên miền sai trong <1 giây.
 */
async function fastHttpPrecheck(order) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch(order.trackingLink, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': UA, 'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8' }
    });
    if (resp.status === 404 || resp.status === 410) {
      return {
        decided: true,
        outcome: { final: true, newOrderStatus: 'Lỗi tracking', detail: 'Link không tồn tại (HTTP ' + resp.status + ')' }
      };
    }
    if (/\/(404|not-found|notfound)(\/|\?|$)/i.test(String(resp.url || ''))) {
      return {
        decided: true,
        outcome: { final: true, newOrderStatus: 'Lỗi tracking', detail: 'Link chuyển hướng 404 (' + resp.url + ')' }
      };
    }
    if (resp.status >= 500) {
      return {
        decided: true,
        outcome: { transientError: true, detail: 'Máy chủ đích lỗi tạm thời (HTTP ' + resp.status + ')' }
      };
    }
    return { decided: false, httpStatus: resp.status };
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (/ENOTFOUND|ERR_NAME_NOT_RESOLVED|Invalid URL/i.test(msg)) {
      return {
        decided: true,
        outcome: { final: true, newOrderStatus: 'Lỗi tracking', detail: 'Link không hợp lệ hoặc tên miền không tồn tại' }
      };
    }
    return { decided: false };
  } finally {
    clearTimeout(timer);
  }
}

async function inspectTrackingLink(browser, order, collectDebug) {
  const context = await browser.newContext({
    locale: 'vi-VN',
    userAgent: UA
  });
  const page = await context.newPage();
  let apiDetectedStatus = null;
  let apiNotFoundDetail = null;
  const apiLog = [];

  page.on('response', async (resp) => {
    try {
      const rUrl = resp.url();
      const rStatus = resp.status();
      const rType = resp.request().resourceType();
      const ct = (resp.headers()['content-type'] || '').toLowerCase();
      const isApiLike = rType === 'xhr' || rType === 'fetch' || ct.includes('application/json');

      if (!isApiLike) return;
      if (collectDebug) apiLog.push({ status: rStatus, url: rUrl.slice(0, 140) });

      // Bắt API ngầm của Lalamove trả mã lỗi 400/401/403/404/410
      const isNoise = /favicon|analytics|gtag|google|facebook|sentry|datadog|pixel|segment|hotjar|clarity/i.test(rUrl);
      if (!isNoise && [400, 401, 403, 404, 410].includes(rStatus)) {
        apiNotFoundDetail = 'API Lalamove trả lỗi HTTP ' + rStatus;
      }

      if (ct.includes('application/json')) {
        const json = await resp.json();
        const rawStr = JSON.stringify(json);
        const match = rawStr.match(/"status"\s*:\s*"(COMPLETED|DELIVERED|CANCELED|CANCELLED|REJECTED|EXPIRED|ON_GOING|PICKED_UP|ASSIGNING_DRIVER)"/i);
        if (match && match[1]) {
          apiDetectedStatus = match[1].toUpperCase();
        }
        if (!apiDetectedStatus && !isNoise && /(ORDER_NOT_FOUND|SHARE_LINK_EXPIRED|ERR_NOT_FOUND|INVALID_SHARE|INVALID_TOKEN|NOT_FOUND|"code"\s*:\s*404)/i.test(rawStr)) {
          apiNotFoundDetail = 'API Lalamove báo không tìm thấy đơn (404/NOT_FOUND)';
        }
      }
    } catch (_) {}
  });

  try {
    const response = await page.goto(order.trackingLink, {
      waitUntil: 'domcontentloaded',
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

    try {
      await page.waitForLoadState('networkidle', { timeout: 8000 });
    } catch (_) {}
    await page.waitForTimeout(2500);

    const finalUrl = page.url();
    const title = await page.title().catch(() => '');
    const bodyText = await page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');

    let outcome;
    if (apiDetectedStatus) {
      outcome = classifyRawStatus(apiDetectedStatus);
    } else if (apiNotFoundDetail) {
      outcome = { final: true, newOrderStatus: 'Lỗi tracking', detail: apiNotFoundDetail };
    } else {
      outcome = classifyDomText(bodyText, title, finalUrl);
    }

    if (collectDebug) {
      outcome.debug = {
        httpStatus: response.status(),
        finalUrl,
        title,
        apiDetectedStatus,
        apiNotFoundDetail,
        apiLog: apiLog.slice(0, 15),
        bodyPreview: String(bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 500)
      };
    }
    return outcome;
  } catch (err) {
    return {
      transientError: true,
      detail: 'Lỗi tải trang: ' + String(err.message || err).slice(0, 120)
    };
  } finally {
    await context.close();
  }
}

async function checkOrderBatch(orders, collectDebug) {
  if (!orders || orders.length === 0) return [];

  const results = [];
  const needBrowser = [];

  for (const order of orders) {
    if (!collectDebug) {
      const pre = await fastHttpPrecheck(order);
      if (pre.decided) {
        results.push({ order, outcome: pre.outcome });
        continue;
      }
    }
    needBrowser.push(order);
  }

  if (needBrowser.length === 0) {
    return results;
  }

  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });
  } catch (launchErr) {
    const errMsg = 'Không khởi động được Chromium (kiểm tra Build Command: npm run build): ' + String(launchErr.message || launchErr).slice(0, 140);
    console.error('[CHROMIUM LAUNCH ERROR]', errMsg);
    needBrowser.forEach((order) => {
      results.push({ order, outcome: { transientError: true, detail: errMsg } });
    });
    return results;
  }

  let idx = 0;
  async function worker() {
    while (idx < needBrowser.length) {
      const current = needBrowser[idx++];
      const outcome = await inspectTrackingLink(browser, current, Boolean(collectDebug));
      results.push({ order: current, outcome });
    }
  }

  try {
    const workers = [];
    const n = Math.min(CONCURRENCY, needBrowser.length);
    for (let i = 0; i < n; i++) workers.push(worker());
    await Promise.all(workers);
  } finally {
    await browser.close();
  }

  return results;
}

async function runStandaloneCycle() {
  const pendingRes = await postToGas({ action: 'TRACKER_GET_PENDING' });
  if (!pendingRes.ok) throw new Error(pendingRes.error || 'Không lấy được danh sách đơn');

  const now = Date.now();
  const minGapMs = INTERVAL_MS - 15000;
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

module.exports = { postToGas, checkOrderBatch, classifyDomText, INTERVAL_MS };
