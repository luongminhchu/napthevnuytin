# Hội Quán Tài Xỉu — multiplayer, xu ảo

Website mẫu nhiều người chơi sử dụng Node.js, Express, Socket.IO và SQLite. Giao diện casino đen-vàng-đỏ, có đăng ký/đăng nhập, phòng chung, đặt xu ảo, kết quả do máy chủ quyết định, lịch sử và bảng xếp hạng.

## Yêu cầu

- Node.js 20 trở lên
- npm

## Chạy trên máy tính

1. Giải nén dự án.
2. Mở terminal trong thư mục dự án.
3. Cài thư viện:

   ```bash
   npm install
   ```

4. Tạo file `.env` từ `.env.example`, sau đó thay `SESSION_SECRET` bằng chuỗi ngẫu nhiên dài ít nhất 32 ký tự.
5. Chạy:

   ```bash
   npm start
   ```

6. Mở `http://localhost:3000` trên trình duyệt. Người chơi khác trong cùng mạng có thể truy cập bằng địa chỉ LAN của máy chạy server, nếu firewall cho phép.

## Cách chơi

- Mỗi tài khoản mới được cấp 10.000 xu ảo (có thể chỉnh `STARTING_COINS`).
- Mỗi phiên mở đặt xu trong 18 giây (có thể chỉnh `BETTING_SECONDS`).
- Mỗi tài khoản đặt một lần trong một phiên.
- Hết thời gian, server tự tạo ba viên xúc xắc và quyết toán.
- Tổng 4–10 là Xỉu; tổng 11–17 là Tài. Bản mẫu này tính bộ ba theo tổng điểm.
- Đặt đúng cửa nhận tổng cộng 2 lần tiền cược (hoàn lại xu gốc + thưởng bằng số xu cược); đặt sai mất số xu đã đặt.

## Cấu hình

Sao chép `.env.example` thành `.env`:

- `PORT`: cổng web, mặc định 3000
- `SESSION_SECRET`: bí mật ký session, bắt buộc
- `STARTING_COINS`: số xu cấp ban đầu, mặc định 10000
- `ROUND_SECONDS`: thời lượng một phiên, mặc định 25 giây
- `BETTING_SECONDS`: thời gian nhận đặt xu, mặc định 18 giây

## Lưu ý triển khai thật

Đây là bộ khung chạy được cho một server/tiến trình, không phải dịch vụ production đã được kiểm thử tải. Trước khi đưa lên Internet:

- Dùng HTTPS, đặt `NODE_ENV=production`, cấu hình proxy tin cậy đúng với nhà cung cấp.
- Đổi `SESSION_SECRET`; không commit `.env` hoặc thư mục `data/`.
- Dùng một máy chủ/tiến trình game duy nhất khi dùng SQLite và bộ đếm phiên trong bộ nhớ. Nếu chạy nhiều instance, chuyển session và trạng thái game sang hệ thống dùng chung (ví dụ Redis) và dùng PostgreSQL cho dữ liệu.
- Thêm kiểm thử, giám sát, sao lưu, chính sách chống gian lận và giới hạn kết nối.
- Tài khoản hiện không có chức năng nạp/rút, chuyển xu hay quy đổi xu. Chỉ sử dụng làm trò chơi giải trí với xu ảo.

## Cấu trúc

```text
taixiu-online/
├── server.js
├── package.json
├── .env.example
├── .gitignore
├── README.md
├── data/                 # tự tạo khi chạy
└── public/
    └── index.html
```
