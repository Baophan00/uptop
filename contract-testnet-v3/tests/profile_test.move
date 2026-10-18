// Unit tests for `profile`.
//
// The module's whole job is to keep a small, bounded record at the owner's
// address and to hand it back in one call, so the tests pin exactly that: the
// round trip, the byte limits (a rejected edit must not overwrite a good
// profile), the fallbacks when there is no profile, and the index alignment of
// the batch view the holder and trade lists depend on.

#[test_only]
module memelaunchpad::profile_tests {
    use std::string::{Self, String, utf8};
    use std::vector;
    use aptos_framework::account;
    use aptos_framework::timestamp;
    use memelaunchpad::profile;

    const ALICE: address = @0xA11CE;
    const BOB: address = @0xB0B;
    const CAROL: address = @0xCA401;

    // The clock has to be running AND past zero: `set_profile` stamps
    // `updated_at`, and a started clock still reads 0 until time is advanced.
    fun boot() {
        let fw = account::create_signer_for_test(@aptos_framework);
        timestamp::set_time_has_started_for_testing(&fw);
        timestamp::fast_forward_seconds(1);
    }

    // Builds a string of `n` ascii bytes, for the limit tests.
    fun filler(n: u64): String {
        let s = string::utf8(b"x");
        let i = 1;
        while (i < n) {
            string::append(&mut s, utf8(b"x"));
            i = i + 1;
        };
        s
    }

    #[test]
    fun test_round_trip_stores_what_was_set() {
        boot();
        let alice = account::create_account_for_test(ALICE);

        profile::set_profile(
            &alice,
            utf8(b"Satoshi"),
            utf8(b"p7"),
            utf8(b"launching coins"),
            utf8(b"satoshi"),
            utf8(b"https://uptop.surge.sh"),
        );

        assert!(profile::has_profile(ALICE), 0);
        let (name, avatar, bio, handle, site, updated, edits) = profile::profile_of(ALICE);
        assert!(name == utf8(b"Satoshi"), 1);
        assert!(avatar == utf8(b"p7"), 2);
        assert!(bio == utf8(b"launching coins"), 3);
        assert!(handle == utf8(b"satoshi"), 4);
        assert!(site == utf8(b"https://uptop.surge.sh"), 5);
        assert!(updated > 0, 6);
        assert!(edits == 1, 7);
    }

    #[test]
    fun test_an_edit_replaces_the_fields_and_counts_up() {
        boot();
        let alice = account::create_account_for_test(ALICE);
        profile::set_profile(&alice, utf8(b"First"), utf8(b"p1"), utf8(b""), utf8(b""), utf8(b""));

        timestamp::fast_forward_seconds(60);
        profile::set_profile(&alice, utf8(b"Second"), utf8(b"p2"), utf8(b"bio"), utf8(b"x"), utf8(b""));

        let (name, avatar, bio, _handle, _site, updated, edits) = profile::profile_of(ALICE);
        assert!(name == utf8(b"Second"), 0);
        assert!(avatar == utf8(b"p2"), 1);
        assert!(bio == utf8(b"bio"), 2);
        assert!(edits == 2, 3);
        assert!(updated >= 60, 4);
    }

    #[test]
    fun test_nothing_stored_reads_back_as_empty() {
        boot();
        let (name, avatar, bio, handle, site, updated, edits) = profile::profile_of(BOB);
        assert!(name == utf8(b""), 0);
        assert!(avatar == utf8(b""), 1);
        assert!(bio == utf8(b""), 2);
        assert!(handle == utf8(b""), 3);
        assert!(site == utf8(b""), 4);
        assert!(updated == 0, 5);
        assert!(edits == 0, 6);
        assert!(!profile::has_profile(BOB), 7);
    }

    #[test]
    fun test_a_picture_can_be_saved_before_a_name() {
        // Picking an avatar first is the common path, so an empty name stores.
        boot();
        let alice = account::create_account_for_test(ALICE);
        profile::set_profile(&alice, utf8(b""), utf8(b"p1"), utf8(b""), utf8(b""), utf8(b""));
        let (name, avatar, _bio, _x, _site, _updated, edits) = profile::profile_of(ALICE);
        assert!(avatar == utf8(b"p1"), 1);
        assert!(name == utf8(b""), 2);
        assert!(edits == 1, 3);
    }

    #[test]
    #[expected_failure(abort_code = 2, location = memelaunchpad::profile)]
    fun test_name_over_the_byte_limit_is_rejected() {
        boot();
        let alice = account::create_account_for_test(ALICE);
        profile::set_profile(&alice, filler(49), utf8(b"p1"), utf8(b""), utf8(b""), utf8(b""));
    }

    #[test]
    #[expected_failure(abort_code = 3, location = memelaunchpad::profile)]
    fun test_avatar_over_the_byte_limit_is_rejected() {
        boot();
        let alice = account::create_account_for_test(ALICE);
        profile::set_profile(&alice, utf8(b"Alice"), filler(16_001), utf8(b""), utf8(b""), utf8(b""));
    }

    #[test]
    #[expected_failure(abort_code = 4, location = memelaunchpad::profile)]
    fun test_bio_over_the_byte_limit_is_rejected() {
        boot();
        let alice = account::create_account_for_test(ALICE);
        profile::set_profile(&alice, utf8(b"Alice"), utf8(b"p1"), filler(241), utf8(b""), utf8(b""));
    }

    #[test]
    #[expected_failure(abort_code = 5, location = memelaunchpad::profile)]
    fun test_handle_over_the_byte_limit_is_rejected() {
        boot();
        let alice = account::create_account_for_test(ALICE);
        profile::set_profile(&alice, utf8(b"Alice"), utf8(b"p1"), utf8(b""), filler(31), utf8(b""));
    }

    #[test]
    #[expected_failure(abort_code = 6, location = memelaunchpad::profile)]
    fun test_website_over_the_byte_limit_is_rejected() {
        boot();
        let alice = account::create_account_for_test(ALICE);
        profile::set_profile(&alice, utf8(b"Alice"), utf8(b"p1"), utf8(b""), utf8(b""), filler(201));
    }

    // A rejected edit must leave the stored profile exactly as it was: every
    // limit is checked before the first write, so a mistyped save cannot wipe a
    // good profile. The abort is the observable half of that promise.
    #[test]
    #[expected_failure(abort_code = 2, location = memelaunchpad::profile)]
    fun test_a_bad_edit_aborts_before_writing() {
        boot();
        let alice = account::create_account_for_test(ALICE);
        profile::set_profile(&alice, utf8(b"Keep me"), utf8(b"p3"), utf8(b""), utf8(b""), utf8(b""));
        // Aborts on the name; nothing below this line runs.
        profile::set_profile(&alice, filler(60), utf8(b"p9"), utf8(b""), utf8(b""), utf8(b""));
    }

    #[test]
    fun test_clearing_removes_the_profile() {
        boot();
        let alice = account::create_account_for_test(ALICE);
        profile::set_profile(&alice, utf8(b"Alice"), utf8(b"p1"), utf8(b""), utf8(b""), utf8(b""));
        assert!(profile::has_profile(ALICE), 0);

        profile::clear_profile(&alice);
        assert!(!profile::has_profile(ALICE), 1);
        let (name, _a, _b, _h, _s, _u, _e) = profile::profile_of(ALICE);
        assert!(name == utf8(b""), 2);

        // Clearing twice is a no-op, not an abort.
        profile::clear_profile(&alice);
    }

    // The batch view is what paints a page of holders or trades: the vectors
    // must line up with the input, empty where an address has no profile.
    #[test]
    fun test_batch_view_is_index_aligned() {
        boot();
        let alice = account::create_account_for_test(ALICE);
        let carol = account::create_account_for_test(CAROL);
        let _bob = account::create_account_for_test(BOB);

        profile::set_profile(&alice, utf8(b"Alice"), utf8(b"p2"), utf8(b"a bio"), utf8(b"alice"), utf8(b""));
        profile::set_profile(&carol, utf8(b"Carol"), utf8(b"p4"), utf8(b""), utf8(b"carol"), utf8(b"https://x.com/carol"));

        // BOB sits in the middle with no profile at all.
        let who = vector::empty<address>();
        vector::push_back(&mut who, ALICE);
        vector::push_back(&mut who, BOB);
        vector::push_back(&mut who, CAROL);
        let (names, avatars, bios, handles, sites) = profile::profiles_of(who);

        assert!(vector::length(&names) == 3, 0);
        assert!(vector::length(&avatars) == 3, 1);
        assert!(vector::length(&bios) == 3, 2);
        assert!(vector::length(&handles) == 3, 3);
        assert!(vector::length(&sites) == 3, 4);

        assert!(*vector::borrow(&names, 0) == utf8(b"Alice"), 5);
        assert!(*vector::borrow(&names, 1) == utf8(b""), 6);
        assert!(*vector::borrow(&names, 2) == utf8(b"Carol"), 7);
        assert!(*vector::borrow(&handles, 1) == utf8(b""), 8);
        assert!(*vector::borrow(&sites, 2) == utf8(b"https://x.com/carol"), 9);
    }

    #[test]
    fun test_an_empty_batch_is_empty_not_an_error() {
        boot();
        let (names, avatars, bios, handles, sites) = profile::profiles_of(vector::empty<address>());
        assert!(vector::is_empty(&names), 0);
        assert!(vector::is_empty(&avatars), 1);
        assert!(vector::is_empty(&bios), 2);
        assert!(vector::is_empty(&handles), 3);
        assert!(vector::is_empty(&sites), 4);
    }

    // Anyone can read anyone. Only the owner can write, because writing is a
    // `move_to` that needs their signature — there is no admin path, and no
    // function here takes someone else's address to write to.
    #[test]
    fun test_anyone_can_read_a_profile() {
        boot();
        let alice = account::create_account_for_test(ALICE);
        let _bob = account::create_account_for_test(BOB);
        profile::set_profile(&alice, utf8(b"Alice"), utf8(b"p1"), utf8(b""), utf8(b""), utf8(b""));

        let (from_bob, _a, _b, _h, _s, _u, _e) = profile::profile_of(ALICE);
        assert!(from_bob == utf8(b"Alice"), 0);
        assert!(profile::has_profile(ALICE), 1);
    }
}
