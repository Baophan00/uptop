/// A working two-asset weighted pool for testnet.
///
/// The published ThalaSwap V2 interface aborts in every function, so a launch
/// that graduates to a venue cannot be exercised on testnet. This module keeps
/// the same public surface the launchpad calls (`create_pool_weighted`,
/// `pools`, `swap_exact_in_weighted`, the pool views) and implements it with a
/// constant-product curve, so the handover path, the LP custody and the trades
/// after graduation can run end to end on a test network.
///
/// It is not ThalaSwap: the numbers it produces are not Thala's, and only the
/// two-asset, equal-weight, 30 bps case is implemented.
module thalaswap_v2::pool {
    use std::option::{Self, Option};
    use std::signer;
    use std::string;
    use std::vector;

    use aptos_framework::fungible_asset::{
        Self, BurnRef, FungibleAsset, Metadata, MintRef, TransferRef,
    };
    use aptos_framework::object::{Self, ExtendRef, Object};
    use aptos_framework::primary_fungible_store;

    const DEFAULT_FLASHLOAN_FEE_BPS: u64 = 1;
    const DEFAULT_SWAP_FEE_PROTOCOL_ALLOCATION_BPS: u64 = 2000;

    const MAX_WEIGHTED_POOL_ASSETS: u64 = 4;
    const MAX_STABLE_POOL_ASSETS: u64 = 6;
    const MIN_STABLE_DECIMALS_SUPPORTED: u8 = 6;
    const MAX_STABLE_DECIMALS_SUPPORTED: u8 = 12;

    const POOL_TYPE_STABLE: u8 = 100;
    const POOL_TYPE_WEIGHTED: u64 = 101;

    const LP_DECIMALS: u8 = 8;

    const E_NOT_ADMIN: u64 = 1;
    const E_POOL_SIZE: u64 = 2;
    const E_WEIGHTS: u64 = 3;
    const E_ZERO_AMOUNT: u64 = 4;
    const E_NOT_IN_POOL: u64 = 5;
    const E_NO_REGISTRY: u64 = 6;
    const E_POOL_LOCKED: u64 = 7;
    const E_INSUFFICIENT: u64 = 8;

    #[resource_group_member(group = aptos_framework::object::ObjectGroup)]
    struct Pool has key {
        extend_ref: ExtendRef,
        assets_metadata: vector<Object<Metadata>>,
        pool_type: u8,
        swap_fee_bps: u64,
        locked: bool,
        lp_token_mint_ref: MintRef,
        lp_token_transfer_ref: TransferRef,
        lp_token_burn_ref: BurnRef,
    }

    struct Flashloan {
        pool_obj: Object<Pool>,
        amounts: vector<u64>,
    }

    struct AddLiquidityPreview has drop {
        minted_lp_token_amount: u64,
        refund_amounts: vector<u64>,
    }

    struct RemoveLiquidityPreview has drop {
        withdrawn_amounts: vector<u64>,
    }

    struct SwapPreview has drop {
        amount_in: u64,
        amount_in_post_fee: u64,
        amount_out: u64,
        amount_normalized_in: u128,
        amount_normalized_out: u128,
        total_fee_amount: u64,
        protocol_fee_amount: u64,
        idx_in: u64,
        idx_out: u64,
        swap_fee_bps: u64,
    }

    /// Every pool this module has created, in creation order.
    struct Pools has key {
        all: vector<Object<Pool>>,
    }

    /// Must run once on a network where the package is already live. The
    /// publisher signs as the package account, which is the only address this
    /// resource may live at.
    public entry fun init_pools(admin: &signer) {
        assert!(signer::address_of(admin) == @thalaswap_v2, E_NOT_ADMIN);
        if (exists<Pools>(@thalaswap_v2)) { return };
        move_to(admin, Pools { all: vector[] });
    }

    // ------------------------------------------------------------------
    // Views over a pool
    // ------------------------------------------------------------------

    public fun pools(): vector<Object<Pool>> acquires Pools {
        if (!exists<Pools>(@thalaswap_v2)) { return vector[] };
        borrow_global<Pools>(@thalaswap_v2).all
    }

    public fun pool_assets_metadata(pool_obj: Object<Pool>): vector<Object<Metadata>> acquires Pool {
        borrow_global<Pool>(object::object_address(&pool_obj)).assets_metadata
    }

    public fun pool_type(pool_obj: Object<Pool>): u8 acquires Pool {
        borrow_global<Pool>(object::object_address(&pool_obj)).pool_type
    }

    public fun pool_is_weighted(pool_obj: Object<Pool>): bool acquires Pool {
        borrow_global<Pool>(object::object_address(&pool_obj)).pool_type == (POOL_TYPE_WEIGHTED as u8)
    }

    public fun pool_is_stable(_pool_obj: Object<Pool>): bool {
        false
    }

    public fun pool_swap_fee_bps(pool_obj: Object<Pool>): u64 acquires Pool {
        borrow_global<Pool>(object::object_address(&pool_obj)).swap_fee_bps
    }

    public fun pool_locked(pool_obj: Object<Pool>): bool acquires Pool {
        borrow_global<Pool>(object::object_address(&pool_obj)).locked
    }

    /// Not exposed in this test build: the LP metadata is handed out once, with
    /// the LP tokens themselves, at creation.
    public fun pool_lp_token_metadata(_pool_obj: Object<Pool>): Object<Metadata> { abort 0 }

    /// Not tracked separately in this test build; the launchpad reads the LP
    /// amount it received at creation, not this view.
    public fun pool_lp_token_supply(_pool_obj: Object<Pool>): u64 { 0 }

    public fun pool_balances(pool_obj: Object<Pool>): vector<u64> acquires Pool {
        let addr = object::object_address(&pool_obj);
        let metas = borrow_global<Pool>(addr).assets_metadata;
        let out = vector[];
        let i = 0;
        while (i < vector::length(&metas)) {
            vector::push_back(&mut out, primary_fungible_store::balance(addr, *vector::borrow(&metas, i)));
            i = i + 1;
        };
        out
    }

    public fun pool_size(_pool_obj: Object<Pool>): u64 { 2 }

    public fun pool_weights(_pool_obj: Object<Pool>): vector<u64> { vector[50, 50] }

    public fun pool_amp_factor(_pool_obj: Object<Pool>): u64 { 0 }

    public fun pool_balances_normalized(pool_obj: Object<Pool>): vector<u128> acquires Pool {
        let raw = pool_balances(pool_obj);
        let out = vector[];
        let i = 0;
        while (i < vector::length(&raw)) {
            vector::push_back(&mut out, (*vector::borrow(&raw, i) as u128));
            i = i + 1;
        };
        out
    }

    public fun pool_invariant(pool_obj: Object<Pool>): u256 acquires Pool {
        let raw = pool_balances(pool_obj);
        ((*vector::borrow(&raw, 0) as u256) * (*vector::borrow(&raw, 1) as u256))
    }

    public fun swap_fee_protocol_allocation_bps(): u64 { DEFAULT_SWAP_FEE_PROTOCOL_ALLOCATION_BPS }
    public fun flashloan_fee_bps(): u64 { DEFAULT_FLASHLOAN_FEE_BPS }
    public fun fees_metadata(): vector<Object<Metadata>> { vector[] }

    // ------------------------------------------------------------------
    // Creating a pool
    // ------------------------------------------------------------------

    public entry fun create_pool_weighted_entry(
        _user: &signer,
        _assets_metadata: vector<Object<Metadata>>,
        _amounts: vector<u64>,
        _weights: vector<u64>,
        _swap_fee_bps: u64,
    ) {
        abort 0
    }

    /// Takes the two sides as fungible assets and returns the pool plus the LP
    /// tokens for the initial liquidity, exactly as the launchpad expects.
    public fun create_pool_weighted(
        assets: vector<FungibleAsset>,
        weights: vector<u64>,
        swap_fee_bps: u64,
    ): (Object<Pool>, FungibleAsset) acquires Pools {
        assert!(vector::length(&assets) == 2, E_POOL_SIZE);
        assert!(vector::length(&weights) == 2, E_WEIGHTS);
        assert!(*vector::borrow(&weights, 0) == 50 && *vector::borrow(&weights, 1) == 50, E_WEIGHTS);
        assert!(exists<Pools>(@thalaswap_v2), E_NO_REGISTRY);

        let a0 = vector::pop_back(&mut assets);
        let a1 = vector::pop_back(&mut assets);
        vector::destroy_empty(assets);
        let m0 = fungible_asset::metadata_from_asset(&a0);
        let m1 = fungible_asset::metadata_from_asset(&a1);
        let amount0 = fungible_asset::amount(&a0);
        let amount1 = fungible_asset::amount(&a1);
        assert!(amount0 > 0 && amount1 > 0, E_ZERO_AMOUNT);
        assert!(object::object_address(&m0) != object::object_address(&m1), E_WEIGHTS);

        let constructor_ref = object::create_object(@thalaswap_v2);
        let pool_signer = object::generate_signer(&constructor_ref);
        let pool_addr = signer::address_of(&pool_signer);

        primary_fungible_store::deposit(pool_addr, a0);
        primary_fungible_store::deposit(pool_addr, a1);

        let lp_constructor_ref = object::create_sticky_object(pool_addr);
        let lp_signer = object::generate_signer(&lp_constructor_ref);
        let _lp_addr = signer::address_of(&lp_signer);
        primary_fungible_store::create_primary_store_enabled_fungible_asset(
            &lp_constructor_ref,
            option::none(),
            std::string::utf8(b"Uptop venue LP"),
            std::string::utf8(b"ULP"),
            LP_DECIMALS,
            std::string::utf8(b""),
            std::string::utf8(b""),
        );
        let mint_ref = fungible_asset::generate_mint_ref(&lp_constructor_ref);
        let burn_ref = fungible_asset::generate_burn_ref(&lp_constructor_ref);
        let transfer_ref = fungible_asset::generate_transfer_ref(&lp_constructor_ref);

        let lp_amount = sqrt((amount0 as u128) * (amount1 as u128));
        assert!(lp_amount > 0, E_ZERO_AMOUNT);
        let lp_fa = fungible_asset::mint(&mint_ref, (lp_amount as u64));

        move_to(&pool_signer, Pool {
            extend_ref: object::generate_extend_ref(&constructor_ref),
            assets_metadata: vector[m0, m1],
            pool_type: (POOL_TYPE_WEIGHTED as u8),
            swap_fee_bps,
            locked: false,
            lp_token_mint_ref: mint_ref,
            lp_token_transfer_ref: transfer_ref,
            lp_token_burn_ref: burn_ref,
        });

        let pool_obj = object::address_to_object<Pool>(pool_addr);
        let registry = borrow_global_mut<Pools>(@thalaswap_v2);
        vector::push_back(&mut registry.all, pool_obj);

        (pool_obj, lp_fa)
    }

    // ------------------------------------------------------------------
    // Trading
    // ------------------------------------------------------------------

    public entry fun swap_exact_in_weighted_entry(
        _account: &signer,
        _pool_obj: Object<Pool>,
        _asset_in: FungibleAsset,
        _asset_out_metadata: Object<Metadata>,
    ) {
        abort 0
    }

    /// Constant product with the pool's own fee taken from the input.
    public fun swap_exact_in_weighted(
        account: &signer,
        pool_obj: Object<Pool>,
        asset_in: FungibleAsset,
        asset_out_metadata: Object<Metadata>,
    ): FungibleAsset acquires Pool {
        let pool_addr = object::object_address(&pool_obj);
        let pool = borrow_global<Pool>(pool_addr);
        assert!(!pool.locked, E_POOL_LOCKED);

        let meta_in = fungible_asset::metadata_from_asset(&asset_in);
        let amount_in = fungible_asset::amount(&asset_in);
        assert!(amount_in > 0, E_ZERO_AMOUNT);

        let idx_in = index_of(&pool.assets_metadata, meta_in);
        let idx_out = index_of(&pool.assets_metadata, asset_out_metadata);
        assert!(idx_in != idx_out, E_NOT_IN_POOL);

        let fee = (amount_in as u128) * (pool.swap_fee_bps as u128) / 10000;
        let net_in = (amount_in as u128) - fee;

        let meta_in_obj = *vector::borrow(&pool.assets_metadata, idx_in);
        let reserve_in = (primary_fungible_store::balance(pool_addr, meta_in_obj) as u128);
        let reserve_out = (primary_fungible_store::balance(pool_addr, asset_out_metadata) as u128);
        assert!(reserve_in > 0 && reserve_out > 0, E_INSUFFICIENT);

        let out = reserve_out * net_in / (reserve_in + net_in);
        assert!(out > 0, E_INSUFFICIENT);

        primary_fungible_store::deposit(pool_addr, asset_in);
        let vs = object::generate_signer_for_extending(&pool.extend_ref);
        let _ = account;
        primary_fungible_store::withdraw(&vs, asset_out_metadata, (out as u64))
    }

    public entry fun swap_exact_in_stable_entry(
        _account: &signer,
        _pool_obj: Object<Pool>,
        _asset_in: FungibleAsset,
        _metadata_out: Object<Metadata>,
    ) {
        abort 0
    }

    public fun swap_exact_in_stable(
        _account: &signer,
        _pool_obj: Object<Pool>,
        _asset_in: FungibleAsset,
        _metadata_out: Object<Metadata>,
    ): FungibleAsset {
        abort 0
    }

    public entry fun swap_exact_out_weighted_entry(
        _account: &signer,
        _pool_obj: Object<Pool>,
        _asset_in: FungibleAsset,
        _asset_out_metadata: Object<Metadata>,
        _amount_out: u64,
    ) {
        abort 0
    }

    public fun swap_exact_out_weighted(
        _account: &signer,
        _pool_obj: Object<Pool>,
        _asset_in: FungibleAsset,
        _asset_out_metadata: Object<Metadata>,
        _amount_out: u64,
    ): (FungibleAsset, FungibleAsset) {
        abort 0
    }

    public entry fun swap_exact_out_stable_entry(
        _account: &signer,
        _pool_obj: Object<Pool>,
        _asset_in: FungibleAsset,
        _asset_out_metadata: Object<Metadata>,
        _amount_out: u64,
    ) {
        abort 0
    }

    public fun swap_exact_out_stable(
        _account: &signer,
        _pool_obj: Object<Pool>,
        _asset_in: FungibleAsset,
        _asset_out_metadata: Object<Metadata>,
        _amount_out: u64,
    ): (FungibleAsset, FungibleAsset) {
        abort 0
    }

    // ------------------------------------------------------------------
    // Liquidity
    // ------------------------------------------------------------------

    public fun remove_liquidity(pool_obj: Object<Pool>, lp_token: FungibleAsset): vector<FungibleAsset>
    acquires Pool {
        let pool_addr = object::object_address(&pool_obj);
        let pool = borrow_global<Pool>(pool_addr);
        let lp_amount = fungible_asset::amount(&lp_token);
        assert!(lp_amount > 0, E_ZERO_AMOUNT);

        let lp_meta = fungible_asset::metadata_from_asset(&lp_token);
        let supply = option::destroy_some(fungible_asset::supply(lp_meta));
        let vs = object::generate_signer_for_extending(&pool.extend_ref);

        let out = vector[];
        let i = 0;
        while (i < vector::length(&pool.assets_metadata)) {
            let meta = *vector::borrow(&pool.assets_metadata, i);
            let reserve = primary_fungible_store::balance(pool_addr, meta);
            let amount = ((reserve as u128) * (lp_amount as u128) / supply) as u64;
            let fa = primary_fungible_store::withdraw(&vs, meta, amount);
            vector::push_back(&mut out, fa);
            i = i + 1;
        };

        fungible_asset::burn(&pool.lp_token_burn_ref, lp_token);
        out
    }

    public entry fun remove_liquidity_entry(
        _user: &signer,
        _pool_obj: Object<Pool>,
        _lp_token_metadata: Object<Metadata>,
        _amount: u64,
        _min_amount_outs: vector<u64>,
    ) {
        abort 0
    }

    public fun preview_swap_exact_in_weighted(
        pool_obj: Object<Pool>,
        metadata_in: Object<Metadata>,
        metadata_out: Object<Metadata>,
        amount_in: u64,
        _trader: Option<address>,
    ): SwapPreview acquires Pool {
        let pool_addr = object::object_address(&pool_obj);
        let pool = borrow_global<Pool>(pool_addr);
        let fee = (amount_in as u128) * (pool.swap_fee_bps as u128) / 10000;
        let net_in = (amount_in as u128) - fee;
        let reserve_in = (primary_fungible_store::balance(pool_addr, metadata_in) as u128);
        let reserve_out = (primary_fungible_store::balance(pool_addr, metadata_out) as u128);
        let out = if (reserve_in == 0 || reserve_out == 0) { 0 } else { reserve_out * net_in / (reserve_in + net_in) };

        SwapPreview {
            amount_in,
            amount_in_post_fee: (net_in as u64),
            amount_out: (out as u64),
            amount_normalized_in: net_in,
            amount_normalized_out: out,
            total_fee_amount: (fee as u64),
            protocol_fee_amount: 0,
            idx_in: index_of(&pool.assets_metadata, metadata_in),
            idx_out: index_of(&pool.assets_metadata, metadata_out),
            swap_fee_bps: pool.swap_fee_bps,
        }
    }

    public fun preview_swap_exact_in_stable(
        _pool_obj: Object<Pool>, _metadata_in: Object<Metadata>, _metadata_out: Object<Metadata>,
        _amount_in: u64, _trader: Option<address>,
    ): SwapPreview { abort 0 }

    public fun preview_swap_exact_out_weighted(
        _pool_obj: Object<Pool>, _metadata_in: Object<Metadata>, _metadata_out: Object<Metadata>,
        _amount_out: u64, _trader: Option<address>,
    ): SwapPreview { abort 0 }

    public fun preview_swap_exact_out_stable(
        _pool_obj: Object<Pool>, _metadata_in: Object<Metadata>, _metadata_out: Object<Metadata>,
        _amount_out: u64, _trader: Option<address>,
    ): SwapPreview { abort 0 }

    public fun preview_add_liquidity_weighted(
        _pool_obj: Object<Pool>, _metadata: vector<Object<Metadata>>, _amounts: vector<u64>,
    ): AddLiquidityPreview { abort 0 }

    public fun preview_add_liquidity_stable(
        _pool_obj: Object<Pool>, _metadata: vector<Object<Metadata>>, _amounts: vector<u64>,
    ): AddLiquidityPreview { abort 0 }

    public fun preview_remove_liquidity(
        _pool_obj: Object<Pool>, _lp_token_metadata: Object<Metadata>, _lp_token_amount: u64,
    ): RemoveLiquidityPreview { abort 0 }

    // ------------------------------------------------------------------
    // Kept for ABI compatibility, not implemented here
    // ------------------------------------------------------------------

    public entry fun create_pool_stable_entry(
        _user: &signer, _assets_metadata: vector<Object<Metadata>>, _amounts: vector<u64>,
        _swap_fee_bps: u64, _amp_factor: u64,
    ) { abort 0 }

    public fun create_pool_stable(
        _assets: vector<FungibleAsset>, _swap_fee_bps: u64, _amp_factor: u64,
    ): (Object<Pool>, FungibleAsset) { abort 0 }

    public entry fun add_liquidity_weighted_entry(
        _user: &signer, _pool_obj: Object<Pool>, _amounts: vector<u64>, _min_amount_out: u64,
    ) { abort 0 }

    public fun add_liquidity_weighted(
        _pool_obj: Object<Pool>, _assets: vector<FungibleAsset>,
    ): (FungibleAsset, vector<FungibleAsset>) { abort 0 }

    public entry fun add_liquidity_stable_entry(
        _user: &signer, _pool_obj: Object<Pool>, _amounts: vector<u64>, _min_amount_out: u64,
    ) { abort 0 }

    public fun add_liquidity_stable(_pool_obj: Object<Pool>, _assets: vector<FungibleAsset>): FungibleAsset { abort 0 }

    public fun flashloan(_pool_obj: Object<Pool>, _amounts: vector<u64>): (vector<FungibleAsset>, Flashloan) { abort 0 }
    public fun pay_flashloan(_assets: vector<FungibleAsset>, _loan: Flashloan) { abort 0 }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    fun index_of(metas: &vector<Object<Metadata>>, needle: Object<Metadata>): u64 {
        let i = 0;
        while (i < vector::length(metas)) {
            if (object::object_address(vector::borrow(metas, i)) == object::object_address(&needle)) { return i };
            i = i + 1;
        };
        abort E_NOT_IN_POOL
    }

    fun sqrt(x: u128): u128 {
        if (x == 0) { return 0 };
        let z = (x + 1) / 2;
        let y = x;
        while (z < y) {
            y = z;
            z = (x / z + z) / 2;
        };
        y
    }
}
