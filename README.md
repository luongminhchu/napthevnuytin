# LLWIN – hướng dẫn triển khai

Đây là bộ mã nguồn website LLWIN mới, dùng xu ảo nội bộ do Admin cấp. Không có thanh toán, nạp/rút tiền hoặc quy đổi xu ra tiền thật.

## Chức năng hiện có
- Đăng ký/đăng nhập, mật khẩu được băm bằng bcrypt.
- Người chơi mới bắt đầu với 0 xu.
- Admin cấp/trừ xu cho tài khoản đã đăng ký; có nhật ký thao tác.
- Người chơi gửi yêu cầu xin cấp/trả xu ảo; Admin duyệt hoặc từ chối, mọi thay đổi được ghi nhật ký.
- Admin có thể khóa/mở khóa tài khoản; tài khoản bị khóa không thể tiếp tục dùng API yêu cầu đăng nhập.
- Phòng Tài Xỉu chung: mọi người cùng theo dõi một vòng 20 giây, mỗi tài khoản đặt một cửa mỗi vòng; máy chủ tạo xúc xắc và tự thanh toán xu ảo khi hết giờ.
- Giao diện cập nhật trạng thái phòng định kỳ để người chơi cùng thấy vòng và kết quả chung.
- Trò Tài Xỉu dùng xu ảo; kiểm tra số dư ở máy chủ.
- PostgreSQL lưu tài khoản, số dư và lịch sử.
- Tài khoản Admin được tạo/cập nhật từ biến môi trường khi máy chủ khởi động.

## Chuẩn bị trên Render
1. Tạo một PostgreSQL database và lấy **Internal Database URL** nếu web service và database cùng Render.
2. Tạo Web Service từ GitHub repo chứa các file này.
3. Build Command: `npm install`
4. Start Command: `npm start`
5. Thêm Environment Variables:
   - `DATABASE_URL` = URL PostgreSQL
   - `SESSION_SECRET` = chuỗi ngẫu nhiên dài ít nhất 32 ký tự
   - `ADMIN_USERNAME` = tên đăng nhập Admin (4–24 ký tự chữ/số/_)
   - `ADMIN_PASSWORD` = mật khẩu Admin, ít nhất 12 ký tự
   - `NODE_ENV` = `production`
6. Deploy. Mở website, đăng nhập bằng ADMIN_USERNAME và ADMIN_PASSWORD.

**Quan trọng:** Không gửi mật khẩu Admin, SESSION_SECRET hoặc DATABASE_URL vào chat, GitHub hay ảnh chụp màn hình. Chỉ nhập chúng trong Environment của Render. Sao lưu database trước khi thay ứng dụng cũ. Không xóa database cũ cho đến khi xác nhận website mới hoạt động.

## Lưu ý khi dùng phòng chơi
- Phòng chung dùng PostgreSQL làm nguồn dữ liệu; thời gian và kết quả do máy chủ tạo.
- Bản hiện tại dùng một Web Service Node.js chạy một tiến trình; không chạy nhiều bản sao server độc lập nếu chưa bổ sung cơ chế worker/leader riêng.
- Mỗi tài khoản chỉ được đặt một cửa trong một vòng; cửa đóng sau 20 giây. Thắng nhận lại 2 lần mức xu đã đặt (gồm xu cược ban đầu).

## Lưu ý dữ liệu cũ
Bộ mã nguồn này tạo database PostgreSQL mới, không tự chuyển tài khoản từ SQLite cũ. Nếu cần giữ tài khoản cũ, phải xuất và nhập dữ liệu an toàn trước khi bỏ database cũ. Nếu SQLite trên dịch vụ Render Free đã mất do filesystem tạm thời, không thể khôi phục từ bộ mã nguồn này.

## Bảo mật
- Không dùng lại mật khẩu quản trị cũ hoặc mật khẩu đã chia sẻ công khai.
- Đặt `ADMIN_PASSWORD` mạnh, duy nhất.
- Không bật tính năng nạp/rút hoặc quy đổi xu.
