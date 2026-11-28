# Lalamove Per-Order Tracker Server (Chu kỳ 5 phút riêng từng đơn)

Thiết kế chuyên biệt cho shop có **nhiều đơn đặt Lalamove cách nhau ~1 phút**:
- Ngay khi Admin bấm lưu Lalamove trên Admin Page, `Code.gs` đẩy đơn sang `POST /enqueue` của server và hẹn lịch riêng cho đúng mã đơn đó (`+5 phút`).
- Mỗi **1 phút**, `cron-job.org` gọi `GET /tick?secret=...`: server **chỉ kiểm tra những đơn nào đã đến hạn 5 phút riêng của nó** (mỗi lần mở tối đa 2 tab Chromium để không tràn RAM 512MB miễn phí), rải đều tải theo đúng nhịp đặt đơn cách nhau 1 phút.
- Đơn vẫn đang giao sẽ tự cộng tiếp `+5 phút` và lặp lại cho đến khi nhận được **Hoàn tất**, **Hủy giao (Lala)** hoặc **Lỗi tracking** (chịu 2 lần lỗi mạng tạm thời trước khi chốt lỗi) → gửi ngược cập nhật Admin Page, nhắn Telegram cho nhân viên và xóa đơn khỏi hàng đợi.
- Nếu server miễn phí restart, server tự đồng bộ lại mọi đơn `Đang giao` từ Google Sheets kèm mốc `Lan_Check_Cuoi` để không bỏ sót đơn nào.

## Cách triển khai miễn phí 24/7 (Khuyên dùng: Render Free + cron-job.org)

### Bước 1: Đưa server lên Render.com (miễn phí)
1. Tạo repo GitHub và tải toàn bộ thư mục này lên.
2. Vào Render.com → **New Web Service (Free)** → chọn repo vừa tạo:
   - **Build Command**: `npm install && npx playwright install chromium`
   - **Start Command**: `npm start`
   - **Environment Variables**:
     - `GAS_WEBAPP_URL`: URL đuôi `/exec` của Apps Script.
     - `TRACKER_SECRET`: chuỗi bí mật tự đặt (ví dụ: `shop_lala_2026_secret`).
3. Deploy xong, copy URL của Render (VD: `https://lalamove-tracker.onrender.com`).

### Bước 2: Kết nối với Google Apps Script
1. Dán đè `Code.gs` mới nhất vào Apps Script và triển khai **Phiên bản mới**.
2. Vào **Cài đặt dự án → Script Properties**, thêm 2 khóa:
   - `TRACKER_SECRET`: trùng khớp với Render.
   - `TRACKER_SERVER_URL`: `https://lalamove-tracker.onrender.com` (không có dấu `/` ở cuối).

### Bước 3: Cài lịch ping 1 phút trên cron-job.org (miễn phí)
1. Đăng ký tài khoản miễn phí tại `https://cron-job.org`.
2. Tạo Cronjob mới:
   - **URL**: `https://lalamove-tracker.onrender.com/tick?secret=<TRACKER_SECRET>`
   - **Schedule**: **Every 1 minute** (`* * * * *`).
   *(Việc gọi mỗi 1 phút vừa đảm bảo đơn đặt lúc `10:01` sẽ được check lúc `10:06`, đơn `10:02` check lúc `10:07`, vừa giữ Render Free không bao giờ ngủ đông).*
3. Bạn có thể mở `https://lalamove-tracker.onrender.com/status?secret=<TRACKER_SECRET>` bất cứ lúc nào để xem hàng đợi và số giây đếm ngược của từng mã đơn.
