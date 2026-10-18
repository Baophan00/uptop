/// The quote assets a coin may be launched against, and where a coin quoted in
/// one of them may go when its curve sells out.
///
/// This is the operator's list, kept on chain rather than in the interface, so
/// that showing an asset as available and the chain accepting it are the same
/// fact. Adding an asset, turning one off, moving its curve dial or opening a
/// new graduation venue are all writes to this list: none of them needs a
/// package upgrade, which is the point of holding it here.
///
/// The registry lives in its own module with its own resource. It is deliberately
/// not a field on `Launchpad`: adding a field to a published struct is a change
/// a compatible upgrade refuses, so every list that is expected to grow is kept
/// beside the launchpad rather than inside it.
module memelaunchpad::quote_registry {
    use std::signer;
    use std::vector;
    use aptos_framework::fungible_asset::{Self, Metadata};
    use aptos_framework::object;
    use aptos_framework::table::{Self, Table};

    friend memelaunchpad::launchpad;

    /// APT's fungible-asset metadata address: the chain's own coin.
    const APT_FA: address = @0xa;

    /// Picker groups. 0 is the assets the chain itself brings, 1 the liquid
    /// staking tokens, 2 meme coins.
    const GROUP_NATIVE: u8 = 0;

    /// Where a coin's market can go at sell-out. The ids are small integers and
    /// `venues` below holds them as a bitmask, bit `1 << id`.
    const VENUE_SELF: u8 = 0;
    const VENUE_THALA: u8 = 1;
    const VENUE_HYPERION: u8 = 2;

    /// APT's curve dial, in whole units per decade: the pair this launchpad has
    /// always had, and the number that makes a sold-out APT curve raise
    /// 15 000.7326 APT.
    const APT_DIAL: u64 = 5_119;

    /// The venues a fresh package opens a pair with: this contract's own pool and
    /// the DEX pool. Bit 2 (Hyperion) is deliberately NOT in it: the handover
    /// there is not written yet, so a pair that offered it would be promising a
    /// move the package refuses at sell-out. It is added to a pair's mask only
    /// once that handover exists and has been run once for real.
    const DEFAULT_VENUES: u8 = 3;

    const E_NOT_ADMIN: u64 = 1;
    const E_NOT_LISTED: u64 = 2;
    const E_DISABLED: u64 = 3;
    const E_BAD_DECIMALS: u64 = 4;
    const E_BAD_VENUE: u64 = 5;
    const E_BAD_DIAL: u64 = 6;
    const E_ALREADY_LISTED: u64 = 7;
    const E_NOT_INIT: u64 = 8;

    /// One approved quote asset.
    struct Quote has copy, drop, store {
        /// The asset's own decimals, as the chain reports them.
        decimals: u8,
        /// Whole quote units per decade of those decimals. This single number
        /// decides both the opening market cap and the sell-out target of every
        /// coin priced in the asset, and it is frozen into each coin at creation
        /// so changing it here cannot move a coin that already exists.
        dial: u64,
        /// Picker group.
        group: u8,
        /// Whether new launches against the asset are open. Turning it off stops
        /// new coins; the ones already made keep trading on their own curve.
        enabled: bool,
        /// Bitmask of the venues a coin quoted in this asset may graduate to.
        venues: u8,
    }

    struct Registry has key {
        quotes: Table<address, Quote>,
        /// The listed assets in the order they were approved, for anyone who
        /// wants to read the whole list rather than ask about one address.
        list: vector<address>,
    }

    /// Seeded when the module is first published (and again, into the existing
    /// account, when it arrives as part of an upgrade): APT is listed from the
    /// first block.
    fun init_module(admin: &signer) {
        move_to(admin, Registry {
            quotes: apt_row(),
            list: vector[APT_FA],
        });
    }

    /// A fresh table with APT in it. APT is the pair this launchpad has always
    /// had, so it is listed from the first block rather than waiting for an
    /// operator call: a launchpad that suddenly refused its own coin would be
    /// broken by the switch to a list.
    fun apt_row(): Table<address, Quote> {
        let quotes = table::new<address, Quote>();
        table::add(&mut quotes, APT_FA, Quote {
            decimals: 8,
            dial: APT_DIAL,
            group: GROUP_NATIVE,
            enabled: true,
            venues: DEFAULT_VENUES,
        });
        quotes
    }

    // ============================================================
    // Reading the list
    // ============================================================

    /// Whether the list exists. A package published before this module existed
    /// has no registry, and a launch then behaves exactly as it always did.
    #[view]
    public fun is_inited(): bool {
        exists<Registry>(@memelaunchpad)
    }

    #[view]
    public fun listed(meta: address): bool acquires Registry {
        exists<Registry>(@memelaunchpad) && table::contains(&borrow_global<Registry>(@memelaunchpad).quotes, meta)
    }

    #[view]
    public fun is_enabled(meta: address): bool acquires Registry {
        if (!listed(meta)) { return false };
        table::borrow(&borrow_global<Registry>(@memelaunchpad).quotes, meta).enabled
    }

    /// The asset's decimals as approved. Aborts for an asset that is not listed:
    /// every caller has already checked, and a silent zero would price a curve
    /// on the wrong scale.
    #[view]
    public fun decimals_of(meta: address): u8 acquires Registry {
        assert!(listed(meta), E_NOT_LISTED);
        table::borrow(&borrow_global<Registry>(@memelaunchpad).quotes, meta).decimals
    }

    /// The asset's curve dial in whole units per decade.
    #[view]
    public fun dial_of(meta: address): u64 acquires Registry {
        assert!(listed(meta), E_NOT_LISTED);
        table::borrow(&borrow_global<Registry>(@memelaunchpad).quotes, meta).dial
    }

    /// The bitmask of venues a coin quoted in this asset may graduate to. Zero
    /// for an asset that is not listed, which is also the answer that keeps it
    /// out of any picker.
    #[view]
    public fun venues_of(meta: address): u8 acquires Registry {
        if (!listed(meta)) { return 0 };
        table::borrow(&borrow_global<Registry>(@memelaunchpad).quotes, meta).venues
    }

    #[view]
    public fun allows_venue(meta: address, venue: u8): bool acquires Registry {
        venue < 8 && ((venues_of(meta) >> venue) & 1) == 1
    }

    /// Everything the interface needs about one asset in one read: whether it is
    /// listed, whether it is on, its decimals, its dial, its group and its venue
    /// mask. `(false, false, 0, 0, 0, 0)` is the answer for an asset with no row.
    #[view]
    public fun quote_config(meta: address): (bool, bool, u8, u64, u8, u8) acquires Registry {
        if (!listed(meta)) { return (false, false, 0, 0, 0, 0) };
        let q = *table::borrow(&borrow_global<Registry>(@memelaunchpad).quotes, meta);
        (true, q.enabled, q.decimals, q.dial, q.group, q.venues)
    }

    /// Every listed asset, in approval order. The interface reads this and then
    /// asks `quote_config` about the ones it has a logo and a name for, so a
    /// token nobody approved never reaches a picker.
    #[view]
    public fun approved(): vector<address> acquires Registry {
        if (!exists<Registry>(@memelaunchpad)) { return vector::empty<address>() };
        *&borrow_global<Registry>(@memelaunchpad).list
    }

    // ============================================================
    // The launch gate
    // ============================================================

    /// The check `create_coin` makes before anything else: the pair is listed,
    /// it is on, and its decimals are the ones the asset really has.
    ///
    /// A package with no registry at all (one published before this module) is
    /// left to the old behaviour, so this gate cannot brick a launchpad that is
    /// mid-upgrade.
    public(friend) fun assert_launchable(meta: address, quote: u8) acquires Registry {
        if (!exists<Registry>(@memelaunchpad)) { return };
        assert!(listed(meta), E_NOT_LISTED);
        let q = *table::borrow(&borrow_global<Registry>(@memelaunchpad).quotes, meta);
        assert!(q.enabled, E_DISABLED);
        // The row's decimals are the interface's copy of a chain fact. If the
        // asset has changed under it, the launch stops here rather than pricing
        // a curve on the wrong scale.
        if (quote == 2) {
            assert!(
                fungible_asset::decimals(object::address_to_object<Metadata>(meta)) == q.decimals,
                E_BAD_DECIMALS
            );
        } else {
            assert!(q.decimals == 8, E_BAD_DECIMALS);
        };
    }

    /// The second check: the venue the creator picked is one this pair is
    /// allowed to use.
    public(friend) fun assert_venue(meta: address, venue: u8) acquires Registry {
        if (!exists<Registry>(@memelaunchpad)) {
            // No list: only the venue every graduated coin has always gone to.
            assert!(venue == VENUE_THALA, E_BAD_VENUE);
            return
        };
        assert!(allows_venue(meta, venue), E_BAD_VENUE);
    }

    // ============================================================
    // Writing the list
    // ============================================================

    fun assert_admin(admin: &signer) {
        assert!(signer::address_of(admin) == @memelaunchpad, E_NOT_ADMIN);
    }

    /// List an asset, or bring a listed one up to date. Only the package account
    /// can call it: the list decides what a creator can launch against and where
    /// a coin's market may go, so it is an operator call, not a creator one.
    ///
    /// `decimals` must be the asset's real decimals and `dial` the whole quote
    /// units a curve opens on per decade, so the figure the interface previews is
    /// the figure the chain builds. `venues` is a bitmask: bit 0 keeps a coin in
    /// this contract's own pool, bit 1 sends it to the DEX pool, bit 2 to
    /// Hyperion. Bit 0 is required, since a coin must be able to stay home.
    public entry fun approve_quote(
        admin: &signer,
        meta: address,
        group: u8,
        decimals: u8,
        dial: u64,
        venues: u8,
    ) acquires Registry {
        assert_admin(admin);
        assert!(meta != @0x0, E_NOT_LISTED);
        assert!(dial > 0, E_BAD_DIAL);
        assert!(decimals <= 18, E_BAD_DECIMALS);
        assert!((venues & 1) == 1, E_BAD_VENUE);
        if (!exists<Registry>(@memelaunchpad)) {
            // Lazy creation, seeded the same way the module initialiser seeds it,
            // so the first approval can never leave APT out of its own list.
            move_to(admin, Registry { quotes: apt_row(), list: vector[APT_FA] });
        };
        let r = borrow_global_mut<Registry>(@memelaunchpad);
        if (table::contains(&r.quotes, meta)) {
            let q = table::borrow_mut(&mut r.quotes, meta);
            q.group = group;
            q.decimals = decimals;
            q.dial = dial;
            q.venues = venues;
        } else {
            table::add(&mut r.quotes, meta, Quote {
                decimals,
                dial,
                group,
                enabled: true,
                venues,
            });
            vector::push_back(&mut r.list, meta);
        };
    }

    /// Turn new launches against an asset on or off. Coins already quoted in it
    /// keep trading on the curve they were created with: this is not a way to
    /// stop a market that exists.
    public entry fun set_quote_enabled(admin: &signer, meta: address, on: bool) acquires Registry {
        assert_admin(admin);
        assert!(listed(meta), E_NOT_LISTED);
        table::borrow_mut(&mut borrow_global_mut<Registry>(@memelaunchpad).quotes, meta).enabled = on;
    }

    /// Change the venues a pair may graduate to. Never applied to a coin that
    /// already exists: each coin carries the venue it was created with.
    public entry fun set_quote_venues(admin: &signer, meta: address, venues: u8) acquires Registry {
        assert_admin(admin);
        assert!((venues & 1) == 1, E_BAD_VENUE);
        assert!(listed(meta), E_NOT_LISTED);
        table::borrow_mut(&mut borrow_global_mut<Registry>(@memelaunchpad).quotes, meta).venues = venues;
    }

    /// Change the curve dial of an asset. Applies to coins created after the
    /// call only: every coin freezes its own dial at creation.
    public entry fun set_quote_dial(admin: &signer, meta: address, dial: u64) acquires Registry {
        assert_admin(admin);
        assert!(dial > 0, E_BAD_DIAL);
        assert!(listed(meta), E_NOT_LISTED);
        table::borrow_mut(&mut borrow_global_mut<Registry>(@memelaunchpad).quotes, meta).dial = dial;
    }

    #[test_only]
    public fun test_init(admin: &signer) {
        if (!exists<Registry>(@memelaunchpad)) {
            move_to(admin, Registry { quotes: apt_row(), list: vector[APT_FA] });
        };
    }
}
