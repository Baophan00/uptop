/// Where each coin's market goes when its curve sells out, and the venues that
/// exist to go to.
///
/// This is kept beside the launchpad rather than inside `CoinInfo` on purpose:
/// the coin struct is published, and adding a field to a published struct is a
/// change a compatible upgrade refuses. A table of its own can be extended
/// forever without touching a single existing coin.
///
/// A coin with no row here is one created before this book existed, or created
/// through an entry point that does not ask. Those answer with the venue every
/// graduated coin has always gone to, so their behaviour is exactly what it was.
module memelaunchpad::venue_book {
    use aptos_framework::table::{Self, Table};

    friend memelaunchpad::launchpad;

    /// A coin's market stays in this contract's own pool. Nothing is moved.
    const VENUE_SELF: u8 = 0;
    /// A coin's market is handed to the DEX pool ThalaSwap V2, where aggregators
    /// can route to it.
    const VENUE_THALA: u8 = 1;
    /// A coin's market is handed to Hyperion. The id exists so a venue can be
    /// named in one place; it is not offered until the handover is written and
    /// verified, and the registry keeps it out of every pair's mask until then.
    const VENUE_HYPERION: u8 = 2;

    /// The venue a coin whose choice is unknown falls back to: what every
    /// graduated coin did before the choice existed.
    const FALLBACK_VENUE: u8 = VENUE_THALA;

    const E_NOT_INIT: u64 = 1;
    const E_ALREADY_SET: u64 = 2;
    const E_BAD_VENUE: u64 = 3;
    const E_NOT_ADMIN: u64 = 4;

    struct Book has key {
        venues: Table<address, u8>,
    }

    fun init_module(admin: &signer) {
        move_to(admin, Book { venues: table::new<address, u8>() });
    }

    /// Create the book if it is not there. Called once, by the package account,
    /// after this module arrives on a chain that already has a launchpad;
    /// idempotent, so calling it again costs nothing and changes nothing.
    public entry fun init_venue_book(admin: &signer) {
        assert!(std::signer::address_of(admin) == @memelaunchpad, E_NOT_ADMIN);
        if (!exists<Book>(@memelaunchpad)) {
            move_to(admin, Book { venues: table::new<address, u8>() });
        };
    }

    /// The venue a coin's market moves to. A coin with no row answers with the
    /// fallback, which is also what a package published before this module
    /// answers.
    #[view]
    public fun venue_of(token: address): u8 acquires Book {
        if (!exists<Book>(@memelaunchpad)) { return FALLBACK_VENUE };
        let b = borrow_global<Book>(@memelaunchpad);
        if (!table::contains(&b.venues, token)) { return FALLBACK_VENUE };
        *table::borrow(&b.venues, token)
    }

    /// The venue a coin created through an entry point that does not ask for one
    /// is recorded with: the DEX pool, exactly as before.
    #[view]
    public fun default_venue(): u8 {
        FALLBACK_VENUE
    }

    /// Whether this coin keeps its market here.
    #[view]
    public fun keeps_market(token: address): bool acquires Book {
        venue_of(token) == VENUE_SELF
    }

    /// A venue id this book knows. Used by the launchpad to reject a nonsense
    /// number before it is written down.
    #[view]
    public fun is_known(venue: u8): bool {
        venue == VENUE_SELF || venue == VENUE_THALA || venue == VENUE_HYPERION
    }

    /// Write a coin's venue. Called once, by the launchpad, as the coin is made,
    /// so the choice cannot be revisited later: a market that has been handed
    /// over cannot be brought back.
    public(friend) fun record(token: address, venue: u8) acquires Book {
        assert!(exists<Book>(@memelaunchpad), E_NOT_INIT);
        assert!(is_known(venue), E_BAD_VENUE);
        let b = borrow_global_mut<Book>(@memelaunchpad);
        assert!(!table::contains(&b.venues, token), E_ALREADY_SET);
        table::add(&mut b.venues, token, venue);
    }

    #[test_only]
    public fun test_init(admin: &signer) {
        if (!exists<Book>(@memelaunchpad)) {
            move_to(admin, Book { venues: table::new<address, u8>() });
        };
    }
}
