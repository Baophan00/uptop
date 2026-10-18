/// Module: launchpad
///
/// Meme coin launchpad. Every coin has a bonding curve and a staker pool.
///
/// Fees, charged in the coin's quote asset on a buy and on a sell alike:
///
///   The creator chooses the coin's own total trade fee, 0 to 2%, when the coin
///   is made. It is stored on the coin and frozen there. On top of it, buys pay
///   a declining anti-snipe surcharge for the first three seconds. Everything a
///   coin charges is divided so that the platform takes 30% of it, and the rest
///   goes to the destination the creator picked:
///
///     MODE_CREATOR  0  the creator, claimed from the coin page
///     MODE_HOLDERS  1  split by stake among the coin's stakers
///     MODE_BUYBACK  2  buys the coin off its curve and takes it out of supply
///
///   A coin that charges 0 pays the platform nothing, and the platform is never
///   charged on top of the coin's fee. Both the fee and the destination are
///   fields on the coin, fixed at creation, and no function changes either.
///
/// Creating a coin costs a flat 0.5 APT, paid to TREASURY in the same
/// transaction.
///
/// Multi-quote: a coin is quoted in APT or in a fungible asset such as USDC.
/// Every quote asset — APT included — travels the same `primary_fungible_store`
/// path, so there is no per-asset special case.

module memelaunchpad::launchpad {
    use std::string::{Self, String};
    use std::signer;
    use std::vector;
    use std::option;
    use std::bcs;
    use aptos_framework::object::{Self, Object, ObjectCore};
    use aptos_framework::fungible_asset::{Self, Metadata, MintRef, BurnRef};
    use aptos_framework::primary_fungible_store;
    use aptos_framework::coin;
    use aptos_framework::aptos_coin::AptosCoin;
    use aptos_framework::account::{Self, SignerCapability};
    use aptos_framework::table::{Self, Table};
    use aptos_framework::event;
    use aptos_framework::timestamp;
    use aptos_framework::transaction_context;
    use memelaunchpad::dex_venue;
    use memelaunchpad::quote_registry;
    use memelaunchpad::venue_book;
    use thalaswap_v2::pool as thala;

    // ============================================================
    // Constants
    // ============================================================

    const MAX_SUPPLY: u64 = 1_000_000_000_000_000; // 1B, 6 decimals
    const DECIMALS: u8 = 6;

    /// The whole supply is split once, at launch: the curve sells exactly
    /// CURVE_TOKENS, and POOL_TOKENS is held back for the eventual DEX pool.
    /// The curve is sold out the moment all of CURVE_TOKENS has been bought.
    const CURVE_TOKENS: u64 = 800_000_000_000_000; // 800M, 80%
    const POOL_TOKENS: u64 = 200_000_000_000_000; // 200M, 20%

    /// Starting reserves of the constant-product curve. The token reserve is
    /// virtual — larger than anything the curve will ever actually sell — so
    /// the curve opens low and never reaches its asymptote. The quote reserve
    /// is a fixed number of whole quote units per decade of the quote asset's
    /// decimals, so the decimals cancel against the display scale and the
    /// whole-unit figures are set by which quote KIND a coin is launched on;
    /// see `virtual_quote_per_decade` for the two numbers.
    const VIRTUAL_TOKEN_INIT: u64 = 1_073_000_000_000_000; // 1.073B tokens
    /// The virtual quote reserve an APT-quoted curve starts with, in whole quote
    /// units (scaled by the quote asset's decimals — see `virtual_quote_for`).
    ///
    /// This is what sets the opening market cap: with the token side fixed at
    /// `VIRTUAL_TOKEN_INIT`, a fresh coin opens at roughly this many units of
    /// market cap. The reference launchpads work the same way — pump.fun's
    /// ~30 SOL of virtual reserve is what puts its coins at ~$4k on the first
    /// block. At 5 119 an APT coin opens near 4 770 APT of market cap, and the
    /// curve sells out at 15 000.7326 APT raised, ~73 690 APT of market cap: the
    /// same ~15x between open and sellout the reference launchpads run.
    const VIRTUAL_QUOTE_PER_DECADE: u64 = 5_119;

    /// The same dial for a coin quoted in a fungible asset — USDC, USDt. A
    /// stablecoin pair graduates at a round 12 000, so its curve carries 4 095
    /// whole quote units instead of 5 119. That is exact, not a rounding:
    /// `4_095 × 800 000 000 000 000 / 273 000 000 000 000 = 12 000`, so a
    /// stablecoin pair sells out at 12 000.000000 in ANY FA decimals, and the
    /// interface can show the target without a hint of a remainder.
    ///
    /// One dial moves the opening market cap and the raise target together, so
    /// a stablecoin pair also opens 20% lower than an APT one. The number is
    /// frozen into each coin at creation (see `CurveState.virtual_quote`), so
    /// changing this never restates a coin that is already on chain.
    const VIRTUAL_QUOTE_PER_DECADE_FA: u64 = 4_095;

    const BPS_DENOMINATOR: u64 = 10_000;

    /// The creator's fee slider: a coin may charge 0 to 2% on a trade. Chosen
    /// once at creation and frozen with the coin.
    const MAX_FEE_BPS: u64 = 200;

    /// The platform's share of a coin's own fee: a flat 30% of it, taken INSIDE
    /// the fee and never on top. A coin that charges 0 pays the platform
    /// nothing, and a coin that charges 2% pays the platform 0.6%: the
    /// platform's cut moves with the creator's slider and has no ceiling of its
    /// own.
    const PLATFORM_SHARE_BPS: u64 = 3_000;

    /// Flat fee for one successful token creation: 0.5 APT, in octas. Charged
    /// in the same transaction as the create and paid to TREASURY.
    const LAUNCH_FEE_OCTAS: u64 = 50_000_000;

    /// Where the launch fee goes: the module account, the same address the
    /// platform's share of the trade fee is withdrawn to. Deliberately not the
    /// vault and not the fee treasury, so a launch fee can never be mistaken
    /// for curve liquidity or for a trade fee.
    const TREASURY: address = @memelaunchpad;

    const E_INVALID_FEE_MODE: u64 = 16;
    /// The coin's own fee is outside the creator's slider, 0 to MAX_FEE_BPS.
    const E_FEE_TOO_HIGH: u64 = 18;

    /// The pool a completed curve left behind holds no tokens, so a buy there
    /// has nothing to deliver.
    const E_POOL_EMPTY: u64 = 19;

    /// Where a coin's share goes. Chosen at creation, fixed afterwards.
    const MODE_CREATOR: u8 = 0;
    const MODE_HOLDERS: u8 = 1;
    const MODE_BUYBACK: u8 = 2;

    /// Declining extra fee on BUYS ONLY, measured from the coin's own on-chain
    /// creation time (`CurveState.created_at`, written by `create_coin` from
    /// `timestamp::now_seconds()`) — never from a value a caller supplies.
    ///
    ///   age 0 s    5%   total buy fee 6%
    ///   age 1 s    3%   total buy fee 4%
    ///   age 2 s    1%   total buy fee 2%
    ///   age >= 3 s 0%   total buy fee 1%
    ///
    /// `timestamp::now_seconds()` resolves to whole seconds, so the finest
    /// boundary the framework can express is one second; the tiers are defined
    /// on that integer, which makes every boundary deterministic rather than
    /// dependent on sub-second behaviour. Sells never carry a surcharge.
    ///
    /// This raises the cost of being the very first buyer. It does not stop
    /// bots, Sybil wallets or front-running.
    const ANTI_SNIPE_T1_BPS: u64 = 500;
    const ANTI_SNIPE_T2_BPS: u64 = 300;
    const ANTI_SNIPE_T3_BPS: u64 = 100;

    const TOKEN_SCALE: u64 = 1_000_000;
    const MAX_ICON_LEN: u64 = 24_000;
    /// The framework caps a fungible asset's icon_uri at 512 bytes. An inline
    /// image data URI rarely fits, and passing a longer one aborts the whole
    /// create transaction — so the FA field is filled only when it fits.
    const MAX_FA_URI: u64 = 512;
    const ACC_SCALE: u128 = 1_000_000_000_000;

    /// Holder fees are not paid out the instant they are charged. Each coin's
    /// holder fees stream to its stakers over this window, so a wallet that
    /// stakes one second before a big trade earns one second of the stream
    /// instead of a full share of that trade's fee. One hour: long enough that
    /// sitting out the stream is not free, short enough that a coin which lives
    /// for an afternoon still pays its stakers several times.
    const EPOCH_SECS: u64 = 3_600;

    /// Total stake, in token base units, below which a coin's holder fees are
    /// not streamed at all. 1,000,000 whole tokens (the module mints 6
    /// decimals): a stake this size costs real quote, so a one-base-unit stake
    /// cannot sit in front of a coin's fees and collect them.
    const MIN_STAKE: u64 = 1_000_000_000_000;

    /// A stream that loses all its stakers mid-flight parks the unstreamed
    /// remainder instead of handing it to the next staker to appear. After this
    /// long with no eligible stake, the remainder goes to the platform.
    const PARK_MAX_SECS: u64 = 86_400;

    const QUOTE_APT: u8 = 1;
    const QUOTE_FA: u8 = 2;

    /// APT's own fungible-asset metadata object.
    const APT_FA: address = @0xa;

    /// How many fills a coin's own trade log keeps. A ring buffer, so the cost
    /// of recording a trade is the same however long the coin has traded; the
    /// interface only ever reads the tail for the chart and the trade list.
    const TRADE_LOG_SIZE: u64 = 100;

    /// How many distinct holders a coin's own list keeps addresses for. A
    /// `Table` cannot be walked, so the holder page needs a list to iterate;
    /// capping it keeps a buy's gas bounded even on a coin with thousands of
    /// holders. The exact count is tracked separately and stays exact.
    const HOLDER_LOG_MAX: u64 = 200;

    // ============================================================
    // Errors
    // ============================================================

    const E_INVALID_NAME: u64 = 1;
    const E_INVALID_SYMBOL: u64 = 2;
    const E_ICON_TOO_LARGE: u64 = 3;
    const E_TOKEN_NOT_FOUND: u64 = 4;
    const E_INVALID_AMOUNT: u64 = 5;
    const E_INVALID_PRICE: u64 = 7;
    const E_INVALID_QUOTE: u64 = 8;
    const E_SUPPLY_EXCEEDED: u64 = 9;
    const E_INSUFFICIENT_TOKENS: u64 = 10;
    const E_NOT_ADMIN: u64 = 11;
    const E_NO_FEES: u64 = 12;
    const E_INSUFFICIENT_STAKE: u64 = 13;
    const E_INVALID_QUOTE_META: u64 = 14;
    /// The buy is smaller than the cost of one whole token, so it would round
    /// to zero tokens. Reported separately from E_INVALID_AMOUNT so the UI can
    /// tell the user the real minimum instead of a generic failure.
    const E_BUY_TOO_SMALL: u64 = 15;
    /// A trade delivered less than the caller's slippage floor allowed, so the
    /// whole transaction is reverted. Checked against what the trade ACTUALLY
    /// delivers — the tokens a buy mints, or the quote a sell pays out, after
    /// the order is clamped to what the curve has left and after fees — never
    /// against the nominal order the caller typed. A partially filled order is
    /// judged on the part that lands.
    const E_SLIPPAGE_EXCEEDED: u64 = 17;
    /// The vault did not end up exactly `amount` better off after a quote
    /// deposit. A plain fungible asset always moves the whole amount, so this
    /// only fires for an asset that skims on transfer (a transfer fee or a
    /// dispatchable transfer function). Without the check such an asset leaves
    /// the curve credited quote the vault never received.
    const E_QUOTE_TRANSFER_MISMATCH: u64 = 20;
    /// The address a coin would occupy already holds an object: this
    /// (creator, ticker, salt) has been launched before.
    const E_COIN_ADDRESS_TAKEN: u64 = 21;

    /// Handing a coin to the external DEX is only for a curve that has already
    /// sold out: there is a pool to move only once there has been a sell-out.
    /// ThalaSwap v2's package, as the venue record names it.
    const THALA_VENUE: address = @thalaswap_v2;
    /// The fee the venue pool is created with: 0.3%, the rate Thala's own pools
    /// run at. Fixed here rather than passed in, so no caller can set a pool fee
    /// that a coin's traders would then be stuck with.
    const THALA_POOL_FEE_BPS: u64 = 30;
    const E_NOT_MIGRATED: u64 = 22;
    /// The coin's market is already on the venue.
    const E_ALREADY_HANDED_OVER: u64 = 29;
    /// The venue bookkeeping was never stood up on this package.
    const E_VENUE_NOT_INIT: u64 = 30;
    /// The pool book does not exist yet: an upgrade added it after the package
    /// was published, and `init_pool_book_store` has not been called.
    const E_POOL_BOOK_MISSING: u64 = 23;
    /// The book already lists this coin; the backfill runs once per coin.
    const E_POOL_BOOK_INITIALISED: u64 = 24;
    /// The book holds fewer tokens than the call would take.
    const E_POOL_BOOK_UNDERFLOW: u64 = 25;
    /// The signer is not the current fee admin.
    const E_NOT_FEE_ADMIN: u64 = 26;
    /// The venue has no pool for this pair, so there is no market to route to.
    const E_NO_VENUE_POOL: u64 = 27;
    /// This entry applies only once the coin's pool has left this contract.
    const E_NOT_HANDED_OVER: u64 = 28;
    /// `propose_fee_admin` before `init_fee_admin` has run: there is no stored
    /// admin to move the right from yet.
    const E_FEE_ADMIN_NOT_INIT: u64 = 29;
    /// An outflow would leave the vault short of the quote it owes. Checked only
    /// when the quote ledger exists (see `init_quote_backing`).
    const E_QUOTE_BACKING_UNDERFLOW: u64 = 30;

    /// A coin was asked to move to a venue this package has no handover for.
    /// Held in the venue book so the refusal is loud rather than a coin that
    /// quietly keeps half a market.
    const E_VENUE_NOT_WIRED: u64 = 31;

    // ============================================================
    // Events
    // ============================================================

    #[event]
    struct CoinCreated has drop, store {
        token: address,
        creator: address,
        name: String,
        symbol: String,
        quote: u8,
        quote_meta: address,
        /// The coin's virtual reserves, fixed at launch. They are what every
        /// quote on the curve is derived from.
        virtual_quote: u64,
        virtual_token: u64,
        dev_buy: u64,
        timestamp: u64,
    }

    #[event]
    struct CoinBought has drop, store {
        token: address,
        buyer: address,
        token_amount: u64,
        quote_amount: u64,
        fee: u64,
        platform_fee: u64,
        coin_fee: u64,
        mode: u8,
        new_price: u64,
        timestamp: u64,
    }

    #[event]
    struct CoinSold has drop, store {
        token: address,
        seller: address,
        token_amount: u64,
        quote_amount: u64,
        fee: u64,
        platform_fee: u64,
        coin_fee: u64,
        mode: u8,
        new_price: u64,
        timestamp: u64,
    }

    #[event]
    struct CurveCompleted has drop, store {
        token: address,
        quote_raised: u64,
        tokens_sold: u64,
        /// The pool's share, minted into the vault at the same moment.
        pool_tokens: u64,
        timestamp: u64,
    }

    #[event]
    struct CreatorFeesClaimed has drop, store {
        token: address,
        creator: address,
        amount: u64,
        timestamp: u64,
    }

    #[event]
    struct ProtocolFeesWithdrawn has drop, store {
        admin: address,
        quote_meta: address,
        amount: u64,
        timestamp: u64,
    }

    #[event]
    struct Staked has drop, store {
        token: address,
        user: address,
        amount: u64,
        timestamp: u64,
    }

    #[event]
    struct Unstaked has drop, store {
        token: address,
        user: address,
        amount: u64,
        timestamp: u64,
    }

    #[event]
    struct RewardAccrued has drop, store {
        token: address,
        quote_meta: address,
        amount: u64,
        /// false when nobody was staked and the share went to the platform.
        distributed: bool,
        timestamp: u64,
    }

    #[event]
    struct RewardClaimed has drop, store {
        token: address,
        user: address,
        amount: u64,
        timestamp: u64,
    }

    /// A parked remainder that never found an eligible staker, sent to the
    /// platform instead of waiting for one.
    #[event]
    struct StreamSwept has drop, store {
        token: address,
        quote_meta: address,
        amount: u64,
        timestamp: u64,
    }

    // ============================================================
    // State
    // ============================================================

    struct CoinInfo has store {
        creator: address,
        name: String,
        symbol: String,
        icon_uri: String,
        description: String,
        website: String,
        twitter: String,
        telegram: String,
        quote: u8,
        /// FA metadata object: `0xa` for APT, the asset's object otherwise.
        quote_meta: address,
        created_at: u64,
    }

    struct CurveState has store {
        /// Starting reserves of the constant-product curve, fixed at launch.
        /// The reserves actually used for pricing are these plus everything the
        /// curve has raised and minus everything it has sold — see
        /// `current_reserves`.
        virtual_quote: u64,
        virtual_token: u64,
        tokens_sold: u64,
        /// Net quote credited to the curve, fees excluded.
        quote_raised: u64,
        volume: u64,
        trade_count: u64,
        creator_fees: u64,
        /// Quote set aside for buyback and burn, not yet spent.
        buyback_reserve: u64,
        migrated: bool,
        created_at: u64,
    }

    struct RewardState has store {
        total_staked: u64,
        /// Reward units per staked token unit, scaled by ACC_SCALE.
        acc_per_share: u128,
        /// Holder fees that arrived with nobody staked. Routed to the platform
        /// rather than stranded, or handed to whoever stakes first.
        diverted_to_platform: u64,
        total_rewarded: u64,
    }

    struct Coin has store {
        info: CoinInfo,
        curve: CurveState,
        rewards: RewardState,
        /// This coin's own total trade fee in bps, chosen by its creator from 0
        /// to `MAX_FEE_BPS` and frozen here. The platform's share of that fee and the
        /// coin's destination share are both derived from it.
        fee_bps: u16,
        /// Where this coin's share of the fee goes. Fixed at creation.
        fee_mode: u8,
        mint_ref: MintRef,
        burn_ref: BurnRef,
    }

    struct Launchpad has key {
        coins: Table<address, Coin>,
        order: vector<address>,
    }


    /// Lifetime totals of money that has LEFT the contract, per destination and
    /// per quote asset. The counters the page reads as "still in the contract"
    /// fall when somebody claims, so without these a coin reads as if it paid
    /// less than it did. Totals start at zero on the deployment that adds this
    /// resource: they count from there, never backfilled.
    struct Lifetime has key {
        creator_claimed: Table<address, u64>,
        protocol_withdrawn: Table<address, u64>,
        buyback_spent: Table<address, u64>,
        rewards_claimed: Table<address, u64>,
    }

    /// Stand the lifetime counters up on a package published without them.
    public entry fun init_lifetime(admin: &signer) {
        assert!(signer::address_of(admin) == @memelaunchpad, E_NOT_ADMIN);
        if (exists<Lifetime>(@memelaunchpad)) { return };
        move_to(admin, Lifetime {
            creator_claimed: table::new(),
            protocol_withdrawn: table::new(),
            buyback_spent: table::new(),
            rewards_claimed: table::new(),
        });
    }

    /// Protocol fees, kept per quote asset so APT and USDC never mix.
    struct FeeTreasury has key {
        by_meta: Table<address, u64>,
    }

    /// How much quote the vault owes, per quote asset: platform fees not yet
    /// withdrawn, creator fees not yet claimed, buyback reserves not yet spent,
    /// and holder rewards that have accrued but not yet been claimed.
    ///
    /// The token side of the vault has an invariant enforced on every unstake
    /// (`vault balance >= pool_tokens_of`) because holders already lost tokens to
    /// this bug class once. Quote has no such guard: it relies on every outflow
    /// being bounded by a counter that a matching accrual funded. That reasoning
    /// holds only as long as nobody adds an outflow without one, and the vault
    /// keeps ONE quote balance shared by every coin. This ledger makes the
    /// reasoning checkable on chain: the vault must always hold at least what
    /// this owes, per asset, after every outflow.
    ///
    /// Absent means untracked: nothing reads it until `init_quote_backing` has
    /// created it, so an upgrade cannot block a claim by not knowing the answer.
    struct QuoteBacking has key {
        by_meta: Table<address, u64>,
    }

    /// The ledger was written down to zero because an outflow was larger than
    /// what it said was owed. Nothing was blocked; this exists so a miscount is
    /// visible instead of silent.
    #[event]
    struct QuoteBackingClamped has drop, store {
        quote_meta: address,
        owed: u64,
        spent: u64,
        timestamp: u64,
    }

    struct Vault has key {
        signer_cap: SignerCapability,
    }

    /// Fees a coin's holder mode earned while nobody was staked.
    ///
    /// There is no share to divide by while `total_staked` is 0, so the amount
    /// waits here instead of being handed to the platform. The first stake folds
    /// the whole pot into the accumulator, which pays it out pro-rata like any
    /// other holder fee: the holders the creator chose still receive it.
    /// Coins whose curve has completed while the venue was switched on, in the
    /// order they finished: the queue `handover_pending` drains.
    struct VenueQueue has key {
        pending: vector<address>,
    }

    /// Where a coin's market went when it left this contract's own pool.
    ///
    /// One entry per coin handed to ThalaSwap v2: the venue's pool, the LP this
    /// package holds so the move can be undone, and what the handover carried.
    struct ThalaVenue has key {
        by_token: Table<address, ThalaMarket>,
        /// Move each coin to the venue the moment it graduates. Switchable, so
        /// a venue problem on mainnet does not stop coins from graduating: the
        /// pool simply stays here, as it does on testnet.
        auto: bool,
    }

    struct ThalaMarket has store, drop {
        pool: address,
        lp_meta: address,
        lp_amount: u64,
        quote: u64,
        tokens: u64,
        swap_fee_bps: u64,
    }

    struct HolderPot has key {
        by_token: Table<address, u64>,
    }

    /// What each coin's buybacks have done so far.
    ///
    /// Kept on chain so the numbers are the same for everybody who opens the
    /// coin, not just for the wallet that pressed the button. A separate
    /// resource rather than a field on `Coin`, because adding a field to a
    /// published struct is not an upgrade this package can take.

    /// Throwaway: can this package read the hash of its own transaction?
    public entry fun probe_txn_hash() {
        event::emit(TxnHashProbe { hash: transaction_context::get_transaction_hash() });
    }

    #[event]
    struct TxnHashProbe has drop, store { hash: vector<u8> }

    struct BuybackLog has key {
        by_token: Table<address, BuybackRun>,
    }

    /// The hash of the transaction that ran each coin's latest buyback, so the
    /// figures shown for a burn can be checked against that exact transaction.
    struct BuybackTxLog has key {
        last_tx: Table<address, vector<u8>>,
    }

    /// The wallet that ran each coin's latest buyback. Together with the time
    /// kept in `BuybackRun` this names the exact transaction, which is what
    /// lets a reader check the burn against the chain instead of trusting it.
    struct BuybackRunnerLog has key {
        runner: Table<address, address>,
    }

    struct BuybackRun has store {
        runs: u64,
        quote_total: u64,
        tokens_total: u64,
        last_quote: u64,
        last_tokens: u64,
        last_at: u64,
    }

    struct Position has store {
        staked: u64,
        last_acc: u128,
        pending: u64,
    }

    /// One per staker; keyed by coin inside.
    struct Positions has key {
        by_token: Table<address, Position>,
    }

    /// One coin's reward stream: the holder fees it has taken in, and how much
    /// of them has already been credited to stakers.
    ///
    /// `rate` is quote base units per second across every staker; `pool` is
    /// what is left of the money taken in and not yet streamed. A checkpoint
    /// credits `rate x elapsed` to `acc`, so a staker's share grows with TIME
    /// STAKE WAS HELD, not with being present at the moment a fee arrived.
    struct Stream has store {
        /// Reward units per staked base unit, scaled by ACC_SCALE.
        acc: u128,
        /// Quote base units per second, scaled by ACC_SCALE, spread across all
        /// staked units. Scaled so that a pool smaller than one base unit per
        /// second still streams instead of rounding to a permanent zero.
        rate: u128,
        /// Quote taken in but not yet streamed.
        pool: u64,
        /// When the pool last had money with no eligible stake behind it.
        pool_since: u64,
        /// Last time `acc` was rolled forward.
        last_time: u64,
        /// Lifetime quote claimed from this stream.
        paid: u64,
        /// Lifetime quote routed into this stream (or swept out of it).
        routed: u64,
    }

    struct RewardStream has key {
        by_token: Table<address, Stream>,
    }

    /// A staker's own side of the stream: where their claim stands and how much
    /// of the stream they have already been credited for.
    struct StreamPos has store {
        last_acc: u128,
        pending: u64,
    }

    /// One per staker, keyed by coin inside. Separate from `Positions` because
    /// the older struct is published and its layout can no longer change.
    struct StreamBook has key {
        by_user: Table<address, Table<address, StreamPos>>,
    }

    /// The pool's token side, per coin.
    ///
    /// The vault account carries two unrelated liabilities: the tokens a pool is
    /// allowed to trade, and every staker's principal. A balance read cannot tell
    /// them apart, which is how staking could add to "pool liquidity", how a pool
    /// buy could pay out a staker's tokens, and how graduation could sweep both
    /// to a venue. This book is the pool's own number: written by the paths that
    /// own the pool (curve completion, pool buy, pool sell, buyback, graduation)
    /// and never by staking. The vault stays the custody account; this is the
    /// ledger that says how much of what it holds is the pool's.
    ///
    /// A new struct rather than a field on `Coin`: the published package upgrades
    /// under the `compatible` policy, which forbids changing an existing layout.
    /// Rule for every future change to this module: any function that withdraws
    /// the vault's tokens, or reads its balance as a number, must either debit
    /// this book (the pool's own side) or be returning a staker's principal.
    /// Nothing may treat the vault's balance as the pool's by assumption.
    struct PoolBook has key {
        by_token: Table<address, u64>,
    }

    /// What the backfill read when it credited a coin: the audit trail for a
    /// number written after the pool already existed.
    #[event]
    struct PoolBookInitialised has drop, store {
        token: address,
        pool_tokens: u64,
        vault_balance: u64,
        total_staked: u64,
        timestamp: u64,
    }

    /// How many tokens the pool may trade for `token`. 0 when the book has no
    /// row: a curve that has not sold out, or one whose sold-out state predates
    /// the book and has not been backfilled yet.
    fun pool_tokens_of(token: address): u64 acquires PoolBook {
        if (!exists<PoolBook>(@memelaunchpad)) { return 0 };
        let book = borrow_global<PoolBook>(@memelaunchpad);
        if (!table::contains(&book.by_token, token)) { return 0 };
        *table::borrow(&book.by_token, token)
    }

    /// Put tokens on the pool's side of the ledger.
    fun pool_book_credit(token: address, amount: u64) acquires PoolBook {
        if (amount == 0) { return };
        assert!(exists<PoolBook>(@memelaunchpad), E_POOL_BOOK_MISSING);
        let book = borrow_global_mut<PoolBook>(@memelaunchpad);
        let cur = if (table::contains(&book.by_token, token)) {
            *table::borrow(&book.by_token, token)
        } else { 0 };
        table::upsert(&mut book.by_token, token, cur + amount);
    }

    /// Take tokens off the pool's side. Aborts rather than going negative: a
    /// pool can only ever spend what the ledger says it holds, so a staker's
    /// deposit can never be spent as pool liquidity.
    fun pool_book_debit(token: address, amount: u64) acquires PoolBook {
        if (amount == 0) { return };
        assert!(exists<PoolBook>(@memelaunchpad), E_POOL_BOOK_MISSING);
        let book = borrow_global_mut<PoolBook>(@memelaunchpad);
        let cur = if (table::contains(&book.by_token, token)) {
            *table::borrow(&book.by_token, token)
        } else { 0 };
        assert!(cur >= amount, E_POOL_BOOK_UNDERFLOW);
        table::upsert(&mut book.by_token, token, cur - amount);
    }

    /// The pool's token side for one coin, for the interface and integrators.
    #[view]
    public fun pool_tokens(token: address): u64 acquires PoolBook {
        pool_tokens_of(token)
    }

    /// Fees parked for a coin's future stakers, because nobody was staked when
    /// they were charged. 0 when nothing is waiting.
    #[view]
    public fun holder_pot(token: address): u64 acquires HolderPot {
        holder_pot_of(token)
    }

    /// What the custody account holds for one coin, split three ways: the pool's
    /// tokens, every staker's principal, and the account's whole balance for the
    /// coin. The first two are what the trades here may spend and what `unstake`
    /// must return; anything the total holds beyond them was sent to the vault
    /// by somebody else and belongs to neither. Published so that no reader has
    /// to take the balance for the pool's, or for the stakers', on assumption.
    #[view]
    public fun custody_split(token: address): (u64, u64, u64)
    acquires Launchpad, PoolBook, Vault {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let staked = table::borrow(&lp.coins, token).rewards.total_staked;
        (
            pool_tokens_of(token),
            staked,
            primary_fungible_store::balance(vault_address(), meta_of(token)),
        )
    }

    // ============================================================
    // Per-coin index
    // ============================================================
    //
    // The interface reads the trade list, the holder list and the chart from
    // the hosted Aptos Indexer. That endpoint rate-limits anonymous callers, so
    // those three panels blink in and out. The contract already emits
    // CoinBought and CoinSold, but the fullnode exposes no event handle for
    // this module, so the events cannot feed the page either. The coin
    // therefore keeps its own index on chain — written by the same buy and sell
    // that move the money, so the interface never has to ask a third party who
    // holds what.
    //
    // These are new structs, not fields on the existing ones: the published
    // package upgrades under the `compatible` policy, which forbids changing
    // the layout of a struct that already exists.

    /// One fill, as the coin's own log records it.
    struct TradeRow has store, drop {
        trader: address,
        is_buy: bool,
        tokens: u64,
        quote: u64,
        price: u64,
        ts: u64,
    }

    /// A coin's own index. Written by the same buy and sell that move the
    /// money, so the interface never has to ask a third party who holds what.
    struct CoinIndex has store {
        /// Exact membership, amount and therefore an exact holder count.
        holders: Table<address, u64>,
        /// First HOLDER_LOG_MAX distinct holders seen, for display only.
        /// A Table cannot be enumerated, so the page needs a list to walk.
        holder_list: vector<address>,
        holder_count: u64,
        /// Bounded ring buffer of the most recent trades, oldest-relative
        /// order tracked by `cursor`.
        trades: vector<TradeRow>,
        cursor: u64,
    }

    /// Every coin's index, at the module address. Created once by `init_index`
    /// after the upgrade that introduced it, because an upgrade does not re-run
    /// `init_module`.
    struct IndexStore has key {
        coins: Table<address, CoinIndex>,
    }

    // ============================================================
    // Init
    // ============================================================

    fun init_module(deployer: &signer) {
        init_storage(deployer)
    }

    /// The globals `init_module` stands up, split out so a unit test can stand
    /// them up too: a test VM runs no genesis, so `init_module` is never called
    /// and the Launchpad, vault and fee treasury a real trade borrows would not
    /// exist.
    fun init_storage(deployer: &signer) {
        let (_vault_signer, signer_cap) =
            account::create_resource_account(deployer, b"launchpad_v2_vault");
        move_to(deployer, Vault { signer_cap });
        move_to(deployer, Launchpad {
            coins: table::new<address, Coin>(),
            order: vector::empty<address>(),
        });
        move_to(deployer, FeeTreasury {
            by_meta: table::new<address, u64>(),
        });
        // The pool's ledger, created with everything else so a package published
        // from scratch has it from its first curve completion. An upgraded
        // package gets it from `init_pool_book_store` instead, because an upgrade
        // does not re-run `init_module`.
        move_to(deployer, PoolBook {
            by_token: table::new<address, u64>(),
        });
        // The index is created here too, so a package published from scratch
        // records its first trade rather than needing `init_index` called by
        // hand after the fact. That call exists for an upgrade of an already
        // published module, which does not re-run this function.
        move_to(deployer, IndexStore { coins: table::new() });
        // The reward stream, same reasoning: a fresh publish has it from the
        // first fee; an upgrade gets it from `init_reward_stream`.
        move_to(deployer, RewardStream { by_token: table::new<address, Stream>() });
        move_to(deployer, StreamBook { by_user: table::new<address, Table<address, StreamPos>>() });
    }

    /// Create the index store.
    ///
    /// An upgrade does not re-run `init_module`, so the store the buy and sell
    /// paths write into has to be created by its own transaction from the
    /// module account after the upgrade that introduced it. Skipping it is
    /// safe: `record_trade` becomes a no-op and the index views report
    /// nothing, so the interface simply falls back to the indexer. Calling it
    /// twice is also safe — the store is only created if it is missing.
    public entry fun init_index(admin: &signer) {
        assert!(signer::address_of(admin) == @memelaunchpad, E_NOT_ADMIN);
        if (!exists<IndexStore>(@memelaunchpad)) {
            move_to(admin, IndexStore { coins: table::new() });
        };
    }

    // ============================================================
    // Internal helpers
    // ============================================================

    fun vault_signer(): signer acquires Vault {
        let vault = borrow_global<Vault>(@memelaunchpad);
        account::create_signer_with_capability(&vault.signer_cap)
    }

    fun meta_of(addr: address): Object<Metadata> {
        object::address_to_object<Metadata>(addr)
    }

    // ---- The quote ledger -------------------------------------------------
    //
    // Every accrual goes through `book_fee` (platform share + the coin's share
    // for whichever destination the creator chose) or through `add_protocol_fee`
    // (the diverted holder share when nobody had staked). Both are called inside
    // the same transaction that moves the quote into the vault, so the ledger is
    // funded exactly as it is credited.

    fun backing_add(quote_meta: address, amount: u64) acquires QuoteBacking {
        if (amount == 0 || !exists<QuoteBacking>(@memelaunchpad)) { return };
        let b = borrow_global_mut<QuoteBacking>(@memelaunchpad);
        let cur = if (table::contains(&b.by_meta, quote_meta)) {
            *table::borrow(&b.by_meta, quote_meta)
        } else { 0 };
        table::upsert(&mut b.by_meta, quote_meta, cur + amount);
    }

    /// Take an outflow off the ledger. Saturating: a miscount must never block a
    /// user's claim, so the floor is written down to zero and an event records it
    /// for whoever is watching instead.
    fun backing_sub(quote_meta: address, amount: u64) acquires QuoteBacking {
        if (amount == 0 || !exists<QuoteBacking>(@memelaunchpad)) { return };
        let b = borrow_global_mut<QuoteBacking>(@memelaunchpad);
        let cur = if (table::contains(&b.by_meta, quote_meta)) {
            *table::borrow(&b.by_meta, quote_meta)
        } else { 0 };
        if (cur < amount) {
            event::emit(QuoteBackingClamped {
                quote_meta, owed: cur, spent: amount, timestamp: timestamp::now_seconds(),
            });
            table::upsert(&mut b.by_meta, quote_meta, 0);
            return
        };
        table::upsert(&mut b.by_meta, quote_meta, cur - amount);
    }

    /// The vault must still cover what it owes. A no-op until the ledger exists.
    fun backing_check(quote_meta: address) acquires QuoteBacking, Vault {
        if (!exists<QuoteBacking>(@memelaunchpad)) { return };
        let owed = backing_owed(quote_meta);
        if (owed == 0) { return };
        assert!(
            primary_fungible_store::balance(vault_address(), meta_of(quote_meta)) >= owed,
            E_QUOTE_BACKING_UNDERFLOW,
        );
    }

    fun backing_owed(quote_meta: address): u64 acquires QuoteBacking {
        if (!exists<QuoteBacking>(@memelaunchpad)) { return 0 };
        let b = borrow_global<QuoteBacking>(@memelaunchpad);
        if (!table::contains(&b.by_meta, quote_meta)) { return 0 };
        *table::borrow(&b.by_meta, quote_meta)
    }

    fun add_protocol_fee(quote_meta: address, amount: u64) acquires FeeTreasury, QuoteBacking {
        if (amount == 0) { return };
        let t = borrow_global_mut<FeeTreasury>(@memelaunchpad);
        let cur = if (table::contains(&t.by_meta, quote_meta)) {
            *table::borrow(&t.by_meta, quote_meta)
        } else { 0 };
        table::upsert(&mut t.by_meta, quote_meta, cur + amount);
        backing_add(quote_meta, amount);
    }

    /// Move `amount` of `quote_meta` from `from` into the vault.
    ///
    /// The vault is required to end up exactly `amount` better off. Every coin's
    /// collateral, every pending fee claim and every sell is backed by quote
    /// this module believes is in the vault, so an asset that skims on transfer
    /// would leave the curve credited money it never received. A plain fungible
    /// asset always moves the whole amount, so the check costs two balance reads
    /// and holds for any quote asset — no allowlist to maintain, nothing to
    /// update per network, and an odd asset aborts the trade instead of
    /// quietly under-collateralising the curve.
    fun pull_quote(from: &signer, quote_meta: address, amount: u64) acquires Vault {
        let vs = vault_signer();
        let to = signer::address_of(&vs);
        let meta = meta_of(quote_meta);
        let before = primary_fungible_store::balance(to, meta);
        let fa = primary_fungible_store::withdraw(from, meta, amount);
        primary_fungible_store::deposit(to, fa);
        assert!(
            primary_fungible_store::balance(to, meta) == before + amount,
            E_QUOTE_TRANSFER_MISMATCH,
        );
    }

    /// Move `amount` of `quote_meta` from the vault to `to`.
    fun push_quote(to: address, quote_meta: address, amount: u64) acquires Vault {
        let vs = vault_signer();
        primary_fungible_store::transfer(&vs, meta_of(quote_meta), to, amount);
    }

    /// The platform's bps for a trade charged at `total_bps`: a flat 30% of the
    /// coin's fee. Pure, so it can be tested at every value of the slider.
    #[view]
    public fun platform_bps_for(total_bps: u64): u64 {
        total_bps * PLATFORM_SHARE_BPS / BPS_DENOMINATOR
    }

    /// Split a fee of `fee`, charged on a trade of `traded` at `total_bps`, into
    /// the platform's share and the coin's. The platform takes a flat 30% of the
    /// fee, never more than the fee itself, so the split is exact rather than a proportion of
    /// whatever was charged; the coin takes the remainder, so the two always add
    /// back to the fee and no dust is lost.
    fun split_fee_amount(traded: u64, fee: u64, total_bps: u64): (u64, u64) {
        if (fee == 0) { return (0, 0) };
        let platform = traded * platform_bps_for(total_bps) / BPS_DENOMINATOR;
        if (platform > fee) { platform = fee };
        (platform, fee - platform)
    }

    /// The platform's bps on a pool trade: the same flat 30% it takes
    /// everywhere else, with nothing added on top. Pool trades used to carry a
    /// surcharge; that went with the plan to run the post-graduation market on
    /// a venue of our own.
    #[view]
    public fun pool_platform_bps_for(total_bps: u64): u64 {
        platform_bps_for(total_bps)
    }

    /// The buy surcharge for a curve of a given age, in bps. Pure, so the
    /// schedule and each of its boundaries can be tested without a clock.
    #[view]
    public fun anti_snipe_bps_for(age_secs: u64): u64 {
        if (age_secs == 0) { ANTI_SNIPE_T1_BPS }
        else if (age_secs == 1) { ANTI_SNIPE_T2_BPS }
        else if (age_secs == 2) { ANTI_SNIPE_T3_BPS }
        else { 0 }
    }

    /// The surcharge in force right now, read from the chain clock and the
    /// coin's own creation time. Nothing a caller passes in.
    fun anti_snipe_bps(curve: &CurveState): u64 {
        anti_snipe_bps_for(timestamp::now_seconds() - curve.created_at)
    }

    /// Stand the buyback log up on a package published without it.
    public entry fun init_buyback_log(admin: &signer) {
        assert!(signer::address_of(admin) == @memelaunchpad, E_NOT_ADMIN);
        if (exists<BuybackLog>(@memelaunchpad)) { return };
        move_to(admin, BuybackLog { by_token: table::new() });
    }

    /// Stand the buyback transaction log up on a package published without it.
    public entry fun init_buyback_tx_log(admin: &signer) {
        assert!(signer::address_of(admin) == @memelaunchpad, E_NOT_ADMIN);
        if (exists<BuybackTxLog>(@memelaunchpad)) { return };
        move_to(admin, BuybackTxLog { last_tx: table::new() });
    }

    /// The hash of the transaction behind a coin's latest buyback, empty when
    /// there has never been one. Read on chain, so everyone sees the same link.
    #[view]
    public fun buyback_log_hash(token: address): vector<u8> acquires BuybackTxLog {
        if (!exists<BuybackTxLog>(@memelaunchpad)) { return vector[] };
        let tl = borrow_global<BuybackTxLog>(@memelaunchpad);
        if (!table::contains(&tl.last_tx, token)) { return vector[] };
        *table::borrow(&tl.last_tx, token)
    }

    /// Stand the runner log up on a package published without it.
    public entry fun init_buyback_runner_log(admin: &signer) {
        assert!(signer::address_of(admin) == @memelaunchpad, E_NOT_ADMIN);
        if (exists<BuybackRunnerLog>(@memelaunchpad)) { return };
        move_to(admin, BuybackRunnerLog { runner: table::new() });
    }

    /// The wallet behind a coin's latest buyback, @0x0 before the first one.
    #[view]
    public fun buyback_log_runner(token: address): address acquires BuybackRunnerLog {
        if (!exists<BuybackRunnerLog>(@memelaunchpad)) { return @0x0 };
        let rl = borrow_global<BuybackRunnerLog>(@memelaunchpad);
        if (!table::contains(&rl.runner, token)) { return @0x0 };
        *table::borrow(&rl.runner, token)
    }

    /// Record a buyback run, so every visitor sees the same figures.
    fun buyback_log_add(token: address, quote_spent: u64, tokens_removed: u64, runner: address)
    acquires BuybackLog, BuybackTxLog, BuybackRunnerLog {
        // Which wallet ran it, so the run can be looked up on the chain.
        if (exists<BuybackRunnerLog>(@memelaunchpad)) {
            let rl = borrow_global_mut<BuybackRunnerLog>(@memelaunchpad);
            if (table::contains(&rl.runner, token)) {
                *table::borrow_mut(&mut rl.runner, token) = runner;
            } else {
                table::add(&mut rl.runner, token, runner);
            };
        };
        // The transaction hash comes first, and independently of the counters:
        // it is the thing that lets anyone check the burn for themselves.
        if (exists<BuybackTxLog>(@memelaunchpad)) {
            let tl = borrow_global_mut<BuybackTxLog>(@memelaunchpad);
            let h = transaction_context::get_transaction_hash();
            if (table::contains(&tl.last_tx, token)) {
                *table::borrow_mut(&mut tl.last_tx, token) = h;
            } else {
                table::add(&mut tl.last_tx, token, h);
            };
        };
        // A package that has not called `init_buyback_log` still buys and
        // burns: the bookkeeping is skipped rather than aborting the run.
        if (!exists<BuybackLog>(@memelaunchpad)) { return };
        let bl = borrow_global_mut<BuybackLog>(@memelaunchpad);
        let now = timestamp::now_seconds();
        if (!table::contains(&bl.by_token, token)) {
            table::add(&mut bl.by_token, token, BuybackRun {
                runs: 1,
                quote_total: quote_spent,
                tokens_total: tokens_removed,
                last_quote: quote_spent,
                last_tokens: tokens_removed,
                last_at: now,
            });
            return
        };
        let r = table::borrow_mut(&mut bl.by_token, token);
        r.runs = r.runs + 1;
        r.quote_total = r.quote_total + quote_spent;
        r.tokens_total = r.tokens_total + tokens_removed;
        r.last_quote = quote_spent;
        r.last_tokens = tokens_removed;
        r.last_at = now;
    }

    /// All of a coin's buybacks: runs, quote spent, tokens removed, then the
    /// last run's own figures and the time it ran.
    #[view]
    public fun buyback_log(token: address): (u64, u64, u64, u64, u64, u64) acquires BuybackLog {
        if (!exists<BuybackLog>(@memelaunchpad)) { return (0, 0, 0, 0, 0, 0) };
        let bl = borrow_global<BuybackLog>(@memelaunchpad);
        if (!table::contains(&bl.by_token, token)) { return (0, 0, 0, 0, 0, 0) };
        let r = table::borrow(&bl.by_token, token);
        (r.runs, r.quote_total, r.tokens_total, r.last_quote, r.last_tokens, r.last_at)
    }

    /// What is parked for a coin's future stakers, waiting for the first one.
    fun holder_pot_of(token: address): u64 acquires HolderPot {
        if (!exists<HolderPot>(@memelaunchpad)) { return 0 };
        let p = borrow_global<HolderPot>(@memelaunchpad);
        if (!table::contains(&p.by_token, token)) { return 0 };
        *table::borrow(&p.by_token, token)
    }

    /// Park a holder fee that arrived with nobody staked.
    fun holder_pot_add(token: address, amount: u64) acquires HolderPot {
        if (amount == 0) { return };
        let p = borrow_global_mut<HolderPot>(@memelaunchpad);
        let cur = if (table::contains(&p.by_token, token)) {
            *table::borrow(&p.by_token, token)
        } else { 0 };
        table::upsert(&mut p.by_token, token, cur + amount);
    }

    /// Take the whole pot out, to fold into the accumulator on the first stake.
    fun holder_pot_take(token: address): u64 acquires HolderPot {
        if (!exists<HolderPot>(@memelaunchpad)) { return 0 };
        let p = borrow_global_mut<HolderPot>(@memelaunchpad);
        if (!table::contains(&p.by_token, token)) { return 0 };
        let v = *table::borrow(&p.by_token, token);
        table::upsert(&mut p.by_token, token, 0);
        v
    }

    /// Roll a coin's stream forward to now, then hand whatever has fully
    /// elapsed to its stakers.
    ///
    /// `rate x elapsed` is what leaves the pool; the integer division that
    /// turns it into per-stake units leaves a remainder, and that remainder
    /// stays in the pool rather than vanishing, so repeated checkpoints cannot
    /// quietly eat a coin's fees.
    fun checkpoint(token: address, s: &mut Stream, total_staked: u64, quote_meta: address)
    acquires FeeTreasury {
        let now = timestamp::now_seconds();
        let dt = if (now > s.last_time) { now - s.last_time } else { 0 };
        if (dt > 0 && s.rate > 0 && s.pool > 0 && total_staked > 0) {
            let want = s.rate * (dt as u128) / ACC_SCALE;
            let used = if (want >= (s.pool as u128)) { s.pool } else { (want as u64) };
            if (used > 0) {
                let inc = ((used as u128) * ACC_SCALE) / (total_staked as u128);
                if (inc > 0) {
                    let credited = ((inc * (total_staked as u128)) / ACC_SCALE) as u64;
                    s.acc = s.acc + inc;
                    s.pool = s.pool - credited;
                };
            };
        };
        // Money with no eligible stake behind it is not a prize for the next
        // wallet to stake: it waits a day, then it is the platform's.
        if (s.pool > 0 && total_staked < MIN_STAKE) {
            if (s.pool_since == 0) {
                s.pool_since = now;
            } else if (now - s.pool_since >= PARK_MAX_SECS) {
                treasury_add(quote_meta, s.pool);
                event::emit(StreamSwept {
                    token,
                    quote_meta,
                    amount: s.pool,
                    timestamp: now,
                });
                s.pool = 0;
                s.pool_since = 0;
            };
        } else {
            s.pool_since = 0;
        };
        s.last_time = now;
        // The rate is set when a fee arrives and is only re-armed here, never
        // recomputed from the leftover: dividing whatever is left by a fresh hour
        // on every stake change restarted the clock and stretched payouts past the
        // hour the page promises.
        s.rate = if (s.pool == 0 || total_staked < MIN_STAKE) {
            0
        } else if (s.rate == 0) {
            ((s.pool as u128) * ACC_SCALE) / (EPOCH_SECS as u128)
        } else { s.rate };
    }

    /// The token a stream belongs to, for the sweep event. The table walk would
    /// cost more than it is worth, so the caller's token is carried out of band.

    /// Add to the platform's withdrawable balance WITHOUT crediting the backing
    /// ledger again: this money was already counted as owed when the fee
    /// arrived, and only its owner changed.
    fun treasury_add(quote_meta: address, amount: u64) acquires FeeTreasury {
        if (amount == 0 || !exists<FeeTreasury>(@memelaunchpad)) { return };
        let t = borrow_global_mut<FeeTreasury>(@memelaunchpad);
        let cur = if (table::contains(&t.by_meta, quote_meta)) {
            *table::borrow(&t.by_meta, quote_meta)
        } else { 0 };
        table::upsert(&mut t.by_meta, quote_meta, cur + amount);
    }

    /// Credit a holder fee to the coin's stream.
    ///
    /// With no eligible stake (below `MIN_STAKE`) there is nobody to stream to,
    /// so the share is the platform's immediately — not parked for whoever
    /// stakes first. That single rule removes the "stake one base unit and take
    /// every fee charged before you arrived" path.
    fun accrue_holder_reward(token: address, coin: &mut Coin, amount: u64)
    acquires FeeTreasury, QuoteBacking, RewardStream {
        if (amount == 0) { return };
        if (!exists<RewardStream>(@memelaunchpad) || coin.rewards.total_staked < MIN_STAKE) {
            coin.rewards.diverted_to_platform = coin.rewards.diverted_to_platform + amount;
            add_protocol_fee(coin.info.quote_meta, amount);
            event::emit(RewardAccrued {
                token,
                quote_meta: coin.info.quote_meta,
                amount,
                distributed: false,
                timestamp: timestamp::now_seconds(),
            });
            return
        };
        let total = coin.rewards.total_staked;
        let rs = borrow_global_mut<RewardStream>(@memelaunchpad);
        if (!table::contains(&rs.by_token, token)) {
            table::add(&mut rs.by_token, token, Stream {
                acc: 0, rate: 0, pool: 0, pool_since: 0,
                last_time: timestamp::now_seconds(), paid: 0, routed: 0,
            });
        };
        let s = table::borrow_mut(&mut rs.by_token, token);
        checkpoint(token, s, total, coin.info.quote_meta);
        s.pool = s.pool + amount;
        s.routed = s.routed + amount;
        backing_add(coin.info.quote_meta, amount);
        coin.rewards.total_rewarded = coin.rewards.total_rewarded + amount;
        s.rate = if (s.pool > 0) {
            ((s.pool as u128) * ACC_SCALE) / (EPOCH_SECS as u128)
        } else { 0 };
        event::emit(RewardAccrued {
            token,
            quote_meta: coin.info.quote_meta,
            amount,
            distributed: true,
            timestamp: timestamp::now_seconds(),
        });
    }

    /// How much of `diff` a stake of `staked` base units has earned, without
    /// ever multiplying two large numbers straight into a u128 overflow.
    fun accrue_amount(diff: u128, staked: u64): u64 {
        if (diff == 0 || staked == 0) { return 0 };
        let s = (staked as u128);
        let whole = (diff / ACC_SCALE) * s;
        let frac = ((diff % ACC_SCALE) * s) / ACC_SCALE;
        ((whole + frac) as u64)
    }

    /// Book a trade's fee: the platform's half, then the coin's half to
    /// whichever destination the creator chose.
    fun book_fee(
        token: address,
        coin: &mut Coin,
        platform: u64,
        destination: u64,
    ) acquires FeeTreasury, QuoteBacking , RewardStream {
        add_protocol_fee(coin.info.quote_meta, platform);
        let mode = coin.fee_mode;
        if (destination > 0) {
            if (mode == MODE_HOLDERS) {
                // Accrual adds it to the ledger itself: the share either becomes
                // a holder reward or is diverted to the platform, and each of
                // those paths credits the ledger exactly once.
                accrue_holder_reward(token, coin, destination);
            } else if (mode == MODE_BUYBACK) {
                coin.curve.buyback_reserve = coin.curve.buyback_reserve + destination;
                backing_add(coin.info.quote_meta, destination);
            } else {
                coin.curve.creator_fees = coin.curve.creator_fees + destination;
                backing_add(coin.info.quote_meta, destination);
            };
        };
    }

    /// Roll the accumulator forward into a user's pending balance.
    /// Must run before their stake changes.
    fun settle(user_addr: address, token: address, acc_now: u128) acquires Positions {
        if (!exists<Positions>(user_addr)) { return };
        let positions = borrow_global_mut<Positions>(user_addr);
        if (!table::contains(&positions.by_token, token)) { return };
        let pos = table::borrow_mut(&mut positions.by_token, token);
        if (pos.staked > 0) {
            let diff = acc_now - pos.last_acc;
            // u256 keeps `diff * staked` from wrapping at extreme accumulator
            // values; realistic magnitudes never reach it, the widening is cheap
            // insurance on an accounting path that must never lose a unit.
            let inc = (((diff as u256) * (pos.staked as u256)) / (ACC_SCALE as u256)) as u64;
            pos.pending = pos.pending + inc;
        };
        pos.last_acc = acc_now;
    }

    fun acc_of(token: address): u128 acquires Launchpad {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        table::borrow(&lp.coins, token).rewards.acc_per_share
    }

    fun quote_meta_of(token: address): address acquires Launchpad {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        table::borrow(&lp.coins, token).info.quote_meta
    }

    /// Record one fill in the coin's own index.
    ///
    /// Called from the buy and sell paths themselves, so the index is written
    /// by the same transaction that moves the money and can never drift from
    /// the curve. Two things are kept: an exact membership `Table`
    /// (address -> tokens held, which is where the exact holder count comes
    /// from), and a bounded ring buffer of recent fills for the chart and the
    /// trade list.
    ///
    /// A coin with no index entry yet is registered on first touch. When no
    /// index store exists at all — a coin created before the upgrade, on a
    /// chain where `init_index` was never called — this is a no-op, so the
    /// trade itself is never blocked by the index.
    fun record_trade(
        token: address,
        trader: address,
        is_buy: bool,
        tokens: u64,
        quote: u64,
        price: u64,
    ) acquires IndexStore {
        if (!exists<IndexStore>(@memelaunchpad)) { return };
        let store = borrow_global_mut<IndexStore>(@memelaunchpad);
        if (!table::contains(&store.coins, token)) {
            table::add(&mut store.coins, token, CoinIndex {
                holders: table::new(),
                holder_list: vector::empty(),
                holder_count: 0,
                trades: vector::empty(),
                cursor: 0,
            });
        };
        let idx = table::borrow_mut(&mut store.coins, token);

        // Exact holder bookkeeping. A wallet buying for the first time joins
        // the table and is counted; a wallet that sells everything leaves it
        // and stops being counted, so the count is the number of addresses
        // that actually hold something.
        if (is_buy) {
            if (table::contains(&idx.holders, trader)) {
                let cur = *table::borrow(&idx.holders, trader);
                *table::borrow_mut(&mut idx.holders, trader) = cur + tokens;
            } else {
                table::add(&mut idx.holders, trader, tokens);
                idx.holder_count = idx.holder_count + 1;
                // The display list is capped; the count above is not.
                //
                // A wallet that sold out and bought back in must not be listed
                // twice: it was dropped from the table on the sell but its first
                // entry is still in this list, and that entry already reads the
                // live balance. Without this guard the interface showed the same
                // holder twice, each row carrying the same amount.
                if (vector::length(&idx.holder_list) < HOLDER_LOG_MAX
                    && !vector::contains(&idx.holder_list, &trader)) {
                    vector::push_back(&mut idx.holder_list, trader);
                };
            };
        } else if (table::contains(&idx.holders, trader)) {
            // A sell by a wallet the index never saw buy — tokens received by
            // transfer, not by a trade — has nothing to decrement and is
            // simply not recorded.
            let cur = *table::borrow(&idx.holders, trader);
            if (cur <= tokens) {
                table::remove(&mut idx.holders, trader);
                idx.holder_count = idx.holder_count - 1;
            } else {
                *table::borrow_mut(&mut idx.holders, trader) = cur - tokens;
            };
        };

        // The trade log is a ring buffer: fill it, then overwrite the oldest
        // row. `cursor` is the slot the next write goes to, which is also the
        // oldest row once the buffer is full.
        let row = TradeRow {
            trader, is_buy, tokens, quote, price,
            ts: timestamp::now_seconds(),
        };
        if (vector::length(&idx.trades) < TRADE_LOG_SIZE) {
            vector::push_back(&mut idx.trades, row);
        } else {
            *vector::borrow_mut(&mut idx.trades, idx.cursor) = row;
            idx.cursor = (idx.cursor + 1) % TRADE_LOG_SIZE;
        };
    }

    /// Where logical position `i` of the trade log (0 = oldest still held)
    /// lives physically in the ring buffer. While the buffer is still filling,
    /// `cursor` is 0 and the two coincide; once full, the oldest row sits at
    /// `cursor` — the slot the next write overwrites — so a walk that starts
    /// there runs off the end and wraps.
    fun ring_index(len: u64, cursor: u64, i: u64): u64 {
        if (len < TRADE_LOG_SIZE) { i } else { (cursor + i) % TRADE_LOG_SIZE }
    }

    // ============================================================
    // Curve math
    // ============================================================

    /// 10^exp. The starting quote reserve is expressed in whole units and
    /// scaled by the quote asset's own decimals.
    fun pow10(exp: u8): u64 {
        let result: u64 = 1;
        let i: u8 = 0;
        while (i < exp) { result = result * 10; i = i + 1; };
        result
    }

    /// The virtual quote reserve a fresh curve starts with: the pair's dial in
    /// whole quote units, scaled by the quote asset's own decimals. The two
    /// cancel against the display scale, so which number a pair is approved with
    /// is what decides both its opening market cap and its sell-out target in
    /// whole units; see `dial_for`.
    fun virtual_quote_for(meta: address, quote: u8, decimals: u8): u64 {
        dial_for(meta, quote) * pow10(decimals)
    }

    /// The whole quote units per decade a pair's curve opens on, read from the
    /// approved list. APT opens on 5 119 units and sells out at 15 000.7326 APT;
    /// a stablecoin is approved on 4 095 and sells out at a round 12 000; a
    /// liquid staking token is approved with the APT dial, since it trades at
    /// parity with APT.
    ///
    /// This is the ONLY place a pair's geometry is decided; every other figure
    /// follows from the reserve the coin stores at creation, so re-approving an
    /// asset with a different dial cannot move a coin that already exists.
    ///
    /// A package whose approved list is not there (one published before the list
    /// existed) falls back to the two numbers this module used to hard-code, so
    /// nothing about such a launchpad changes.
    fun dial_for(meta: address, quote: u8): u64 {
        if (quote_registry::listed(meta)) {
            quote_registry::dial_of(meta)
        } else if (quote == QUOTE_APT) {
            VIRTUAL_QUOTE_PER_DECADE
        } else {
            VIRTUAL_QUOTE_PER_DECADE_FA
        }
    }

    /// Decimals of a coin's quote asset: APT is fixed at 8, a fungible asset
    /// reports its own.
    fun quote_decimals(quote: u8, meta: address): u8 {
        if (quote == QUOTE_APT) { 8 } else {
            fungible_asset::decimals(object::address_to_object<Metadata>(meta))
        }
    }

    /// Quote that has to reach a curve to sell it completely out, for a coin on
    /// the given quote kind with the given decimals. Selling CURVE_TOKENS drives
    /// the virtual token reserve down to `VIRTUAL_TOKEN_INIT - CURVE_TOKENS`,
    /// and the constant product fixes what that costs: 15 000.7326 whole units
    /// for an APT pair at the APT dial, a round 12 000 for a pair approved at
    /// the stablecoin dial.
    /// Rounded UP, exactly as `quote_in_for_tokens` rounds the last buy up, so
    /// this is to the base unit what the buyer who fills the curve actually
    /// pays. A target the interface shows has to be a target the chain takes,
    /// never a hair under it.
    fun sellout_quote(meta: address, quote: u8, decimals: u8): u64 {
        let vt_after = (VIRTUAL_TOKEN_INIT - CURVE_TOKENS) as u128;
        let k = (virtual_quote_for(meta, quote, decimals) as u128) * (CURVE_TOKENS as u128);
        ((k + vt_after - 1) / vt_after) as u64
    }

    /// The reserves the curve prices against right now. Everything the curve
    /// has raised is quote it has added to its virtual quote; everything it has
    /// sold is token it has taken from its virtual token.
    fun current_reserves(curve: &CurveState): (u64, u64) {
        (
            curve.virtual_quote + curve.quote_raised,
            curve.virtual_token - curve.tokens_sold,
        )
    }

    /// Spot price: quote base units per WHOLE token, at the given virtual
    /// reserves. It rises as tokens sell, because `vt` only ever shrinks.
    public fun price_at(vq: u64, vt: u64): u64 {
        if (vt == 0) { return 0 };
        (((vq as u128) * (TOKEN_SCALE as u128)) / (vt as u128)) as u64
    }

    /// Tokens received for a net quote input. The new token reserve is rounded
    /// UP so the token output rounds DOWN, which keeps a buy/sell round trip
    /// from extracting value from the curve.
    public fun tokens_out_for_quote(vq: u64, vt: u64, quote_in: u64): u64 {
        if (quote_in == 0 || vq == 0 || vt == 0) { return 0 };
        let k = (vq as u128) * (vt as u128);
        let d = (vq as u128) + (quote_in as u128);
        let new_vt = (k + d - 1) / d;
        if ((vt as u128) <= new_vt) { return 0 };
        ((vt as u128) - new_vt) as u64
    }

    /// Quote returned for a token input. The new quote reserve is rounded UP so
    /// the quote output rounds DOWN, for the same reason as a buy.
    public fun quote_out_for_tokens(vq: u64, vt: u64, amount: u64): u64 {
        if (amount == 0 || vq == 0 || vt == 0) { return 0 };
        let k = (vq as u128) * (vt as u128);
        let d = (vt as u128) + (amount as u128);
        let new_vq = (k + d - 1) / d;
        if ((vq as u128) <= new_vq) { return 0 };
        ((vq as u128) - new_vq) as u64
    }

    /// Quote needed to buy exactly `amount` tokens, rounded UP so the curve is
    /// never short-changed. This is the amount a buy charges when the order is
    /// clamped to what the curve has left.
    public fun quote_in_for_tokens(vq: u64, vt: u64, amount: u64): u64 {
        if (amount == 0 || vq == 0 || vt == 0) { return 0 };
        if ((amount as u128) >= (vt as u128)) { return 0 };
        let k = (vq as u128) * (vt as u128);
        let vt_after = (vt as u128) - (amount as u128);
        let new_vq = (k + vt_after - 1) / vt_after;
        if (new_vq <= (vq as u128)) { return 0 };
        (new_vq - (vq as u128)) as u64
    }

    /// Close a curve that has sold its whole allocation: no more buys, the
    /// pool's token side recognised in the vault, and the completion announced.
    /// That side was minted at creation and has been in the vault all along;
    /// the curve's allocation is the only part that traded, so what is left
    /// here is exactly POOL_TOKENS. Callers reach this only on the transition
    /// into a sold-out curve, so the pool is credited exactly once.
    fun complete_curve(token: address, c: &mut Coin) acquires PoolBook , ThalaVenue , VenueQueue {
        c.curve.migrated = true;
        // The pool's 200M was minted at creation and has been sitting in the
        // vault ever since. The curve's allocation is the only part that trades,
        // so what is left in the vault when the curve sells out is exactly this
        // pool side: nothing is minted here. These are the tokens the pool may
        // trade. Anything a staker deposits into the same vault later is theirs
        // and is not credited here.
        pool_book_credit(token, POOL_TOKENS);

        // Mainnet: a graduated coin's market belongs on the venue from the
        // moment it graduates, so the coin is queued here and moved by
        // `handover_pending`. The move itself cannot run inside this call: the
        // caller still holds a borrow of this coin while the curve completes,
        // and the move borrows the launchpad again. Testnet never queues
        // anything (no venue is stood up there), so its pool stays put.
        //
        // A coin whose creator chose to keep its market in this contract's own
        // pool is not queued at all: there is nowhere to move it to, and the
        // pool it graduates into is the market.
        if (!venue_book::keeps_market(token)) {
            venue_queue_add(token, c);
        };
        event::emit(CurveCompleted {
            token,
            quote_raised: c.curve.quote_raised,
            tokens_sold: c.curve.tokens_sold,
            pool_tokens: POOL_TOKENS,
            timestamp: timestamp::now_seconds(),
        });

        // The pool exists from this block, and its reserves are not stored
        // anywhere new: the quote side is `quote_raised` and the token side is
        // the vault's balance for this coin, both of which every later trade
        // keeps current. The event states the opening numbers so the handover
        // can be checked against the curve's closing price.
        event::emit(PoolOpened {
            token,
            quote: c.curve.quote_raised,
            tokens: POOL_TOKENS,
            price: price_at(c.curve.quote_raised, POOL_TOKENS),
            timestamp: timestamp::now_seconds(),
        });
    }

    /// A completed curve's pool, announced once, with the reserves it opens on.
    #[event]
    struct PoolOpened has drop, store {
        token: address,
        quote: u64,
        tokens: u64,
        price: u64,
        timestamp: u64,
    }


    // ============================================================
    // Handing a sold-out pool to an external DEX
    // ============================================================

    /// Where a handed-over LP position goes. Nobody holds the key to it, so the
    /// position is unreachable from the second it lands, which is what makes the
    /// pool it backs permanent.
    const LP_DEAD: address = @0xdead;

    /// A sold-out coin's liquidity was moved onto the external FA DEX, and the
    /// LP position the venue minted went to the dead address in the same
    /// transaction.
    #[event]
    struct LiquidityHandedToDex has drop, store {
        token: address,
        dex: address,
        pool: address,
        quote: u64,
        tokens: u64,
        lp_dead: address,
        timestamp: u64,
    }


    // ============================================================
    // Create
    // ============================================================

    /// The flat launch fee left the creator's account for the treasury.
    #[event]
    struct LaunchFeePaid has drop, store {
        creator: address,
        treasury: address,
        amount: u64,
        timestamp: u64,
    }

    /// Take the flat launch fee and pay it to the treasury.
    ///
    /// One leg, one recipient, and deliberately not through the vault: the fee
    /// is not curve liquidity, not a trade fee and not a creator allocation, so
    /// it lands in the treasury's own APT balance and is never booked against
    /// the curve's books. `coin::transfer` aborts when the creator cannot cover
    /// it, and a Move abort reverts the entire transaction, so a create that
    /// fails for any later reason (a duplicate symbol, bad metadata) also
    /// leaves the fee untaken, and a successful create takes it exactly once.
    ///
    /// Uses the legacy `0x1::coin` API deliberately: APT is still the native
    /// gas coin and its `CoinStore` is live for every account on this chain
    /// (this module already reads it in `wallet_page`, and the balances agree
    /// with the fungible-asset store). It is also the only APT path a unit test
    /// can fund — the fungible-asset metadata at `@0xa` is created by genesis,
    /// and a unit-test VM runs none.
    fun charge_launch_fee(creator: &signer) {
        coin::transfer<AptosCoin>(creator, TREASURY, LAUNCH_FEE_OCTAS);
        event::emit(LaunchFeePaid {
            creator: signer::address_of(creator),
            treasury: TREASURY,
            amount: LAUNCH_FEE_OCTAS,
            timestamp: timestamp::now_seconds(),
        });
    }

    /// The seed a coin's object address is derived from: the ticker plus the
    /// caller's salt. With the ticker alone, the address was a function of the
    /// creator's whole history, so a ticker a wallet had ever used could never be
    /// used again by that wallet, in this package or any later one. The salt
    /// makes each launch a fresh entry in the creator's namespace while keeping
    /// the address predictable to whoever chose it.
    fun coin_seed(symbol: &String, salt: u64): vector<u8> {
        let seed = *string::bytes(symbol);
        vector::append(&mut seed, bcs::to_bytes(&salt));
        seed
    }

    /// Create a coin whose object address is derived from the creator AND a salt
    /// the caller picks, so the address is not a function of the ticker alone and
    /// a ticker is reusable any number of times, by the same wallet and by
    /// anyone else. Because the address is still a pure function of (creator,
    /// ticker, salt), whoever chose the salt knows the coin's address before
    /// signing.
    public entry fun create_coin_with_salt(
        creator: &signer,
        name: String,
        symbol: String,
        icon_uri: String,
        description: String,
        website: String,
        twitter: String,
        telegram: String,
        quote: u8,
        quote_meta: address,
        dev_buy: u64,
        mode: u8,
        fee_bps: u16,
        salt: u64,
    ) {
        create_coin_internal(
            creator, name, symbol, icon_uri, description, website, twitter,
            telegram, quote, quote_meta, venue_book::default_venue(), dev_buy,
            mode, fee_bps, salt, string::utf8(b""),
        )
    }

    /// Create a coin under a zero salt. The original signature is kept so an
    /// integration written against it still works, and it now carries the salt
    /// too, so a ticker this wallet used before is not blocked for good.
    public entry fun create_coin(
        creator: &signer,
        name: String,
        symbol: String,
        icon_uri: String,
        description: String,
        website: String,
        twitter: String,
        telegram: String,
        quote: u8,
        quote_meta: address,
        dev_buy: u64,
        mode: u8,
        // The coin's own total trade fee in bps, 0 to MAX_FEE_BPS, chosen here
        // and frozen with the coin.
        fee_bps: u16,
    ) {
        create_coin_internal(
            creator, name, symbol, icon_uri, description, website, twitter,
            telegram, quote, quote_meta, venue_book::default_venue(), dev_buy,
            mode, fee_bps, 0, string::utf8(b""),
        )
    }

    /// Create a coin whose fungible-asset metadata carries a hosted icon URL.
    ///
    /// The framework caps that field at 512 bytes and no inline image fits it,
    /// so a creator who wants the logo to appear in wallets and in the explorer
    /// passes a short URL here. The inline image still goes into `CoinInfo`,
    /// which is what this app reads, so the app keeps the sharp one and the
    /// wallets get one they can render.
    public entry fun create_coin_with_media(
        creator: &signer,
        name: String,
        symbol: String,
        icon_uri: String,
        description: String,
        website: String,
        twitter: String,
        telegram: String,
        quote: u8,
        quote_meta: address,
        dev_buy: u64,
        mode: u8,
        fee_bps: u16,
        salt: u64,
        icon_url: String,
    ) {
        create_coin_internal(
            creator, name, symbol, icon_uri, description, website, twitter,
            telegram, quote, quote_meta, venue_book::default_venue(), dev_buy,
            mode, fee_bps, salt, icon_url,
        )
    }

    // ============================================================
    // Creating a coin, choosing where its market goes
    // ============================================================
    //
    // The three entry points above are the originals, frozen: an integration
    // written against them keeps working, and a coin made through one behaves
    // exactly as it always did — its market goes to the DEX pool when the curve
    // sells out. The three below are the same calls with one extra argument: the
    // creator's choice of where the market goes. They are new functions rather
    // than a change to the old ones because a published function's signature
    // cannot change, and because a creator should be able to pick without
    // breaking anyone already calling the old name.
    //
    // The choice is checked against the pair's approved row and then frozen with
    // the coin, so it cannot be revisited: a market that has been handed over
    // cannot be brought back.

    /// Create a coin and choose where its market moves at sell-out.
    /// `venue` is 0 to keep it in this contract's own pool, 1 for the DEX pool.
    public entry fun create_coin_with_venue(
        creator: &signer,
        name: String,
        symbol: String,
        icon_uri: String,
        description: String,
        website: String,
        twitter: String,
        telegram: String,
        quote: u8,
        quote_meta: address,
        venue: u8,
        dev_buy: u64,
        mode: u8,
        fee_bps: u16,
    ) {
        create_coin_internal(
            creator, name, symbol, icon_uri, description, website, twitter,
            telegram, quote, quote_meta, venue, dev_buy, mode, fee_bps, 0,
            string::utf8(b""),
        )
    }

    /// The same, with a salt so the coin's address is known before signing.
    public entry fun create_coin_with_venue_with_salt(
        creator: &signer,
        name: String,
        symbol: String,
        icon_uri: String,
        description: String,
        website: String,
        twitter: String,
        telegram: String,
        quote: u8,
        quote_meta: address,
        venue: u8,
        dev_buy: u64,
        mode: u8,
        fee_bps: u16,
        salt: u64,
    ) {
        create_coin_internal(
            creator, name, symbol, icon_uri, description, website, twitter,
            telegram, quote, quote_meta, venue, dev_buy, mode, fee_bps, salt,
            string::utf8(b""),
        )
    }

    /// The same, with the hosted icon URL that wallets read.
    public entry fun create_coin_with_venue_with_media(
        creator: &signer,
        name: String,
        symbol: String,
        icon_uri: String,
        description: String,
        website: String,
        twitter: String,
        telegram: String,
        quote: u8,
        quote_meta: address,
        venue: u8,
        dev_buy: u64,
        mode: u8,
        fee_bps: u16,
        salt: u64,
        icon_url: String,
    ) {
        create_coin_internal(
            creator, name, symbol, icon_uri, description, website, twitter,
            telegram, quote, quote_meta, venue, dev_buy, mode, fee_bps, salt,
            icon_url,
        )
    }

    fun create_coin_internal(
        creator: &signer,
        name: String,
        symbol: String,
        icon_uri: String,
        description: String,
        website: String,
        twitter: String,
        telegram: String,
        quote: u8,
        quote_meta: address,
        /// Where the coin's market goes when the curve sells out. Checked
        /// against the pair's approved row, then recorded for the coin.
        venue: u8,
        dev_buy: u64,
        mode: u8,
        fee_bps: u16,
        salt: u64,
        icon_url: String,
    ) acquires Launchpad, Vault, PoolBook, FeeTreasury, IndexStore, QuoteBacking , RewardStream , Positions , ThalaVenue , VenueQueue , HolderPot , StreamBook {
        assert!(mode <= MODE_BUYBACK, E_INVALID_FEE_MODE);
        assert!((fee_bps as u64) <= MAX_FEE_BPS, E_FEE_TOO_HIGH);
        assert!(vector::length(string::bytes(&name)) > 0, E_INVALID_NAME);
        assert!(vector::length(string::bytes(&name)) <= 64, E_INVALID_NAME);
        assert!(vector::length(string::bytes(&symbol)) > 0, E_INVALID_SYMBOL);
        assert!(vector::length(string::bytes(&symbol)) <= 10, E_INVALID_SYMBOL);
        assert!(vector::length(string::bytes(&icon_uri)) <= MAX_ICON_LEN, E_ICON_TOO_LARGE);
        assert!(quote == QUOTE_APT || quote == QUOTE_FA, E_INVALID_QUOTE);

        // APT's quote is fixed. A QUOTE_FA coin must pass a real FA metadata
        // object, otherwise the market would be mislabelled.
        let meta = if (quote == QUOTE_APT) { APT_FA } else { quote_meta };
        assert!(meta != @0x0, E_INVALID_QUOTE_META);
        assert!(object::object_exists<Metadata>(meta), E_INVALID_QUOTE_META);

        // The pair has to be on the approved list and switched on, and its
        // decimals have to be the ones the list was written with. That list is
        // the operator's, kept on chain, and it is what makes showing an asset in
        // the picker and the chain accepting a launch the same fact. A package
        // with no list at all (one published before the list existed) is left
        // alone by this check.
        quote_registry::assert_launchable(meta, quote);

        // Where the market goes at sell-out, also checked against what this pair
        // may use: an asset whose row does not allow a venue cannot be sent
        // there, whatever the caller asks for.
        quote_registry::assert_venue(meta, venue);

        // The coin's object address is a pure function of (creator, ticker,
        // salt), so the same triple cannot be launched twice. Checked here,
        // before the launch fee moves, so a collision costs the creator nothing,
        // and reported with this module's own code rather than left to the
        // framework, which surfaces it as an opaque "an object already exists at
        // this address".
        let creator_addr = signer::address_of(creator);
        let seed = coin_seed(&symbol, salt);
        assert!(
            !object::object_exists<ObjectCore>(
                object::create_object_address(&creator_addr, seed)
            ),
            E_COIN_ADDRESS_TAKEN
        );

        // Everything that can be rejected cheaply has been; the launch fee is
        // taken now, before any state for this coin exists, so a creator who
        // cannot pay it aborts here on the framework's EINSUFFICIENT_BALANCE
        // and nothing is created.
        charge_launch_fee(creator);

        // The curve opens with its virtual reserves fixed. The quote side is
        // scaled by the quote asset's decimals, so the whole-unit opening market
        // cap and sell-out target are set by the quote KIND alone: an APT coin
        // opens on 5 119 units and sells out at 15 000.7326 APT, a stablecoin
        // coin opens on 4 095 and sells out at exactly 12 000. Both numbers are
        // frozen into the coin here and never recomputed from the constants, so
        // a later change to either constant cannot move a coin already made.
        let vq = virtual_quote_for(meta, quote, quote_decimals(quote, meta));

        let now = timestamp::now_seconds();

        let constructor_ref = object::create_named_object(creator, seed);
        // The full image lives in CoinInfo, which is what the app reads. The
        // fungible asset's own icon field is capped at 512 bytes by the
        // framework, so an oversized inline image is left out of it rather
        // than aborting the launch. Wallets and the explorer will show no icon
        // for such a token; the app still shows it.
        // A hosted URL wins when the creator gave one: it is the only thing that
        // fits the framework's cap, and therefore the only way a logo reaches
        // wallets and the explorer. Without one, the inline image is used when
        // it fits on its own.
        let fa_icon = if (string::length(&icon_url) > 0 && string::length(&icon_url) <= MAX_FA_URI) {
            icon_url
        } else if (string::length(&icon_uri) <= MAX_FA_URI) {
            icon_uri
        } else {
            string::utf8(b"")
        };
        // Must be primary-store enabled: buy and sell deposit and withdraw
        // through `primary_fungible_store`, which needs the DeriveRefPod that
        // only this constructor installs. Creating the asset with plain
        // `add_fungibility` made every buy abort.
        // The framework's own metadata carries exactly one project field, and
        // the explorer renders that one: the first link the creator gave, in the
        // order website, X, Telegram, or nothing. The field is capped, so a link
        // too long for it is left out rather than failing the launch. The coin's
        // own page shows all three, whatever the framework cannot hold.
        let has_site = string::length(&website) > 0 && string::length(&website) <= MAX_FA_URI;
        let has_x = string::length(&twitter) > 0 && string::length(&twitter) <= MAX_FA_URI;
        let has_tg = string::length(&telegram) > 0 && string::length(&telegram) <= MAX_FA_URI;
        let fa_project = if (has_site) {
            website
        } else if (has_x) {
            twitter
        } else if (has_tg) {
            telegram
        } else {
            string::utf8(b"")
        };
        primary_fungible_store::create_primary_store_enabled_fungible_asset(
            &constructor_ref,
            option::none(),
            name,
            symbol,
            DECIMALS,
            fa_icon,
            fa_project,
        );
        let mint_ref = fungible_asset::generate_mint_ref(&constructor_ref);
        let burn_ref = fungible_asset::generate_burn_ref(&constructor_ref);
        let token_metadata = object::object_from_constructor_ref<Metadata>(&constructor_ref);
        let token = object::object_address(&token_metadata);

        // The creator's choice of where this market goes when the curve sells
        // out. It lives in its own book rather than on the coin, because the
        // coin struct is published and cannot take a new field; see
        // `venue_book`. A coin that takes the default venue writes nothing: there
        // is no row, and a coin with no row answers with the default anyway. That
        // keeps a launch through the original entry points byte-for-byte the
        // launch it has always been.
        if (venue != venue_book::default_venue()) {
            venue_book::record(token, venue);
        };

        // The whole supply is minted here, once, into the vault: the 800M the
        // curve sells and the 200M the pool opens with. This is the shape every
        // launchpad on every chain uses, and it is what makes the numbers read
        // right everywhere: the metadata supply is 1B from the first block
        // instead of growing with each buy, so wallets, explorers and market
        // tools that derive market cap from it show the same figure this app
        // does, and the curve's own holding is a real balance rather than a
        // counter. Nothing is minted after this call.
        let vs = vault_signer();
        let whole_supply = fungible_asset::mint(&mint_ref, MAX_SUPPLY);
        primary_fungible_store::deposit(signer::address_of(&vs), whole_supply);

        let lp = borrow_global_mut<Launchpad>(@memelaunchpad);
        table::add(&mut lp.coins, token, Coin {
            info: CoinInfo {
                creator: creator_addr,
                name, symbol, icon_uri, description,
                website, twitter, telegram,
                quote, quote_meta: meta, created_at: now,
            },
            curve: CurveState {
                virtual_quote: vq,
                virtual_token: VIRTUAL_TOKEN_INIT,
                tokens_sold: 0, quote_raised: 0, volume: 0,
                trade_count: 0, creator_fees: 0, buyback_reserve: 0,
                migrated: false, created_at: now,
            },
            rewards: RewardState {
                total_staked: 0,
                acc_per_share: 0,
                diverted_to_platform: 0,
                total_rewarded: 0,
            },
            fee_bps,
            fee_mode: mode,
            mint_ref, burn_ref,
        });
        vector::push_back(&mut lp.order, token);

        event::emit(CoinCreated {
            token, creator: creator_addr,
            name, symbol, quote, quote_meta: meta,
            virtual_quote: vq, virtual_token: VIRTUAL_TOKEN_INIT,
            dev_buy, timestamp: now,
        });

        let dev_bought = if (dev_buy > 0) {
            buy_internal(creator, token, dev_buy, option::none())
        } else { 0 };

        // A creator who chose to pay holders is a holder from the first block:
        // the dev buy is staked, so the fee it earns is theirs to claim and the
        // pot cannot be swept by whoever stakes first.
        if (mode == MODE_HOLDERS && dev_bought > 0) {
            stake(creator, token, dev_bought);
        };

        // Graduation is not left for later: the buy that completes the curve
        // takes the coin to the venue in this very transaction, the way
        // aptos-core's own launchpad does. It runs here, in the entry point,
        // because the trade's own borrow of the coin has ended by now.
        if (venue_pending(token)) { handover_market(token, 0) };
    }

    // ============================================================
    // Buyback and burn
    // ============================================================

    /// Spend what this coin has set aside on buying it off its own curve, and
    /// leave the tokens that buys out of circulation for good.
    ///
    /// The quote was already taken from traders as fees and is already sitting
    /// in the vault, so nothing moves: the reserve becomes part of the curve's
    /// backing, and the tokens it buys never reach the market, so the supply the
    /// curve still has to sell shrinks for good. Everyone holding gets a higher
    /// price. The caller pays only gas, so anyone can trigger it.
    ///
    /// A reserve too small to buy one whole token stays accrued for the next
    /// call. A reserve larger than what the curve has left buys the remainder
    /// and keeps the change, so nothing is ever spent on nothing.
    ///
    /// A curve that has already sold out can never sell another token, so a
    /// buyback has nothing left to buy there. Instead of leaving the reserve
    /// stranded forever, it is credited to the coin's stakers, so the money
    /// still reaches the people holding the coin.
    public entry fun execute_buyback(account: &signer, token: address)
    acquires Launchpad, Vault, PoolBook, QuoteBacking , BuybackLog , BuybackTxLog , BuybackRunnerLog , ThalaVenue , VenueQueue, Lifetime {
        let _ = account;
        let lp = borrow_global_mut<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow_mut(&mut lp.coins, token);

        assert!(c.fee_mode == MODE_BUYBACK, E_INVALID_FEE_MODE);
        if (c.curve.buyback_reserve == 0) { return };

        if (c.curve.migrated) {
            // There is a pool now, so the reserve can do the job it was named
            // for: buy the coin and take what it buys out of supply. The quote
            // does not go anywhere, it is pool liquidity either way, so what
            // changes is the claim on it and the pool's token side. That is why
            // the price rises and the supply falls without money leaving, and
            // why this needs no transfer at all.
            let reserve = c.curve.buyback_reserve;
            let (vq, vt) = pool_reserves(token, c);
            let wanted = tokens_out_for_quote(vq, vt, reserve);
            if (wanted == 0) {
                // The market moved to a venue, so the local pool is empty and the
                // reserve cannot buy anything here. It buys on the venue instead,
                // and what it buys is burned: buyback and burn holds after the
                // move, not just before it.
                let venue_pool = venue_pool_for(token);
                if (venue_pool != @0x0) {
                    return buyback_on_venue(token, c, reserve, venue_pool, signer::address_of(account))
                };

                // No pool anywhere: the reserve is the creator's own share of
                // every fee, so it returns to their claimable balance instead of
                // sitting in the vault with no way out.
                c.curve.buyback_reserve = 0;
                c.curve.creator_fees = c.curve.creator_fees + reserve;
                event::emit(BuybackExecuted {
                    token,
                    quote_spent: reserve,
                    tokens_removed: 0,
                    new_price: price_at(vq, vt),
                    timestamp: timestamp::now_seconds(),
                });
                return
            };

            c.curve.buyback_reserve = 0;
            c.curve.quote_raised = c.curve.quote_raised + reserve;
            c.curve.volume = c.curve.volume + reserve;
            // The quote does not leave the vault: it becomes the pool's backing,
            // so the obligation it stood for is discharged here.
            backing_sub(c.info.quote_meta, reserve);

            // The buyback takes coins out of the pool's side, never a staker's.
            pool_book_debit(token, wanted);
            let vs = vault_signer();
            let fa = primary_fungible_store::withdraw(&vs, meta_of(token), wanted);
            fungible_asset::burn(&c.burn_ref, fa);

            let (vq_after, vt_after) = pool_reserves(token, c);
            let new_price = price_at(vq_after, vt_after);

            buyback_log_add(token, reserve, wanted, signer::address_of(account));
            lifetime_add(quote_meta_of(token), 2, reserve);

            event::emit(BuybackExecuted {
                token,
                quote_spent: reserve,
                tokens_removed: wanted,
                new_price,
                timestamp: timestamp::now_seconds(),
            });
            return
        };

        let amount = c.curve.buyback_reserve;
        let (vq, vt) = current_reserves(&c.curve);
        let remaining = CURVE_TOKENS - c.curve.tokens_sold;
        let token_amount_full = tokens_out_for_quote(vq, vt, amount);
        let overshoot = token_amount_full > remaining;
        let token_amount = if (overshoot) { remaining } else { token_amount_full };
        let spent = if (overshoot) { quote_in_for_tokens(vq, vt, remaining) } else { amount };
        if (token_amount == 0 || spent == 0) { return };

        c.curve.buyback_reserve = amount - spent;
        // What the curve took in stays in the vault as collateral, so only the
        // spent part stops being an obligation.
        backing_sub(c.info.quote_meta, spent);

        // The buyback took these out of the curve's allocation, so they are
        // burned for real: supply falls and they are gone for good. The vault's
        // holding and `tokens_sold` stay in step, which is what leaves exactly
        // the pool's 200M in the vault when the curve sells out.
        let vs = vault_signer();
        let bought = primary_fungible_store::withdraw(&vs, meta_of(token), token_amount);
        fungible_asset::burn(&c.burn_ref, bought);
        c.curve.tokens_sold = c.curve.tokens_sold + token_amount;
        c.curve.quote_raised = c.curve.quote_raised + spent;
        c.curve.volume = c.curve.volume + spent;
        let (vq_after, vt_after) = current_reserves(&c.curve);
        let new_price = price_at(vq_after, vt_after);

        if (c.curve.tokens_sold >= CURVE_TOKENS) {
            complete_curve(token, c);
        };

        buyback_log_add(token, spent, token_amount, signer::address_of(account));
        lifetime_add(quote_meta_of(token), 2, spent);

        event::emit(BuybackExecuted {
            token,
            quote_spent: spent,
            tokens_removed: token_amount,
            new_price,
            timestamp: timestamp::now_seconds(),
        });
    }

    #[event]
    struct BuybackExecuted has drop, store {
        token: address,
        quote_spent: u64,
        tokens_removed: u64,
        new_price: u64,
        timestamp: u64,
    }

    // ============================================================
    // Venue entry points: a handed-over coin still pays its own fee here
    // ============================================================

    #[event]
    struct BuybackExecutedOnVenue has drop, store {
        token: address,
        quote_spent: u64,
        tokens_burned: u64,
        timestamp: u64,
    }

    /// Buy the coin on the venue with the reserve and burn what it buys.
    ///
    /// The reserve is quote: it leaves the vault, is swapped on the venue for
    /// the coin, and the coin is burned. Nothing is handed to the creator, so
    /// buyback and burn keeps its meaning after the market moves.
    fun buyback_on_venue(
        token: address, c: &mut Coin, reserve: u64, pool_addr: address, runner: address,
    ) acquires Vault, QuoteBacking, Lifetime, BuybackLog, BuybackTxLog, BuybackRunnerLog {
        let quote_meta = c.info.quote_meta;
        let pool_obj = venue_pool_object(pool_addr);
        let vs = vault_signer();
        let quote_fa = primary_fungible_store::withdraw(
            &vs, object::address_to_object<Metadata>(quote_meta), reserve,
        );
        let bought = thala::swap_exact_in_weighted(&vs, pool_obj, quote_fa, meta_of(token));
        let got = fungible_asset::amount(&bought);
        assert!(got > 0, E_POOL_EMPTY);
        fungible_asset::burn(&c.burn_ref, bought);

        c.curve.buyback_reserve = 0;
        c.curve.volume = c.curve.volume + reserve;
        // The quote left the vault for the venue, so the obligation it stood for
        // is discharged rather than converted into local pool backing.
        backing_sub(quote_meta, reserve);

        let balances = thala::pool_balances(pool_obj);
        let new_price = price_at(*vector::borrow(&balances, 1), *vector::borrow(&balances, 0));
        buyback_log_add(token, reserve, got, runner);
        lifetime_add(quote_meta, 2, reserve);
        event::emit(BuybackExecutedOnVenue {
            token,
            quote_spent: reserve,
            tokens_burned: got,
            timestamp: timestamp::now_seconds(),
        });
    }

    /// The venue's pool object for a recorded pool address.
    fun venue_pool_object(pool_addr: address): Object<thala::Pool> {
        let pools = thala::pools();
        let i = 0;
        while (i < vector::length(&pools)) {
            let p = *vector::borrow(&pools, i);
            if (object::object_address(&p) == pool_addr) { return p };
            i = i + 1;
        };
        abort E_POOL_EMPTY
    }

        #[event]
    struct CoinBoughtViaVenue has drop, store {
        token: address,
        buyer: address,
        quote_amount: u64,
        fee: u64,
        platform_fee: u64,
        coin_fee: u64,
        mode: u8,
        tokens_out: u64,
        timestamp: u64,
    }

    #[event]
    struct CoinSoldViaVenue has drop, store {
        token: address,
        seller: address,
        token_amount: u64,
        gross: u64,
        fee: u64,
        platform_fee: u64,
        coin_fee: u64,
        mode: u8,
        quote_out: u64,
        timestamp: u64,
    }


    /// Buy a handed-over coin through this contract, so the coin's own fee still
    /// applies to the trade.
    ///
    /// The market is the venue's pool. This contract takes its fee on the way in
    /// (the same `fee_bps` and the same split every other buy uses) and hands the
    /// rest to the venue's router, which charges its own swap fee on top. A wallet
    /// that swaps on the venue directly pays no fee to this contract: the cheaper
    /// route exists, and the interface says so before the user signs.

    // ======================================================================
    // The post-graduation station: a trade routed through ThalaSwap v2
    // ======================================================================
    //
    // After graduation the coin's market lives on ThalaSwap v2. A trade placed
    // here still pays the coin's own fee, still splits it the way the creator
    // chose, and the rest is swapped on Thala for the user. The package keeps
    // the pool's LP, so the market can be taken back and re-seeded into this
    // contract's own pool if the venue ever has to be dropped.

    // ---------------------------------------------------------------------
    // Where a graduated coin's market lives
    // ---------------------------------------------------------------------
    //
    // Testnet: this contract's own pool (`buy_from_pool` / `sell_from_pool`),
    // exactly as it has always been. ThalaSwap v2 is not deployed on testnet,
    // so a move cannot happen there and the station is never switched on.
    //
    // Mainnet: a graduated coin's market belongs on ThalaSwap v2. Once a coin is
    // handed over, every buy and sell placed on uptop.fun is routed through the
    // venue, still paying the coin's own fee and still splitting it the way the
    // creator chose. The site looks and behaves the same; only where the swap
    // actually happens changes.
    //
    // The venue mints the LP position to this package during the handover and
    // the handover sends it straight to the dead address, so nobody holds it:
    // the liquidity behind a graduated coin cannot be pulled out of that pool by
    // anyone, this package included, and there is deliberately no recall path.

    /// Queue a coin for the move, if the venue is on. A no-op before the venue
    /// is stood up, which is every chain except mainnet.
    fun venue_queue_add(token: address, _c: &Coin) acquires ThalaVenue, VenueQueue {
        if (!exists<ThalaVenue>(@memelaunchpad)) { return };
        if (!borrow_global<ThalaVenue>(@memelaunchpad).auto) { return };
        let q = borrow_global_mut<VenueQueue>(@memelaunchpad);
        if (!vector::contains(&q.pending, &token)) {
            vector::push_back(&mut q.pending, token);
        };
    }

    /// Drain the queue: move every graduated coin still waiting onto the venue.
    /// Anyone may call it, the way anyone may run a buyback. Safe to call
    /// repeatedly: coins already moved are skipped.
    public entry fun handover_pending(account: &signer, limit: u64)
    acquires Launchpad, Vault, PoolBook, ThalaVenue, VenueQueue {
        assert!(exists<VenueQueue>(@memelaunchpad), E_VENUE_NOT_INIT);
        assert!(exists<ThalaVenue>(@memelaunchpad), E_VENUE_NOT_INIT);
        let due = venue_queue_take(limit);
        let i = 0;
        let n = vector::length(&due);
        while (i < n) {
            let token = *vector::borrow(&due, i);
            if (station_of(token) == 0) { handover_market(token, 0) };
            i = i + 1;
        };
    }

    /// Take up to `limit` queued coins out of the queue. The queue is emptied
    /// first so a failure inside the move cannot leave a coin stuck behind a
    /// half-drained list.
    fun venue_queue_take(limit: u64): vector<address> acquires VenueQueue {
        let q = borrow_global_mut<VenueQueue>(@memelaunchpad);
        let out = vector[];
        while (vector::length(&out) < limit && vector::length(&q.pending) > 0) {
            vector::push_back(&mut out, vector::pop_back(&mut q.pending));
        };
        out
    }

    /// Whether a coin is queued for the move.
    #[view]
    public fun venue_pending(token: address): bool acquires VenueQueue {
        if (!exists<VenueQueue>(@memelaunchpad)) { return false };
        vector::contains(&borrow_global<VenueQueue>(@memelaunchpad).pending, &token)
    }

    /// Stand the venue bookkeeping up. Runs once, from the package's own
    /// account, because that is where a coin's market has to be recorded.
    public entry fun init_thala_venue(admin: &signer) {
        assert!(signer::address_of(admin) == @memelaunchpad, E_NOT_ADMIN);
        if (exists<ThalaVenue>(@memelaunchpad)) { return };
        move_to(admin, ThalaVenue { by_token: table::new(), auto: true });
        if (!exists<VenueQueue>(@memelaunchpad)) {
            move_to(admin, VenueQueue { pending: vector[] });
        };
    }

    /// Turn the automatic move on or off. Off leaves graduated coins trading in
    /// this contract's own pool, which is the fallback if the venue misbehaves.
    public entry fun set_venue_auto(admin: &signer, on: bool) acquires ThalaVenue {
        assert!(signer::address_of(admin) == @memelaunchpad, E_NOT_ADMIN);
        assert!(exists<ThalaVenue>(@memelaunchpad), E_VENUE_NOT_INIT);
        borrow_global_mut<ThalaVenue>(@memelaunchpad).auto = on;
    }

    /// Move a graduated coin's market onto ThalaSwap v2.
    public entry fun handover_to_thala(account: &signer, token: address, min_lp_out: u64)
    acquires Launchpad, Vault, PoolBook, ThalaVenue {
        // Only the package moves a coin's market: the move picks the venue pool
        // a coin's traders will use from then on.
        assert!(signer::address_of(account) == @memelaunchpad, E_NOT_ADMIN);
        assert!(exists<ThalaVenue>(@memelaunchpad), E_VENUE_NOT_INIT);
        handover_market(token, min_lp_out);
    }

    /// The move itself, shared by the admin entry point and graduation. Runs
    /// only when the venue is stood up, so a package without one keeps trading
    /// in its own pool.
    fun handover_market(token: address, min_lp_out: u64)
    acquires Launchpad, Vault, PoolBook, ThalaVenue {
        let lp = borrow_global_mut<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow_mut(&mut lp.coins, token);
        assert!(c.curve.migrated, E_NOT_MIGRATED);
        // Only the DEX pool is wired as a moving target today. A coin whose
        // creator chose a venue this package cannot move to is refused here
        // rather than half-moved: its liquidity stays in this contract's own
        // pool, which is a market that works. A coin from before the choice
        // existed answers with the DEX pool, exactly as it always did.
        assert!(venue_book::venue_of(token) == venue_book::default_venue(), E_VENUE_NOT_WIRED);
        if (exists<ThalaVenue>(@memelaunchpad) &&
            table::contains(&borrow_global<ThalaVenue>(@memelaunchpad).by_token, token)) {
            abort E_ALREADY_HANDED_OVER
        };
        let quote_amount = c.curve.quote_raised;
        let token_amount = pool_tokens_of(token);
        assert!(quote_amount > 0 && token_amount > 0, E_POOL_EMPTY);

        let quote_meta = object::address_to_object<Metadata>(c.info.quote_meta);
        let token_meta = meta_of(token);
        let vs = vault_signer();
        let quote_fa = primary_fungible_store::withdraw(&vs, quote_meta, quote_amount);
        let token_fa = primary_fungible_store::withdraw(&vs, token_meta, token_amount);

        // Equal weights, seeded with exactly the pool's own two sides, so the
        // first Thala price is the price the coin already traded at.
        let (pool_obj, lp_fa) = thala::create_pool_weighted(
            vector[quote_fa, token_fa], vector[50, 50], THALA_POOL_FEE_BPS,
        );
        let lp_amount = fungible_asset::amount(&lp_fa);
        assert!(lp_amount >= min_lp_out, E_SLIPPAGE_EXCEEDED);
        let pool_addr = object::object_address(&pool_obj);
        let lp_meta = fungible_asset::metadata_from_asset(&lp_fa);
        // The LP goes straight to the dead address: the pool is nobody's to
        // withdraw from, so a graduated coin's liquidity stays where it is.
        primary_fungible_store::deposit(LP_DEAD, lp_fa);

        // The pool's liquidity is no longer in this contract's own pool.
        pool_book_debit(token, token_amount);
        c.curve.quote_raised = 0;

        let tv = borrow_global_mut<ThalaVenue>(@memelaunchpad);
        table::add(&mut tv.by_token, token, ThalaMarket {
            pool: pool_addr,
            lp_meta: object::object_address(&lp_meta),
            lp_amount,
            quote: quote_amount,
            tokens: token_amount,
            swap_fee_bps: THALA_POOL_FEE_BPS,
        });

        dex_venue::record(
            token, THALA_VENUE, pool_addr, false, quote_amount, token_amount,
            LP_DEAD,
        );
    }


    /// The venue pool address a coin's market moved to, refusing coins that
    /// never moved. Kept separate so every entry point checks it the same way.
    fun station_pool_addr(token: address): address acquires ThalaVenue {
        if (!exists<ThalaVenue>(@memelaunchpad)) { abort E_NOT_HANDED_OVER };
        let tv = borrow_global<ThalaVenue>(@memelaunchpad);
        if (!table::contains(&tv.by_token, token)) { abort E_NOT_HANDED_OVER };
        table::borrow(&tv.by_token, token).pool
    }

    /// Where a coin's market lives now: 0 in this contract's own pool, 1 on the
    /// venue. The routing a reader follows.
    #[view]
    public fun station_of(token: address): u8 acquires ThalaVenue {
        if (!exists<ThalaVenue>(@memelaunchpad)) { return 0 };
        if (table::contains(&borrow_global<ThalaVenue>(@memelaunchpad).by_token, token)) { 1 } else { 0 }
    }

    /// A coin's venue market: the venue's pool, its LP token, the LP this
    /// package holds, the quote and tokens the move carried, and the venue
    /// pool's own fee. Zeros before a coin has moved.
    #[view]
    public fun thala_market_of(token: address): (address, address, u64, u64, u64, u64)
    acquires ThalaVenue {
        if (!exists<ThalaVenue>(@memelaunchpad)) { return (@0x0, @0x0, 0, 0, 0, 0) };
        let tv = borrow_global<ThalaVenue>(@memelaunchpad);
        if (!table::contains(&tv.by_token, token)) { return (@0x0, @0x0, 0, 0, 0, 0) };
        let m = table::borrow(&tv.by_token, token);
        (m.pool, m.lp_meta, m.lp_amount, m.quote, m.tokens, m.swap_fee_bps)
    }

    /// The venue pool a coin's market lives in, or @0x0 while it trades here.
    fun venue_pool_for(token: address): address acquires ThalaVenue {
        if (!exists<ThalaVenue>(@memelaunchpad)) { return @0x0 };
        let tv = borrow_global<ThalaVenue>(@memelaunchpad);
        if (!table::contains(&tv.by_token, token)) { return @0x0 };
        table::borrow(&tv.by_token, token).pool
    }

    /// Buy a graduated coin through the station.
    ///
    /// The coin's own fee is taken and split exactly as the creator set it, the
    /// rest is swapped on the venue, and the tokens go straight to the buyer:
    /// one signature, one transaction, the same terms the curve charged.
    public entry fun buy_via_station(
        account: &signer, token: address, quote_amount: u64, min_tokens_out: u64,
    ) acquires Launchpad, Vault, FeeTreasury, IndexStore, QuoteBacking, RewardStream, ThalaVenue {
        let lp = borrow_global_mut<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow_mut(&mut lp.coins, token);
        assert!(c.curve.migrated, E_NOT_MIGRATED);
        assert!(quote_amount > 0 && min_tokens_out > 0, E_INVALID_AMOUNT);
        let pool_addr = station_pool_addr(token);

        let total_bps = c.fee_bps as u64;
        let fee = quote_amount * total_bps / BPS_DENOMINATOR;
        let net = quote_amount - fee;
        assert!(net > 0, E_BUY_TOO_SMALL);
        let (platform_share, coin_share) = split_fee_amount(quote_amount, fee, total_bps);

        pull_quote(account, c.info.quote_meta, quote_amount);
        c.curve.volume = c.curve.volume + quote_amount;
        c.curve.trade_count = c.curve.trade_count + 1;
        book_fee(token, c, platform_share, coin_share);

        let quote_meta = object::address_to_object<Metadata>(c.info.quote_meta);
        let token_meta = meta_of(token);
        let vs = vault_signer();
        let quote_fa = primary_fungible_store::withdraw(&vs, quote_meta, net);

        // The venue keeps its pool type private, so the pool is found by address
        // among the venue's own pools and used right away: nothing here has to
        // name a type the venue does not export.
        let pools = thala::pools();
        let i = 0;
        let n = vector::length(&pools);
        while (i < n) {
            let p = *vector::borrow(&pools, i);
            if (object::object_address(&p) == pool_addr) {
                let out = thala::swap_exact_in_weighted(&vs, p, quote_fa, token_meta);
                let tokens_out = fungible_asset::amount(&out);
                assert!(tokens_out >= min_tokens_out, E_SLIPPAGE_EXCEEDED);
                primary_fungible_store::deposit(signer::address_of(account), out);
                // A trade made here is still a trade this coin saw, so the list,
                // the holders and the chart keep moving after the move.
                record_trade(
                    token, signer::address_of(account), true,
                    tokens_out, net, price_at(net, tokens_out),
                );
                event::emit(CoinBoughtViaVenue {
                    token,
                    buyer: signer::address_of(account),
                    quote_amount,
                    fee,
                    platform_fee: platform_share,
                    coin_fee: coin_share,
                    mode: c.fee_mode,
                    tokens_out,
                    timestamp: timestamp::now_seconds(),
                });
                return
            };
            i = i + 1;
        };
        abort E_NO_VENUE_POOL
    }

    /// Sell a graduated coin through the station.
    ///
    /// The swap runs first and the coin's fee comes out of what it returns, so
    /// the floor the seller passes is checked against what they really get.
    public entry fun sell_via_station(
        account: &signer, token: address, token_amount: u64, min_quote_out: u64,
    ) acquires Launchpad, Vault, FeeTreasury, IndexStore, QuoteBacking, RewardStream, ThalaVenue {
        let lp = borrow_global_mut<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow_mut(&mut lp.coins, token);
        assert!(c.curve.migrated, E_NOT_MIGRATED);
        assert!(token_amount > 0 && min_quote_out > 0, E_INVALID_AMOUNT);
        let pool_addr = station_pool_addr(token);

        let quote_meta = object::address_to_object<Metadata>(c.info.quote_meta);
        let token_meta = meta_of(token);
        let vs = vault_signer();
        let token_fa = primary_fungible_store::withdraw(account, token_meta, token_amount);
        let vault = vault_address();

        let pools = thala::pools();
        let i = 0;
        let n = vector::length(&pools);
        while (i < n) {
            let p = *vector::borrow(&pools, i);
            if (object::object_address(&p) == pool_addr) {
                let out = thala::swap_exact_in_weighted(&vs, p, token_fa, quote_meta);
                let gross = fungible_asset::amount(&out);
                primary_fungible_store::deposit(vault, out);

                let total_bps = c.fee_bps as u64;
                let fee = gross * total_bps / BPS_DENOMINATOR;
                let net = gross - fee;
                assert!(net >= min_quote_out, E_SLIPPAGE_EXCEEDED);
                let (platform_share, coin_share) = split_fee_amount(gross, fee, total_bps);

                c.curve.volume = c.curve.volume + gross;
                c.curve.trade_count = c.curve.trade_count + 1;
                push_quote(signer::address_of(account), c.info.quote_meta, net);
                book_fee(token, c, platform_share, coin_share);

                record_trade(
                    token, signer::address_of(account), false,
                    token_amount, gross, price_at(gross, token_amount),
                );
                event::emit(CoinSoldViaVenue {
                    token,
                    seller: signer::address_of(account),
                    token_amount,
                    gross,
                    fee,
                    platform_fee: platform_share,
                    coin_fee: coin_share,
                    mode: c.fee_mode,
                    quote_out: net,
                    timestamp: timestamp::now_seconds(),
                });
                return
            };
            i = i + 1;
        };
        abort E_NO_VENUE_POOL
    }




    // ============================================================
    // Buy
    // ============================================================

    public entry fun buy(account: &signer, token: address, quote_amount: u64)
    acquires Launchpad, Vault, PoolBook, FeeTreasury, IndexStore, QuoteBacking , RewardStream , ThalaVenue , VenueQueue {
        buy_internal(account, token, quote_amount, option::none());

        // Graduation is not left for later: the buy that completes the curve
        // takes the coin to the venue in this very transaction, the way
        // aptos-core's own launchpad does. It runs here, in the entry point,
        // because the trade's own borrow of the coin has ended by now.
        if (venue_pending(token)) { handover_market(token, 0) };
    }

    /// Buy with a floor on the tokens received.
    ///
    /// The interface quotes a fill before the user signs, but the curve is
    /// moved by whoever trades first, so that quote is stale the moment another
    /// transaction lands ahead of this one and the buy fills at a worse price
    /// with nothing to stop it. This variant states the least the buyer will
    /// accept; if the curve would deliver less, the whole transaction is
    /// reverted instead of filled. `buy` is unchanged — it carries no floor.
    public entry fun buy_with_min(
        account: &signer, token: address, quote_amount: u64, min_tokens_out: u64
    ) acquires Launchpad, Vault, PoolBook, FeeTreasury, IndexStore, QuoteBacking , RewardStream , ThalaVenue , VenueQueue {
        buy_internal(account, token, quote_amount, option::some(min_tokens_out));

        // Graduation is not left for later: the buy that completes the curve
        // takes the coin to the venue in this very transaction, the way
        // aptos-core's own launchpad does. It runs here, in the entry point,
        // because the trade's own borrow of the coin has ended by now.
        if (venue_pending(token)) { handover_market(token, 0) };
    }

    // ============================================================
    // The pool a completed curve leaves behind
    // ============================================================

    /// The vault's own address, obtained from the capability the vault was
    /// created with rather than re-derived by hand: the derivation is
    /// `sha3(bcs(source) || seed || 0xff)` and getting the order wrong yields a
    /// valid-looking address that is simply a different, empty account.


    /// Buy and stake in one signature.
    ///
    /// A buy whose tokens stay in the wallet feeds the holder fee to whoever is
    /// staked — or, with nobody staked, parks it in the coin's pot. Taking both
    /// steps in one call means the buyer is a staker by the time their own
    /// trade's fee is booked, so none of it leaves them.
    ///
    /// `min_tokens_out` is the same floor `buy_with_min` takes; 0 means none.
    public entry fun buy_and_stake(
        account: &signer, token: address, quote_amount: u64, min_tokens_out: u64
    ) acquires Launchpad, Vault, PoolBook, FeeTreasury, IndexStore, QuoteBacking, RewardStream, Positions , ThalaVenue , VenueQueue , HolderPot , StreamBook {
        assert!(quote_amount > 0, E_INVALID_AMOUNT);
        let floor = if (min_tokens_out == 0) {
            option::none()
        } else {
            option::some(min_tokens_out)
        };
        let bought = buy_internal(account, token, quote_amount, floor);
        assert!(bought > 0, E_BUY_TOO_SMALL);
        stake(account, token, bought);

        // Graduation is not left for later: the buy that completes the curve
        // takes the coin to the venue in this very transaction, the way
        // aptos-core's own launchpad does. It runs here, in the entry point,
        // because the trade's own borrow of the coin has ended by now.
        if (venue_pending(token)) { handover_market(token, 0) };
    }
    fun vault_address(): address acquires Vault {
        let vs = vault_signer();
        signer::address_of(&vs)
    }

    /// A completed curve's pool: the quote the curve raised, and the tokens
    /// sitting on the vault's side of it.
    ///
    /// Neither number is stored for the pool. `quote_raised` is already kept
    /// current by every trade, and the pool's token side is read from the pool
    /// book — never from the vault's balance, which also holds every staker's
    /// principal. Staking therefore cannot add to the pool's liquidity, and a
    /// pool buy cannot pay a staker's tokens out.
    fun pool_reserves(token: address, c: &Coin): (u64, u64) acquires PoolBook {
        (c.curve.quote_raised, pool_tokens_of(token))
    }

    /// A buy against the pool, at the same fee model as a curve buy: the coin's
    /// own bps, the platform's 30% taken inside it, and the accrual to
    /// the destination the creator chose. Only the pricing source changes, so
    /// the fee split, the event shape and the recorded fill are identical either
    /// way and nothing downstream has to know which of the two priced a trade.
    fun buy_from_pool(
        account: &signer, token: address, c: &mut Coin,
        quote_amount: u64, total_bps: u64, min_tokens_out: option::Option<u64>,
    ): u64 acquires Vault, PoolBook, FeeTreasury, IndexStore, QuoteBacking , RewardStream {
        let (vq, vt) = pool_reserves(token, c);
        assert!(vt > 0, E_POOL_EMPTY);

        let fee = quote_amount * total_bps / BPS_DENOMINATOR;
        let net = quote_amount - fee;

        // A pool has no allocation to run out of, so nothing is clamped here:
        // `tokens_out_for_quote` rounds the token reserve UP and so can never
        // return the whole of it, which leaves the pool a price to quote from
        // and a buy with no partial fill and nothing to refund.
        let token_amount = tokens_out_for_quote(vq, vt, net);
        assert!(token_amount > 0, E_BUY_TOO_SMALL);

        if (option::is_some(&min_tokens_out)) {
            assert!(token_amount >= *option::borrow(&min_tokens_out), E_SLIPPAGE_EXCEEDED);
        };

        let (platform_share, coin_share) = split_fee_amount(quote_amount, fee, total_bps);
        pull_quote(account, c.info.quote_meta, quote_amount);

        c.curve.quote_raised = c.curve.quote_raised + net;
        c.curve.volume = c.curve.volume + quote_amount;
        c.curve.trade_count = c.curve.trade_count + 1;

        // The tokens come out of the vault, but only ever as many as the pool's
        // own ledger says it holds: a staker's deposit into that same account is
        // not pool liquidity and is never paid out here.
        pool_book_debit(token, token_amount);
        let vs = vault_signer();
        let fa = primary_fungible_store::withdraw(&vs, meta_of(token), token_amount);
        primary_fungible_store::deposit(signer::address_of(account), fa);
        // Fail closed if the book and the vault ever disagree, rather than
        // paying out a token the pool does not own.
        assert!(
            primary_fungible_store::balance(vault_address(), meta_of(token))
                >= pool_tokens_of(token),
            E_POOL_BOOK_UNDERFLOW,
        );

        let (vq_after, vt_after) = pool_reserves(token, c);
        let new_price = price_at(vq_after, vt_after);

        book_fee(token, c, platform_share, coin_share);

        event::emit(CoinBought {
            token, buyer: signer::address_of(account),
            token_amount, quote_amount, fee,
            platform_fee: platform_share, coin_fee: coin_share,
            mode: c.fee_mode, new_price,
            timestamp: timestamp::now_seconds(),
        });

        record_trade(
            token, signer::address_of(account), true,
            token_amount, net, new_price,
        );

        token_amount

    }

    /// A sell against the pool.
    ///
    /// The tokens join the pool rather than being burned. A curve sell burns
    /// them because the curve only ever shrinks, but a pool needs both sides to
    /// keep pricing: burning a seller's tokens would leave it unable to fall
    /// back. Supply is therefore fixed at the full billion after graduation, and
    /// what moves is where those tokens sit.
    fun sell_from_pool(
        account: &signer, token: address, c: &mut Coin,
        token_amount: u64, min_quote_out: option::Option<u64>,
    ) acquires Vault, PoolBook, FeeTreasury, IndexStore, QuoteBacking , RewardStream {
        let (vq, vt) = pool_reserves(token, c);
        assert!(vt > 0, E_POOL_EMPTY);

        // `quote_out_for_tokens` rounds the quote reserve UP, so it can never
        // pay out the whole of it: at least one base unit stays behind.
        let gross = quote_out_for_tokens(vq, vt, token_amount);
        assert!(gross > 0, E_INVALID_PRICE);
        assert!(gross <= c.curve.quote_raised, E_INVALID_AMOUNT);

        // Sells never carry the launch surcharge, on the curve or here.
        let total_bps = c.fee_bps as u64;
        let fee = gross * total_bps / BPS_DENOMINATOR;
        let net = gross - fee;
        if (option::is_some(&min_quote_out)) {
            assert!(net >= *option::borrow(&min_quote_out), E_SLIPPAGE_EXCEEDED);
        };

        let (platform_share, coin_share) = split_fee_amount(gross, fee, total_bps);
        let quote_meta = c.info.quote_meta;

        primary_fungible_store::transfer(
            account, meta_of(token), vault_address(), token_amount,
        );
        // The tokens join the pool rather than being burned, so the pool keeps
        // both sides and supply stays whole: they are pool liquidity now, and the
        // ledger says so.
        pool_book_credit(token, token_amount);

        c.curve.quote_raised = c.curve.quote_raised - gross;
        c.curve.volume = c.curve.volume + gross;
        c.curve.trade_count = c.curve.trade_count + 1;
        let (vq_after, vt_after) = pool_reserves(token, c);
        let new_price = price_at(vq_after, vt_after);

        push_quote(signer::address_of(account), quote_meta, net);
        book_fee(token, c, platform_share, coin_share);

        event::emit(CoinSold {
            token, seller: signer::address_of(account),
            token_amount, quote_amount: net, fee,
            platform_fee: platform_share, coin_fee: coin_share,
            mode: c.fee_mode, new_price,
            timestamp: timestamp::now_seconds(),
        });

        record_trade(
            token, signer::address_of(account), false,
            token_amount, net, new_price,
        );
    }

    fun buy_internal(
        account: &signer, token: address, quote_amount: u64, min_tokens_out: option::Option<u64>
    ): u64 acquires Launchpad, Vault, PoolBook, FeeTreasury, IndexStore, QuoteBacking , RewardStream , ThalaVenue , VenueQueue {
        assert!(quote_amount > 0, E_INVALID_AMOUNT);

        // A market that moved to a venue is no longer priced here. Without this
        // branch a direct `buy` would walk into the empty local pool and abort,
        // so the call is handed to the station path that prices it at the venue.
        if (venue_pool_for(token) != @0x0) {
            let min = if (option::is_some(&min_tokens_out)) {
                *option::borrow(&min_tokens_out)
            } else { 1 };
            buy_via_station(account, token, quote_amount, min);
            return 0
        };

        let lp = borrow_global_mut<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow_mut(&mut lp.coins, token);

        // The coin's own fee plus the launch-window surcharge, both in bps. The
        // surcharge is read from the chain clock, never from the caller.
        let total_bps = (c.fee_bps as u64) + anti_snipe_bps(&c.curve);

        // A sold-out curve no longer prices anything: the quote it raised and
        // the tokens held back for the pool are a pool now, so a buy from here
        // on is a buy against that pool. Same fee, same destination, same event
        // shape, which is why this is a branch rather than a second pricing
        // path with its own accounting to keep in step.
        if (c.curve.migrated) {
            return buy_from_pool(account, token, c, quote_amount, total_bps, min_tokens_out)
        };

        // Fee comes off what the buyer spends; the curve is credited the
        // remainder, and tokens are priced against that same remainder so the
        // product stays exactly collateralised.
        let fee = quote_amount * total_bps / BPS_DENOMINATOR;
        let net = quote_amount - fee;

        let (vq, vt) = current_reserves(&c.curve);
        let remaining = CURVE_TOKENS - c.curve.tokens_sold;

        // The curve sells exactly CURVE_TOKENS and then it is done. An order
        // larger than what is left buys the remainder and nothing more: the
        // buyer is charged only for the tokens the curve can deliver, and the
        // unused quote goes straight back in the same transaction.
        let token_amount_full = tokens_out_for_quote(vq, vt, net);
        let overshoot = token_amount_full > remaining;
        let net_used = if (overshoot) {
            quote_in_for_tokens(vq, vt, remaining)
        } else { net };
        let token_amount = if (overshoot) { remaining } else { token_amount_full };
        assert!(token_amount > 0, E_BUY_TOO_SMALL);
        assert!(c.curve.tokens_sold + token_amount <= MAX_SUPPLY, E_SUPPLY_EXCEEDED);

        // Slippage floor, checked against `token_amount` — the tokens this order
        // actually delivers, i.e. the figure FINALISED just above after the
        // order was clamped to what the curve had left — not against the nominal
        // order. An order bigger than the curve's remainder is only partly
        // filled and the rest is refunded below, so the number the buyer's floor
        // has to clear is the remainder, and that is what is compared. Nothing
        // has been withdrawn, minted or written yet, so a floor that fails
        // reverts a transaction that has moved no state at all.
        if (option::is_some(&min_tokens_out)) {
            assert!(token_amount >= *option::borrow(&min_tokens_out), E_SLIPPAGE_EXCEEDED);
        };

        // Charge the fee only on the quote that reaches the curve, rounded up
        // so the curve is never short-changed. The unused curve input and its
        // share of the fee are returned below; a buy that fills completely
        // refunds nothing.
        let fee_used = (((fee as u128) * (net_used as u128) + (net as u128) - 1)
            / (net as u128)) as u64;
        let (platform_share, coin_share) =
            split_fee_amount(net_used + fee_used, fee_used, total_bps);
        let refund = quote_amount - net_used - fee_used;

        pull_quote(account, c.info.quote_meta, quote_amount);

        c.curve.tokens_sold = c.curve.tokens_sold + token_amount;
        c.curve.quote_raised = c.curve.quote_raised + net_used;
        c.curve.volume = c.curve.volume + quote_amount;
        c.curve.trade_count = c.curve.trade_count + 1;
        let (vq_after, vt_after) = current_reserves(&c.curve);
        let new_price = price_at(vq_after, vt_after);

        // The buyer takes tokens out of the vault's curve allocation. Nothing is
        // minted: the supply has been the full billion since creation.
        let vs = vault_signer();
        let fa = primary_fungible_store::withdraw(&vs, meta_of(token), token_amount);
        primary_fungible_store::deposit(signer::address_of(account), fa);

        // Hand back whatever was collected past the end of the curve.
        if (refund > 0) {
            push_quote(signer::address_of(account), c.info.quote_meta, refund);
        };

        if (c.curve.tokens_sold >= CURVE_TOKENS) {
            complete_curve(token, c);
        };

        book_fee(token, c, platform_share, coin_share);

        event::emit(CoinBought {
            token, buyer: signer::address_of(account),
            token_amount, quote_amount: net_used + fee_used, fee: fee_used,
            platform_fee: platform_share, coin_fee: coin_share,
            mode: c.fee_mode, new_price,
            timestamp: timestamp::now_seconds(),
        });

        // The fill is recorded last, after the curve, the mint and the fee are
        // all fully booked, with the numbers those steps produced: the tokens
        // the buyer received, the quote that actually reached the curve
        // (`net_used`, the fee excluded) and the price the trade left behind.
        record_trade(
            token, signer::address_of(account), true,
            token_amount, net_used, new_price,
        );

        // What the buyer received, for a caller that stakes it straight away.
        token_amount

    }

    // ============================================================
    // Sell
    // ============================================================

    public entry fun sell(account: &signer, token: address, token_amount: u64)
    acquires Launchpad, Vault, PoolBook, FeeTreasury, IndexStore, QuoteBacking , RewardStream , ThalaVenue {
        sell_internal(account, token, token_amount, option::none());
    }

    /// Sell with a floor on the quote received.
    ///
    /// The mirror of `buy_with_min`. The floor is the least quote the seller
    /// will accept; if the curve would pay less, the whole transaction is
    /// reverted rather than filled at the worse price. `sell` is unchanged — it
    /// carries no floor.
    public entry fun sell_with_min(
        account: &signer, token: address, token_amount: u64, min_quote_out: u64
    ) acquires Launchpad, Vault, PoolBook, FeeTreasury, IndexStore, QuoteBacking , RewardStream , ThalaVenue {
        sell_internal(account, token, token_amount, option::some(min_quote_out));
    }

    fun sell_internal(
        account: &signer, token: address, token_amount: u64, min_quote_out: option::Option<u64>
    ) acquires Launchpad, Vault, PoolBook, FeeTreasury, IndexStore, QuoteBacking , RewardStream , ThalaVenue {
        assert!(token_amount > 0, E_INVALID_AMOUNT);

        // Same reason as on the buy side: a venue market is not priced here, so
        // a direct `sell` is handed to the station path instead of aborting.
        if (venue_pool_for(token) != @0x0) {
            let min = if (option::is_some(&min_quote_out)) {
                *option::borrow(&min_quote_out)
            } else { 1 };
            sell_via_station(account, token, token_amount, min);
            return
        };

        let lp = borrow_global_mut<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow_mut(&mut lp.coins, token);

        // A sold-out curve is a pool, and a pool sell takes the tokens onto the
        // pool's own side instead of burning them. The curve's guard below
        // counts only what the curve itself sold, which is no longer everything
        // a wallet can hold once people have traded against the pool, so it
        // cannot apply here.
        if (c.curve.migrated) {
            return sell_from_pool(account, token, c, token_amount, min_quote_out)
        };

        // Buys stop at the graduation threshold; sells never do, so a holder
        // can always exit and the raised quote is never stranded.
        assert!(c.curve.tokens_sold >= token_amount, E_INSUFFICIENT_TOKENS);

        let (vq, vt) = current_reserves(&c.curve);
        let gross = quote_out_for_tokens(vq, vt, token_amount);
        assert!(gross > 0, E_INVALID_PRICE);
        assert!(gross <= c.curve.quote_raised, E_INVALID_AMOUNT);

        let total_bps = c.fee_bps as u64;
        let fee = gross * total_bps / BPS_DENOMINATOR;
        let net = gross - fee;

        // Slippage floor, checked against `net` — the quote the seller actually
        // receives, after the 2% fee — because that is what lands in the wallet,
        // not the gross the curve quotes. Nothing has been burned or written
        // yet, so a floor that fails reverts a transaction that has moved no
        // state at all.
        if (option::is_some(&min_quote_out)) {
            assert!(net >= *option::borrow(&min_quote_out), E_SLIPPAGE_EXCEEDED);
        };

        let (platform_share, coin_share) = split_fee_amount(gross, fee, total_bps);

        let quote_meta = c.info.quote_meta;
        // The tokens go back into the vault's curve allocation, so the next
        // buyer can have them: supply is fixed, what moves is where the tokens
        // sit. Burning here instead would shrink the supply below the billion
        // the metadata promises.
        let fa = primary_fungible_store::withdraw(account, meta_of(token), token_amount);
        let vs = vault_signer();
        primary_fungible_store::deposit(signer::address_of(&vs), fa);

        c.curve.tokens_sold = c.curve.tokens_sold - token_amount;
        c.curve.quote_raised = c.curve.quote_raised - gross;
        c.curve.volume = c.curve.volume + gross;
        c.curve.trade_count = c.curve.trade_count + 1;
        let (vq_after, vt_after) = current_reserves(&c.curve);
        let new_price = price_at(vq_after, vt_after);

        push_quote(signer::address_of(account), quote_meta, net);

        book_fee(token, c, platform_share, coin_share);

        event::emit(CoinSold {
            token, seller: signer::address_of(account),
            token_amount, quote_amount: net, fee,
            platform_fee: platform_share, coin_fee: coin_share,
            mode: c.fee_mode, new_price,
            timestamp: timestamp::now_seconds(),
        });

        // Recorded last, after the quote is paid out: the tokens the seller
        // returned, the quote they received (`net`, the fee excluded) and the
        // price the trade left behind.
        record_trade(
            token, signer::address_of(account), false,
            token_amount, net, new_price,
        );
    }

    // ============================================================
    // Fees
    // ============================================================

    public entry fun claim_creator_fees(creator: &signer, token: address)
    acquires Launchpad, Vault, QuoteBacking, Lifetime {
        let lp = borrow_global_mut<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow_mut(&mut lp.coins, token);
        assert!(c.info.creator == signer::address_of(creator), E_INVALID_AMOUNT);

        let amount = c.curve.creator_fees;
        assert!(amount > 0, E_NO_FEES);
        c.curve.creator_fees = 0;
        let quote_meta = c.info.quote_meta;
        push_quote(signer::address_of(creator), quote_meta, amount);
        backing_sub(quote_meta, amount);
        backing_check(quote_meta);

        lifetime_add(quote_meta, 0, amount);

        event::emit(CreatorFeesClaimed {
            token, creator: signer::address_of(creator), amount,
            timestamp: timestamp::now_seconds(),
        });
    }

    /// Withdraw accrued protocol fees for one quote asset. APT is keyed by
    /// `0xa`; call once per asset because fees are held separately.
    // ============================================================
    // Fee admin: who may withdraw the platform's share
    // ============================================================

    /// Who may call `withdraw_protocol_fees`, and a pending handover to somebody
    /// else. Held by the package account so a single signer decides today, and
    /// settable to a multisig account so that decision stops being one key's.
    struct FeeAdmin has key {
        addr: address,
        pending: address,
    }

    #[event]
    struct FeeAdminProposed has drop, store {
        current: address,
        next: address,
        timestamp: u64,
    }

    #[event]
    struct FeeAdminChanged has drop, store {
        previous: address,
        current: address,
        timestamp: u64,
    }

    /// The address allowed to withdraw protocol fees. An upgraded package that
    /// has not called `init_fee_admin` yet keeps the package account, so an
    /// upgrade can never strand fees behind a resource that does not exist.
    fun fee_admin(): address acquires FeeAdmin {
        if (!exists<FeeAdmin>(@memelaunchpad)) { return @memelaunchpad };
        borrow_global<FeeAdmin>(@memelaunchpad).addr
    }

    /// The same value, for the interface.
    #[view]
    public fun fee_admin_address(): address acquires FeeAdmin {
        fee_admin()
    }

    /// Stand the holder pot up on a package that was published without it. Safe
    /// to call once; it never overwrites a pot that already exists.
    public entry fun init_holder_pot(admin: &signer) {
        assert!(signer::address_of(admin) == @memelaunchpad, E_NOT_ADMIN);
        if (exists<HolderPot>(@memelaunchpad)) { return };
        move_to(admin, HolderPot { by_token: table::new() });
    }

    /// Stand the fee admin up on a package that was published without it. Safe to
    /// call once; it never overwrites an admin that has already been set.
    public entry fun init_fee_admin(admin: &signer) {
        assert!(signer::address_of(admin) == @memelaunchpad, E_NOT_ADMIN);
        if (exists<FeeAdmin>(@memelaunchpad)) { return };
        move_to(admin, FeeAdmin {
            addr: @memelaunchpad,
            pending: @0x0,
        });
    }

    /// Offer the right to `next`. Two steps on purpose: a single call that moves
    /// the right to a mistyped address would move the fees with it.
    public entry fun propose_fee_admin(admin: &signer, next: address) acquires FeeAdmin {
        assert!(exists<FeeAdmin>(@memelaunchpad), E_FEE_ADMIN_NOT_INIT);
        assert!(signer::address_of(admin) == fee_admin(), E_NOT_FEE_ADMIN);
        assert!(next != @0x0, E_INVALID_AMOUNT);
        let fa = borrow_global_mut<FeeAdmin>(@memelaunchpad);
        fa.pending = next;
        event::emit(FeeAdminProposed {
            current: fa.addr,
            next,
            timestamp: timestamp::now_seconds(),
        });
    }

    /// Take it, from the address that was offered it.
    public entry fun accept_fee_admin(next: &signer) acquires FeeAdmin {
        let who = signer::address_of(next);
        let fa = borrow_global_mut<FeeAdmin>(@memelaunchpad);
        assert!(fa.pending != @0x0 && fa.pending == who, E_NOT_FEE_ADMIN);
        let previous = fa.addr;
        fa.addr = who;
        fa.pending = @0x0;
        event::emit(FeeAdminChanged {
            previous,
            current: who,
            timestamp: timestamp::now_seconds(),
        });
    }

    public entry fun withdraw_protocol_fees(admin: &signer, quote_meta: address)
    acquires FeeTreasury, Vault, FeeAdmin, QuoteBacking, Lifetime {
        // The right to take the platform's share can be held by a multisig, so
        // the check is against the stored admin rather than this package's own
        // account. Until `init_fee_admin` has run, that stored admin is the
        // package account, which is exactly the behaviour that shipped.
        assert!(signer::address_of(admin) == fee_admin(), E_NOT_FEE_ADMIN);

        let t = borrow_global_mut<FeeTreasury>(@memelaunchpad);
        assert!(table::contains(&t.by_meta, quote_meta), E_NO_FEES);
        let amount = *table::borrow(&t.by_meta, quote_meta);
        assert!(amount > 0, E_NO_FEES);
        table::upsert(&mut t.by_meta, quote_meta, 0);

        push_quote(signer::address_of(admin), quote_meta, amount);
        backing_sub(quote_meta, amount);
        backing_check(quote_meta);
                lifetime_add(quote_meta, 1, amount);

event::emit(ProtocolFeesWithdrawn {
            admin: signer::address_of(admin), quote_meta, amount,
            timestamp: timestamp::now_seconds(),
        });
    }

    // ============================================================
    // Staking the meme token -> earn the quote asset
    // ============================================================

    public entry fun stake(user: &signer, token: address, amount: u64)
    acquires Launchpad, Vault, Positions, RewardStream, StreamBook, FeeTreasury, HolderPot {
        assert!(amount > 0, E_INVALID_AMOUNT);
        let user_addr = signer::address_of(user);

        // Roll the stream to now and settle this wallet BEFORE its balance
        // changes: everything earned so far was earned on the old stake.
        stream_touch(token, user_addr);

        // Move the tokens into the vault.
        let vs = vault_signer();
        let fa = primary_fungible_store::withdraw(user, meta_of(token), amount);
        primary_fungible_store::deposit(signer::address_of(&vs), fa);

        if (!exists<Positions>(user_addr)) {
            move_to(user, Positions { by_token: table::new<address, Position>() });
        };
        {
            let positions = borrow_global_mut<Positions>(user_addr);
            if (!table::contains(&positions.by_token, token)) {
                table::add(&mut positions.by_token, token, Position {
                    staked: 0, last_acc: 0, pending: 0,
                });
            };
            let pos = table::borrow_mut(&mut positions.by_token, token);
            pos.staked = pos.staked + amount;
        };

        {
            let lp = borrow_global_mut<Launchpad>(@memelaunchpad);
            let c = table::borrow_mut(&mut lp.coins, token);
            c.rewards.total_staked = c.rewards.total_staked + amount;
            // Fees parked under the old first-staker rule are not this
            // staker's: they had nobody behind them when they were charged, so
            // they go to the platform like any other unowned fee.
            let pot = holder_pot_take(token);
            if (pot > 0) {
                treasury_add(c.info.quote_meta, pot);
                event::emit(StreamSwept {
                    token,
                    quote_meta: c.info.quote_meta,
                    amount: pot,
                    timestamp: timestamp::now_seconds(),
                });
            };
        };

        event::emit(Staked { token, user: user_addr, amount, timestamp: timestamp::now_seconds() });
    }

    public entry fun unstake(user: &signer, token: address, amount: u64)
    acquires Launchpad, Vault, PoolBook, Positions, RewardStream, StreamBook, FeeTreasury {
        assert!(amount > 0, E_INVALID_AMOUNT);
        let user_addr = signer::address_of(user);

        // Settle first: the stream is priced on the stake that was there for
        // it, and that is the stake being reduced now.
        stream_touch(token, user_addr);

        {
            let positions = borrow_global_mut<Positions>(user_addr);
            assert!(table::contains(&positions.by_token, token), E_INSUFFICIENT_STAKE);
            let pos = table::borrow_mut(&mut positions.by_token, token);
            assert!(pos.staked >= amount, E_INSUFFICIENT_STAKE);
            pos.staked = pos.staked - amount;
        };

        {
            let lp = borrow_global_mut<Launchpad>(@memelaunchpad);
            let c = table::borrow_mut(&mut lp.coins, token);
            c.rewards.total_staked = c.rewards.total_staked - amount;
        };

        // Return the tokens.
        let vs = vault_signer();
        let fa = primary_fungible_store::withdraw(&vs, meta_of(token), amount);
        primary_fungible_store::deposit(user_addr, fa);
        // A staker has just been paid out of the shared account. If that payout
        // ever dipped into the pool's side, the ledger and the balance would have
        // crossed and this stops the transaction instead of letting the next
        // pool trade find the shortfall.
        assert!(
            primary_fungible_store::balance(vault_address(), meta_of(token))
                >= pool_tokens_of(token),
            E_POOL_BOOK_UNDERFLOW,
        );

        event::emit(Unstaked { token, user: user_addr, amount, timestamp: timestamp::now_seconds() });
    }

    public entry fun claim_rewards(user: &signer, token: address)
    acquires Launchpad, Vault, Positions, QuoteBacking, Lifetime, RewardStream, StreamBook, FeeTreasury {
        let user_addr = signer::address_of(user);

        // Bring the stream up to now before reading what is claimable, so the
        // claim pays the time that has passed, not the last checkpoint.
        stream_touch(token, user_addr);

        let amount = take_stream_pending(user_addr, token) + take_legacy_pending(user_addr, token);
        assert!(amount > 0, E_NO_FEES);

        let quote_meta = quote_meta_of(token);
        push_quote(user_addr, quote_meta, amount);
        backing_sub(quote_meta, amount);
        backing_check(quote_meta);

        lifetime_add(quote_meta, 3, amount);

        // A claim is an outflow from the stream: record it so a reader can tell
        // "generated" from "paid out".
        if (exists<RewardStream>(@memelaunchpad)) {
            let rs = borrow_global_mut<RewardStream>(@memelaunchpad);
            if (table::contains(&rs.by_token, token)) {
                let s = table::borrow_mut(&mut rs.by_token, token);
                s.paid = s.paid + amount;
            };
        };

        event::emit(RewardClaimed {
            token, user: user_addr, amount, timestamp: timestamp::now_seconds(),
        });
    }

    /// Stand the stream up on a package published without it. Same shape as
    /// `init_holder_pot`: callable once by the module account, a no-op after.
    public entry fun init_reward_stream(admin: &signer) {
        assert!(signer::address_of(admin) == @memelaunchpad, E_NOT_ADMIN);
        if (!exists<RewardStream>(@memelaunchpad)) {
            move_to(admin, RewardStream { by_token: table::new<address, Stream>() });
        };
        if (!exists<StreamBook>(@memelaunchpad)) {
            move_to(admin, StreamBook { by_user: table::new<address, Table<address, StreamPos>>() });
        };
    }

    /// Roll a coin's stream forward and settle one wallet against it.
    /// Everything that has elapsed is credited at the stake that was there for
    /// it, which is why every stake change calls this first.
    fun stream_touch(token: address, user: address)
    acquires Launchpad, RewardStream, StreamBook, Positions, FeeTreasury {
        if (!exists<RewardStream>(@memelaunchpad)) { return };
        let (total, meta) = {
            let lp = borrow_global<Launchpad>(@memelaunchpad);
            assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
            let c = table::borrow(&lp.coins, token);
            (c.rewards.total_staked, c.info.quote_meta)
        };
        let acc;
        {
            let rs = borrow_global_mut<RewardStream>(@memelaunchpad);
            if (!table::contains(&rs.by_token, token)) {
                table::add(&mut rs.by_token, token, Stream {
                    acc: 0, rate: 0, pool: 0, pool_since: 0,
                    last_time: timestamp::now_seconds(), paid: 0, routed: 0,
                });
            };
            let s = table::borrow_mut(&mut rs.by_token, token);
            checkpoint(token, s, total, meta);
            acc = s.acc;
        };
        let staked = staked_of(user, token);
        {
            let book = borrow_global_mut<StreamBook>(@memelaunchpad);
            if (!table::contains(&book.by_user, user)) {
                table::add(&mut book.by_user, user, table::new<address, StreamPos>());
            };
            let mine = table::borrow_mut(&mut book.by_user, user);
            if (!table::contains(mine, token)) {
                table::add(mine, token, StreamPos { last_acc: acc, pending: 0 });
            } else {
                let p = table::borrow_mut(mine, token);
                if (p.last_acc < acc) {
                    p.pending = p.pending + accrue_amount(acc - p.last_acc, staked);
                };
                p.last_acc = acc;
            };
        };
    }

    fun staked_of(user: address, token: address): u64 acquires Positions {
        if (!exists<Positions>(user)) { return 0 };
        let ps = borrow_global<Positions>(user);
        if (!table::contains(&ps.by_token, token)) { return 0 };
        table::borrow(&ps.by_token, token).staked
    }

    fun take_stream_pending(user: address, token: address): u64 acquires StreamBook {
        if (!exists<StreamBook>(@memelaunchpad)) { return 0 };
        let book = borrow_global_mut<StreamBook>(@memelaunchpad);
        if (!table::contains(&book.by_user, user)) { return 0 };
        let mine = table::borrow_mut(&mut book.by_user, user);
        if (!table::contains(mine, token)) { return 0 };
        let p = table::borrow_mut(mine, token);
        let a = p.pending;
        p.pending = 0;
        a
    }

    /// Reward accrued under the old immediate-split rule, before the stream.
    /// Kept claimable forever so an upgrade never strands a balance.
    fun take_legacy_pending(user: address, token: address): u64 acquires Positions {
        if (!exists<Positions>(user)) { return 0 };
        let positions = borrow_global_mut<Positions>(user);
        if (!table::contains(&positions.by_token, token)) { return 0 };
        let pos = table::borrow_mut(&mut positions.by_token, token);
        let a = pos.pending;
        pos.pending = 0;
        a
    }

    fun legacy_pending_of(user: address, token: address): u64 acquires Positions {
        if (!exists<Positions>(user)) { return 0 };
        let positions = borrow_global<Positions>(user);
        if (!table::contains(&positions.by_token, token)) { return 0 };
        table::borrow(&positions.by_token, token).pending
    }

    /// The accumulator as it would stand if a checkpoint ran right now, without
    /// writing anything: views cannot mutate state, and a reader should not see
    /// yesterday's number.
    fun acc_now_of(token: address): u128 acquires RewardStream, Launchpad {
        let total = {
            let lp = borrow_global<Launchpad>(@memelaunchpad);
            if (!table::contains(&lp.coins, token)) { return 0 };
            table::borrow(&lp.coins, token).rewards.total_staked
        };
        if (!exists<RewardStream>(@memelaunchpad) || total == 0) { return 0 };
        let rs = borrow_global<RewardStream>(@memelaunchpad);
        if (!table::contains(&rs.by_token, token)) { return 0 };
        let s = table::borrow(&rs.by_token, token);
        let now = timestamp::now_seconds();
        let dt = if (now > s.last_time) { now - s.last_time } else { 0 };
        if (dt == 0 || s.rate == 0 || s.pool == 0) { return s.acc };
        let want = s.rate * (dt as u128) / ACC_SCALE;
        let used = if (want >= (s.pool as u128)) { s.pool } else { (want as u64) };
        s.acc + (((used as u128) * ACC_SCALE) / (total as u128))
    }

    /// Total stake behind a coin's stream, and the pool still to be streamed.
    #[view]
    public fun stream_state(token: address): (u64, u64, u128, u64, u128, u64)
    acquires RewardStream, Launchpad {
        let total = {
            let lp = borrow_global<Launchpad>(@memelaunchpad);
            if (!table::contains(&lp.coins, token)) { return (0, 0, 0, 0, 0, 0) };
            table::borrow(&lp.coins, token).rewards.total_staked
        };
        if (!exists<RewardStream>(@memelaunchpad)) { return (total, 0, 0, EPOCH_SECS, 0, 0) };
        let rs = borrow_global<RewardStream>(@memelaunchpad);
        if (!table::contains(&rs.by_token, token)) { return (total, 0, 0, EPOCH_SECS, 0, 0) };
        let s = table::borrow(&rs.by_token, token);
        (total, s.pool, s.rate, EPOCH_SECS, s.acc, s.paid)
    }

    /// A wallet's stake and what it could claim right now.
    #[view]
    public fun reward_preview(user: address, token: address): (u64, u64)
    acquires RewardStream, StreamBook, Positions, Launchpad {
        let staked = staked_of(user, token);
        let legacy = legacy_pending_of(user, token);
        if (!exists<StreamBook>(@memelaunchpad)) { return (staked, legacy) };
        let acc = acc_now_of(token);
        let book = borrow_global<StreamBook>(@memelaunchpad);
        if (!table::contains(&book.by_user, user)) { return (staked, legacy) };
        let mine = table::borrow(&book.by_user, user);
        if (!table::contains(mine, token)) { return (staked, legacy) };
        let p = table::borrow(mine, token);
        let fresh = if (p.last_acc < acc) { accrue_amount(acc - p.last_acc, staked) } else { 0 };
        (staked, p.pending + fresh + legacy)
    }

    /// The platform's own number, so a reader can tell a coin's fees that went
    /// to stakers from the ones that had no eligible stake behind them.
    #[view]
    public fun min_stake(): u64 { MIN_STAKE }

    // ============================================================
    // Views
    // ============================================================

    #[view]
    /// Lifetime totals for one quote asset, in that asset's base units:
    /// (creator fees claimed, protocol fees withdrawn, quote spent on buybacks,
    /// staker rewards claimed). Zeroes on a deployment that predates the
    /// counters.
    public fun lifetime_totals(quote_meta: address): (u64, u64, u64, u64) acquires Lifetime {
        if (!exists<Lifetime>(@memelaunchpad)) { return (0, 0, 0, 0) };
        let l = borrow_global<Lifetime>(@memelaunchpad);
        (lifetime_of(&l.creator_claimed, quote_meta),
         lifetime_of(&l.protocol_withdrawn, quote_meta),
         lifetime_of(&l.buyback_spent, quote_meta),
         lifetime_of(&l.rewards_claimed, quote_meta))
    }

    /// One lifetime counter, or zero when this asset has never moved.
    fun lifetime_of(t: &Table<address, u64>, quote_meta: address): u64 {
        if (table::contains(t, quote_meta)) { *table::borrow(t, quote_meta) } else { 0 }
    }

    /// Add to a lifetime counter, creating the row on first use. A no-op when
    /// this deployment has no `Lifetime` resource.
    fun lifetime_add(quote_meta: address, field: u8, amount: u64) acquires Lifetime {
        if (!exists<Lifetime>(@memelaunchpad)) { return };
        let l = borrow_global_mut<Lifetime>(@memelaunchpad);
        if (field == 0) { bump(&mut l.creator_claimed, quote_meta, amount) }
        else if (field == 1) { bump(&mut l.protocol_withdrawn, quote_meta, amount) }
        else if (field == 2) { bump(&mut l.buyback_spent, quote_meta, amount) }
        else { bump(&mut l.rewards_claimed, quote_meta, amount) };
    }

    fun bump(t: &mut Table<address, u64>, quote_meta: address, amount: u64) {
        if (table::contains(t, quote_meta)) {
            *table::borrow_mut(t, quote_meta) = *table::borrow(t, quote_meta) + amount;
        } else {
            table::add(t, quote_meta, amount);
        };
    }


    #[view]
    public fun coin_count(): u64 acquires Launchpad {
        vector::length(&borrow_global<Launchpad>(@memelaunchpad).order)
    }

    #[view]
    public fun all_coins(): vector<address> acquires Launchpad {
        borrow_global<Launchpad>(@memelaunchpad).order
    }

    #[view]
    public fun has_coin(token: address): bool acquires Launchpad {
        table::contains(&borrow_global<Launchpad>(@memelaunchpad).coins, token)
    }

    /// (creator, name, symbol, icon_uri, description, website, twitter,
    ///  telegram, quote, quote_meta, created_at)
    #[view]
    public fun coin_info(token: address): (
        address, String, String, String, String, String, String, String, u8, address, u64
    ) acquires Launchpad {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow(&lp.coins, token);
        (
            c.info.creator, c.info.name, c.info.symbol, c.info.icon_uri,
            c.info.description, c.info.website, c.info.twitter, c.info.telegram,
            c.info.quote, c.info.quote_meta, c.info.created_at,
        )
    }

    /// (price, quote_raised, tokens_sold, volume, trade_count, virtual_quote,
    ///  migrated, creator_fees, total_staked, acc_per_share,
    ///  diverted_to_platform, total_rewarded)
    ///
    /// The arity and positional order are fixed — the interface decodes this by
    /// position. Slot 5 carries the coin's starting virtual quote reserve.
    #[view]
    public fun coin_curve(token: address): (
        u64, u64, u64, u64, u64, u64, bool, u64, u64, u128, u64, u64
    ) acquires Launchpad {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow(&lp.coins, token);
        let (vq, vt) = current_reserves(&c.curve);
        (
            price_at(vq, vt),
            c.curve.quote_raised,
            c.curve.tokens_sold,
            c.curve.volume,
            c.curve.trade_count,
            c.curve.virtual_quote,
            c.curve.migrated,
            c.curve.creator_fees,
            c.rewards.total_staked,
            c.rewards.acc_per_share,
            c.rewards.diverted_to_platform,
            c.rewards.total_rewarded,
        )
    }

    /// Quote that sells a curve out, quoted in APT (8 decimals). This is the
    /// APT pair's own target (15 000.7326 APT) and the figure the interface
    /// shows for an APT launch. A pair approved at another dial carries its own
    /// target — read `sellout_quote_for_pair(2, asset_meta)` for a pair, or
    /// `curve_params(token)` / `sellout_quote_for(token)` for a coin.
    ///
    /// Answered from the APT row of the approved list when it is there, and from
    /// the packaged dial when it is not, so the read never fails.
    #[view]
    public fun migration_threshold(): u64 {
        sellout_quote(APT_FA, QUOTE_APT, 8)
    }

    /// The sell-out target a coin launched NOW on this pair would carry, in the
    /// quote asset's own base units: 15 000.7326 APT for the APT pair, a round
    /// 12 000 for a pair approved at the stablecoin dial, 15 000.7326 amAPT for
    /// a staking token approved at the APT dial. The interface reads it to
    /// preview a pair before any coin exists on it, so a preview cannot drift
    /// from the curve the chain will actually build. `quote` is 1 for APT, 2 for
    /// a fungible asset; `quote_meta` is the FA's metadata object, ignored for
    /// APT.
    ///
    /// Zero for an asset with no approved row: there is no pair, so there is no
    /// target, and a caller showing a figure would be inventing one.
    #[view]
    public fun sellout_quote_for_pair(quote: u8, quote_meta: address): u64 {
        assert!(quote == QUOTE_APT || quote == QUOTE_FA, E_INVALID_QUOTE);
        if (quote == QUOTE_APT) {
            // APT's metadata is the framework's own and is not the caller's
            // business: the APT pair is fixed, so no argument can move it.
            sellout_quote(APT_FA, QUOTE_APT, 8)
        } else {
            assert!(object::object_exists<Metadata>(quote_meta), E_INVALID_QUOTE_META);
            if (!quote_registry::listed(quote_meta)) { return 0 };
            sellout_quote(quote_meta, QUOTE_FA, quote_registry::decimals_of(quote_meta))
        }
    }

    /// The flat launch fee for one token creation, in octas.
    #[view]
    public fun launch_fee(): u64 { LAUNCH_FEE_OCTAS }

    // ---- the pool a completed curve leaves behind ----

    /// Whether a coin has finished its curve and is trading against the pool.
    #[view]
    public fun pool_live(token: address): bool acquires Launchpad, PoolBook {
        if (!exists<Launchpad>(@memelaunchpad)) { return false };
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        if (!table::contains(&lp.coins, token)) { return false };
        let c = table::borrow(&lp.coins, token);
        // A sold-out flag is not enough. A coin whose pool has been handed to a
        // venue, or whose quote side reached zero, has no pool left here and the
        // entry points abort — reporting "live" for that state is what let a page
        // offer a trade the contract refuses.
        c.curve.migrated && c.curve.quote_raised > 0 && pool_tokens_of(token) > 0
    }

    /// The pool's reserves, quote side first: the quote it holds and the tokens
    /// it still has to sell.
    #[view]
    public fun pool_reserves_of(token: address): (u64, u64) acquires Launchpad, PoolBook {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow(&lp.coins, token);
        pool_reserves(token, c)
    }

    /// The price the pool is quoting: quote base units per whole token.
    #[view]
    public fun pool_price(token: address): u64 acquires Launchpad, PoolBook {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow(&lp.coins, token);
        let (vq, vt) = pool_reserves(token, c);
        price_at(vq, vt)
    }

    /// What a buy of `quote_amount` would deliver from the pool, and the fee it
    /// would charge. Mirrors the entry point, fee included, so a figure on
    /// screen and the fill cannot disagree.
    #[view]
    public fun pool_buy_estimate(token: address, quote_amount: u64): (u64, u64)
    acquires Launchpad, PoolBook {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow(&lp.coins, token);
        let (vq, vt) = pool_reserves(token, c);
        // No pool here: `buy_from_pool` would abort, so the estimate must not
        // quote a fill or a fee for a trade that cannot happen.
        if (vq == 0 || vt == 0) { return (0, 0) };
        let total_bps = (c.fee_bps as u64) + anti_snipe_bps(&c.curve);
        let fee = quote_amount * total_bps / BPS_DENOMINATOR;
        // The fill is priced on the coin's fee alone; the surcharge is charged on
        // top, so it is reported here as part of what the buyer parts with.
        (tokens_out_for_quote(vq, vt, quote_amount - fee), fee)
    }

    /// What a sell of `token_amount` would pay from the pool, and the fee.
    #[view]
    public fun pool_sell_estimate(token: address, token_amount: u64): (u64, u64)
    acquires Launchpad, PoolBook {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow(&lp.coins, token);
        let (vq, vt) = pool_reserves(token, c);
        // Same as a buy: no pool means the entry point aborts, so quote nothing.
        if (vq == 0 || vt == 0) { return (0, 0) };
        let gross = quote_out_for_tokens(vq, vt, token_amount);
        let fee = gross * (c.fee_bps as u64) / BPS_DENOMINATOR;
        // Same shape as the buy side: net plus fee adds back to `gross`.
        (gross - fee, fee)
    }

    /// Where the launch fee is paid.
    #[view]
    public fun treasury(): address { TREASURY }

    /// Quote that sells THIS coin's curve out, in the coin's own quote asset's
    /// base units. `migration_threshold()` is the APT-scaled legacy view and is
    /// only right for an APT-quoted coin; this one is right for any quote asset.
    ///
    /// It reads the coin's OWN opening reserve, never the module constant: a
    /// coin keeps the curve it was launched with, so changing
    /// `VIRTUAL_QUOTE_PER_DECADE` must not restate an existing coin's target.
    #[view]
    public fun sellout_quote_for(token: address): u64 acquires Launchpad {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow(&lp.coins, token);
        let vt_after = (VIRTUAL_TOKEN_INIT - CURVE_TOKENS) as u128;
        let k = (c.curve.virtual_quote as u128) * (CURVE_TOKENS as u128);
        ((k + vt_after - 1) / vt_after) as u64
    }

    // What the vault owes for this quote asset. 0 when the ledger has not been
    // started, which is also what the internal checks read as "untracked".
    #[view]
    public fun quote_backing_owed(quote_meta: address): u64 acquires QuoteBacking {
        backing_owed(quote_meta)
    }

    // Whether the vault still holds at least what it owes for this asset. Reads
    // true while the ledger is untracked.
    #[view]
    public fun quote_backing_ok(quote_meta: address): bool acquires QuoteBacking, Vault {
        primary_fungible_store::balance(vault_address(), meta_of(quote_meta))
            >= backing_owed(quote_meta)
    }

    #[view]
    public fun protocol_fee(quote_meta: address): u64 acquires FeeTreasury {
        let t = borrow_global<FeeTreasury>(@memelaunchpad);
        if (table::contains(&t.by_meta, quote_meta)) {
            *table::borrow(&t.by_meta, quote_meta)
        } else { 0 }
    }

    /// The highest total trade fee a creator may choose for a coin: 2%.
    #[view]
    public fun max_fee_bps(): u64 { MAX_FEE_BPS }

    /// A coin's own fee model: (total, platform, destination) in bps. The
    /// platform takes a flat 30% of the creator's fee, always inside it, so the
    /// destination keeps the other 70% at every fee the slider allows.
    #[view]
    public fun fee_model(token: address): (u64, u64, u64) acquires Launchpad {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let total = table::borrow(&lp.coins, token).fee_bps as u64;
        let platform = platform_bps_for(total);
        (total, platform, total - platform)
    }

    /// Where a coin's share of the fee goes, and how much buyback is waiting to
    /// be spent. The coin's own fee is `fee_model(token)`.
    #[view]
    public fun fee_destination(token: address): (u8, u64) acquires Launchpad {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow(&lp.coins, token);
        (c.fee_mode, c.curve.buyback_reserve)
    }

    /// The fee destination of many coins in ONE call, which is what the board
    /// actually needs: it prints a tag per row, and asking one coin at a time
    /// spent one RPC call per row — twenty rows, twenty calls, all of it billed.
    ///
    /// Returns two parallel vectors, in the order the coins were given: the fee
    /// mode (0 creator, 1 holders, 2 buyback) and the buyback waiting to be
    /// spent. An address that is not a coin answers 255 rather than aborting, so
    /// one stale row cannot blank the whole page. This is an addition, not a
    /// change: `fee_destination` keeps its signature for existing callers.
    #[view]
    public fun fee_modes(tokens: vector<address>): (vector<u8>, vector<u64>) acquires Launchpad {
        let modes = vector::empty<u8>();
        let buybacks = vector::empty<u64>();
        if (!exists<Launchpad>(@memelaunchpad)) {
            return (modes, buybacks)
        };
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        let i = 0;
        let n = vector::length(&tokens);
        while (i < n) {
            let token = *vector::borrow(&tokens, i);
            if (table::contains(&lp.coins, token)) {
                let c = table::borrow(&lp.coins, token);
                vector::push_back(&mut modes, c.fee_mode);
                vector::push_back(&mut buybacks, c.curve.buyback_reserve);
            } else {
                vector::push_back(&mut modes, 255);
                vector::push_back(&mut buybacks, 0);
            };
            i = i + 1;
        };
        (modes, buybacks)
    }

    /// Exact split of a trade of `traded` charged at `total_bps`:
    /// (platform, coin). They add back up to the fee exactly.
    #[view]
    public fun fee_parts(traded: u64, total_bps: u64): (u64, u64) {
        split_fee_amount(traded, traded * total_bps / BPS_DENOMINATOR, total_bps)
    }

    /// The smallest buy that yields a whole token, in quote base units.
    /// A smaller buy rounds down to zero tokens and reverts; the UI should
    /// show this number instead of letting the user hit an opaque abort.
    #[view]
    public fun min_quote_in(token: address): u64 acquires Launchpad {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow(&lp.coins, token);
        let (vq, vt) = current_reserves(&c.curve);
        quote_in_for_tokens(vq, vt, TOKEN_SCALE)
    }

    /// Tokens received for an exact quote input, base fee included.
    #[view]
    public fun quote_price_estimate(token: address, quote_in: u64): u64
    acquires Launchpad, PoolBook {
        let (tokens_out, _fee) = buy_estimate(token, quote_in);
        tokens_out
    }

    /// What a buy returns right now: (tokens_out, fee).
    ///
    /// Mirrors `buy` exactly, including the higher launch-window fee, so a
    /// client can preview the fill before signing. The number is only true at
    /// the instant it is read — any trade that lands first moves the curve.
    ///
    /// A coin whose curve has sold out is priced by its pool, so this returns
    /// the pool's answer for it. One view, one answer: what is previewed is
    /// what the buy delivers, whichever source is pricing it.
    #[view]
    public fun buy_estimate(token: address, quote_in: u64): (u64, u64)
    acquires Launchpad, PoolBook {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow(&lp.coins, token);
        if (c.curve.migrated) { return pool_buy_estimate(token, quote_in) };
        let fee_bps = (c.fee_bps as u64) + anti_snipe_bps(&c.curve);
        let fee = quote_in * fee_bps / BPS_DENOMINATOR;
        let (vq, vt) = current_reserves(&c.curve);
        // Mirror `buy`: an order larger than what the curve has left is clamped
        // to the remainder.
        let raw = tokens_out_for_quote(vq, vt, quote_in - fee);
        let remaining = CURVE_TOKENS - c.curve.tokens_sold;
        let tokens_out = if (raw > remaining) { remaining } else { raw };
        (tokens_out, fee)
    }

    /// What a sell returns right now: (quote_out, fee). Mirrors `sell`, and
    /// reports the pool's answer for a coin whose curve has sold out.
    #[view]
    public fun sell_estimate(token: address, tokens_in: u64): (u64, u64)
    acquires Launchpad, PoolBook {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow(&lp.coins, token);
        if (c.curve.migrated) { return pool_sell_estimate(token, tokens_in) };
        let (vq, vt) = current_reserves(&c.curve);
        let gross = quote_out_for_tokens(vq, vt, tokens_in);
        let fee = gross * (c.fee_bps as u64) / BPS_DENOMINATOR;
        (gross - fee, fee)
    }

    /// The coin's curve parameters in one call: its starting virtual reserves,
    /// the share the curve sells, the share held back for the pool, and whether
    /// it is sold out. The starting reserves are what an opening price or
    /// market cap is derived from; the reserves actually in use move with every
    /// trade.
    #[view]
    public fun curve_params(token: address): (u64, u64, u64, u64, bool) acquires Launchpad {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow(&lp.coins, token);
        (
            c.curve.virtual_quote,
            c.curve.virtual_token,
            CURVE_TOKENS,
            POOL_TOKENS,
            c.curve.migrated,
        )
    }

    // ---- The coin's own index --------------------------------------------
    //
    // These read what the coin recorded for itself, so the trade list, the
    // holder list and the chart do not depend on the rate-limited indexer.
    // Every one of them reports empty/zero rather than aborting when the coin
    // has no index entry or the store was never created, because the interface
    // calls them for coins created before the upgrade too.

    /// Exact number of distinct holders the coin has seen. 0 when the coin was
    /// created before the index existed and has not traded since, or when no
    /// index store exists at all.
    #[view]
    public fun holder_count(token: address): u64 acquires IndexStore {
        if (!exists<IndexStore>(@memelaunchpad)) { return 0 };
        let store = borrow_global<IndexStore>(@memelaunchpad);
        if (!table::contains(&store.coins, token)) { return 0 };
        table::borrow(&store.coins, token).holder_count
    }

    /// Up to `limit` tracked holders from `start`, with their LIVE balances read
    /// from the exact table. Callers sort by amount if they want a leaderboard.
    /// Returns two parallel vectors.
    ///
    /// The list is the first HOLDER_LOG_MAX distinct holders the coin saw, so a
    /// coin with more holders than that will not enumerate all of them; the
    /// balance of a holder who has since sold out reads back as 0, so a caller
    /// can simply sort and cut. Returns empty vectors for an unknown coin.
    #[view]
    public fun holders_page(token: address, start: u64, limit: u64): (vector<address>, vector<u64>)
    acquires IndexStore {
        let addrs = vector::empty<address>();
        let amounts = vector::empty<u64>();
        if (!exists<IndexStore>(@memelaunchpad)) { return (addrs, amounts) };
        let store = borrow_global<IndexStore>(@memelaunchpad);
        if (!table::contains(&store.coins, token)) { return (addrs, amounts) };
        let idx = table::borrow(&store.coins, token);
        let n = vector::length(&idx.holder_list);
        if (start >= n || limit == 0) { return (addrs, amounts) };
        let end = if (limit >= n - start) { n } else { start + limit };
        let i = start;
        while (i < end) {
            let who = *vector::borrow(&idx.holder_list, i);
            // Two ways this list can name a wallet with nothing to show:
            //   * it sold out — the row was removed from the table but the
            //     display list keeps its entry;
            //   * it sold out and bought back in — appended a second time by an
            //     older build, so the address appears twice.
            // Skip both. The earliest entry is the one that carries the live
            // balance, so the reader sees each holder once.
            if (table::contains(&idx.holders, who) && !listed_before(&idx.holder_list, i, who)) {
                vector::push_back(&mut addrs, who);
                vector::push_back(&mut amounts, *table::borrow(&idx.holders, who));
            };
            i = i + 1;
        };
        (addrs, amounts)
    }

    /// Is `who` already named in `list` before position `upto`?
    ///
    /// The display list is small (HOLDER_LOG_MAX), so a walk is cheaper than a
    /// second structure to keep in sync.
    fun listed_before(list: &vector<address>, upto: u64, who: address): bool {
        let i = 0;
        while (i < upto) {
            if (*vector::borrow(list, i) == who) { return true };
            i = i + 1;
        };
        false
    }

    /// The most recent fills, oldest first, up to `limit` of them — the newest
    /// `limit` when more than that are held. Handles the wrapped ring buffer:
    /// once it is full the oldest row sits at `cursor` and the walk runs
    /// `cursor..end` then `0..cursor`.
    ///
    /// (trader, is_buy, tokens, quote, price, ts). All empty for an unknown
    /// coin, or when no index store exists.
    #[view]
    public fun recent_trades(token: address, limit: u64): (
        vector<address>, vector<bool>, vector<u64>, vector<u64>, vector<u64>, vector<u64>
    ) acquires IndexStore {
        let traders = vector::empty<address>();
        let buys = vector::empty<bool>();
        let tok = vector::empty<u64>();
        let quotes = vector::empty<u64>();
        let prices = vector::empty<u64>();
        let stamps = vector::empty<u64>();
        if (!exists<IndexStore>(@memelaunchpad)) { return (traders, buys, tok, quotes, prices, stamps) };
        let store = borrow_global<IndexStore>(@memelaunchpad);
        if (!table::contains(&store.coins, token)) { return (traders, buys, tok, quotes, prices, stamps) };
        let idx = table::borrow(&store.coins, token);
        let len = vector::length(&idx.trades);
        if (len == 0 || limit == 0) { return (traders, buys, tok, quotes, prices, stamps) };
        // The window is the newest `count` rows, but they are emitted in time
        // order, so the walk starts at the oldest row still inside the window.
        let count = if (limit < len) { limit } else { len };
        let first = len - count;
        let i = 0;
        while (i < count) {
            let row = vector::borrow(&idx.trades, ring_index(len, idx.cursor, first + i));
            vector::push_back(&mut traders, row.trader);
            vector::push_back(&mut buys, row.is_buy);
            vector::push_back(&mut tok, row.tokens);
            vector::push_back(&mut quotes, row.quote);
            vector::push_back(&mut prices, row.price);
            vector::push_back(&mut stamps, row.ts);
            i = i + 1;
        };
        (traders, buys, tok, quotes, prices, stamps)
    }

    /// The newest `limit` fills for MANY coins in ONE call, as a single flat
    /// table: every row carries the coin it belongs to, and the coins appear in
    /// the order they were asked for. The board needs one window per visible row
    /// to draw its 24h change, which was one RPC call per row; this returns the
    /// same rows in one call, billed once.
    ///
    /// A coin with no fills simply contributes no rows, so "no trades yet" reads
    /// as an absence of that coin rather than a failed read. Returns seven
    /// parallel vectors, all the same length.
    #[view]
    public fun recent_trades_batch(tokens: vector<address>, limit: u64): (
        vector<address>, vector<address>, vector<bool>, vector<u64>, vector<u64>, vector<u64>, vector<u64>
    ) acquires IndexStore {
        let coins = vector::empty<address>();
        let traders = vector::empty<address>();
        let buys = vector::empty<bool>();
        let tok = vector::empty<u64>();
        let quotes = vector::empty<u64>();
        let prices = vector::empty<u64>();
        let stamps = vector::empty<u64>();
        if (!exists<IndexStore>(@memelaunchpad) || limit == 0) {
            return (coins, traders, buys, tok, quotes, prices, stamps)
        };
        let store = borrow_global<IndexStore>(@memelaunchpad);
        let i = 0;
        let n = vector::length(&tokens);
        while (i < n) {
            let token = *vector::borrow(&tokens, i);
            if (table::contains(&store.coins, token)) {
                let idx = table::borrow(&store.coins, token);
                let len = vector::length(&idx.trades);
                if (len > 0) {
                    let count = if (limit < len) { limit } else { len };
                    let first = len - count;
                    let j = 0;
                    while (j < count) {
                        let row = vector::borrow(&idx.trades, ring_index(len, idx.cursor, first + j));
                        vector::push_back(&mut coins, token);
                        vector::push_back(&mut traders, row.trader);
                        vector::push_back(&mut buys, row.is_buy);
                        vector::push_back(&mut tok, row.tokens);
                        vector::push_back(&mut quotes, row.quote);
                        vector::push_back(&mut prices, row.price);
                        vector::push_back(&mut stamps, row.ts);
                        j = j + 1;
                    };
                };
            };
            i = i + 1;
        };
        (coins, traders, buys, tok, quotes, prices, stamps)
    }

    /// A user's stake and pending reward for one coin.
    #[view]
    public fun position_info(user: address, token: address): (u64, u64)
    acquires Launchpad, Positions {
        let staked = 0;
        let pending = 0;
        if (exists<Positions>(user)) {
            let lp = borrow_global<Launchpad>(@memelaunchpad);
            if (table::contains(&lp.coins, token)) {
                let acc = table::borrow(&lp.coins, token).rewards.acc_per_share;
                let positions = borrow_global<Positions>(user);
                if (table::contains(&positions.by_token, token)) {
                    let pos = table::borrow(&positions.by_token, token);
                    staked = pos.staked;
                    let diff = acc - pos.last_acc;
                    pending = pos.pending + (((diff * (pos.staked as u128)) / ACC_SCALE) as u64);
                };
            };
        };
        (staked, pending)
    }

    /// List-page batch view.
    ///
    /// Returns parallel, positionally-aligned typed vectors rather than the
    /// BCS blobs the older `all_coin_info` / `all_coin_curves` views emit. A
    /// client cannot silently mis-parse these: the REST layer returns each
    /// vector as a real array, so there is no blob to decode and no off-by-one
    /// row shift.
    ///
    /// (addresses, creators, names, symbols, icons, quotes, quote_metas,
    ///  created_at, fee_bps)
    #[view]
    public fun coins_page(): (
        vector<address>,
        vector<address>,
        vector<String>,
        vector<String>,
        vector<String>,
        vector<u8>,
        vector<address>,
        vector<u64>,
        vector<u16>,
    ) acquires Launchpad {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        let tokens = vector::empty<address>();
        let creators = vector::empty<address>();
        let names = vector::empty<String>();
        let symbols = vector::empty<String>();
        let icons = vector::empty<String>();
        let quotes = vector::empty<u8>();
        let metas = vector::empty<address>();
        let created = vector::empty<u64>();
        let fees = vector::empty<u16>();
        let i = 0;
        while (i < vector::length(&lp.order)) {
            let token = *vector::borrow(&lp.order, i);
            let c = table::borrow(&lp.coins, token);
            vector::push_back(&mut tokens, token);
            vector::push_back(&mut creators, c.info.creator);
            vector::push_back(&mut names, c.info.name);
            vector::push_back(&mut symbols, c.info.symbol);
            vector::push_back(&mut icons, c.info.icon_uri);
            vector::push_back(&mut quotes, c.info.quote);
            vector::push_back(&mut metas, c.info.quote_meta);
            vector::push_back(&mut created, c.info.created_at);
            vector::push_back(&mut fees, c.fee_bps);
            i = i + 1;
        };
        (tokens, creators, names, symbols, icons, quotes, metas, created, fees)
    }

    /// Curve + reward state for every coin, typed and positionally aligned
    /// with `coins_page`.
    ///
    /// (price, quote_raised, tokens_sold, volume, trade_count, migrated,
    ///  creator_fees, total_staked, diverted_to_platform, total_rewarded)
    #[view]
    public fun curves_page(): (
        vector<u64>,
        vector<u64>,
        vector<u64>,
        vector<u64>,
        vector<u64>,
        vector<bool>,
        vector<u64>,
        vector<u64>,
        vector<u64>,
        vector<u64>,
    ) acquires Launchpad {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        let prices = vector::empty<u64>();
        let raised = vector::empty<u64>();
        let sold = vector::empty<u64>();
        let volumes = vector::empty<u64>();
        let trades = vector::empty<u64>();
        let migrated = vector::empty<bool>();
        let cfees = vector::empty<u64>();
        let staked = vector::empty<u64>();
        let diverted = vector::empty<u64>();
        let rewarded = vector::empty<u64>();
        let i = 0;
        while (i < vector::length(&lp.order)) {
            let c = table::borrow(&lp.coins, *vector::borrow(&lp.order, i));
            let (vq, vt) = current_reserves(&c.curve);
            vector::push_back(&mut prices, price_at(vq, vt));
            vector::push_back(&mut raised, c.curve.quote_raised);
            vector::push_back(&mut sold, c.curve.tokens_sold);
            vector::push_back(&mut volumes, c.curve.volume);
            vector::push_back(&mut trades, c.curve.trade_count);
            vector::push_back(&mut migrated, c.curve.migrated);
            vector::push_back(&mut cfees, c.curve.creator_fees);
            vector::push_back(&mut staked, c.rewards.total_staked);
            vector::push_back(&mut diverted, c.rewards.diverted_to_platform);
            vector::push_back(&mut rewarded, c.rewards.total_rewarded);
            i = i + 1;
        };
        (prices, raised, sold, volumes, trades, migrated, cfees, staked, diverted, rewarded)
    }

    /// One coin's info as the flat BCS row `all_coin_info` emits for it:
    /// [creator, name, symbol, icon_uri, description, website, twitter,
    /// telegram, quote, quote_meta, created_at].
    ///
    /// The encoding lives here in one place so `all_coin_info` and the
    /// single-coin `coin_page` emit byte-identical rows — the interface keeps
    /// one decoder for both.
    fun pack_coin_info(c: &Coin): vector<vector<u8>> {
        let out = vector::empty<vector<u8>>();
        vector::push_back(&mut out, bcs::to_bytes(&c.info.creator));
        vector::push_back(&mut out, bcs::to_bytes(&c.info.name));
        vector::push_back(&mut out, bcs::to_bytes(&c.info.symbol));
        vector::push_back(&mut out, bcs::to_bytes(&c.info.icon_uri));
        vector::push_back(&mut out, bcs::to_bytes(&c.info.description));
        vector::push_back(&mut out, bcs::to_bytes(&c.info.website));
        vector::push_back(&mut out, bcs::to_bytes(&c.info.twitter));
        vector::push_back(&mut out, bcs::to_bytes(&c.info.telegram));
        vector::push_back(&mut out, bcs::to_bytes(&c.info.quote));
        vector::push_back(&mut out, bcs::to_bytes(&c.info.quote_meta));
        vector::push_back(&mut out, bcs::to_bytes(&c.info.created_at));
        out
    }

    /// Every coin's info in one call.
    /// Flat BCS vector per coin: [creator, name, symbol, icon_uri, description,
    /// website, twitter, telegram, quote, quote_meta, created_at]
    ///
    /// DEPRECATED: a flat `vector<vector<u8>>` of BCS blobs is easy to
    /// mis-decode. Prefer `coins_page`. Kept only so an existing client does
    /// not break.
    #[view]
    public fun all_coin_info(): vector<vector<u8>> acquires Launchpad {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        let out = vector::empty<vector<u8>>();
        let i = 0;
        while (i < vector::length(&lp.order)) {
            let c = table::borrow(&lp.coins, *vector::borrow(&lp.order, i));
            vector::append(&mut out, pack_coin_info(c));
            i = i + 1;
        };
        out
    }

    /// One coin's curve + reward state as the flat BCS row `all_coin_curves`
    /// emits for it: [price, quote_raised, tokens_sold, volume, trade_count,
    /// virtual_quote, migrated, creator_fees, total_staked, acc_per_share,
    /// diverted_to_platform, total_rewarded].
    ///
    /// Shared by `all_coin_curves` and `coin_page` for the same reason as
    /// `pack_coin_info`: one encoder, one decoder.
    fun pack_coin_curve(c: &Coin): vector<vector<u8>> {
        let out = vector::empty<vector<u8>>();
        let (vq, vt) = current_reserves(&c.curve);
        vector::push_back(&mut out, bcs::to_bytes(&price_at(vq, vt)));
        vector::push_back(&mut out, bcs::to_bytes(&c.curve.quote_raised));
        vector::push_back(&mut out, bcs::to_bytes(&c.curve.tokens_sold));
        vector::push_back(&mut out, bcs::to_bytes(&c.curve.volume));
        vector::push_back(&mut out, bcs::to_bytes(&c.curve.trade_count));
        vector::push_back(&mut out, bcs::to_bytes(&c.curve.virtual_quote));
        vector::push_back(&mut out, bcs::to_bytes(&c.curve.migrated));
        vector::push_back(&mut out, bcs::to_bytes(&c.curve.creator_fees));
        vector::push_back(&mut out, bcs::to_bytes(&c.rewards.total_staked));
        vector::push_back(&mut out, bcs::to_bytes(&c.rewards.acc_per_share));
        vector::push_back(&mut out, bcs::to_bytes(&c.rewards.diverted_to_platform));
        vector::push_back(&mut out, bcs::to_bytes(&c.rewards.total_rewarded));
        out
    }

    /// Every coin's curve + reward state in one call.
    /// Flat BCS vector per coin: [price, quote_raised, tokens_sold, volume,
    /// trade_count, virtual_quote, migrated, creator_fees, total_staked,
    /// acc_per_share, diverted_to_platform, total_rewarded]
    #[view]
    public fun all_coin_curves(): vector<vector<u8>> acquires Launchpad {
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        let out = vector::empty<vector<u8>>();
        let i = 0;
        while (i < vector::length(&lp.order)) {
            let c = table::borrow(&lp.coins, *vector::borrow(&lp.order, i));
            vector::append(&mut out, pack_coin_curve(c));
            i = i + 1;
        };
        out
    }

    // ============================================================
    // Aggregate page views
    // ============================================================
    //
    // A page needs a coin's info, its curve, its params, its holders and its
    // recent trades together, and it wants the wallet's balances alongside. Read
    // one at a time that is a dozen view requests; the fullnode rate-limits
    // anonymous callers per IP-origin, so the page burns the shared budget and
    // then every read returns 429 and the whole interface blanks at once.
    // Folding the reads into one call each keeps the page inside the budget
    // without an API key. The individual views above are unchanged, so a client
    // can still fall back to them.

    /// Everything the trade page reads, in one call.
    ///
    /// Positions in the returned tuple, in order:
    ///   0  info            packed coin info — the same bytes `all_coin_info`
    ///                      emits for this coin (see `pack_coin_info`)
    ///   1  curve           packed curve + reward state — the same bytes
    ///                      `all_coin_curves` emits for this coin
    ///                      (see `pack_coin_curve`)
    ///   2  virtual_quote   `curve_params`[0]
    ///   3  virtual_token   `curve_params`[1]
    ///   4  curve_tokens    `curve_params`[2]  (CURVE_TOKENS)
    ///   5  pool_tokens     `curve_params`[3]  (POOL_TOKENS)
    ///   6  migrated        `curve_params`[4]
    ///   7  holders         holder addresses   — `holders_page(token, 0, limit)`
    ///   8  holder_amounts  parallel balances
    ///   9  traders         trade rows         — `recent_trades(token, limit)`
    ///   10 is_buy          parallel to `traders`
    ///   11 tokens          parallel
    ///   12 quote           parallel
    ///   13 price           parallel
    ///   14 ts              parallel
    ///   15 fee_bps         the coin's own total trade fee in bps
    ///
    /// `holder_limit` and `trade_limit` are clamped to HOLDER_LOG_MAX and
    /// TRADE_LOG_SIZE, so a caller cannot ask for an unbounded response. An
    /// address that is not a coin, or a coin the index has never seen, yields
    /// empty vectors and zero scalars rather than an abort — the frontend calls
    /// this for arbitrary addresses.
    #[view]
    public fun coin_page(token: address, holder_limit: u64, trade_limit: u64): (
        vector<vector<u8>>,
        vector<vector<u8>>,
        u64,
        u64,
        u64,
        u64,
        bool,
        vector<address>,
        vector<u64>,
        vector<address>,
        vector<bool>,
        vector<u64>,
        vector<u64>,
        vector<u64>,
        vector<u64>,
        u64,
    ) acquires Launchpad, IndexStore {
        // Info, curve and params come from the coin record. Unlike the single
        // `coin_info` / `coin_curve` / `curve_params` views these do not assert
        // the coin exists: a caller passing an arbitrary address must get an
        // empty answer, not a revert.
        let info = vector::empty<vector<u8>>();
        let curve = vector::empty<vector<u8>>();
        let virtual_quote = 0;
        let virtual_token = 0;
        let curve_tokens = 0;
        let pool_tokens = 0;
        let migrated = false;
        let fee_bps = 0;
        if (exists<Launchpad>(@memelaunchpad)) {
            let lp = borrow_global<Launchpad>(@memelaunchpad);
            if (table::contains(&lp.coins, token)) {
                let c = table::borrow(&lp.coins, token);
                info = pack_coin_info(c);
                curve = pack_coin_curve(c);
                virtual_quote = c.curve.virtual_quote;
                virtual_token = c.curve.virtual_token;
                curve_tokens = CURVE_TOKENS;
                pool_tokens = POOL_TOKENS;
                migrated = c.curve.migrated;
                fee_bps = (c.fee_bps as u64);
            };
        };

        // Clamp before the reads below, so the response is bounded whatever
        // limit the caller passes.
        let hlim = if (holder_limit > HOLDER_LOG_MAX) { HOLDER_LOG_MAX } else { holder_limit };
        let tlim = if (trade_limit > TRADE_LOG_SIZE) { TRADE_LOG_SIZE } else { trade_limit };

        // Reuse the exact index views, so the holders and trades returned here
        // are the data those views give today.
        let (holders, holder_amounts) = holders_page(token, 0, hlim);
        let (traders, is_buy, tokens, quote, price, ts) = recent_trades(token, tlim);

        (
            info, curve,
            virtual_quote, virtual_token, curve_tokens, pool_tokens, migrated,
            holders, holder_amounts,
            traders, is_buy, tokens, quote, price, ts,
            fee_bps,
        )
    }

    /// One wallet's APT balance, then its balance of each metadata in `metas`,
    /// in the order given.
    ///
    /// Same reason as `coin_page`: the trade page wants the wallet's APT plus
    /// whatever the coin is quoted in, and each of those is otherwise its own
    /// rate-limited request. A metadata the owner has no primary store for
    /// reads as 0 rather than aborting, so an unknown asset is not an error.
    #[view]
    public fun wallet_page(owner: address, metas: vector<address>): (u64, vector<u64>) {
        // A wallet that has never held the native coin has no CoinStore and
        // `coin::balance` would abort on it; read that as 0 too, so the view is
        // total over arbitrary owners. `primary_fungible_store::balance` already
        // returns 0 for a missing store.
        let apt = if (coin::is_account_registered<AptosCoin>(owner)) {
            coin::balance<AptosCoin>(owner)
        } else { 0 };
        let out = vector::empty<u64>();
        let i = 0;
        while (i < vector::length(&metas)) {
            let meta = *vector::borrow(&metas, i);
            vector::push_back(&mut out, primary_fungible_store::balance(owner, meta_of(meta)));
            i = i + 1;
        };
        (apt, out)
    }

    // ============================================================
    // Pool book maintenance (upgrade path, admin only)
    // ============================================================

    /// Stand the pool book up on a package upgraded from a build without it.
    /// `init_module` does not re-run on an upgrade, so this is the one call an
    /// operator makes after publishing. Idempotent, and it moves nothing.
    public entry fun init_pool_book_store(admin: &signer) {
        assert!(signer::address_of(admin) == @memelaunchpad, E_NOT_ADMIN);
        if (exists<PoolBook>(@memelaunchpad)) { return };
        move_to(admin, PoolBook { by_token: table::new() });
    }

    /// Start tracking the quote the vault owes. One-time, admin-gated, and
    /// idempotent.
    ///
    /// The baseline is built from the buckets that are exactly countable per
    /// coin and per asset: platform fees sitting in the treasury, buyback
    /// reserves, and creator fees not yet claimed. Holder rewards that accrued
    /// before this ran are not recoverable per coin without walking every
    /// staker, so they are NOT in the baseline: the ledger is a floor, and a
    /// lower floor can only ever fail to catch a shortfall, never block a claim.
    /// Everything that accrues from here on is counted exactly.
    public entry fun init_quote_backing(admin: &signer)
    acquires Launchpad, QuoteBacking, FeeTreasury {
        assert!(signer::address_of(admin) == @memelaunchpad, E_NOT_ADMIN);
        if (exists<QuoteBacking>(@memelaunchpad)) { return };
        move_to(admin, QuoteBacking { by_meta: table::new() });

        // Per coin: what its own destination bucket still holds. The metas are
        // collected from the coins, which is where every fee comes from, so no
        // asset can owe quote without appearing here.
        let order = borrow_global<Launchpad>(@memelaunchpad).order;
        let seen = vector::empty<address>();
        let j = 0;
        while (j < vector::length(&order)) {
            let token = *vector::borrow(&order, j);
            let lp = borrow_global<Launchpad>(@memelaunchpad);
            let c = table::borrow(&lp.coins, token);
            let m = c.info.quote_meta;
            if (!vector::contains(&seen, &m)) {
                vector::push_back(&mut seen, m);
                let t = borrow_global<FeeTreasury>(@memelaunchpad);
                if (table::contains(&t.by_meta, m)) {
                    backing_add(m, *table::borrow(&t.by_meta, m));
                };
            };
            if (c.fee_mode == MODE_BUYBACK) {
                backing_add(m, c.curve.buyback_reserve);
            } else if (c.fee_mode == MODE_CREATOR) {
                backing_add(m, c.curve.creator_fees);
            };
            j = j + 1;
        };
    }

    /// Record the pool's token side for a coin that sold out before the book
    /// existed. One number per coin, written once, with the reads that justify it
    /// in the event: the vault's balance of the coin, its total staked, and the
    /// difference the pool is credited with. Nothing is moved, minted or burned —
    /// this cannot change any balance, only which part of an existing balance the
    /// pool may trade.
    ///
    /// It refuses a coin that has not sold out (its pool does not exist yet, and
    /// `complete_curve` credits the book itself) and refuses a coin the book
    /// already lists, so running it twice cannot rewrite the pool's history.
    public entry fun init_pool_book(admin: &signer, token: address)
    acquires Launchpad, Vault, PoolBook {
        assert!(signer::address_of(admin) == @memelaunchpad, E_NOT_ADMIN);
        assert!(exists<PoolBook>(@memelaunchpad), E_POOL_BOOK_MISSING);
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow(&lp.coins, token);
        assert!(c.curve.migrated, E_NOT_MIGRATED);
        let book = borrow_global_mut<PoolBook>(@memelaunchpad);
        assert!(!table::contains(&book.by_token, token), E_POOL_BOOK_INITIALISED);

        // The balance is not assumed to be the pool's: every staker's principal
        // is subtracted, and the subtraction is checked rather than trusted.
        let held = primary_fungible_store::balance(vault_address(), meta_of(token));
        let staked = c.rewards.total_staked;
        assert!(held >= staked, E_POOL_BOOK_UNDERFLOW);
        let pool = held - staked;
        table::add(&mut book.by_token, token, pool);

        event::emit(PoolBookInitialised {
            token,
            pool_tokens: pool,
            vault_balance: held,
            total_staked: staked,
            timestamp: timestamp::now_seconds(),
        });
    }

    /// Write the handover record for a coin that was handed to a venue before
    /// this package recorded handovers. Record only: it moves no asset, and the
    /// venue record refuses a coin that already has one, so it is idempotent by
    /// construction.
    public entry fun record_handover(
        admin: &signer,
        token: address,
        venue: address,
        pool: address,
        is_stable: bool,
        quote: u64,
        tokens: u64,
        lp_dead: address,
    ) acquires Launchpad {
        assert!(signer::address_of(admin) == @memelaunchpad, E_NOT_ADMIN);
        let lp = borrow_global<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        assert!(table::borrow(&lp.coins, token).curve.migrated, E_NOT_MIGRATED);
        dex_venue::record(token, venue, pool, is_stable, quote, tokens, lp_dead);
    }

    // ============================================================
    // Test-only hooks
    // ============================================================

    /// The recorder is private and a test lives in another module, so this thin
    /// wrapper is how a test drives it. Compiled only for tests — it never
    /// reaches the published module.
    #[test_only]
    public fun test_record_trade(
        token: address,
        trader: address,
        is_buy: bool,
        tokens: u64,
        quote: u64,
        price: u64,
    ) acquires IndexStore {
        record_trade(token, trader, is_buy, tokens, quote, price)
    }

    /// The ring-buffer mapping, exposed so the wrap can be checked without
    /// standing up a global store.
    #[test_only]
    public fun test_ring_index(len: u64, cursor: u64, i: u64): u64 {
        ring_index(len, cursor, i)
    }

    /// Stand up the module's globals for a test, exactly as `init_module` does
    /// on a live chain. A unit-test VM runs no genesis, so a test that drives a
    /// real buy or sell has to create the Launchpad, the vault and the fee
    /// treasury itself before it can trade.
    /// The arithmetic `graduate_to_dex` performs, without the venue call: a unit
    /// test VM has no genesis for the swap package, so the handover itself cannot
    /// run here. This empties the pool's side of the ledger and zeroes the raise
    /// exactly as a handover does, and leaves every staker's tokens where they
    /// are, which is the property the tests then assert on.
    #[test_only]
    public fun test_simulate_handover(token: address) acquires Launchpad, PoolBook {
        let lp = borrow_global_mut<Launchpad>(@memelaunchpad);
        assert!(table::contains(&lp.coins, token), E_TOKEN_NOT_FOUND);
        let c = table::borrow_mut(&mut lp.coins, token);
        assert!(c.curve.migrated, E_NOT_MIGRATED);
        let pool = pool_tokens_of(token);
        pool_book_debit(token, pool);
        c.curve.quote_raised = 0;
    }

    #[test_only]
    public fun test_init(deployer: &signer) {
        init_storage(deployer)
    }
}