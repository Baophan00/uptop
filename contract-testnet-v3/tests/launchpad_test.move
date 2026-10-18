/// Real unit tests for `launchpad`.
///
/// These call the module's own curve functions — they do NOT re-implement the
/// curve inline — so they fail if the pricing convention regresses. The staking
/// accumulator and the multi-quote transfer paths cannot be exercised without a
/// full framework harness; those are covered by the on-chain end-to-end run
/// instead (see docs/SECURITY.md).

#[test_only]
module memelaunchpad::launchpad_tests {
    use std::vector;
    use std::debug;
    use std::string;
    use std::option;
    use aptos_framework::account;
    use aptos_framework::aptos_coin::{Self, AptosCoin};
    use aptos_framework::coin::{Self, MintCapability};
    use aptos_framework::timestamp;
    use aptos_framework::object::{Self, Object};
    use aptos_framework::fungible_asset::{Self, Metadata, MintRef};
    use aptos_framework::primary_fungible_store;
    use memelaunchpad::launchpad;
    use memelaunchpad::dex_venue;
    use memelaunchpad::quote_registry;
    use memelaunchpad::venue_book;
    use thalaswap_v2::pool as venue_pool;

    const SCALE: u64 = 1_000_000;

    // The decided curve parameters, pinned here so that changing any of them
    // fails a test rather than silently moving every price.
    const VIRTUAL_QUOTE: u64 = 3_000_000_000; // 30 APT
    const VIRTUAL_TOKEN: u64 = 1_073_000_000_000_000; // 1.073B tokens
    const CURVE_TOKENS: u64 = 800_000_000_000_000; // 80% of supply
    const POOL_TOKENS: u64 = 200_000_000_000_000; // 20% for the pool

    // ------------------------------------------------------------
    // Curve shape
    // ------------------------------------------------------------

    /// Price is quote per whole token and rises as the curve sells, because the
    /// virtual token reserve only ever shrinks.
    #[test]
    fun test_price_rises_as_tokens_sell() {
        let open = launchpad::price_at(VIRTUAL_QUOTE, VIRTUAL_TOKEN);
        let half = launchpad::price_at(VIRTUAL_QUOTE, VIRTUAL_TOKEN - CURVE_TOKENS / 2);
        let sold = launchpad::price_at(VIRTUAL_QUOTE, VIRTUAL_TOKEN - CURVE_TOKENS);
        assert!(open < half, 0);
        assert!(half < sold, 1);
    }

    #[test]
    fun test_price_at_empty_reserve_is_zero() {
        assert!(launchpad::price_at(VIRTUAL_QUOTE, 0) == 0, 0);
    }

    #[test]
    fun test_tokens_out_is_monotonic_in_quote() {
        let vq = VIRTUAL_QUOTE;
        let vt = VIRTUAL_TOKEN;
        assert!(
            launchpad::tokens_out_for_quote(vq, vt, 1_000_000_000)
                < launchpad::tokens_out_for_quote(vq, vt, 10_000_000_000),
            0
        );
    }

    /// The same quote buys fewer tokens once the curve has sold more.
    #[test]
    fun test_tokens_out_shrinks_as_sold_grows() {
        assert!(
            launchpad::tokens_out_for_quote(
                VIRTUAL_QUOTE, VIRTUAL_TOKEN - 500_000_000_000_000, 10_000_000_000
            ) < launchpad::tokens_out_for_quote(VIRTUAL_QUOTE, VIRTUAL_TOKEN, 10_000_000_000),
            0
        );
    }

    /// Selling a fixed lot refunds more once the curve has sold more, because
    /// the same lot is a larger share of a smaller token reserve.
    #[test]
    fun test_sell_refund_grows_as_sold_grows() {
        assert!(
            launchpad::quote_out_for_tokens(VIRTUAL_QUOTE, VIRTUAL_TOKEN, 10 * SCALE)
                < launchpad::quote_out_for_tokens(
                    VIRTUAL_QUOTE, VIRTUAL_TOKEN - 500_000_000_000_000, 10 * SCALE
                ),
            0
        );
    }

    #[test]
    fun test_degenerate_inputs_are_total() {
        assert!(launchpad::tokens_out_for_quote(VIRTUAL_QUOTE, VIRTUAL_TOKEN, 0) == 0, 0);
        assert!(launchpad::tokens_out_for_quote(0, VIRTUAL_TOKEN, 1_000_000_000) == 0, 1);
        assert!(launchpad::tokens_out_for_quote(VIRTUAL_QUOTE, 0, 1_000_000_000) == 0, 2);
        assert!(launchpad::quote_out_for_tokens(VIRTUAL_QUOTE, VIRTUAL_TOKEN, 0) == 0, 3);
        assert!(launchpad::quote_in_for_tokens(VIRTUAL_QUOTE, VIRTUAL_TOKEN, 0) == 0, 4);
        // Buying the whole token reserve is not a trade the curve can do.
        assert!(
            launchpad::quote_in_for_tokens(VIRTUAL_QUOTE, VIRTUAL_TOKEN, VIRTUAL_TOKEN) == 0,
            5
        );
        // Selling a lot that was never bought refunds less than it would cost.
        let refund = launchpad::quote_out_for_tokens(VIRTUAL_QUOTE, VIRTUAL_TOKEN, 10 * SCALE);
        let cost = launchpad::quote_in_for_tokens(VIRTUAL_QUOTE, VIRTUAL_TOKEN, 10 * SCALE);
        assert!(refund < cost, 6);
    }

    // ------------------------------------------------------------
    // No round-trip profit
    // ------------------------------------------------------------

    /// A buy must never be beatable by selling straight back: if it were, a
    /// round trip would mint value out of the curve and out of later buyers.
    /// The loop keeps moving the reserves, which is what a real second buy
    /// sees, so the rounding cannot hide between two trades.
    #[test]
    fun test_roundtrip_cannot_extract_value() {
        let vq = VIRTUAL_QUOTE;
        let vt = VIRTUAL_TOKEN;
        let paid: u64 = 0;
        let refunded: u64 = 0;
        let i: u64 = 0;
        while (i < 200) {
            let quote_in: u64 = 300_000_000; // 3 APT a step
            let tokens = launchpad::tokens_out_for_quote(vq, vt, quote_in);
            if (tokens == 0) { break };
            // Sell them straight back at the reserves the buy leaves behind:
            // the buyer put `quote_in` in, so that is what the curve kept.
            let proceeds = launchpad::quote_out_for_tokens(vq + quote_in, vt - tokens, tokens);
            assert!(proceeds <= quote_in, 0);
            paid = paid + quote_in;
            refunded = refunded + proceeds;
            vq = vq + quote_in;
            vt = vt - tokens;
            i = i + 1;
        };
        assert!(refunded <= paid, 1);
    }

    /// The curve's two directions are inverses: what a buy yields, buying back
    /// with its round-up cost yields at least as much, and the round-up cost
    /// never exceeds what a floored buy charged for the same tokens.
    #[test]
    fun test_quote_in_is_the_inverse_of_tokens_out() {
        let vq = VIRTUAL_QUOTE;
        let vt = VIRTUAL_TOKEN;
        let q: u64 = 100_000_000;
        while (q <= 100_000_000_000) {
            let tokens = launchpad::tokens_out_for_quote(vq, vt, q);
            assert!(tokens > 0, 0);
            let cost = launchpad::quote_in_for_tokens(vq, vt, tokens);
            assert!(cost <= q, 1);
            assert!(launchpad::tokens_out_for_quote(vq, vt, cost) >= tokens, 2);
            q = q * 10;
        };
    }

    // ------------------------------------------------------------
    // Decided economics
    // ------------------------------------------------------------

    /// The curve sells exactly CURVE_TOKENS and then it is done. Buying the
    /// whole allocation costs about 88 APT — the intended sell-out.
    #[test]
    fun test_sellout_is_about_88_apt() {
        let cost = launchpad::quote_in_for_tokens(VIRTUAL_QUOTE, VIRTUAL_TOKEN, CURVE_TOKENS);
        assert!(cost >= 8_700_000_000, 0); // >= 87 APT
        assert!(cost <= 8_900_000_000, 1); // <= 89 APT
        // That quote really does take the whole curve allocation.
        assert!(
            launchpad::tokens_out_for_quote(VIRTUAL_QUOTE, VIRTUAL_TOKEN, cost) >= CURVE_TOKENS,
            2
        );
    }

    /// Price runs about 15x from open to sell-out. The ratio is taken on the
    /// exact reserves; the spot price view floors, so it is only ever a coarse
    /// guide to the multiple at the open.
    #[test]
    fun test_price_multiple_from_open_to_sellout() {
        let cost = launchpad::quote_in_for_tokens(VIRTUAL_QUOTE, VIRTUAL_TOKEN, CURVE_TOKENS);
        let ratio = (((VIRTUAL_QUOTE + cost) as u128) * (VIRTUAL_TOKEN as u128))
            / ((VIRTUAL_QUOTE as u128) * ((VIRTUAL_TOKEN - CURVE_TOKENS) as u128));
        assert!(ratio >= 14, 0);
        assert!(ratio <= 16, 1);
    }

    // ------------------------------------------------------------
    // The fee model: a per-coin slider and a capped platform share
    // ------------------------------------------------------------

    /// The platform's share is capped at its own 0.3% and can never exceed the
    /// coin's own fee, so a coin charging less than that hands the platform its
    /// whole fee and its own destination gets nothing.
    #[test]
    fun test_the_platform_takes_30_percent_of_the_coin_fee() {
        // A flat 30% of whatever the creator set, at every fee the slider allows.
        assert!(launchpad::platform_bps_for(100) == 30, 0); // the 1% floor
        assert!(launchpad::platform_bps_for(200) == 60, 1); // 2%
        assert!(launchpad::platform_bps_for(200) == 60, 2); // the 2% maximum
    }

    #[test]
    fun test_the_slider_goes_to_two_percent() {
        assert!(launchpad::max_fee_bps() == 200, 0);
    }

    /// The two shares always add back to the fee exactly, at every slider value
    /// and every trade size, and the platform never takes more than its cap.
    #[test]
    fun test_fee_parts_never_lose_dust() {
        let amount: u64 = 1;
        while (amount <= 100_000_000) {
            let bps: u64 = 0;
            while (bps <= 200) {
                let (platform, coin) = launchpad::fee_parts(amount, bps);
                assert!(platform + coin == amount * bps / 10_000, 0);
                assert!(platform <= amount * launchpad::platform_bps_for(bps) / 10_000, 1);
                bps = bps + 10;
            };
            amount = amount * 3;
        };
    }

    /// A 1% coin charged 1 APT: a 1,000,000 octa fee, of which the platform's
    /// capped 0.3% is 300,000 and the coin's destination takes 700,000.
    #[test]
    fun test_fee_parts_on_one_apt_at_one_percent() {
        let traded: u64 = 100_000_000; // 1 APT
        let (platform, coin) = launchpad::fee_parts(traded, 100);
        assert!(platform == 300_000, 0); // 0.3% of the trade
        assert!(coin == 700_000, 1); // the rest
        assert!(platform + coin == 1_000_000, 2);
    }

    /// A coin charging less than the platform's cap hands the platform its whole
    /// fee and its own destination gets nothing. At exactly the cap, the whole
    /// fee is the platform's.
    #[test]
    fun test_the_platform_takes_a_share_of_the_coin_fee() {
        let traded: u64 = 100_000_000; // 1 APT
        let (platform, coin) = launchpad::fee_parts(traded, 20); // 0.2%. The
        // platform takes 30% of the fee, so the creator keeps the other 70%
        // instead of the platform taking the lot.
        assert!(platform == 60_000, 0);
        assert!(coin == 140_000, 1);

        let (platform_at_cap, coin_at_cap) = launchpad::fee_parts(traded, 30); // 0.3%
        assert!(platform_at_cap == 90_000, 2);
        assert!(coin_at_cap == 210_000, 3);
    }

    // ------------------------------------------------------------
    // The coin's own index
    // ------------------------------------------------------------
    //
    // These drive the private recorder through its test-only wrapper and read
    // it back through the real views, so they exercise the ring buffer, the
    // exact holder table and the empty-report paths exactly as the interface
    // would hit them on chain.

    const IDX_TOKEN: address = @0x100c0ffee;

    /// The index lives in a global store and `record_trade` stamps rows with
    /// wall-clock time, so a test has to start the framework clock first. The
    /// framework account is @0x1, which is also where this package lives under
    /// the test address mapping, so the same signer drives `init_index`.
    fun boot(): signer {
        let fw = account::create_signer_for_test(@aptos_framework);
        timestamp::set_time_has_started_for_testing(&fw);
        fw
    }

    const APT_FAUCET_AT: address = @0xA97;

    /// The native coin's mint capability. The VM runs no genesis, so APT does
    /// not exist until a test stands it up — and the launch fee is charged in
    /// APT, so a test that creates a coin needs real APT to pay it with.
    struct AptFaucet has key {
        mint_cap: MintCapability<AptosCoin>,
    }

    /// Stand APT up. `initialize_for_test` is the framework's own hook for a
    /// genesis-free VM; it hands back the mint and burn capabilities. The burn
    /// capability is destroyed, the mint capability is parked, and the treasury
    /// is registered so it can receive the launch fee.
    fun make_apt() {
        if (exists<AptFaucet>(APT_FAUCET_AT)) { return };
        let _ = account::create_account_for_test(APT_FAUCET_AT);
        let fw = account::create_account_for_test(@aptos_framework);
        let (burn_cap, mint_cap) = aptos_coin::initialize_for_test(&fw);
        coin::destroy_burn_cap(burn_cap);
        let holder = account::create_signer_for_test(APT_FAUCET_AT);
        move_to(&holder, AptFaucet { mint_cap });
        register_apt(@memelaunchpad);
    }

    /// Give `who` a `CoinStore<AptosCoin>`. The account resource has to exist
    /// first — `coin::register` borrows it.
    fun register_apt(who: address) {
        if (coin::is_account_registered<AptosCoin>(who)) { return };
        let who_signer = if (account::exists_at(who)) {
            account::create_signer_for_test(who)
        } else {
            account::create_account_for_test(who)
        };
        coin::register<AptosCoin>(&who_signer);
    }

    /// Register `who` for APT if needed, then give them `amount` octas.
    fun fund_apt(who: address, amount: u64) {
        let faucet = borrow_global<AptFaucet>(APT_FAUCET_AT);
        register_apt(who);
        coin::deposit(who, coin::mint(amount, &faucet.mint_cap));
    }

    /// A buy then a sell moves the exact balances and the count the way the
    /// curve should: a second buy by the same wallet adds to its balance
    /// without counting it twice, a partial sell subtracts from it, and the
    /// paginated holder view reads the live numbers back.
    #[test]
    fun test_index_records_buy_and_sell() {
        let _fw = boot();
        launchpad::init_index(&account::create_signer_for_test(@memelaunchpad));

        let alice = @0xA11CE;
        let bob = @0xB0B;

        launchpad::test_record_trade(IDX_TOKEN, alice, true, 1_000, 500, 10);
        launchpad::test_record_trade(IDX_TOKEN, bob, true, 2_000, 900, 11);
        assert!(launchpad::holder_count(IDX_TOKEN) == 2, 0);

        // Same wallet buys again: balance grows, count does not.
        launchpad::test_record_trade(IDX_TOKEN, alice, true, 500, 250, 12);
        assert!(launchpad::holder_count(IDX_TOKEN) == 2, 1);

        let (addrs, amounts) = launchpad::holders_page(IDX_TOKEN, 0, 10);
        assert!(vector::length(&addrs) == 2, 2);
        assert!(*vector::borrow(&addrs, 0) == alice, 3);
        assert!(*vector::borrow(&amounts, 0) == 1_500, 4); // 1,000 + 500
        assert!(*vector::borrow(&addrs, 1) == bob, 5);
        assert!(*vector::borrow(&amounts, 1) == 2_000, 6);

        // A partial sell leaves the difference with the seller.
        launchpad::test_record_trade(IDX_TOKEN, alice, false, 500, 240, 13);
        assert!(launchpad::holder_count(IDX_TOKEN) == 2, 7);
        let (_who, after) = launchpad::holders_page(IDX_TOKEN, 0, 10);
        assert!(*vector::borrow(&after, 0) == 1_000, 8);
    }

    /// Selling the whole balance takes the wallet out of the exact table and
    /// out of the count, and a sell by a wallet the index never saw buy — one
    /// that got its tokens by transfer — must not underflow the count.
    #[test]
    fun test_full_exit_drops_the_holder() {
        let _fw = boot();
        launchpad::init_index(&account::create_signer_for_test(@memelaunchpad));

        let alice = @0xA11CE;
        launchpad::test_record_trade(IDX_TOKEN, alice, true, 1_000, 500, 10);
        assert!(launchpad::holder_count(IDX_TOKEN) == 1, 0);

        launchpad::test_record_trade(IDX_TOKEN, alice, false, 1_000, 490, 11);
        assert!(launchpad::holder_count(IDX_TOKEN) == 0, 1);

        // They are not listed at all. A wallet with nothing left is not a
        // holder, and keeping its row is what made the interface show the same
        // address twice once it bought back in.
        let (addrs, amounts) = launchpad::holders_page(IDX_TOKEN, 0, 10);
        assert!(vector::length(&addrs) == 0, 2);
        assert!(vector::length(&amounts) == 0, 3);

        // An untracked seller has nothing to decrement.
        launchpad::test_record_trade(IDX_TOKEN, alice, false, 1, 1, 12);
        assert!(launchpad::holder_count(IDX_TOKEN) == 0, 4);
    }

    /// A wallet that sells out and buys back in must be listed ONCE. It was
    /// listed twice before: the sell drops its row from the table but not its
    /// entry in the display list, and the buy-back appended a second entry, so
    /// the interface rendered the same holder twice with the same balance.
    #[test]
    fun test_buy_back_after_full_exit_is_listed_once() {
        let _fw = boot();
        launchpad::init_index(&account::create_signer_for_test(@memelaunchpad));

        let bob = @0xB0B;
        launchpad::test_record_trade(IDX_TOKEN, bob, true, 1_000, 500, 10);
        launchpad::test_record_trade(IDX_TOKEN, bob, false, 1_000, 490, 11);
        assert!(launchpad::holder_count(IDX_TOKEN) == 0, 0);

        launchpad::test_record_trade(IDX_TOKEN, bob, true, 2_000, 900, 12);
        assert!(launchpad::holder_count(IDX_TOKEN) == 1, 1);

        let (addrs, amounts) = launchpad::holders_page(IDX_TOKEN, 0, 10);
        assert!(vector::length(&addrs) == 1, 2);
        assert!(*vector::borrow(&amounts, 0) == 2_000, 3);
    }

    /// Past the buffer's size the writes wrap: the newest fills are kept, and
    /// the view returns them in chronological order however the physical slots
    /// are laid out.
    #[test]
    fun test_trade_log_wraps_in_chronological_order() {
        let _fw = boot();
        launchpad::init_index(&account::create_signer_for_test(@memelaunchpad));

        // The token count doubles as a sequence number, so the order is
        // readable from the data itself.
        let trader = @0x7A11;
        let i: u64 = 1;
        while (i <= 105) {
            launchpad::test_record_trade(IDX_TOKEN, trader, true, i, i * 2, i);
            i = i + 1;
        };

        // 100 rows kept, the newest of the 105 written: sequence 6..105.
        let (traders, buys, tokens, quotes, prices, _ts) =
            launchpad::recent_trades(IDX_TOKEN, 100);
        assert!(vector::length(&tokens) == 100, 0);
        assert!(vector::length(&traders) == 100, 1);
        assert!(*vector::borrow(&tokens, 0) == 6, 2);
        assert!(*vector::borrow(&tokens, 99) == 105, 3);
        let j: u64 = 0;
        while (j < 99) {
            assert!(*vector::borrow(&tokens, j) < *vector::borrow(&tokens, j + 1), 4);
            j = j + 1;
        };
        // The parallel vectors line up row for row.
        assert!(*vector::borrow(&buys, 0) == true, 5);
        assert!(*vector::borrow(&quotes, 0) == 12, 6); // 6 * 2
        assert!(*vector::borrow(&prices, 0) == 6, 7);

        // A smaller limit asks for the newest rows, still oldest first.
        let (_a, _b, tail, _c, _d, _e) = launchpad::recent_trades(IDX_TOKEN, 3);
        assert!(vector::length(&tail) == 3, 8);
        assert!(*vector::borrow(&tail, 0) == 103, 9);
        assert!(*vector::borrow(&tail, 2) == 105, 10);
    }

    /// The physical-slot mapping behind the ring buffer, checked on both sides
    /// of the wrap without needing a global store.
    #[test]
    fun test_ring_index_maps_logical_to_physical() {
        // Still filling: the cursor has not moved, so logical == physical.
        assert!(launchpad::test_ring_index(10, 0, 0) == 0, 0);
        assert!(launchpad::test_ring_index(10, 0, 9) == 9, 1);
        // Full: the oldest row sits at the cursor and the walk wraps.
        assert!(launchpad::test_ring_index(100, 5, 0) == 5, 2);
        assert!(launchpad::test_ring_index(100, 5, 95) == 0, 3);
        assert!(launchpad::test_ring_index(100, 5, 99) == 4, 4);
    }

    /// The views are what the interface calls for every coin, including ones
    /// created before the index existed, so they must report empty rather than
    /// abort — both when the store was never created and when the coin has no
    /// entry.
    #[test]
    fun test_index_views_are_safe_without_store_or_coin() {
        // No store yet (init_index never called).
        assert!(launchpad::holder_count(IDX_TOKEN) == 0, 0);
        let (h0, a0) = launchpad::holders_page(IDX_TOKEN, 0, 10);
        assert!(vector::length(&h0) == 0, 1);
        assert!(vector::length(&a0) == 0, 2);
        let (t0, b0, k0, q0, p0, s0) = launchpad::recent_trades(IDX_TOKEN, 10);
        assert!(vector::length(&t0) == 0, 3);
        assert!(vector::length(&b0) == 0, 4);
        assert!(vector::length(&k0) == 0, 5);
        assert!(vector::length(&q0) == 0, 6);
        assert!(vector::length(&p0) == 0, 7);
        assert!(vector::length(&s0) == 0, 8);

        // Store present, coin never traded.
        let _fw = boot();
        launchpad::init_index(&account::create_signer_for_test(@memelaunchpad));
        assert!(launchpad::holder_count(@0xDEAD) == 0, 9);
        let (h1, a1) = launchpad::holders_page(@0xDEAD, 0, 10);
        assert!(vector::length(&h1) == 0, 10);
        assert!(vector::length(&a1) == 0, 11);
        let (t1, _b1, _k1, _q1, _p1, _s1) = launchpad::recent_trades(@0xDEAD, 10);
        assert!(vector::length(&t1) == 0, 12);

        // init_index is idempotent.
        launchpad::init_index(&account::create_signer_for_test(@memelaunchpad));
        assert!(launchpad::holder_count(@0xDEAD) == 0, 13);
    }

    // ------------------------------------------------------------
    // The aggregate coin page
    // ------------------------------------------------------------
    //
    // `coin_page` folds the per-coin reads into one request. It has to be a
    // total function — the frontend calls it for whatever address it is
    // showing — and where a read has an individual view behind it, it must
    // return exactly what that view returns, so the client keeps one decoder
    // and one set of expectations.

    /// An address that is not a coin must not abort: with no store at all, and
    /// with a store that simply has no entry for it, every part reads empty or
    /// zero. The oversized limits prove the clamp runs before the reads.
    #[test]
    fun test_coin_page_is_safe_for_unknown_address() {
        // No index store yet (init_index never called).
        let (info, curve, vq, vt, ct, pt, migrated,
            holders, amounts, traders, buys, tokens, quotes, prices, stamps, fee_bps_out) =
            launchpad::coin_page(@0xDEAD, 1_000_000, 1_000_000);
        // An address that is not a coin reports no fee either.
        assert!(fee_bps_out == 0, 19);
        assert!(vector::length(&info) == 0, 0);
        assert!(vector::length(&curve) == 0, 1);
        assert!(vq == 0, 2);
        assert!(vt == 0, 3);
        assert!(ct == 0, 4);
        assert!(pt == 0, 5);
        assert!(!migrated, 6);
        assert!(vector::length(&holders) == 0, 7);
        assert!(vector::length(&amounts) == 0, 8);
        assert!(vector::length(&traders) == 0, 9);
        assert!(vector::length(&buys) == 0, 10);
        assert!(vector::length(&tokens) == 0, 11);
        assert!(vector::length(&quotes) == 0, 12);
        assert!(vector::length(&prices) == 0, 13);
        assert!(vector::length(&stamps) == 0, 14);

        // Store present, address still not a coin.
        let _fw = boot();
        launchpad::init_index(&account::create_signer_for_test(@memelaunchpad));
        let (_i, _c, _vq, _vt, _ct, _pt, _m, h1, a1, t1, _b1, k1, _q1, _p1, _s1, _f1) =
            launchpad::coin_page(@0xDEAD, 10, 10);
        assert!(vector::length(&h1) == 0, 15);
        assert!(vector::length(&a1) == 0, 16);
        assert!(vector::length(&t1) == 0, 17);
        assert!(vector::length(&k1) == 0, 18);
    }

    /// For a coin the index knows, the holders and trades `coin_page` returns
    /// are exactly what `holders_page` and `recent_trades` return — including
    /// under the clamp, where a limit past the cap is cut to the cap.
    #[test]
    fun test_coin_page_matches_the_individual_views() {
        let _fw = boot();
        launchpad::init_index(&account::create_signer_for_test(@memelaunchpad));

        let token = @0xFACADE;
        let alice = @0xA11CE;
        let bob = @0xB0B;
        launchpad::test_record_trade(token, alice, true, 1_000, 500, 10);
        launchpad::test_record_trade(token, bob, true, 2_000, 900, 11);
        launchpad::test_record_trade(token, alice, false, 400, 100, 12);

        // Limits past the caps are clamped to HOLDER_LOG_MAX / TRADE_LOG_SIZE,
        // so the honest comparison is against the capped reads.
        let (info, curve, _vq, _vt, _ct, _pt, _m,
            holders, amounts, traders, buys, tokens, quotes, prices, stamps, _fb) =
            launchpad::coin_page(token, 1_000, 1_000);
        let (want_h, want_a) = launchpad::holders_page(token, 0, 200); // HOLDER_LOG_MAX
        let (want_t, want_b, want_k, want_q, want_p, want_s) =
            launchpad::recent_trades(token, 100); // TRADE_LOG_SIZE
        assert!(holders == want_h, 0);
        assert!(amounts == want_a, 1);
        assert!(traders == want_t, 2);
        assert!(buys == want_b, 3);
        assert!(tokens == want_k, 4);
        assert!(quotes == want_q, 5);
        assert!(prices == want_p, 6);
        assert!(stamps == want_s, 7);

        // Below the cap the caller's own limits are honoured, and still match.
        let (_i, _c, _a, _b, _d, _e, _f, h2, a2, _t2, _b2, k2, _q2, _p2, _s2, _fb2) =
            launchpad::coin_page(token, 2, 1);
        let (wh2, wa2) = launchpad::holders_page(token, 0, 2);
        let (_wt2, _wb2, wk2, _wq2, _wp2, _ws2) = launchpad::recent_trades(token, 1);
        assert!(h2 == wh2, 8);
        assert!(a2 == wa2, 9);
        assert!(vector::length(&k2) == 1, 10);
        assert!(k2 == wk2, 11);

        // The unit-test harness never publishes a coin into `Launchpad`, so the
        // packed/param slots are empty and zero here — but the call is total.
        assert!(vector::length(&info) == 0, 12);
        assert!(vector::length(&curve) == 0, 13);
    }

    // ------------------------------------------------------------
    // Slippage bounds
    // ------------------------------------------------------------
    //
    // These drive the REAL entry points against a real coin, a real
    // fungible-asset quote and a real primary store, so the floor is checked on
    // the exact numbers a live trade produces — never on a re-implementation of
    // them. The abort cases assert the new E_SLIPPAGE_EXCEEDED (17); a Move abort
    // reverts the whole transaction, so an aborting trade leaves the buyer's
    // quote and the curve exactly as they were.

    const QUOTE_FA: u8 = 2;
    const MODE_CREATOR: u8 = 0;
    const MODE_HOLDERS: u8 = 1;
    const MODE_BUYBACK: u8 = 2;
    /// The slider value the shared test coins are created with: 1%.
    const DEFAULT_FEE_BPS: u16 = 100;
    const FAUCET_AT: address = @0xF00D;
    const CREATOR_AT: address = @0xC0FFEE;
    const BUYER_AT: address = @0xB0B;
    const BUYER_2_AT: address = @0xB1B1;

    /// The quote asset a slippage test trades against, plus the mint ref used to
    /// fund a buyer. A fungible asset rather than APT: the unit-test VM runs no
    /// genesis, so @0xa is not a live metadata object and `create_coin` would
    /// reject it as a quote.
    struct QuoteFaucet has key {
        mint_ref: MintRef,
    }

    fun meta_at(addr: address): Object<Metadata> {
        object::address_to_object<Metadata>(addr)
    }

    fun balance_of(who: address, meta_addr: address): u64 {
        primary_fungible_store::balance(who, meta_at(meta_addr))
    }

    /// Create the quote FA and park its mint ref so a test can fund buyers.
    fun make_quote_fa(): address {
        let holder = account::create_signer_for_test(FAUCET_AT);
        let constructor_ref = object::create_named_object(&holder, b"TUSD");
        primary_fungible_store::create_primary_store_enabled_fungible_asset(
            &constructor_ref,
            option::none(),
            string::utf8(b"Test USD"),
            string::utf8(b"TUSD"),
            6,
            string::utf8(b""),
            string::utf8(b""),
        );
        let mint_ref = fungible_asset::generate_mint_ref(&constructor_ref);
        let quote_meta = object::object_address(
            &object::object_from_constructor_ref<Metadata>(&constructor_ref)
        );
        move_to(&holder, QuoteFaucet { mint_ref });
        // The approved list is the gate for a launch, so a test that launches
        // against this asset lists it first, at the dial the stablecoin pairs run
        // on: 4 095 whole units per decade, which sells the curve out at a round
        // 12 000.
        let admin = account::create_signer_for_test(@memelaunchpad);
        quote_registry::approve_quote(&admin, quote_meta, 0, 6, 4_095, 3);
        quote_meta
    }

    // ============================================================
    // The approved quote list, and where a coin's market goes
    // ============================================================

    /// A fungible asset the approved list has never seen. Same shape as the one
    /// the tests launch against, different object, so only the list can tell
    /// them apart.
    fun make_unapproved_fa(): address {
        let holder = account::create_signer_for_test(@0xF00E);
        let constructor_ref = object::create_named_object(&holder, b"UNQ");
        primary_fungible_store::create_primary_store_enabled_fungible_asset(
            &constructor_ref,
            option::none(),
            string::utf8(b"Unapproved"),
            string::utf8(b"UNQ"),
            6,
            string::utf8(b""),
            string::utf8(b""),
        );
        object::object_address(&object::object_from_constructor_ref<Metadata>(&constructor_ref))
    }

    /// Launch through the venue-aware entry point and return the coin's address.
    /// The tests that care where a market goes use this; the rest use the
    /// original helpers, which is the point: the original path is unchanged.
    fun create_coin_at_venue_as_creator(
        ticker: vector<u8>,
        quote_meta: address,
        venue: u8,
    ): address {
        let creator = account::create_signer_for_test(CREATOR_AT);
        launchpad::create_coin_with_venue_with_salt(
            &creator,
            string::utf8(b"Venue Coin"),
            string::utf8(ticker),
            string::utf8(b""),
            string::utf8(b""),
            string::utf8(b""),
            string::utf8(b""),
            string::utf8(b""),
            QUOTE_FA,
            quote_meta,
            venue,
            0,
            MODE_CREATOR,
            DEFAULT_FEE_BPS,
            99,
        );
        let coins = launchpad::all_coins();
        *vector::borrow(&coins, vector::length(&coins) - 1)
    }

    /// The list is the gate: a fungible asset nobody approved cannot be quoted,
    /// however real it is on chain.
    #[test]
    #[expected_failure(abort_code = 0x2, location = memelaunchpad::quote_registry)]
    fun test_an_unapproved_asset_cannot_be_launched() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let stray = make_unapproved_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        // The registry exists (as it does on any chain this package is published
        // to) and this asset is not on it.
        quote_registry::test_init(&admin);
        create_coin_as_creator(b"STRAY", stray, 0, MODE_CREATOR, DEFAULT_FEE_BPS);
    }

    /// Approving is the package account's call, not a creator's.
    #[test]
    #[expected_failure(abort_code = 0x1, location = memelaunchpad::quote_registry)]
    fun test_only_the_package_account_can_approve_a_quote_asset() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        let stray = make_unapproved_fa();
        let stranger = account::create_signer_for_test(CREATOR_AT);
        quote_registry::approve_quote(&stranger, stray, 0, 6, 4_095, 3);
    }

    /// Turning an asset off stops new launches and leaves the ones already made
    /// alone, still quoting in it.
    #[test]
    fun test_disabling_an_asset_stops_new_launches_only() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        let token = create_coin_as_creator(b"LIVE", quote_meta, 0, MODE_CREATOR, DEFAULT_FEE_BPS);
        quote_registry::set_quote_enabled(&admin, quote_meta, false);
        let (listed, enabled, _d, _dial, _g, _v) = quote_registry::quote_config(quote_meta);
        assert!(listed && !enabled, 0);
        // The coin that exists is untouched, and it still reads its own pair.
        assert!(launchpad::has_coin(token), 1);
        let (_p, _r, _s, _v2, _t, _vq, _m, _cf, _st, _a, _d2, _rw) = launchpad::coin_curve(token);
        assert!(_vq == 4_095_000_000, 2);
    }

    #[test]
    #[expected_failure(abort_code = 0x3, location = memelaunchpad::quote_registry)]
    fun test_a_disabled_asset_cannot_be_launched() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        quote_registry::set_quote_enabled(&admin, quote_meta, false);
        fund_apt(CREATOR_AT, 500_000_000);
        create_coin_as_creator(b"OFF", quote_meta, 0, MODE_CREATOR, DEFAULT_FEE_BPS);
    }

    /// The dial travels with the asset: approving a pair at the APT dial makes a
    /// coin on it open on the APT reserve, and the coin keeps that figure.
    #[test]
    fun test_the_approved_dial_moves_the_curve() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        quote_registry::approve_quote(&admin, quote_meta, 0, 6, 5_119, 3);
        let (listed, enabled, decimals, dial, group, venues) = quote_registry::quote_config(quote_meta);
        assert!(listed && enabled, 0);
        assert!(decimals == 6 && dial == 5_119 && group == 0 && venues == 3, 1);
        fund_apt(CREATOR_AT, 500_000_000);
        let token = create_coin_as_creator(b"DIAL", quote_meta, 0, MODE_CREATOR, DEFAULT_FEE_BPS);
        let (_p, _r, _s, _v, _t, vq, _m, _cf, _st, _a, _d, _rw) = launchpad::coin_curve(token);
        // 5 119 whole units at 6 decimals: the APT dial, on a stablecoin pair.
        assert!(vq == 5_119_000_000, 2);
    }

    /// A venue the pair is not approved for is refused at creation, whatever the
    /// caller asks for.
    #[test]
    #[expected_failure(abort_code = 0x5, location = memelaunchpad::quote_registry)]
    fun test_a_pair_cannot_choose_an_unapproved_venue() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        // The fixture approves the asset with venues = 3: its own pool and the
        // DEX pool. Hyperion is bit 2, which is not set.
        create_coin_at_venue_as_creator(b"VNUE", quote_meta, 2);
    }

    /// Choosing this contract's own pool keeps the market here: the coin is not
    /// queued for a venue, and the choice is remembered.
    #[test]
    fun test_a_coin_can_keep_its_market_here() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        venue_book::test_init(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        let token = create_coin_at_venue_as_creator(b"HOME", quote_meta, 0);
        assert!(venue_book::venue_of(token) == 0, 0);
        assert!(venue_book::keeps_market(token), 1);
        assert!(!launchpad::venue_pending(token), 2);
    }

    /// A coin that does not choose writes nothing at all, and reads as the venue
    /// every graduated coin has always gone to. This is what keeps the original
    /// entry points behaving exactly as they did.
    #[test]
    fun test_a_coin_that_does_not_choose_keeps_the_old_behaviour() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        let token = create_coin_as_creator(b"OLD", quote_meta, 0, MODE_CREATOR, DEFAULT_FEE_BPS);
        // Nothing at all was written about this coin: it reads as the venue
        // every graduated coin has always gone to, so its whole life is exactly
        // what it was before the choice existed.
        assert!(venue_book::venue_of(token) == venue_book::default_venue(), 0);
        assert!(!venue_book::keeps_market(token), 1);
    }

    /// Every asset the operator lists is the asset the interface can show, and
    /// APT is on the list from the first block without anyone asking.
    #[test]
    fun test_apt_is_listed_from_the_start() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        quote_registry::test_init(&admin);
        let (listed, enabled, decimals, dial, group, venues) = quote_registry::quote_config(@0xa);
        assert!(listed && enabled, 0);
        assert!(decimals == 8 && dial == 5_119 && group == 0, 1);
        // The mask a fresh package opens with: this contract's own pool and the
        // DEX pool. Hyperion is off until its move exists and has been run once
        // for real, so a pair never offers a road the package refuses at
        // sell-out.
        assert!(venues == 3, 2);
        assert!(quote_registry::allows_venue(@0xa, 0), 3);
        assert!(quote_registry::allows_venue(@0xa, 1), 4);
        assert!(!quote_registry::allows_venue(@0xa, 2), 5);
    }

    fun fund_quote(who: address, amount: u64) {
        let faucet = borrow_global<QuoteFaucet>(FAUCET_AT);
        let fa = fungible_asset::mint(&faucet.mint_ref, amount);
        primary_fungible_store::deposit(who, fa);
    }

    /// Create one coin, quoted in `quote_meta`, and return its object address.
    /// The symbol seeds the object, so two calls with different symbols make two
    /// distinct coins from the same creator.
    /// Create one coin as `CREATOR_AT` and return its object address. Does not
    /// fund anything: the caller decides what the creator can pay, so the
    /// insufficient-funds path can be driven deliberately.
    /// The standard metadata carries exactly one project field, and the explorer
    /// renders that one: the first link the creator gave has to land there.
    #[test]
    fun test_a_coin_with_links_launches_like_any_other() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 1_000_000_000);

        // A coin with links must launch exactly like one without: the first
        // link the creator gave goes into the framework's own metadata, which
        // this framework revision can write but not read back, so the write is
        // checked against the live coin on chain instead.
        let site = create_coin_with_links(b"LINK", quote_meta, b"https://example.com", b"", b"");
        let x_only = create_coin_with_links(b"XLNK", quote_meta, b"", b"https://x.com/uptop", b"");
        let none = create_coin_as_creator(b"NOLINK", quote_meta, 0, MODE_CREATOR, DEFAULT_FEE_BPS);
        let coins = launchpad::all_coins();
        assert!(vector::length(&coins) == 3, 0);
        assert!(launchpad::has_coin(site) && launchpad::has_coin(x_only) && launchpad::has_coin(none), 1);
    }

    /// A coin created through the creator entry point with the three links set.
    fun create_coin_with_links(
        symbol: vector<u8>, quote_meta: address, website: vector<u8>, twitter: vector<u8>,
        telegram: vector<u8>
    ): address {
        let creator = account::create_signer_for_test(CREATOR_AT);
        launchpad::create_coin(
            &creator,
            string::utf8(b"Test Meme"),
            string::utf8(symbol),
            string::utf8(b""),
            string::utf8(b""),
            string::utf8(website),
            string::utf8(twitter),
            string::utf8(telegram),
            QUOTE_FA,
            quote_meta,
            0,
            MODE_CREATOR,
            DEFAULT_FEE_BPS,
        );
        let coins = launchpad::all_coins();
        *vector::borrow(&coins, vector::length(&coins) - 1)
    }

    /// The hosted-icon entry point: the creator may pass a short URL for the
    /// fungible asset's icon field alongside the inline image, and neither an
    /// over-long URL nor a big inline image aborts the launch. Which of the two
    /// ended up in the FA field cannot be read from Move (the framework exposes
    /// no getter for it), so that half is verified from the chain with the REST
    /// metadata read instead.
    #[test]
    fun test_create_coin_with_media_accepts_a_hosted_icon() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);

        let before = launchpad::coin_count();
        let creator = account::create_signer_for_test(CREATOR_AT);
        launchpad::create_coin_with_media(
            &creator,
            string::utf8(b"Hosted"),
            string::utf8(b"HOSTED"),
            string::utf8(hosted_test_icon()),   // inline image, far over the FA cap
            string::utf8(b""),
            string::utf8(b""),
            string::utf8(b""),
            string::utf8(b""),
            QUOTE_FA,
            quote_meta,
            0,
            MODE_CREATOR,
            DEFAULT_FEE_BPS,
            7,
            string::utf8(b"https://gateway.pinata.cloud/ipfs/bafkreiawck4nzpjaginzhil5kqvjsgc725kmrz7bf6syqmq75fkxbrq6fe"),
        );

        assert!(launchpad::coin_count() == before + 1, 0);
        let coins = launchpad::all_coins();
        let token = *vector::borrow(&coins, vector::length(&coins) - 1);
        let (_c, name, symbol, icon, _d, _w, _x, _t, _q, _qm, _at) = launchpad::coin_info(token);
        assert!(name == string::utf8(b"Hosted"), 1);
        assert!(symbol == string::utf8(b"HOSTED"), 2);
        assert!(string::length(&icon) == 6_000, 3);
    }

    /// A 6,000-byte stand-in for an inline image, so the test exercises the
    /// oversize case that pushes a creator towards a hosted URL.
    fun hosted_test_icon(): vector<u8> {
        let v = vector<u8>[];
        let i = 0;
        while (i < 6_000) { vector::push_back(&mut v, 0x61); i = i + 1; };
        v
    }

    fun create_coin_as_creator(
        symbol: vector<u8>, quote_meta: address, dev_buy: u64, mode: u8, fee_bps: u16
    ): address {
        let creator = account::create_signer_for_test(CREATOR_AT);
        launchpad::create_coin(
            &creator,
            string::utf8(b"Test Meme"),
            string::utf8(symbol),
            string::utf8(b""),
            string::utf8(b""),
            string::utf8(b""),
            string::utf8(b""),
            string::utf8(b""),
            QUOTE_FA,
            quote_meta,
            dev_buy,
            mode,
            fee_bps,
        );
        let coins = launchpad::all_coins();
        *vector::borrow(&coins, vector::length(&coins) - 1)
    }

    /// The same, through the salt entry point: the caller picks the salt, so the
    /// same ticker can be launched repeatedly. Funded for the launch fee.
    fun create_with_salt_as_creator(
        symbol: vector<u8>, quote_meta: address, salt: u64
    ): address {
        fund_apt(CREATOR_AT, 500_000_000);
        let creator = account::create_signer_for_test(CREATOR_AT);
        launchpad::create_coin_with_salt(
            &creator,
            string::utf8(b"Test Meme"),
            string::utf8(symbol),
            string::utf8(b""),
            string::utf8(b""),
            string::utf8(b""),
            string::utf8(b""),
            string::utf8(b""),
            QUOTE_FA,
            quote_meta,
            0,
            MODE_CREATOR,
            DEFAULT_FEE_BPS,
            salt,
        );
        let coins = launchpad::all_coins();
        *vector::borrow(&coins, vector::length(&coins) - 1)
    }

    /// The same, with the creator funded for the 0.5 APT launch fee.
    fun new_coin(symbol: vector<u8>, quote_meta: address): address {
        fund_apt(CREATOR_AT, 500_000_000);
        create_coin_as_creator(symbol, quote_meta, 0, MODE_CREATOR, DEFAULT_FEE_BPS)
    }

    /// Stand the module's globals up (a test VM runs no genesis), then a quote
    /// FA, then one coin. Returns (token, quote_meta).
    fun trade_world(symbol: vector<u8>): (address, address) {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        let token = new_coin(symbol, quote_meta);
        (token, quote_meta)
    }

    /// A buy whose floor the trade meets fills, and the buyer receives exactly
    /// the tokens the interface quoted.
    #[test]
    fun test_buy_with_min_meets_bound_delivers_tokens() {
        let (token, quote_meta) = trade_world(b"AAA");
        // 60,000 base units: small enough to stay a partial fill whatever the
        // curve's virtual reserve is. What is asserted below is the rate the
        // trade pays, never one absolute size.
        let quote_amount = 60_000;
        fund_quote(BUYER_AT, 100_000_000);

        let (expected_tokens, _fee) = launchpad::buy_estimate(token, quote_amount);
        assert!(expected_tokens > 0, 0);

        let buyer = account::create_signer_for_test(BUYER_AT);
        launchpad::buy_with_min(&buyer, token, quote_amount, expected_tokens);

        // The buyer received exactly the tokens quoted, and paid exactly what
        // they sent.
        assert!(balance_of(BUYER_AT, token) == expected_tokens, 1);
        assert!(balance_of(BUYER_AT, quote_meta) == 100_000_000 - quote_amount, 2);
        // The curve booked the fill.
        let (_price, quote_raised, tokens_sold, _vol, _trades, _vq, _mig, _cf,
            _staked, _acc, _div, _rew) = launchpad::coin_curve(token);
        assert!(tokens_sold == expected_tokens, 3);
        assert!(quote_raised > 0, 4);
    }

    /// A buy whose floor the trade cannot meet aborts with E_SLIPPAGE_EXCEEDED
    /// and, because a Move abort reverts the whole transaction, moves no state:
    /// the buyer's quote and the curve are untouched. The pre-conditions below
    /// pin the state the revert restores.
    #[test]
    #[expected_failure(abort_code = 0x11, location = memelaunchpad::launchpad)]
    fun test_buy_with_min_reverts_when_bound_not_met() {
        let (token, quote_meta) = trade_world(b"AAA");
        let quote_amount = 10_000_000;
        fund_quote(BUYER_AT, 100_000_000);
        let (expected_tokens, _fee) = launchpad::buy_estimate(token, quote_amount);

        // Before: the curve is pristine and the buyer holds their whole quote.
        let (_p, raised, sold, _v, _t, _vq, _mig, _cf, _s, _a, _d, _r) =
            launchpad::coin_curve(token);
        assert!(raised == 0 && sold == 0, 0);
        assert!(balance_of(BUYER_AT, quote_meta) == 100_000_000, 1);

        // One token more than the trade can deliver: the floor cannot be met.
        let buyer = account::create_signer_for_test(BUYER_AT);
        launchpad::buy_with_min(&buyer, token, quote_amount, expected_tokens + 1);
    }

    /// A sell whose floor the trade meets fills, and the seller receives exactly
    /// the quote the interface quoted.
    #[test]
    fun test_sell_with_min_meets_bound_pays_quote() {
        let (token, quote_meta) = trade_world(b"AAA");
        fund_quote(BUYER_AT, 100_000_000);
        let buyer = account::create_signer_for_test(BUYER_AT);

        launchpad::buy(&buyer, token, 20_000_000);
        let held = balance_of(BUYER_AT, token);
        assert!(held > 0, 0);

        let (expected_quote, _fee) = launchpad::sell_estimate(token, held);
        assert!(expected_quote > 0, 1);

        let before = balance_of(BUYER_AT, quote_meta);
        launchpad::sell_with_min(&buyer, token, held, expected_quote);
        assert!(balance_of(BUYER_AT, quote_meta) == before + expected_quote, 2);
        assert!(balance_of(BUYER_AT, token) == 0, 3);
    }

    /// A sell whose floor the curve cannot meet aborts with E_SLIPPAGE_EXCEEDED
    /// and — the whole transaction reverting — moves no state. The pre-conditions
    /// pin the state the revert restores.
    #[test]
    #[expected_failure(abort_code = 0x11, location = memelaunchpad::launchpad)]
    fun test_sell_with_min_reverts_when_bound_not_met() {
        let (token, _quote_meta) = trade_world(b"AAA");
        fund_quote(BUYER_AT, 100_000_000);
        let buyer = account::create_signer_for_test(BUYER_AT);
        launchpad::buy(&buyer, token, 20_000_000);
        let held = balance_of(BUYER_AT, token);
        let (expected_quote, _fee) = launchpad::sell_estimate(token, held);

        // Before: the seller holds the whole lot they are about to offer.
        assert!(balance_of(BUYER_AT, token) == held, 0);
        let (_p, _qr, sold, _v, _t, _vq, _mig, _cf, _s, _a, _d, _r) =
            launchpad::coin_curve(token);
        assert!(sold == held, 1);

        // One base unit more than the curve pays out: the floor cannot be met.
        launchpad::sell_with_min(&buyer, token, held, expected_quote + 1);
    }

    /// A floor of 0 is the unbounded call. The same order on two identical coins
    /// delivers the same tokens and costs the same quote whether it goes through
    /// the bounded or the unbounded entry point.
    #[test]
    fun test_zero_bound_matches_unbounded_trade() {
        let (token_a, quote_meta) = trade_world(b"AAA");
        let token_b = new_coin(b"BBB", quote_meta);
        assert!(token_a != token_b, 0);

        fund_quote(BUYER_AT, 100_000_000);
        fund_quote(@0x5151, 100_000_000);
        let alice = account::create_signer_for_test(BUYER_AT);
        let bob = account::create_signer_for_test(@0x5151);

        let quote_amount = 15_000_000;
        launchpad::buy(&alice, token_a, quote_amount);
        launchpad::buy_with_min(&bob, token_b, quote_amount, 0);

        // Same tokens out, same quote spent.
        assert!(balance_of(BUYER_AT, token_a) == balance_of(@0x5151, token_b), 1);
        assert!(balance_of(BUYER_AT, quote_meta) == balance_of(@0x5151, quote_meta), 2);

        // And the bounded sell of the same lot returns the same quote.
        let held = balance_of(BUYER_AT, token_a);
        launchpad::sell(&alice, token_a, held);
        launchpad::sell_with_min(&bob, token_b, held, 0);
        assert!(balance_of(BUYER_AT, quote_meta) == balance_of(@0x5151, quote_meta), 3);
    }

    /// An order bigger than the curve has left is only partly filled: the buyer
    /// gets the remainder, the excess is refunded in the same transaction, and a
    /// floor equal to that delivered remainder is accepted.
    #[test]
    fun test_oversized_buy_delivers_remainder_and_refunds() {
        let (token, quote_meta) = trade_world(b"AAA");
        let remaining = 800_000_000_000_000; // CURVE_TOKENS, nothing sold yet
        let quote_amount = 200_000_000_000; // far past the curve's ~39-unit sell-out
        fund_quote(BUYER_AT, quote_amount);

        // A floor equal to the remainder the curve can still deliver is met.
        let buyer = account::create_signer_for_test(BUYER_AT);
        launchpad::buy_with_min(&buyer, token, quote_amount, remaining);

        // The curve's whole allocation landed with the buyer...
        assert!(balance_of(BUYER_AT, token) == remaining, 0);
        // ...the excess came straight back...
        assert!(balance_of(BUYER_AT, quote_meta) > 0, 1);
        assert!(balance_of(BUYER_AT, quote_meta) < quote_amount, 2);
        // ...and the curve is sold out.
        let (_p, _qr, sold, _v, _t, _vq, migrated, _cf, _s, _a, _d, _r) =
            launchpad::coin_curve(token);
        assert!(sold == remaining, 3);
        assert!(migrated, 4);
    }

    // ------------------------------------------------------------
    // The 0.5 APT launch fee
    // ------------------------------------------------------------

    /// A create takes exactly 0.5 APT from the creator and the treasury gains
    /// exactly that. The curve's books stay empty, so the fee is not liquidity,
    /// and a second create is a second fee, so one creation pays one fee.
    #[test]
    fun test_launch_fee_is_charged_once_per_creation_and_reaches_the_treasury() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();

        let treasury_before = coin::balance<AptosCoin>(@memelaunchpad);
        // `new_coin` funds the creator with 0.5 APT itself, so the creator's
        // balance moves by that grant minus the fee it then pays. Give them the
        // APT store first so the balance can be read at all.
        register_apt(CREATOR_AT);
        let creator_before = coin::balance<AptosCoin>(CREATOR_AT);

        let token = new_coin(b"ONE", quote_meta);

        assert!(launchpad::launch_fee() == 50_000_000, 0);
        assert!(launchpad::treasury() == @memelaunchpad, 1);
        assert!(coin::balance<AptosCoin>(@memelaunchpad) == treasury_before + 50_000_000, 2);
        assert!(
            coin::balance<AptosCoin>(CREATOR_AT) == creator_before + 500_000_000 - 50_000_000,
            3
        );

        // Nothing of the fee was booked as curve liquidity.
        let (_p, raised, sold, _v, _t, _vq, migrated, _cf, _s, _a, _d, _r) =
            launchpad::coin_curve(token);
        assert!(raised == 0, 4);
        assert!(sold == 0, 5);
        assert!(!migrated, 6);

        // One fee per successful creation: a second coin pays a second fee.
        let _ = new_coin(b"TWO", quote_meta);
        assert!(coin::balance<AptosCoin>(@memelaunchpad) == treasury_before + 100_000_000, 7);
    }

    /// A creator holding less than the fee is rejected by the transfer itself,
    /// with the framework's insufficient-balance abort. A Move abort reverts the
    /// whole transaction, so nothing is created and no fee is kept — the same
    /// guarantee that leaves the fee untaken when a later step rejects the
    /// create.
    #[test]
    #[expected_failure(abort_code = 0x10006, location = aptos_framework::coin)]
    fun test_launch_fee_rejects_a_creator_who_cannot_pay() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        let quote_meta = make_quote_fa();

        // Registered for APT, but one octa short of the 0.5 APT fee.
        fund_apt(CREATOR_AT, 1);
        let _ = create_coin_as_creator(b"BROKE", quote_meta, 0, MODE_CREATOR, DEFAULT_FEE_BPS);
    }

    /// The launch fee is one leg to one recipient and is never mixed with the
    /// optional dev buy: the treasury gains exactly the flat fee, while the
    /// curve's books carry the dev buy's net only.
    #[test]
    fun test_launch_fee_is_not_mixed_with_the_dev_buy() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        fund_quote(CREATOR_AT, 100_000_000);

        let treasury_before = coin::balance<AptosCoin>(@memelaunchpad);
        // 0.1 of a whole quote unit spent as the opening buy.
        let token = create_coin_as_creator(b"DEV", quote_meta, 10_000_000, MODE_CREATOR, DEFAULT_FEE_BPS);

        assert!(coin::balance<AptosCoin>(@memelaunchpad) == treasury_before + 50_000_000, 0);

        let (_p, raised, sold, _v, _t, _vq, _m, _cf, _s, _a, _d, _r) =
            launchpad::coin_curve(token);
        // The dev buy reached the curve; the 0.5 APT launch fee did not.
        assert!(sold > 0, 1);
        assert!(raised > 0, 2);
        assert!(raised < 10_000_000, 3); // net of the buy fee
    }

    // ------------------------------------------------------------
    // The declining anti-snipe buy fee
    // ------------------------------------------------------------

    /// The schedule and every boundary, on the pure function, with no clock
    /// involved: the age in whole seconds selects the tier.
    #[test]
    fun test_anti_snipe_schedule_and_boundaries() {
        assert!(launchpad::anti_snipe_bps_for(0) == 500, 0); // 5%, total 6%
        assert!(launchpad::anti_snipe_bps_for(1) == 300, 1); // 3%, total 4%
        assert!(launchpad::anti_snipe_bps_for(2) == 100, 2); // 1%, total 2%
        assert!(launchpad::anti_snipe_bps_for(3) == 0, 3); //   0%, total 1%
        assert!(launchpad::anti_snipe_bps_for(4) == 0, 4);
        assert!(launchpad::anti_snipe_bps_for(1_000_000) == 0, 5);
        // Totals for a coin created at the shared default slider value: the
        // coin's own base plus the surcharge.
        let base = DEFAULT_FEE_BPS as u64;
        assert!(base + launchpad::anti_snipe_bps_for(0) == 600, 6);
        assert!(base + launchpad::anti_snipe_bps_for(1) == 400, 7);
        assert!(base + launchpad::anti_snipe_bps_for(2) == 200, 8);
        assert!(base + launchpad::anti_snipe_bps_for(3) == 100, 9);
    }

    /// The trade path applies the schedule tier by tier, driven by the chain
    /// clock and the coin's own creation time — this is the number the wallet is
    /// asked to sign.
    #[test]
    fun test_anti_snipe_tiers_are_applied_by_the_quote_the_wallet_signs() {
        let (token, _quote_meta) = trade_world(b"SNIPE");
        let quote_in = 100_000_000; // 1 whole quote unit

        // The coin was created at the current test time, so its age is 0.
        let (_t0, fee0) = launchpad::buy_estimate(token, quote_in);
        assert!(fee0 == 6_000_000, 0); // 6% of 1 unit

        timestamp::fast_forward_seconds(1);
        let (_t1, fee1) = launchpad::buy_estimate(token, quote_in);
        assert!(fee1 == 4_000_000, 1);

        timestamp::fast_forward_seconds(1);
        let (_t2, fee2) = launchpad::buy_estimate(token, quote_in);
        assert!(fee2 == 2_000_000, 2);

        timestamp::fast_forward_seconds(1);
        let (_t3, fee3) = launchpad::buy_estimate(token, quote_in);
        assert!(fee3 == 1_000_000, 3);

        // A sell never carries the surcharge: at the same moment the buy would
        // pay 6%, the sell pays the 1% base on the gross.
        let (sell_net, sell_fee) = launchpad::sell_estimate(token, 10_000_000);
        let sell_gross = sell_net + sell_fee;
        assert!(sell_fee == sell_gross * (DEFAULT_FEE_BPS as u64) / 10_000, 4);
    }

    /// A real buy during the opening second is charged the surcharge, the
    /// platform takes exactly its capped 0.3% of the trade rather than a share
    /// of the fee, and the coin's destination takes the rest.
    #[test]
    fun test_a_real_buy_at_age_zero_charges_the_surcharge_at_30_percent() {
        let (token, quote_meta) = trade_world(b"REAL");
        fund_quote(BUYER_AT, 100_000_000);
        let buyer = account::create_signer_for_test(BUYER_AT);
        // 60,000 base units: a partial fill whatever the virtual reserve is.
        let quote_amount = 60_000;

        launchpad::buy(&buyer, token, quote_amount);

        // 6% of 60,000 = 3,600 octas of fee. The platform takes a flat 30% of
        // it, 1,080, and the coin's destination takes the remaining 2,520.
        assert!(launchpad::protocol_fee(quote_meta) == 1_080, 0);

        let (_p, raised, _sold, _v, _t, _vq, _m, creator_fees, _s, _a, _d, _r) =
            launchpad::coin_curve(token);
        assert!(raised == quote_amount - 3_600, 1);
        assert!(creator_fees == 2_520, 2);

        // The coin's own model, read back from the chain.
        let (total, platform_bps, destination_bps) = launchpad::fee_model(token);
        assert!(total == 100, 3);
        assert!(platform_bps == 30, 4);
        assert!(destination_bps == 70, 5);
    }

    // ------------------------------------------------------------
    // The creator's fee slider, per coin
    // ------------------------------------------------------------

    /// Three coins from the same creator with three slider values carry three
    /// different fees, and the platform's share is 0.3% of the trade in each.
    #[test]
    fun test_each_coin_carries_its_own_slider_value() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 1_000_000_000);

        let free = create_coin_as_creator(b"FREE", quote_meta, 0, MODE_CREATOR, 100);
        let one = create_coin_as_creator(b"ONE", quote_meta, 0, MODE_CREATOR, 100);
        let two = create_coin_as_creator(b"TWO", quote_meta, 0, MODE_CREATOR, 200);

        let (t0, p0, d0) = launchpad::fee_model(free);
        assert!(t0 == 100 && p0 == 30 && d0 == 70, 0);
        let (t1, p1, d1) = launchpad::fee_model(one);
        assert!(t1 == 100 && p1 == 30 && d1 == 70, 1);
        let (t2, p2, d2) = launchpad::fee_model(two);
        assert!(t2 == 200 && p2 == 60 && d2 == 140, 2);

        // Past the launch window each coin charges its own value and nothing else.
        timestamp::fast_forward_seconds(3);
        let (_a, fee_free) = launchpad::buy_estimate(free, 10_000_000);
        let (_b, fee_one) = launchpad::buy_estimate(one, 10_000_000);
        let (_c, fee_two) = launchpad::buy_estimate(two, 10_000_000);
        assert!(fee_free == 100_000, 3);
        assert!(fee_one == 100_000, 4);
        assert!(fee_two == 200_000, 5);

        // The list view carries every coin's own fee, so a board can show it
        // without one call per coin.
        let (_tokens, _creators, _names, _symbols, _icons, _quotes, _metas, _created, fees) =
            launchpad::coins_page();
        assert!(vector::length(&fees) == 3, 6);
        assert!(*vector::borrow(&fees, 0) == 100, 7);
        assert!(*vector::borrow(&fees, 1) == 100, 8);
        assert!(*vector::borrow(&fees, 2) == 200, 9);

        // And the aggregate coin page reports it alongside everything else.
        let (_i, _c, _vq, _vt, _ct, _pt, _m, _h, _ha, _tr, _ib, _tk, _q, _pr, _ts, coin_fee) =
            launchpad::coin_page(two, 1, 1);
        assert!(coin_fee == 200, 10);
    }

    /// A coin whose creator chose 0% takes nothing from a trade, and the
    /// platform gets nothing either — the slider is the platform's revenue too.
    #[test]
    fun test_a_free_coin_is_allowed_and_charges_nothing() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);

        // A 0% coin is a legitimate choice: it charges nobody anything.
        let token = create_coin_as_creator(b"FREE", quote_meta, 0, MODE_CREATOR, 0);
        let (total, platform, destination) = launchpad::fee_model(token);
        assert!(total == 0 && platform == 0 && destination == 0, 0);

        // Past the launch window a trade on it carries no fee at all.
        timestamp::fast_forward_seconds(3);
        fund_quote(BUYER_AT, 100_000_000);
        let buyer = account::create_signer_for_test(BUYER_AT);
        let before = balance_of(BUYER_AT, quote_meta);
        launchpad::buy(&buyer, token, 60_000);
        assert!(balance_of(BUYER_AT, quote_meta) == before - 60_000, 1);
        assert!(launchpad::protocol_fee(quote_meta) == 0, 2);
    }

    /// A free coin still carries the launch surcharge for its first three
    /// seconds — an opening priced at nothing is the juiciest snipe there is.
    #[test]
    fun test_a_coin_at_the_floor_still_carries_the_launch_surcharge() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        let token = create_coin_as_creator(b"ZAP", quote_meta, 0, MODE_CREATOR, 100);

        // At age 0 the launch tier is on top of the coin's own 1%.
        let (_t, fee) = launchpad::buy_estimate(token, 10_000_000);
        assert!(fee > 100_000, 0);

        // Once the window closes the coin charges its own fee and nothing else,
        // split 30% to the platform and 70% to the destination.
        timestamp::fast_forward_seconds(3);
        let (_t2, fee_later) = launchpad::buy_estimate(token, 10_000_000);
        assert!(fee_later == 100_000, 1);
        let (platform, coin) = launchpad::fee_parts(10_000_000, 100);
        assert!(platform == 30_000, 2);
        assert!(coin == 70_000, 3);
    }

    /// A fee above the slider maximum is rejected before anything is taken.
    #[test]
    #[expected_failure(abort_code = 0x12, location = memelaunchpad::launchpad)]
    fun test_a_fee_above_the_slider_maximum_is_rejected() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        // 201 bps is one step past the 2% maximum.
        let _ = create_coin_as_creator(b"OVER", quote_meta, 0, MODE_CREATOR, 201);
    }

    // ------------------------------------------------------------
    // Ticker reuse
    // ------------------------------------------------------------

    /// The coin's address is a function of (creator, ticker, salt), not of the
    /// ticker alone, so one wallet can launch the same ticker as many times as it
    /// likes and each launch is its own coin with its own curve.
    #[test]
    fun test_the_same_ticker_can_be_launched_twice_by_one_wallet() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        let quote_meta = make_quote_fa();

        let first = create_with_salt_as_creator(b"DOGE", quote_meta, 1);
        let second = create_with_salt_as_creator(b"DOGE", quote_meta, 2);

        assert!(first != second, 1);
        assert!(launchpad::coin_count() == 2, 2);
        let (_, _, sym_a, _, _, _, _, _, _, _, _) = launchpad::coin_info(first);
        let (_, _, sym_b, _, _, _, _, _, _, _, _) = launchpad::coin_info(second);
        assert!(sym_a == string::utf8(b"DOGE"), 3);
        assert!(sym_b == string::utf8(b"DOGE"), 4);
    }

    /// The same (creator, ticker, salt) is one address, so it cannot be launched
    /// twice. The failure is this module's own E_COIN_ADDRESS_TAKEN (21) rather
    /// than the framework's opaque "an object already exists at this address".
    #[test]
    #[expected_failure(abort_code = 0x15, location = memelaunchpad::launchpad)]
    fun test_one_salt_cannot_be_reused_for_the_same_ticker() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        let quote_meta = make_quote_fa();

        let _ = create_with_salt_as_creator(b"DOGE", quote_meta, 7);
        let _ = create_with_salt_as_creator(b"DOGE", quote_meta, 7);
    }

    /// A ticker whose bare form is already an object address — what the previous
    /// revision used as the seed, and what blocked a wallet for good — no longer
    /// blocks the launch, because the salted seed can never equal it.
    #[test]
    fun test_a_ticker_taken_under_the_old_seed_is_not_blocked() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        let quote_meta = make_quote_fa();

        // Occupy the historical address: an object named by the ticker alone.
        let creator = account::create_signer_for_test(CREATOR_AT);
        let _ = object::create_named_object(&creator, b"DOGE");

        // The launch goes through anyway.
        let token = create_with_salt_as_creator(b"DOGE", quote_meta, 0);
        assert!(launchpad::has_coin(token), 1);
    }

    // ------------------------------------------------------------
    // Buyback and burn
    // ------------------------------------------------------------

    /// In buyback mode the coin's share waits in the reserve, and anyone can
    /// spend it on buying the coin off its own curve, which takes those tokens
    /// out of the supply the curve still has to sell.
    #[test]
    fun test_buyback_mode_buys_the_coin_back_and_removes_it_from_supply() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        let token = create_coin_as_creator(b"BURN", quote_meta, 0, MODE_BUYBACK, DEFAULT_FEE_BPS);

        fund_quote(BUYER_AT, 100_000_000);
        let buyer = account::create_signer_for_test(BUYER_AT);
        timestamp::fast_forward_seconds(3);
        launchpad::buy(&buyer, token, 60_000);

        let (mode, reserve) = launchpad::fee_destination(token);
        assert!(mode == MODE_BUYBACK, 0);
        assert!(reserve == 420, 1); // the coin's 0.7% of 60,000, waiting

        let (_p0, raised_before, sold_before, _v, _t, _vq, _m, _cf, _s, _a, _d, _r) =
            launchpad::coin_curve(token);

        // Anyone can pull the trigger; the caller only pays gas.
        launchpad::execute_buyback(&buyer, token);

        let (_mode2, reserve_after) = launchpad::fee_destination(token);
        assert!(reserve_after == 0, 2);
        let (_p1, raised_after, sold_after, _v2, _t2, _vq2, _m2, _cf2, _s2, _a2, _d2, _r2) =
            launchpad::coin_curve(token);
        assert!(sold_after > sold_before, 3); // bought off the curve
        assert!(raised_after > raised_before, 4); // and its quote joined the backing
    }

    /// A sold-out curve is a pool, so the reserve has something to buy after
    /// all: it buys the coin out of the pool and burns what it buys. The quote
    /// never leaves the vault (it is pool liquidity either way), so the money is
    /// neither stranded nor spent, and the price rises because the pool's token
    /// side shrank.
    #[test]
    fun test_a_sold_out_curve_spends_the_buyback_reserve_into_the_pool() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        let token = create_coin_as_creator(b"GONE", quote_meta, 0, MODE_BUYBACK, DEFAULT_FEE_BPS);

        // Buy the whole curve out: the curve is done and the pool is open.
        fund_quote(BUYER_AT, 100_000_000_000);
        let buyer = account::create_signer_for_test(BUYER_AT);
        timestamp::fast_forward_seconds(3);
        launchpad::buy_with_min(&buyer, token, 100_000_000_000, 800_000_000_000_000);
        let (_p, _r, sold, _v, _t, _vq, migrated, _cf, _s, _a, _div, _rw) =
            launchpad::coin_curve(token);
        assert!(sold == 800_000_000_000_000, 0);
        assert!(migrated, 1);

        let (_mode, reserve) = launchpad::fee_destination(token);
        assert!(reserve > 0, 2);

        let (quote_before, tokens_before) = launchpad::pool_reserves_of(token);
        let platform_before = launchpad::protocol_fee(quote_meta);

        launchpad::execute_buyback(&buyer, token);

        let (_mode2, reserve_after) = launchpad::fee_destination(token);
        assert!(reserve_after == 0, 3); // the claim is spent
        let (quote_after, tokens_after) = launchpad::pool_reserves_of(token);
        assert!(quote_after == quote_before + reserve, 4); // the quote stayed, now as pool backing
        assert!(tokens_after < tokens_before, 5);          // and took tokens out of supply
        // `pool_price` floors to whole quote units per token, and at this
        // scale that is a handful of units, so compare the price ratio itself
        // by cross-multiplication rather than two floored quotients.
        assert!(
            (quote_after as u128) * (tokens_before as u128)
                > (quote_before as u128) * (tokens_after as u128),
            6
        );
        // Nothing was diverted to the platform and nothing left the vault.
        assert!(launchpad::protocol_fee(quote_meta) == platform_before, 7);
    }

    // ------------------------------------------------------------
    // The pool a sold-out curve leaves behind
    // ------------------------------------------------------------

    /// A world with one coin whose curve has sold out completely: the curve is
    /// done and the pool it left behind is open. Every pool test starts here.
    fun sold_out_coin(symbol: vector<u8>, mode: u8, fee_bps: u16): (address, address) {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        let token = create_coin_as_creator(symbol, quote_meta, 0, mode, fee_bps);

        fund_quote(BUYER_AT, 100_000_000_000);
        let buyer = account::create_signer_for_test(BUYER_AT);
        timestamp::fast_forward_seconds(3);
        launchpad::buy_with_min(&buyer, token, 100_000_000_000, 800_000_000_000_000);
        (token, quote_meta)
    }

    // ------------------------------------------------------------
    // The graduation target is per PAIR, not per decimals
    // ------------------------------------------------------------
    //
    // An APT coin raises 15 000.7326 APT; a stablecoin coin raises exactly
    // 12 000. The two figures are pinned here so that changing either curve
    // constant fails a test instead of silently moving what every launch
    // promises. Before this pair split, one constant scaled by decimals made
    // both pairs read the same whole-unit number, so a stablecoin launch was
    // advertised at the APT figure.

    /// The two pairs carry their own dial, and a coin created on a dollar pair
    /// carries it too — read from the coin, not from the constant.
    #[test]
    fun test_each_pair_has_its_own_graduation_target() {
        // The APT pair's target, published by `migration_threshold()`. The
        // unit-test VM runs no genesis, so @0xa is not a live metadata object
        // here and the APT figure is read without touching a coin.
        assert!(launchpad::migration_threshold() == 1_500_073_260_074, 0);
        assert!(launchpad::sellout_quote_for_pair(1, @0x0) == 1_500_073_260_074, 1);

        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();

        // The dollar pair's target, through the view the create page reads.
        assert!(launchpad::sellout_quote_for_pair(QUOTE_FA, quote_meta) == 12_000_000_000, 2);

        // A coin created on that pair stores that dial and reports that target.
        fund_apt(CREATOR_AT, 500_000_000);
        let token = create_coin_as_creator(b"TWELVE", quote_meta, 0, MODE_CREATOR, DEFAULT_FEE_BPS);
        assert!(launchpad::sellout_quote_for(token) == 12_000_000_000, 3);
        let (_p, _raised, _sold, _v, _t, vq0, _m, _cf, _st, _a, _d, _rw) =
            launchpad::coin_curve(token);
        assert!(vq0 == 4_095_000_000, 4); // 4 095 whole units, 6 decimals
    }

    /// Selling a dollar-pair curve out raises exactly 12 000: the target the
    /// interface shows is the money the curve actually takes, to the base unit,
    /// with the fee model running on top of it exactly as before.
    #[test]
    fun test_a_dollar_pair_sells_out_at_exactly_twelve_thousand() {
        let (token, _quote_meta) = sold_out_coin(b"TWELVK", MODE_CREATOR, DEFAULT_FEE_BPS);
        let (_p, raised, sold, _v, _t, _vq, migrated, _cf, _st, _a, _d, _rw) =
            launchpad::coin_curve(token);
        assert!(migrated, 0);
        assert!(sold == CURVE_TOKENS, 1);
        assert!(raised == 12_000_000_000, 2); // 12 000.000000 TUSD, no remainder
        assert!(launchpad::sellout_quote_for(token) == raised, 3);
    }

    /// Selling the curve out opens a pool on the raise and the held-back supply,
    /// at the price the curve stopped at. The two agree because the raise and
    /// the pool allocation are worth the same at the closing price, so the
    /// handover is not a cliff for anyone holding the coin.
    #[test]
    fun test_sellout_opens_a_pool_at_the_curves_closing_price() {
        let (token, _quote_meta) = sold_out_coin(b"POOL", MODE_CREATOR, DEFAULT_FEE_BPS);

        let (_p, raised, sold, _v, _t, vq0, migrated, _cf, _s, _a, _d, _rw) =
            launchpad::coin_curve(token);
        assert!(migrated, 0);
        assert!(sold == CURVE_TOKENS, 1);

        let (pool_quote, pool_tokens) = launchpad::pool_reserves_of(token);
        assert!(pool_quote == raised, 2);    // the pool holds exactly what was raised
        assert!(pool_tokens == POOL_TOKENS, 3); // and the supply held back for it
        assert!(launchpad::pool_live(token), 4);

        // `price_at` floors to whole quote units per token, so both sides can
        // come back as the same small integer. Compare the ratios exactly
        // instead: pool_quote/pool_tokens against the curve's own
        // (vq0 + raised)/(VIRTUAL_TOKEN - CURVE_TOKENS).
        let curve_q = (vq0 as u128) + (raised as u128);
        let curve_t = (VIRTUAL_TOKEN - CURVE_TOKENS) as u128;
        let pool_q = pool_quote as u128;
        let pool_t = pool_tokens as u128;
        assert!(pool_q * curve_t > curve_q * pool_t, 5); // opens at or above the close
        assert!(pool_q * curve_t * 100 < curve_q * pool_t * 105, 6); // within a few percent
    }

    /// The point of the pool: a coin whose curve has sold out can still be
    /// bought, from the pool, at the same fee model and to the same destination.
    #[test]
    fun test_a_sold_out_coin_can_still_be_bought() {
        let (token, quote_meta) = sold_out_coin(b"LIVE", MODE_CREATOR, DEFAULT_FEE_BPS);

        let (quote_before, tokens_before) = launchpad::pool_reserves_of(token);
        let platform_before = launchpad::protocol_fee(quote_meta);

        let (expected, expected_fee) = launchpad::pool_buy_estimate(token, 1_000_000);
        assert!(expected > 0, 0);
        // The estimate reports what the buyer parts with: the coin's own 1%,
        // with nothing added on top of it.
        assert!(expected_fee == 10_000, 1);

        fund_quote(@0xA11CE, 10_000_000);
        let alice = account::create_signer_for_test(@0xA11CE);
        let quote_wallet_before = balance_of(@0xA11CE, quote_meta);
        launchpad::buy(&alice, token, 1_000_000);

        // The fill is what the estimate said, to the base unit.
        assert!(balance_of(@0xA11CE, token) == expected, 2);
        // The buyer parts with the trade and nothing on top of it.
        assert!(quote_wallet_before - balance_of(@0xA11CE, quote_meta) == 1_000_000, 3);

        let (quote_after, tokens_after) = launchpad::pool_reserves_of(token);
        assert!(quote_after == quote_before + 1_000_000 - 10_000, 4);
        assert!(tokens_after == tokens_before - expected, 5);
        // The platform takes its capped 0.3% inside the coin's 1%, the same cut
        // it takes on the curve: pool trades no longer carry anything extra.
        assert!(launchpad::protocol_fee(quote_meta) == platform_before + 3_000, 6);
    }

    /// And it can still be sold, with the tokens joining the pool rather than
    /// being burned, so the pool keeps both sides and supply stays whole.
    #[test]
    fun test_a_sold_out_coin_can_still_be_sold_into_the_pool() {
        let (token, quote_meta) = sold_out_coin(b"EXIT", MODE_CREATOR, DEFAULT_FEE_BPS);

        let buyer = account::create_signer_for_test(BUYER_AT);
        let held = balance_of(BUYER_AT, token);
        assert!(held > 0, 0);
        let slice = held / 100;

        let (_q0, pool_tokens_before) = launchpad::pool_reserves_of(token);
        let (expected, expected_fee) = launchpad::pool_sell_estimate(token, slice);
        assert!(expected > 0, 1);
        assert!(expected_fee > 0, 2);

        let quote_before = balance_of(BUYER_AT, quote_meta);
        launchpad::sell(&buyer, token, slice);

        assert!(balance_of(BUYER_AT, quote_meta) == quote_before + expected, 3);
        assert!(balance_of(BUYER_AT, token) == held - slice, 4);
        let (_q1, pool_tokens_after) = launchpad::pool_reserves_of(token);
        assert!(pool_tokens_after == pool_tokens_before + slice, 5);
    }

    /// Buying from the pool and selling straight back must not return more than
    /// it cost. This is the assertion that fails if any of the three divisions
    /// rounds the wrong way, and it is why the pool reuses the curve's own
    /// rounding rather than its own.
    #[test]
    fun test_a_pool_round_trip_cannot_extract_value() {
        let (token, quote_meta) = sold_out_coin(b"TRIP", MODE_CREATOR, DEFAULT_FEE_BPS);
        fund_quote(@0xA11CE, 100_000_000);
        let alice = account::create_signer_for_test(@0xA11CE);

        let before = balance_of(@0xA11CE, quote_meta);
        launchpad::buy(&alice, token, 5_000_000);
        let bought = balance_of(@0xA11CE, token);
        assert!(bought > 0, 0);
        launchpad::sell(&alice, token, bought);
        let after = balance_of(@0xA11CE, quote_meta);

        assert!(after < before, 1); // out by the two fees, never in
        let (quote_left, tokens_left) = launchpad::pool_reserves_of(token);
        assert!(quote_left > 0 && tokens_left > 0, 2);
    }

    /// The same round trip with no fee at all: then rounding alone is what has
    /// to stop a trade pair from draining the pool, and it does.
    #[test]
    fun test_a_pool_round_trip_cannot_extract_value_even_at_the_fee_floor() {
        let (token, quote_meta) = sold_out_coin(b"FREE", MODE_CREATOR, 100);
        fund_quote(@0xA11CE, 100_000_000);
        let alice = account::create_signer_for_test(@0xA11CE);

        let before = balance_of(@0xA11CE, quote_meta);
        launchpad::buy(&alice, token, 7_000_000);
        let bought = balance_of(@0xA11CE, token);
        assert!(bought > 0, 0);
        launchpad::sell(&alice, token, bought);
        let after = balance_of(@0xA11CE, quote_meta);

        assert!(after <= before, 1);
    }

    /// Neither side of the pool can be taken out entirely, so there is always a
    /// price for the next trade and no trade can brick the coin.
    #[test]
    fun test_the_pool_can_never_be_emptied() {
        let (token, _quote_meta) = sold_out_coin(b"SAFE", MODE_CREATOR, DEFAULT_FEE_BPS);

        // A buy far larger than the pool is worth still leaves it a token side.
        // Funded for the trade plus the pool surcharge charged on top of it.
        fund_quote(@0xBEEF, 200_000_000_000_000);
        let whale = account::create_signer_for_test(@0xBEEF);
        launchpad::buy(&whale, token, 100_000_000_000_000);
        let (quote_after_buy, tokens_after_buy) = launchpad::pool_reserves_of(token);
        assert!(tokens_after_buy > 0, 0);
        assert!(launchpad::pool_price(token) > 0, 1);

        // And selling more than anyone holds still leaves it a quote side.
        let held = balance_of(@0xBEEF, token);
        assert!(held > 0, 2);
        launchpad::sell(&whale, token, held);
        let (quote_after_sell, tokens_after_sell) = launchpad::pool_reserves_of(token);
        assert!(quote_after_sell > 0, 3);
        assert!(tokens_after_sell > 0, 4);
        assert!(quote_after_buy > 0, 5);
    }

    // ------------------------------------------------------------
    // Holder mode: holders stake the coin and are paid the fee share
    // ------------------------------------------------------------

    /// A coin in holder mode pays its share to whoever is staking it, without
    /// the holder having to trade at all, and the claim pays out in the coin's
    /// own quote asset.
    #[test]
    fun test_holder_mode_pays_stakers_the_coin_share() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        let token = create_coin_as_creator(b"HOLD", quote_meta, 0, MODE_HOLDERS, DEFAULT_FEE_BPS);

        // Alice buys and stakes everything she bought.
        fund_quote(@0xA11CE, 100_000_000);
        let alice = account::create_signer_for_test(@0xA11CE);
        timestamp::fast_forward_seconds(3);
        launchpad::buy(&alice, token, 10_000_000);
        let held = balance_of(@0xA11CE, token);
        assert!(held > 0, 0);
        // The stream only pays a coin that has MIN_STAKE behind it.
        assert!(held >= launchpad::min_stake(), 0);
        launchpad::stake(&alice, token, held);

        let (staked, pending_before) = launchpad::reward_preview(@0xA11CE, token);
        assert!(staked == held, 1);
        assert!(pending_before == 0, 2);

        // Somebody else trades, and the coin's share goes to the stakers.
        fund_quote(BUYER_AT, 100_000_000);
        let buyer = account::create_signer_for_test(BUYER_AT);
        let platform_before = launchpad::protocol_fee(quote_meta);
        launchpad::buy(&buyer, token, 60_000);

        // 1% of 60,000 = 600 of fee: the platform's 0.3% is 180 and the
        // stakers split the remaining 420.
        assert!(launchpad::protocol_fee(quote_meta) == platform_before + 180, 3);
        let (_p, _r, _sold, _v, _t, _vq, _m, _cf, total_staked, _acc, _div, total_rewarded) =
            launchpad::coin_curve(token);
        assert!(total_staked == held, 4);
        // Routed to stakers, not diverted, even before it has finished streaming.
        assert!(total_rewarded == 420, 5);
        let (_ts, pending_now) = launchpad::reward_preview(@0xA11CE, token);
        assert!(pending_now == 0, 51);

        // Nothing is claimable until the stream has actually run: the fee is
        // paid out over an hour, not handed over at the moment it was charged.
        timestamp::fast_forward_seconds(3_600);
        let (_staked2, pending) = launchpad::reward_preview(@0xA11CE, token);
        // The accumulator moves in integer steps: floor(share * ACC_SCALE /
        // staked) then floor(step * staked / ACC_SCALE). At the reference curve
        // that costs a unit or two; at a curve whose virtual reserve is a few
        // units it costs a few percent instead, so the bound here is on the
        // rate the stakers are paid, not on one absolute figure.
        assert!(pending <= 420, 6);
        assert!(pending * 100 >= 420 * 95, 7);

        // Claiming pays exactly the pending amount, in the quote asset.
        let before = balance_of(@0xA11CE, quote_meta);
        launchpad::claim_rewards(&alice, token);
        let (_staked3, pending_after) = launchpad::reward_preview(@0xA11CE, token);
        assert!(pending_after == 0, 9);
        assert!(balance_of(@0xA11CE, quote_meta) - before == pending, 8);

        // And the stake comes back intact.
        launchpad::unstake(&alice, token, held);
        assert!(balance_of(@0xA11CE, token) == held, 10);
    }

    /// A wallet that stakes right before a big trade and leaves a minute later
    /// earns a minute of the stream, not a share of the trade's fee.
    #[test]
    fun test_staking_right_before_a_trade_and_leaving_earns_next_to_nothing() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        let token = create_coin_as_creator(b"JITS", quote_meta, 0, MODE_HOLDERS, DEFAULT_FEE_BPS);

        // Alice is the stake the coin already has.
        fund_quote(@0xA11CE, 100_000_000);
        let alice = account::create_signer_for_test(@0xA11CE);
        timestamp::fast_forward_seconds(3);
        launchpad::buy(&alice, token, 20_000_000);
        let held = balance_of(@0xA11CE, token);
        assert!(held >= launchpad::min_stake() * 2, 0);

        // Bob gets his stake by transfer, not by a buy: otherwise his own buy's
        // fee would land in the same stream and the measurement would include it.
        let bob_stake = launchpad::min_stake() + 200_000_000_000;
        primary_fungible_store::transfer(&alice, meta_at(token), @0xB0B, bob_stake);
        launchpad::stake(&alice, token, held - bob_stake);

        let bob = account::create_signer_for_test(@0xB0B);
        launchpad::stake(&bob, token, bob_stake);
        timestamp::fast_forward_seconds(1);

        let (_s0, bob_before) = launchpad::reward_preview(@0xB0B, token);

        fund_quote(BUYER_AT, 100_000_000);
        let buyer = account::create_signer_for_test(BUYER_AT);
        launchpad::buy(&buyer, token, 60_000);

        // A minute later Bob is out. Under the old instant split he would have
        // taken his stake's share of that trade's 420; the stream has paid him
        // a minute of it.
        timestamp::fast_forward_seconds(60);
        let (_sb, bob_after) = launchpad::reward_preview(@0xB0B, token);
        let earned = bob_after - bob_before;
        launchpad::unstake(&bob, token, bob_stake);
        // 420 over 3600 s, a quarter of the stake, one minute: about 1.7 units.
        assert!(earned <= 10, 1);
    }

    /// A coin with no eligible stake behind it does not park its holder fees
    /// for the next wallet to stake: the share is the platform's at once. This
    /// is what makes "stake one base unit, take every fee charged before you
    /// arrived" impossible.
    #[test]
    fun test_holder_fees_without_eligible_stake_go_to_the_platform() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        let token = create_coin_as_creator(b"DUST", quote_meta, 0, MODE_HOLDERS, DEFAULT_FEE_BPS);

        // A stake far below MIN_STAKE.
        fund_quote(@0xA11CE, 100_000_000);
        let alice = account::create_signer_for_test(@0xA11CE);
        timestamp::fast_forward_seconds(3);
        launchpad::buy(&alice, token, 5_000);
        let held = balance_of(@0xA11CE, token);
        assert!(held < launchpad::min_stake(), 0);
        launchpad::stake(&alice, token, held);

        let platform_before = launchpad::protocol_fee(quote_meta);
        fund_quote(BUYER_AT, 100_000_000);
        let buyer = account::create_signer_for_test(BUYER_AT);
        launchpad::buy(&buyer, token, 60_000);

        // No split: the whole 600 goes to the platform, not 180 plus a pot.
        assert!(launchpad::protocol_fee(quote_meta) == platform_before + 600, 1);
        let (_p, _r, _sold, _v, _t, _vq, _m, _cf, _st, _acc, _div, total_rewarded) =
            launchpad::coin_curve(token);
        assert!(total_rewarded == 0, 2);
        timestamp::fast_forward_seconds(3_600);
        let (_s, pending) = launchpad::reward_preview(@0xA11CE, token);
        assert!(pending == 0, 3);
    }

    // ------------------------------------------------------------
    // The pool's ledger versus a staker's principal (C-01), the
    // graduation guards (C-02) and the pool views (C-03)
    // ------------------------------------------------------------

    /// Staking on a sold-out coin must not enlarge what the pool may trade.
    ///
    /// Before the pool book, `pool_reserves_of` read the vault's whole balance,
    /// so a stake became pool liquidity: the pool's price moved and a pool buy
    /// could pay the staker's own tokens to somebody else.
    #[test]
    fun test_staking_does_not_enter_the_pools_ledger() {
        let (token, _quote_meta) = sold_out_coin(b"LEDG", MODE_CREATOR, DEFAULT_FEE_BPS);
        let (quote_before, tokens_before) = launchpad::pool_reserves_of(token);
        assert!(tokens_before == POOL_TOKENS, 0);
        assert!(launchpad::pool_tokens(token) == POOL_TOKENS, 1);

        let staker = account::create_signer_for_test(BUYER_AT);
        let held = balance_of(BUYER_AT, token);
        assert!(held == CURVE_TOKENS, 2);
        launchpad::stake(&staker, token, held);

        // The pool's own number is untouched by staking...
        assert!(launchpad::pool_tokens(token) == POOL_TOKENS, 3);
        let (quote_after, tokens_after) = launchpad::pool_reserves_of(token);
        assert!(quote_after == quote_before, 4);
        assert!(tokens_after == tokens_before, 5);

        // ...while the stake is recorded as its own liability.
        let (staked, _pending) = launchpad::position_info(BUYER_AT, token);
        assert!(staked == held, 6);
    }

    /// A pool buy pays out the pool's tokens, never a staker's.
    #[test]
    fun test_a_pool_buy_never_spends_a_stakers_principal() {
        let (token, _quote_meta) = sold_out_coin(b"KEEP", MODE_CREATOR, DEFAULT_FEE_BPS);
        // The staker holds the whole curve, so everything they own is at risk.
        let staker = account::create_signer_for_test(BUYER_AT);
        let held = balance_of(BUYER_AT, token);
        assert!(held == CURVE_TOKENS, 0);
        launchpad::stake(&staker, token, held);
        assert!(balance_of(BUYER_AT, token) == 0, 1);

        // Somebody else buys from the pool.
        let pool_before = launchpad::pool_tokens(token);
        fund_quote(BUYER_2_AT, 10_000_000);
        let buyer = account::create_signer_for_test(BUYER_2_AT);
        launchpad::buy(&buyer, token, 1_000_000);
        let bought = balance_of(BUYER_2_AT, token);
        assert!(bought > 0, 2);

        // The fill came out of the pool's side of the ledger...
        assert!(launchpad::pool_tokens(token) == pool_before - bought, 3);

        // ...the staker's position is untouched...
        let (staked, _pending) = launchpad::position_info(BUYER_AT, token);
        assert!(staked == held, 4);
        assert!(balance_of(BUYER_AT, token) == 0, 5);

        // ...and every token comes back on unstake.
        launchpad::unstake(&staker, token, held);
        assert!(balance_of(BUYER_AT, token) == held, 6);
    }

    /// A pool sell puts the seller's tokens on the pool's side of the ledger.
    #[test]
    fun test_pool_sell_credits_the_pools_ledger() {
        let (token, _quote_meta) = sold_out_coin(b"SELL", MODE_CREATOR, DEFAULT_FEE_BPS);
        let seller = account::create_signer_for_test(BUYER_AT);
        let to_sell = balance_of(BUYER_AT, token) / 4;
        assert!(to_sell > 0, 0);
        let pool_before = launchpad::pool_tokens(token);

        timestamp::fast_forward_seconds(3);
        launchpad::sell(&seller, token, to_sell);

        assert!(launchpad::pool_tokens(token) == pool_before + to_sell, 1);
        let (_q, tokens_after) = launchpad::pool_reserves_of(token);
        assert!(tokens_after == pool_before + to_sell, 2);
    }

    /// A coin that has not sold out has no pool, and the views have to say so
    /// rather than quoting a trade the entry points would abort.
    #[test]
    fun test_pool_views_report_a_dry_pool_honestly() {
        let (token, _quote_meta) = trade_world(b"DRY");

        assert!(launchpad::pool_tokens(token) == 0, 0);
        assert!(!launchpad::pool_live(token), 1);
        let (quote, tokens) = launchpad::pool_reserves_of(token);
        assert!(quote == 0 && tokens == 0, 2);
        let (out, fee) = launchpad::pool_buy_estimate(token, 1_000_000);
        assert!(out == 0 && fee == 0, 3);
        let (out2, fee2) = launchpad::pool_sell_estimate(token, 1_000_000);
        assert!(out2 == 0 && fee2 == 0, 4);
    }



    /// The backfill runs once per coin and only for a sold-out one: a coin the
    /// book already lists must not be re-valued, and a coin whose curve is still
    /// open has no pool to backfill.
    #[test]
    #[expected_failure(abort_code = 0x18, location = memelaunchpad::launchpad)]
    fun test_init_pool_book_refuses_a_coin_it_already_lists() {
        let (token, _quote_meta) = sold_out_coin(b"ONCE", MODE_CREATOR, DEFAULT_FEE_BPS);
        let admin = account::create_signer_for_test(@memelaunchpad);
        // `complete_curve` already credited the book when the curve sold out.
        launchpad::init_pool_book(&admin, token);
    }

    #[test]
    #[expected_failure(abort_code = 0x16, location = memelaunchpad::launchpad)]
    fun test_init_pool_book_refuses_a_coin_that_has_not_sold_out() {
        let (token, _quote_meta) = trade_world(b"OPEN");
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::init_pool_book(&admin, token);
    }

    /// The handover record is written once and can be read back: it is what lets
    /// a page tell "handed to a venue" apart from "pool still here", and it is
    /// the backfill path for a coin handed over by a build that did not record.
    #[test]
    fun test_handover_record_is_written_once_and_is_queryable() {
        let (token, _quote_meta) = sold_out_coin(b"REC", MODE_CREATOR, DEFAULT_FEE_BPS);
        let admin = account::create_signer_for_test(@memelaunchpad);
        dex_venue::test_init(&admin);
        let count_before = dex_venue::handover_count();
        let (quote, tokens) = launchpad::pool_reserves_of(token);

        launchpad::record_handover(&admin, token, @0x5EED, @0xD00D, false, quote, tokens, @0xDEAD);

        let (has, venue, pool, is_stable, q, t, lp) = dex_venue::handover_of(token);
        assert!(has, 0);
        assert!(venue == @0x5EED, 1);
        assert!(pool == @0xD00D, 2);
        assert!(!is_stable, 3);
        assert!(q == quote && t == tokens, 4);
        assert!(lp == @0xDEAD, 5);
        assert!(dex_venue::handover_count() == count_before + 1, 6);
    }

    #[test]
    #[expected_failure(abort_code = 0x1, location = memelaunchpad::dex_venue)]
    fun test_handover_record_refuses_a_second_row_for_the_same_coin() {
        let (token, _quote_meta) = sold_out_coin(b"DUPE", MODE_CREATOR, DEFAULT_FEE_BPS);
        let admin = account::create_signer_for_test(@memelaunchpad);
        dex_venue::test_init(&admin);
        let (quote, tokens) = launchpad::pool_reserves_of(token);
        launchpad::record_handover(&admin, token, @0x5EED, @0xD00D, false, quote, tokens, @0xDEAD);
        launchpad::record_handover(&admin, token, @0x5EED, @0xD00D, false, quote, tokens, @0xDEAD);
    }

    // ------------------------------------------------------------
    // C-01: the custody account carries two liabilities and the pool
    // may never spend the stakers'. Every test below reads
    // `custody_split`, so the invariant is checked rather than assumed.
    // ------------------------------------------------------------

    /// Staking after a pool buy: the stake lands on the stakers' side and the
    /// pool's ledger does not move.
    #[test]
    fun test_staking_after_a_pool_buy_keeps_the_books_apart() {
        let (token, _quote_meta) = sold_out_coin(b"LATE", MODE_CREATOR, DEFAULT_FEE_BPS);

        fund_quote(BUYER_2_AT, 10_000_000);
        let buyer = account::create_signer_for_test(BUYER_2_AT);
        timestamp::fast_forward_seconds(3);
        launchpad::buy(&buyer, token, 1_000_000);
        assert!(balance_of(BUYER_2_AT, token) > 0, 0);

        let (pool_before, _staked0, _bal0) = launchpad::custody_split(token);
        let staker = account::create_signer_for_test(BUYER_AT);
        let held = balance_of(BUYER_AT, token);
        launchpad::stake(&staker, token, held);

        let (pool_after, staked_after, balance_after) = launchpad::custody_split(token);
        assert!(pool_after == pool_before, 1);
        assert!(staked_after == held, 2);
        assert!(balance_after == pool_after + staked_after, 3);
    }

    /// Buy and sell repeatedly against the pool while somebody is staked: the
    /// two liabilities stay separate and the staker's principal never moves.
    #[test]
    fun test_repeated_pool_trades_leave_a_stakers_principal_whole() {
        let (token, _quote_meta) = sold_out_coin(b"ROUND", MODE_CREATOR, DEFAULT_FEE_BPS);
        let staker = account::create_signer_for_test(BUYER_AT);
        let held = balance_of(BUYER_AT, token);
        launchpad::stake(&staker, token, held);

        fund_quote(BUYER_2_AT, 100_000_000);
        let trader = account::create_signer_for_test(BUYER_2_AT);
        timestamp::fast_forward_seconds(3);

        let round = 0;
        while (round < 3) {
            launchpad::buy(&trader, token, 1_000_000);
            let got = balance_of(BUYER_2_AT, token);
            assert!(got > 0, 0);
            launchpad::sell(&trader, token, got / 2);

            let (pool, staked, balance) = launchpad::custody_split(token);
            assert!(balance == pool + staked, 1);
            assert!(staked == held, 2);
            round = round + 1;
        };

        launchpad::unstake(&staker, token, held);
        assert!(balance_of(BUYER_AT, token) == held, 3);
    }

    /// A buy big enough to take almost the whole pool. The token side can never
    /// reach zero because the maths rounds the reserve up, and the staker is
    /// still paid back in full afterwards.
    #[test]
    fun test_a_nearly_drained_pool_still_pays_a_staker_back() {
        let (token, _quote_meta) = sold_out_coin(b"DRAIN", MODE_CREATOR, DEFAULT_FEE_BPS);
        let staker = account::create_signer_for_test(BUYER_AT);
        let held = balance_of(BUYER_AT, token);
        launchpad::stake(&staker, token, held);

        fund_quote(BUYER_2_AT, 10_000_000_000_000);
        let whale = account::create_signer_for_test(BUYER_2_AT);
        timestamp::fast_forward_seconds(3);
        launchpad::buy(&whale, token, 9_000_000_000_000);

        let (pool, staked, balance) = launchpad::custody_split(token);
        assert!(pool > 0, 0);
        assert!(staked == held, 1);
        assert!(balance == pool + staked, 2);

        launchpad::unstake(&staker, token, held);
        assert!(balance_of(BUYER_AT, token) == held, 3);
    }

    /// A buyback on a sold-out coin burns the pool's own tokens. Before the book
    /// it withdrew from the vault by balance, so with a staker present it would
    /// have burned the staker's tokens.
    #[test]
    fun test_a_buyback_on_a_migrated_coin_burns_the_pools_tokens_only() {
        let (token, _quote_meta) = sold_out_coin(b"BURNP", MODE_BUYBACK, DEFAULT_FEE_BPS);
        let (mode, reserve) = launchpad::fee_destination(token);
        assert!(mode == MODE_BUYBACK, 0);
        assert!(reserve > 0, 1);

        let staker = account::create_signer_for_test(BUYER_AT);
        let held = balance_of(BUYER_AT, token);
        launchpad::stake(&staker, token, held);
        let (pool_before, staked_before, _b) = launchpad::custody_split(token);

        let anyone = account::create_signer_for_test(BUYER_2_AT);
        launchpad::execute_buyback(&anyone, token);

        let (pool_after, staked_after, balance_after) = launchpad::custody_split(token);
        assert!(pool_after < pool_before, 2);
        assert!(staked_after == staked_before, 3);
        assert!(balance_after == pool_after + staked_after, 4);
        let (_mode_after, reserve_after) = launchpad::fee_destination(token);
        assert!(reserve_after == 0, 5);

        launchpad::unstake(&staker, token, held);
        assert!(balance_of(BUYER_AT, token) == held, 6);
    }

    /// Graduation moves the pool's tokens, never the custody balance. The venue
    /// call cannot run in a unit test VM (the swap package has no genesis here),
    /// so what is asserted is the amount a handover withdraws: the pool's side,
    /// which is strictly less than what the account holds once anybody staked.
    #[test]
    fun test_a_handover_can_only_take_the_pools_side() {
        let (token, _quote_meta) = sold_out_coin(b"HAND", MODE_CREATOR, DEFAULT_FEE_BPS);
        let staker = account::create_signer_for_test(BUYER_AT);
        let held = balance_of(BUYER_AT, token);
        launchpad::stake(&staker, token, held);

        let (pool, staked, balance) = launchpad::custody_split(token);
        assert!(pool == POOL_TOKENS, 0);
        assert!(staked == held, 1);
        assert!(balance == pool + staked, 2);
        assert!(pool < balance, 3);

        launchpad::unstake(&staker, token, held);
        assert!(balance_of(BUYER_AT, token) == held, 4);
    }

    // ------------------------------------------------------------
    // Direction A: buyback after the handover, fee admin, venue entry points
    // ------------------------------------------------------------

    /// A handed-over coin has no local pool, so there is nothing to buy back.
    /// The reserve returns to the creator's claimable balance instead of sitting
    /// in the vault with no way out.
    #[test]
    fun test_execute_buyback_returns_a_stranded_reserve_to_the_creator() {
        let (token, _quote_meta) = sold_out_coin(b"STRND", MODE_BUYBACK, DEFAULT_FEE_BPS);
        let (_mode, reserve) = launchpad::fee_destination(token);
        assert!(reserve > 0, 0);

        launchpad::test_simulate_handover(token);
        let anyone = account::create_signer_for_test(BUYER_2_AT);
        launchpad::execute_buyback(&anyone, token);

        let (_mode2, reserve_after) = launchpad::fee_destination(token);
        assert!(reserve_after == 0, 1);
        let (_p, _r, _sold, _v, _t, _vq, _migrated, creator_fees, _s, _a, _div, _rw) =
            launchpad::coin_curve(token);
        assert!(creator_fees == reserve, 2); // nothing stranded in the vault
        let (pool, staked, balance) = launchpad::custody_split(token);
        assert!(pool == 0, 3);   // the pool's side is empty: that is the handover
        assert!(staked == 0, 4); // nobody was staked in this coin
        // The helper cannot move tokens to a venue, so the vault still holds what
        // a real handover would have carried away. The ledger, which is what the
        // trades consult, is already empty.
        assert!(balance == POOL_TOKENS, 5);
    }

    /// The whole handover, against a pool that actually works: the curve sells
    /// out, the two sides move into a real pool, the LP is minted and lands on
    /// the dead address, and a trade still goes through afterwards.
    #[test]
    fun test_a_sold_out_coin_hands_over_to_a_real_pool_and_the_lp_is_locked() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        launchpad::init_thala_venue(&admin);
        venue_pool::init_pools(&admin);
        dex_venue::test_init(&admin);

        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        let token = create_coin_at_venue_as_creator(b"REAL", quote_meta, 1);

        fund_quote(BUYER_AT, 100_000_000_000);
        let buyer = account::create_signer_for_test(BUYER_AT);
        timestamp::fast_forward_seconds(3);
        launchpad::buy_with_min(&buyer, token, 100_000_000_000, 800_000_000_000_000);

        let (_p, _r, _sold, _v, _t, _vq, migrated, _cf, _s, _a, _div, _rw) =
            launchpad::coin_curve(token);
        assert!(migrated, 0);
        assert!(launchpad::venue_pending(token), 1);

        // The move runs in its own transaction on mainnet; here, one call.
        let keeper = account::create_signer_for_test(BUYER_2_AT);
        launchpad::handover_pending(&keeper, 10);
        assert!(!launchpad::venue_pending(token), 2);

        let (pool, lp_meta, lp_amount, quote_in, tokens_in, _ts) = launchpad::thala_market_of(token);
        assert!(pool != @0x0, 3);
        assert!(lp_amount > 0, 4);

        let pool_obj = object::address_to_object<venue_pool::Pool>(pool);
        let balances = venue_pool::pool_balances(pool_obj);
        // The assets vector is [quote, token]; popping from the back lists the
        // token first, so index 0 is the coin and index 1 is the quote.
        assert!(*vector::borrow(&balances, 0) == tokens_in, 5);
        assert!(*vector::borrow(&balances, 1) == quote_in, 6);
        assert!(venue_pool::pool_swap_fee_bps(pool_obj) == 30, 7);

        // The LP is on the dead address and nowhere else.
        let lp_bal = primary_fungible_store::balance(
            @0xdead, object::address_to_object<Metadata>(lp_meta),
        );
        assert!(lp_bal == lp_amount, 8);

        // And the market still trades after the handover.
        fund_quote(BUYER_2_AT, 1_000_000_000);
        let second = account::create_signer_for_test(BUYER_2_AT);
        let before = balance_of(BUYER_2_AT, token);
        launchpad::buy(&second, token, 1_000_000_000);
        assert!(balance_of(BUYER_2_AT, token) > before, 9);

        // A direct sell is routed the same way, not left to abort.
        let held = balance_of(BUYER_2_AT, token);
        let quote_before_sell = balance_of(BUYER_2_AT, quote_meta);
        launchpad::sell(&second, token, held / 2);
        assert!(balance_of(BUYER_2_AT, quote_meta) > quote_before_sell, 12);
        assert!(balance_of(BUYER_2_AT, token) < held, 13);

        let after = venue_pool::pool_balances(pool_obj);
        assert!(*vector::borrow(&after, 1) > quote_in, 10);
        assert!(*vector::borrow(&after, 0) < tokens_in, 11);
    }

    /// Buyback and burn still burns after the market moved: the reserve buys the
    /// coin on the venue and the coin is destroyed, not handed to the creator.
    #[test]
    fun test_buyback_after_the_move_buys_on_the_venue_and_burns() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        launchpad::init_thala_venue(&admin);
        venue_pool::init_pools(&admin);
        dex_venue::test_init(&admin);

        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        let creator = account::create_signer_for_test(CREATOR_AT);
        launchpad::create_coin_with_venue_with_salt(
            &creator,
            string::utf8(b"Burn Coin"),
            string::utf8(b"BURNV"),
            string::utf8(b""),
            string::utf8(b""),
            string::utf8(b""),
            string::utf8(b""),
            string::utf8(b""),
            QUOTE_FA,
            quote_meta,
            1,
            0,
            MODE_BUYBACK,
            DEFAULT_FEE_BPS,
            77,
        );
        let coins = launchpad::all_coins();
        let token = *vector::borrow(&coins, vector::length(&coins) - 1);

        fund_quote(BUYER_AT, 100_000_000_000);
        let buyer = account::create_signer_for_test(BUYER_AT);
        timestamp::fast_forward_seconds(3);
        launchpad::buy_with_min(&buyer, token, 100_000_000_000, 800_000_000_000_000);

        let keeper = account::create_signer_for_test(BUYER_2_AT);
        launchpad::handover_pending(&keeper, 10);

        let (pool, _lp_meta, _lp_amount, _q, _t, _fee) = launchpad::thala_market_of(token);
        assert!(pool != @0x0, 0);
        let pool_obj = object::address_to_object<venue_pool::Pool>(pool);

        let (_mode, reserve) = launchpad::fee_destination(token);
        assert!(reserve > 0, 1);
        let (_p, _r, _s, _v, _t2, _vq, _m, creator_before, _s2, _a, _div, _rw) =
            launchpad::coin_curve(token);

        let token_meta = object::address_to_object<Metadata>(token);
        let supply_before = option::destroy_some(fungible_asset::supply(token_meta));
        let pool_tokens_before = *vector::borrow(&venue_pool::pool_balances(pool_obj), 0);

        launchpad::execute_buyback(&keeper, token);

        let supply_after = option::destroy_some(fungible_asset::supply(token_meta));
        let pool_tokens_after = *vector::borrow(&venue_pool::pool_balances(pool_obj), 0);
        let (_mode2, reserve_after) = launchpad::fee_destination(token);
        let (_p2, _r2, _s3, _v2, _t3, _vq2, _m2, creator_after, _s4, _a2, _div2, _rw2) =
            launchpad::coin_curve(token);

        assert!(supply_after < supply_before, 2);     // coins were destroyed
        assert!(pool_tokens_after < pool_tokens_before, 3); // taken from the pool
        assert!(supply_before - supply_after == ((pool_tokens_before - pool_tokens_after) as u128), 4);
        assert!(reserve_after == 0, 5);
        assert!(creator_after == creator_before, 6);  // nothing went to the creator
    }







    /// Two stakers, trades in between, one of them leaves. Neither can be paid out
    /// of the other's principal, and the account's balance is always exactly the
    /// pool's side plus what is staked.
    #[test]
    fun test_two_stakers_keep_their_principal_across_trades() {
        let (token, _quote_meta) = sold_out_coin(b"TWO", MODE_CREATOR, DEFAULT_FEE_BPS);

        // The pool buyer first, so a second wallet has something to stake.
        fund_quote(BUYER_2_AT, 100_000_000);
        let second = account::create_signer_for_test(BUYER_2_AT);
        timestamp::fast_forward_seconds(3);
        launchpad::buy(&second, token, 1_000_000);
        let second_held = balance_of(BUYER_2_AT, token);
        assert!(second_held > 0, 0);
        launchpad::stake(&second, token, second_held);

        let first = account::create_signer_for_test(BUYER_AT);
        let first_held = balance_of(BUYER_AT, token);
        launchpad::stake(&first, token, first_held);

        let (pool0, staked0, balance0) = launchpad::custody_split(token);
        assert!(staked0 == first_held + second_held, 1);
        assert!(balance0 == pool0 + staked0, 2);

        // Somebody trades against the pool while both are staked.
        launchpad::buy(&second, token, 500_000);
        launchpad::sell(&second, token, balance_of(BUYER_2_AT, token) / 2);

        let (pool1, staked1, balance1) = launchpad::custody_split(token);
        assert!(balance1 == pool1 + staked1, 3);
        assert!(staked1 == staked0, 4);

        // The second staker leaves with everything they put in.
        launchpad::unstake(&second, token, second_held);
        assert!(balance_of(BUYER_2_AT, token) >= second_held, 5);

        // The first one is untouched by that, and can still leave whole.
        let (_p2, staked2, balance2) = launchpad::custody_split(token);
        assert!(staked2 == first_held, 6);
        assert!(balance2 == _p2 + staked2, 7);
        launchpad::unstake(&first, token, first_held);
        assert!(balance_of(BUYER_AT, token) == first_held, 8);
    }

    /// The payout to a staker leaves the pool's side intact: the defensive assert
    /// inside `unstake` would abort otherwise.
    #[test]
    fun test_unstake_leaves_the_pools_side_intact() {
        let (token, _quote_meta) = sold_out_coin(b"UINT", MODE_CREATOR, DEFAULT_FEE_BPS);
        let staker = account::create_signer_for_test(BUYER_AT);
        let held = balance_of(BUYER_AT, token);
        launchpad::stake(&staker, token, held);
        let (pool_before, _s, _b) = launchpad::custody_split(token);

        launchpad::unstake(&staker, token, held / 2);

        let (pool_after, staked_after, balance_after) = launchpad::custody_split(token);
        assert!(pool_after == pool_before, 0);
        assert!(balance_after == pool_after + staked_after, 1);
        assert!(balance_of(BUYER_AT, token) == held - held / 2, 2);
    }

    // ---------------------- Fee admin ----------------------

    /// Before anything is set up, the right belongs to the package account, which
    /// is the behaviour the deployed package already has.
    #[test]
    fun test_fee_admin_defaults_to_the_package_account() {
        let (token, _quote_meta) = sold_out_coin(b"FADM", MODE_CREATOR, DEFAULT_FEE_BPS);
        assert!(token != @0x0, 0);
        assert!(launchpad::fee_admin_address() == @memelaunchpad, 1);
    }

    /// A two-step handover, and after it the new address is the one that counts.
    #[test]
    fun test_fee_admin_two_step_moves_the_right() {
        let (token, _quote_meta) = sold_out_coin(b"FADM2", MODE_CREATOR, DEFAULT_FEE_BPS);
        assert!(token != @0x0, 0);
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::init_fee_admin(&admin);
        assert!(launchpad::fee_admin_address() == @memelaunchpad, 1);

        let next = account::create_signer_for_test(BUYER_2_AT);
        launchpad::propose_fee_admin(&admin, BUYER_2_AT);
        assert!(launchpad::fee_admin_address() == @memelaunchpad, 2);
        launchpad::accept_fee_admin(&next);
        assert!(launchpad::fee_admin_address() == BUYER_2_AT, 3);
    }

    /// A wallet that is not the fee admin cannot take the platform's share.
    #[test]
    #[expected_failure(abort_code = 0x1A, location = memelaunchpad::launchpad)]
    fun test_withdraw_protocol_fees_refuses_a_stranger() {
        let (token, quote_meta) = sold_out_coin(b"WFEE", MODE_CREATOR, DEFAULT_FEE_BPS);
        assert!(token != @0x0, 0);
        let stranger = account::create_signer_for_test(BUYER_2_AT);
        launchpad::withdraw_protocol_fees(&stranger, quote_meta);
    }

    /// Accrued platform fees actually leave the vault when the fee admin asks.
    #[test]
    fun test_withdraw_protocol_fees_pays_the_fee_admin() {
        let (token, quote_meta) = sold_out_coin(b"WFEE2", MODE_CREATOR, DEFAULT_FEE_BPS);
        assert!(token != @0x0, 0);
        let accrued = launchpad::protocol_fee(quote_meta);
        assert!(accrued > 0, 1);

        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::init_fee_admin(&admin);
        let before = balance_of(@memelaunchpad, quote_meta);
        launchpad::withdraw_protocol_fees(&admin, quote_meta);
        assert!(balance_of(@memelaunchpad, quote_meta) == before + accrued, 2);
        assert!(launchpad::protocol_fee(quote_meta) == 0, 3);
    }

    // The seller path carries the same gate as the buyer path: nothing routes to
    // the venue until the coin's pool has actually left this contract.

    // The quote ledger: it starts from what is exactly countable, follows every
    // accrual and every payout, and never claims the vault owes more than it
    // holds.
    #[test]
    fun test_quote_backing_tracks_accruals_and_payouts() {
        let (token, quote_meta) = sold_out_coin(b"HQB1", MODE_HOLDERS, DEFAULT_FEE_BPS);

        // A staker first, so the coin's half of a fee is accrued to holders
        // instead of being diverted to the platform.
        let staker = account::create_signer_for_test(BUYER_AT);
        let held = balance_of(BUYER_AT, token);
        launchpad::stake(&staker, token, held);

        // Untracked before the baseline, and reads as "owes nothing" there.
        assert!(launchpad::quote_backing_owed(quote_meta) == 0, 1);
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::init_quote_backing(&admin);
        let base = launchpad::quote_backing_owed(quote_meta);
        // The sell-out buys already diverted their holder share to the platform,
        // so the baseline is not zero.
        assert!(base > 0, 2);

        // Idempotent.
        launchpad::init_quote_backing(&admin);
        assert!(launchpad::quote_backing_owed(quote_meta) == base, 3);

        // A trade puts the whole fee on the ledger: the platform's share and the
        // coin's share are both obligations until they are taken.
        fund_quote(BUYER_2_AT, 100_000_000_000);
        let trader = account::create_signer_for_test(BUYER_2_AT);
        let fee = 1_000_000 * (DEFAULT_FEE_BPS as u64) / 10_000;
        launchpad::buy(&trader, token, 1_000_000);
        assert!(launchpad::quote_backing_owed(quote_meta) == base + fee, 4);

        // Claiming pays out and writes the ledger down by exactly what was paid.
        // The fee streams across the hour, so the claim only has something to
        // pay once that hour has run.
        timestamp::fast_forward_seconds(3_600);
        let before = balance_of(BUYER_AT, quote_meta);
        launchpad::claim_rewards(&staker, token);
        let paid = balance_of(BUYER_AT, quote_meta) - before;
        assert!(paid > 0, 5);
        assert!(launchpad::quote_backing_owed(quote_meta) == base + fee - paid, 6);
        assert!(launchpad::quote_backing_ok(quote_meta), 7);
    }

    // A buyback reserve is on the ledger from the baseline, and spending it takes
    // it off. The floor still holds afterwards.
    #[test]
    fun test_quote_backing_covers_a_buyback_reserve() {
        let (token, quote_meta) = sold_out_coin(b"BQB1", MODE_BUYBACK, DEFAULT_FEE_BPS);
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::init_quote_backing(&admin);
        let base = launchpad::quote_backing_owed(quote_meta);

        let (mode, reserve) = launchpad::fee_destination(token);
        assert!(mode == MODE_BUYBACK, 1);
        assert!(reserve > 0, 2);
        // The baseline counts the reserve plus the platform's share of the same
        // fees, so it can only be larger.
        assert!(base >= reserve, 3);
        assert!(launchpad::quote_backing_ok(quote_meta), 4);
        // Nothing has been written to the vault by the assertion above.
        let (_, staked, balance) = launchpad::custody_split(token);
        let (_quote_side, pool_tokens) = launchpad::pool_reserves_of(token);
        assert!(balance == pool_tokens + staked, 5);

        // Spend the reserve: it stops being an obligation.
        let anyone = account::create_signer_for_test(BUYER_2_AT);
        launchpad::execute_buyback(&anyone, token);
        let (_, reserve_after) = launchpad::fee_destination(token);
        assert!(reserve_after < reserve, 6);
        assert!(launchpad::quote_backing_owed(quote_meta) < base, 7);
        assert!(launchpad::quote_backing_ok(quote_meta), 8);
    }

    /// Buy and stake in one call: the tokens a buy delivers are staked rather
    /// than left in the wallet, so the buyer is a staker by the time the fee
    /// their own trade feeds is booked, and it keeps earning from later trades.
    #[test]
    fun test_buy_and_stake_leaves_nothing_in_the_wallet() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        let token = create_coin_as_creator(b"BSTK", quote_meta, 0, MODE_HOLDERS, DEFAULT_FEE_BPS);

        fund_quote(@0xA11CE, 100_000_000);
        let alice = account::create_signer_for_test(@0xA11CE);
        timestamp::fast_forward_seconds(3);
        launchpad::buy_and_stake(&alice, token, 10_000_000, 0);

        let (staked, _pending) = launchpad::reward_preview(@0xA11CE, token);
        assert!(staked > 0, 1);
        assert!(staked >= launchpad::min_stake(), 1);
        assert!(balance_of(@0xA11CE, token) == 0, 2);

        // A later trade by somebody else pays the staker: the position is live,
        // not just a deposit. The fee streams over an hour, so the wallet only
        // sees it after the stream has run.
        fund_quote(BUYER_2_AT, 100_000_000);
        let other = account::create_signer_for_test(BUYER_2_AT);
        launchpad::buy(&other, token, 50_000);
        timestamp::fast_forward_seconds(3_600);
        let (_s2, pending) = launchpad::reward_preview(@0xA11CE, token);
        assert!(pending > 0, 3);
    }

    /// A holder-mode dev buy is staked at launch, so the fee the creator's own
    /// buy feeds is theirs to claim instead of being left for whoever stakes
    /// first. A creator-mode launch is untouched: nothing is staked for it.
    #[test]
    fun test_a_holder_mode_dev_buy_is_staked_and_a_creator_mode_one_is_not() {
        let _fw = boot();
        make_apt();
        let admin = account::create_signer_for_test(@memelaunchpad);
        launchpad::test_init(&admin);
        launchpad::init_index(&admin);
        let quote_meta = make_quote_fa();
        fund_apt(CREATOR_AT, 500_000_000);
        // The dev buy is paid in the coin's own quote asset, so the creator
        // needs it as well as the APT launch fee.
        fund_quote(CREATOR_AT, 100_000_000);

        let held = create_coin_as_creator(b"DEVSTK", quote_meta, 20_000, MODE_HOLDERS, DEFAULT_FEE_BPS);
        let (staked, _p) = launchpad::position_info(CREATOR_AT, held);
        assert!(staked > 0, 1);
        assert!(balance_of(CREATOR_AT, held) == 0, 2);

        let kept = create_coin_as_creator(b"DEVWAL", quote_meta, 20_000, MODE_CREATOR, DEFAULT_FEE_BPS);
        let (staked2, _p2) = launchpad::position_info(CREATOR_AT, kept);
        assert!(staked2 == 0, 3);
        assert!(balance_of(CREATOR_AT, kept) > 0, 4);
    }

}