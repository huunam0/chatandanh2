# Web chat ẩn danh

Chat không cần tài khoản, mã hoá đầu cuối, không lưu lịch sử. Máy chủ viết bằng Node.js (`ws`, `argon2`, SQLite có sẵn trong Node); giao diện là HTML/CSS/JS thuần, không cần bước build.

## Chạy thử

Cần Node.js 22.13 trở lên.

```
npm install
npm start
```

Mở http://127.0.0.1:3000. Khi chưa cấu hình HTTPS, máy chủ chỉ nhận kết nối từ chính máy này. Muốn thử hai người, mở hai tab.

```
npm test
```

## Mã dành riêng

```
npm run reserve -- admin
npm run reserve -- admin --remove
```

Lệnh hỏi mật khẩu (tối thiểu 12 ký tự) rồi ghi bản băm Argon2id vào `config/reserved-codes.json`. Tệp này đã nằm trong `.gitignore`. Khởi động lại máy chủ để áp dụng. Nếu mã đang có người dùng đăng ký, người đó sẽ mất mã. Tệp hỏng thì máy chủ không khởi động, để mã không bị bỏ ngỏ.

## Báo cáo vi phạm

```
npm run reports
npm run reports -- delete 3
```

Báo cáo tự xoá sau 30 ngày. Nội dung do người gửi cung cấp và không có bằng chứng mật mã, nên không thể coi là chắc chắn đúng nguyên văn.

## Triển khai (bắt buộc HTTPS)

Sao chép `.env.example` thành `.env` rồi chọn một trong hai cách.

**Cách A: sau Caddy hoặc nginx.** Đặt `TRUST_PROXY=1`. Caddy tự lấy chứng chỉ:

```
chat.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

nginx cần thêm các dòng sau trong `location /`:

```
proxy_pass http://127.0.0.1:3000;
proxy_http_version 1.1;
proxy_set_header Host $host;
proxy_set_header Upgrade $http_upgrade;
proxy_set_header Connection "upgrade";
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_read_timeout 90s;
```

`TRUST_PROXY` phải đúng bằng số lớp proxy (thêm CDN phía trước thì là 2). Sai số này thì giới hạn theo IP sẽ tính nhầm người. Cổng 3000 không được mở ra Internet. Nên tắt nhật ký truy cập của proxy, vì nó ghi địa chỉ IP; ứng dụng thì không ghi.

**Cách B: Node tự phục vụ HTTPS.** Đặt `TLS_CERT`, `TLS_KEY`, `PORT=443`, và `HTTP_REDIRECT_PORT=80` nếu cần chuyển hướng.

Chỉ chạy một tiến trình: phòng nằm trong bộ nhớ nên không chia được cho nhiều tiến trình. Dữ liệu cần sao lưu là thư mục `data/` và `config/reserved-codes.json`.

## Liên kết đến mã riêng

`https://ten-mien/#tinhoc` mở thẳng bước viết lời giới thiệu cho mã `tinhoc`; chủ mã vẫn phải chấp nhận. Chủ mã lấy liên kết bằng nút **Copy link**. Phần sau dấu `#` không được trình duyệt gửi trong địa chỉ nên không nằm trong nhật ký truy cập, và bị xoá khỏi thanh địa chỉ sau khi mở. Liên kết không dùng được cho mã phòng.

Mã thường được giải phóng sau 9 giờ không dùng, khi đó liên kết cũ có thể dẫn tới người khác. Liên kết đăng lâu dài nên dùng mã dành riêng.

## Tên gợi nhớ

Mỗi người có thể đặt tên riêng cho người khác (**Details → People → Rename**) và cho phòng (**Rename** cạnh tên phòng). Tên chỉ nằm trong bộ nhớ của tab, không gửi lên máy chủ, người khác không thấy, và mất khi đóng hoặc tải lại tab. Báo cáo vi phạm luôn dùng tên gốc như "Guest 1".

## Mã hoá

- Mỗi người có cặp khoá P-256 riêng, chỉ nằm trong bộ nhớ của tab. Khách dùng khoá mới cho mỗi yêu cầu.
- Mỗi khi có người vào, rời, bị mời ra hoặc nối lại, mọi thành viên tạo khoá gửi AES-256-GCM mới và chuyển cho từng người qua ECDH.
- Mỗi tin nhắn có chữ ký, nên thành viên không giả danh nhau được, và được đệm để che độ dài.
- Mã an toàn 60 số tính từ khoá công khai của cả phòng. Mọi người thấy cùng dãy số nghĩa là không ai bị tráo khoá.

Những điều mã hoá này không che được:

- Máy chủ biết địa chỉ IP, ai ở phòng nào và thời điểm gửi tin (chỉ trong bộ nhớ, không ghi ra đĩa).
- Trang web do máy chủ gửi đến. Ai chiếm được máy chủ có thể gửi mã JavaScript độc hại; đây là giới hạn chung của mọi trang chat mã hoá trên web.
- Người trong phòng luôn có thể chụp màn hình hoặc sao chép tin.

## Chỗ cần chỉnh

| Muốn đổi | Tệp |
| --- | --- |
| Thời hạn, giới hạn tần suất, độ khó chống bot | `src/config.js` |
| Danh sách từ xấu | `public/js/filter.js` |
| Lời cảnh báo và chữ trên giao diện | `public/index.html`, `public/js/app.js` |

Tệp trong `public/` được nạp lúc khởi động, sửa xong cần chạy lại máy chủ.
