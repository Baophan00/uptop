# MAINNET RUNBOOK — Uptop

Soạn 2026-10-13. **Cập nhật 2026-10-15**, sau khi chốt: LP của coin tốt nghiệp đem burn vào
địa chỉ chết và `recall_from_thala` bị xoá.

Trạng thái code lúc soạn bản này: `contract-mainnet/` compile và **90/90 test PASS**;
`contract-phase2/` **99/99**. Lời gọi ra ThalaSwap V2 **chưa chạy thật lần nào** (đã bỏ phép thử).

## 0. Cần có trước

| Thứ | Chi tiết |
|---|---|
| Ví | Hoặc **1 ví** (địa chỉ đó thành địa chỉ package, admin, và TREASURY), hoặc **3 ví cho multisig 2/3**. Bạn tự giữ key, chỉ đưa địa chỉ |
| APT | Phí deploy + 10 lệnh init + gas rút phí về sau. Khoảng 5 APT là dư |
| RPC | `https://fullnode.mainnet.aptoslabs.com/v1` |

## 1. Chốt TRƯỚC khi publish (sau đó không sửa được)

1. `upgrade_policy` trong `contract-mainnet/Move.toml`: `compatible` (còn thêm hàm, sửa lỗi)
   hay `immutable` (đóng băng vĩnh viễn). Có thể publish `compatible` trước rồi đóng băng sau
   bằng một lần publish nữa với `immutable`; luật Aptos chỉ cho siết chặt thêm, không nới ra.
2. Các con số đi theo code, đóng băng cùng lúc:
   `VIRTUAL_QUOTE_PER_DECADE = 5119` (curve bán hết ở **15.000,73260074 APT**), `MAX_FEE_BPS = 200`
   (thanh kéo 0 đến 2%), `PLATFORM_SHARE_BPS = 3000` (nền tảng lấy 30% của phí), chia 80% curve /
   20% pool, phụ phí mở màn 500/300/100 bps, `LAUNCH_FEE_OCTAS = 50_000_000` (0,5 APT), icon tối đa
   24.000 byte, link tối đa 512 byte, `thalaswap_v2 = 0x7730cd28ee1cdc9e999336cbc430f99e7c44397c0aa77516f6f23a78559bb5`.
3. **LP burn**: đã chốt, đã code. Không còn hàm recall, nên không ai kéo thanh khoản của coin
   tốt nghiệp về được, kể cả mình. Muốn đổi ý thì phải đổi **trước** khi publish.

## 2. Publish gói launchpad

Gói: `~/aptos-memelaunchpad/contract-mainnet` (đường tốt nghiệp sang ThalaSwap V2).

Một ví (đơn giản nhất):

```bash
cd ~/aptos-memelaunchpad/contract-mainnet
aptos move publish --profile <ví của bạn> --named-addresses memelaunchpad=<địa chỉ ví> \
  --included-artifacts none --override-size-check --assume-yes
```

Multisig 2/3 (chắc hơn):

```bash
aptos multisig create-transaction --multisig-address <MS> --profile <ví A> \
  --package-dir . --named-addresses memelaunchpad=<MS>
aptos multisig approve --multisig-address <MS> --sequence-number 1 --profile <ví B>
aptos multisig execute --multisig-address <MS> --profile <ví B>
```

CLI 7.10 có thể yêu cầu cách khác cho publish (payload `0x1::code::publish_package_txn`);
kiểm `aptos multisig create-transaction --help` ngay tại bước này.

Kiểm sau khi publish:

```bash
aptos move view --function-id <PKG>::launchpad::migration_threshold --url https://fullnode.mainnet.aptoslabs.com/v1
# phải ra 1500073260074
```

Đọc `PackageRegistry` của địa chỉ package để biết policy thật đã ghi lên chain
(`{'policy': 1}` = compatible, `{'policy': 2}` = immutable). Không đoán, đọc số.

## 3. Chạy các lệnh khởi tạo (bắt buộc)

Theo đúng thứ tự, mỗi lệnh là một giao dịch từ địa chỉ admin (địa chỉ package):

1. `init_pool_book_store`
2. `init_quote_backing`
3. `init_index`
4. `init_fee_admin` (chốt ví nhận phần phí nền tảng)
5. `init_lifetime` (sổ tổng luỹ kế cho trang Stats)
6. `init_holder_pot`
7. `init_buyback_log`, `init_buyback_tx_log`, `init_buyback_runner_log`
8. `init_thala_venue` (bật hàng đợi chuyển coin tốt nghiệp sang ThalaSwap V2)
9. Duyệt danh sách quote asset — **bắt buộc**, nếu bỏ qua thì trang Create không
   hiện ô chọn nơi tốt nghiệp và mọi coin tự rơi về ThalaSwap:

```bash
# APT: group 0, 8 decimals, dial 5119, venues 3 (Uptop + Thala)
aptos move run --profile <admin> --function-id <pkg>::quote_registry::approve_quote \
  --args address:0xa u8:0 u8:8 u64:5119 u8:3 --assume-yes

# USDC mainnet: group 0, 6 decimals, dial 4095, venues 3
aptos move run --profile <admin> --function-id <pkg>::quote_registry::approve_quote \
  --args address:0xbae207659db88bea0cbead6da0ed00aac12edcdda169e591cd41c94180b46f3b \
  u8:0 u8:6 u64:4095 u8:3 --assume-yes
```

Kiểm: `quote_registry::quote_config(0xa)` và `quote_config(<USDC>)` phải trả
`[true, true, <decimals>, <dial>, 0, 3]`.

### Tài sản quote mở thêm: USDt và LST

Ba tài sản dưới đây không có trên testnet nên testnet không chọn được. Trên mainnet
không cần build lại: duyệt xong dòng trong registry là form tạo coin cho chọn ngay,
vì picker hỏi thẳng chain chứ không đọc danh sách cứng.

```bash
# USDt mainnet: group 0 (cùng nhóm APT/USDC), 6 decimals, dial stable 4095, venues 3
aptos move run --profile <admin> --function-id <pkg>::quote_registry::approve_quote \
  --args address:0x357b0b74bc833e95a115ad22604854d6b0fca151cecd94111770e5d6ffc9dc2b \
  u8:0 u8:6 u64:4095 u8:3 --assume-yes

# LST mainnet: group 1, 8 decimals, dial APT 5119, venues 3. Mỗi cái một lệnh.
# amAPT (Amnis)
aptos move run --profile <admin> --function-id <pkg>::quote_registry::approve_quote \
  --args address:0xa259be733b6a759909f92815927fa213904df6540519568692caf0b068fe8e62 \
  u8:1 u8:8 u64:5119 u8:3 --assume-yes
# thAPT (Thala)
aptos move run --profile <admin> --function-id <pkg>::quote_registry::approve_quote \
  --args address:0xa0d9d647c5737a5aed08d2cfeb39c31cf901d44bc4aa024eaa7e5e68b804e011 \
  u8:1 u8:8 u64:5119 u8:3 --assume-yes
# kAPT (Kofi)
aptos move run --profile <admin> --function-id <pkg>::quote_registry::approve_quote \
  --args address:0x821c94e69bc7ca058c913b7b5e6b0a5c9fd1523d58723a966fb8c1f5ea888105 \
  u8:1 u8:8 u64:5119 u8:3 --assume-yes
```

Kiểm: `quote_config(<meta>)` trả `[true, true, 6, 4095, 0, 3]` cho USDt và
`[true, true, 8, 5119, 1, 3]` cho từng LST.

Tắt lại nếu cần: `quote_registry::set_quote_enabled(<meta>, false)` sẽ chặn coin mới,
coin đã tạo vẫn chạy trên dial đã đóng băng của nó.

Nếu đã có coin cũ trong cùng package thì thêm `init_pool_book(token)` cho từng coin.

Kiểm: `quote_backing_ok` trả true, `fee_admin_address()` là ví bạn chọn, `init_thala_venue` xong
thì `venue_pending` / `station_of` trả lời bình thường.

## 4. Nạp APT cho địa chỉ package

Nạp khoảng 5 APT để trả phí mạng cho các lệnh admin về sau (rút phí, đóng/mở tự động chuyển).

## 5. Frontend

`frontend/src/lib/config.ts`: `CONTRACT_ADDRESSES.mainnet` = địa chỉ package vừa publish.

Key Pinata KHÔNG nằm trong frontend nữa: ảnh đi qua function serverless
`https://uptop-pin.vercel.app/api/pinata`, key chỉ nằm trong env `PINATA_JWT`
của project Vercel. Build mainnet không cần key và không được nhúng key:

```bash
cd ~/aptos-memelaunchpad/frontend
NEXT_PUBLIC_NETWORK=mainnet npm run build
grep -r "PINATA_JWT\|eyJhbGci" out/_next/static | head   # phải rỗng
npx surge ./out uptop.fun
```

Kiểm sau khi deploy: trang chủ 200, mở một coin đọc được dữ liệu Mainnet, không còn trỏ
testnet, và mọi câu chữ nói "Aptos mainnet" (nút Network ở sidebar ghi "Mainnet").

## 6. Sau khi bật

1. Tạo thử một coin thật với số tiền nhỏ, mua vài lệnh, kiểm bất biến `vault == pool + staked`.
2. **Quan sát coin tốt nghiệp đầu tiên sát sao** (curve bán hết ở ~15.001 APT). Đây là phép thử
   đường ThalaSwap mà mình đã bỏ. Nếu lời gọi DEX sai: giao dịch abort, thanh khoản vẫn nằm trong
   vault, người dùng không mất tiền; muốn sửa phải upgrade gói (nếu policy còn `compatible`).
3. LP của coin tốt nghiệp được gửi thẳng vào địa chỉ chết trong cùng giao dịch handover. Không ai
   rút được, kể cả mình. Thanh khoản nằm vĩnh viễn ở pool Thala đó.
4. Phí nền tảng (30% của phí coin) nằm trong vault, chỉ ví fee admin rút bằng `withdraw_protocol_fees`.
   Phí tạo coin 0,5 APT về thẳng địa chỉ package.
5. Không còn dùng phí integrator 0,2% của Panora trong mô hình đã chốt.

## 7. Rollback

| Tình huống | Cách xử lý |
|---|---|
| Frontend lỗi | Build lại không có `NEXT_PUBLIC_NETWORK=mainnet` để trỏ về testnet |
| Tốt nghiệp lỗi | Giao dịch abort, tiền vẫn trong vault. Sửa code rồi upgrade (policy phải còn `compatible`) |
| Rút phí nền tảng | `withdraw_protocol_fees`, chỉ ví fee admin gọi được |
| Đã chốt `immutable` mà cần sửa | Không sửa được nữa; phải deploy gói mới ở địa chỉ mới và trỏ frontend sang đó |

## 8. Chưa xác minh (ghi rõ để không tự tin quá)

- Lời gọi `create_pool_weighted` của ThalaSwap V2 chưa chạy thật lần nào.
- Pool weighted của họ có nhận cặp lệch decimals (APT 8, token Uptop 6) hay không.
- Gửi LP vào địa chỉ chết trên Mainnet: suy luận từ chuẩn fungible asset, chưa chạy thật.
  Trên testnet chỉ mới chạy với venue tự dựng của cây `contract-phase2`.
- Tỉ lệ chia phí integrator của Panora: không còn dùng, không cần chốt nữa.
