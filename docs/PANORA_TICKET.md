> **LỖI THỜI (2026-10-15):** viết trước khi chốt burn LP khi tốt nghiệp (bỏ `recall_from_thala`)
> và trước khi bỏ phí integrator 0,2%. Bản đúng để làm theo: `docs/MAINNET_RUNBOOK.md`.

# Ticket gửi Panora (bản gửi thật)

Gửi qua Discord ticket của họ: discord.gg/panora

---

Hi Panora team,

We run Uptop, an Aptos memecoin launchpad. Live at uptop.fun (currently pointed at Aptos
testnet; Mainnet deploy is next).

Every time a coin graduates, our contract creates a new DEX pool in the same transaction,
and the liquidity stays there permanently. We want to route our UI's trades through your
Swap API with a 0.2% integrator fee.

Three asks:

1. A dedicated API key. The public one in your docs caps around 50 req/min and is shared.
2. The default integrator fee split, and how to agree terms for a commercial product.
3. Do new pools created on one of your supported sources get routed automatically, and
   how fast?

Happy to show "Powered by Panora". Thanks.

---

Quyết định về nội dung:
- Có link web (uptop.fun) để họ tự xem sản phẩm. Nói rõ đang trỏ testnet để không hiểu nhầm.
- Không nêu tên DEX nào, không đưa địa chỉ contract. Khi họ hỏi thêm thì trả lời sau.
- Nếu có tài khoản X của dự án thì thêm 1 dòng "X: @…" ngay dưới dòng web.

## Sau khi gửi, 3 đường dự phòng

1. **Chưa có trả lời khi Mainnet chạy:** bật UI dùng key công khai và **không** gắn phí
   integrator (`PLATFORM_FEE_WALLET` để trống). Không vi phạm điều khoản, không hứa gì
   với người dùng, và đường đi vẫn hoạt động.
2. **Có key riêng, chưa có thỏa thuận phí:** dùng key riêng, vẫn chưa gắn phí.
3. **Có đủ thỏa thuận:** điền `PLATFORM_FEE_WALLET` = địa chỉ multisig, build lại, deploy.
   Phần phí 0,2% là một giá trị trong config, không phải sửa code.
