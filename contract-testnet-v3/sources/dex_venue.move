/// Module: dex_venue
///
/// Where a coin's liquidity went, once it stops trading against the pool held
/// inside this contract.
///
/// A sold-out coin starts life after its curve as a pool inside `launchpad`.
/// `launchpad::graduate_to_dex` can then hand that whole pool to an external FA
/// DEX, which is what makes the coin routable by aggregators. The moment that
/// happens the contract's own pool is empty, so a page that only reads the
/// launchpad would show a graduated coin with nothing behind it and a trade box
/// that fails. This module is the missing half: the launchpad records the
/// handover here in the same transaction, and one view tells a reader which
/// venue took the pool and where it is.
///
/// Nothing here moves money. It is a record and a read.
module memelaunchpad::dex_venue {
    use aptos_framework::event;
    use aptos_framework::table::{Self, Table};
    use aptos_framework::timestamp;

    friend memelaunchpad::launchpad;

    /// One row per handed-over coin. A coin can only be handed over once, so
    /// there is one row for it and it is never rewritten.
    struct Handovers has key {
        by_token: Table<address, Record>,
        /// How many coins have been handed over. Kept here rather than counted
        /// off the table: this framework's plain `table` has no length read.
        count: u64,
    }

    /// What a handover moved, and where it went.
    struct Record has copy, drop, store {
        /// The venue's package address.
        venue: address,
        /// The pair the venue created for the coin.
        pool: address,
        /// True for the venue's stable curve. A launch coin forms the volatile
        /// one; the field is stored rather than assumed so a reader never has to
        /// guess which AMM maths the venue is running.
        is_stable: bool,
        /// Quote moved into the venue, in that quote asset's base units.
        quote: u64,
        /// Tokens moved into the venue, in base units.
        tokens: u64,
        /// Where the venue sent the LP position it minted. Nobody holds the key.
        lp_dead: address,
        timestamp: u64,
    }

    #[event]
    struct VenueRecorded has drop, store {
        token: address,
        venue: address,
        pool: address,
        quote: u64,
        tokens: u64,
        timestamp: u64,
    }

    /// Runs once, when this module is added to the package by an upgrade: the
    /// record has to exist before the first handover can write to it.
    fun init_module(admin: &signer) {
        move_to(admin, Handovers { by_token: table::new(), count: 0 });
    }

    /// Record a handover. Called by the launchpad in the same transaction that
    /// moves the pool, so the record and the move cannot disagree.
    public(friend) fun record(
        token: address,
        venue: address,
        pool: address,
        is_stable: bool,
        quote: u64,
        tokens: u64,
        lp_dead: address,
    ) acquires Handovers {
        let h = borrow_global_mut<Handovers>(@memelaunchpad);
        // A second handover of the same coin would overwrite where the first one
        // went. The launchpad cannot reach here twice for one coin — its own pool
        // is empty after the first — but the record refuses on its own too.
        assert!(!table::contains(&h.by_token, token), E_ALREADY_RECORDED);
        h.count = h.count + 1;
        table::add(&mut h.by_token, token, Record {
            venue,
            pool,
            is_stable,
            quote,
            tokens,
            lp_dead,
            timestamp: timestamp::now_seconds(),
        });
        event::emit(VenueRecorded {
            token,
            venue,
            pool,
            quote,
            tokens,
            timestamp: timestamp::now_seconds(),
        });
    }

    const E_ALREADY_RECORDED: u64 = 1;

    /// One coin's handover: whether there is one, and what it says.
    ///
    /// Returns `false` and zeroes for a coin that still trades against the
    /// contract's own pool, so a caller needs one read rather than two.
    #[view]
    public fun handover_of(token: address): (bool, address, address, bool, u64, u64, address)
    acquires Handovers {
        if (!exists<Handovers>(@memelaunchpad)) { return (false, @0x0, @0x0, false, 0, 0, @0x0) };
        let h = borrow_global<Handovers>(@memelaunchpad);
        if (!table::contains(&h.by_token, token)) { return (false, @0x0, @0x0, false, 0, 0, @0x0) };
        let r = table::borrow(&h.by_token, token);
        (true, r.venue, r.pool, r.is_stable, r.quote, r.tokens, r.lp_dead)
    }

    /// Stand the record up for a unit test: a test VM runs no genesis, so
    /// `init_module` never fires there. Test-only, so it is not published.
    #[test_only]
    public fun test_init(admin: &signer) {
        move_to(admin, Handovers { by_token: table::new(), count: 0 });
    }

    /// How many coins have been handed to a venue. Cheap to read, and the number
    /// an operator wants before trusting the page's own counts.
    #[view]
    public fun handover_count(): u64 acquires Handovers {
        if (!exists<Handovers>(@memelaunchpad)) { return 0 };
        borrow_global<Handovers>(@memelaunchpad).count
    }
}
