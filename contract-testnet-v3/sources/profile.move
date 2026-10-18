/// Module: profile
///
/// A public profile per wallet: display name, avatar, bio, X handle and website.
///
/// The profile is stored at the OWNER'S OWN address, so the only way to write
/// one is to sign with that account, and anyone can read it with one view call.
/// That is what makes a name mean "this wallet said so" and nothing more.
///
/// The X handle is SELF-DECLARED. Nothing here proves the caller owns the
/// account they name, and the frontend labels it as unverified. Verifying it
/// would need a service holding an X API credential, which this static site
/// does not have.
///
/// An avatar is a preset id ("p1".."p12", drawn in code), an https URL, or a
/// small inline image (a data: URI the frontend downsizes to a few kilobytes
/// before writing). The inline form is what makes an uploaded picture visible to
/// everyone: it lives with the profile, not in one browser.

module memelaunchpad::profile {
    use std::string::{Self, String, utf8};
    use std::vector;
    use std::signer;
    use aptos_framework::event;
    use aptos_framework::timestamp;

    // ============================================================
    // Errors
    // ============================================================

    const E_NAME_EMPTY: u64 = 1;
    const E_NAME_TOO_LONG: u64 = 2;
    const E_AVATAR_TOO_LONG: u64 = 3;
    const E_BIO_TOO_LONG: u64 = 4;
    const E_HANDLE_TOO_LONG: u64 = 5;
    const E_WEBSITE_TOO_LONG: u64 = 6;

    // ============================================================
    // Limits
    // ============================================================

    // Limits are in BYTES, because a Move string is bytes: a Vietnamese or
    // emoji character costs two to four of them. Every limit is checked before
    // anything is written, so a rejected edit leaves the stored profile alone.
    const MAX_NAME: u64 = 48; // about 24 two-byte characters
    // 16 KB: a preset id is 2 bytes and a URL a few dozen, but an inline image
    // is what most people use, and a 128px webp lands around 3-6 KB.
    const MAX_AVATAR: u64 = 16_000;
    const MAX_BIO: u64 = 240;
    const MAX_HANDLE: u64 = 30; // without the leading @
    const MAX_WEBSITE: u64 = 200;

    // ============================================================
    // Events
    // ============================================================

    #[event]
    struct ProfileUpdated has drop, store {
        who: address,
        name: String,
        avatar: String,
        timestamp: u64,
    }

    #[event]
    struct ProfileCleared has drop, store {
        who: address,
        timestamp: u64,
    }

    // ============================================================
    // Data
    // ============================================================

    // One profile, at its owner's address. `edits` counts how many times the
    // owner has written it, which is cheap evidence of a profile being kept up
    // rather than set once and abandoned.
    struct Profile has key {
        name: String,
        avatar: String,
        bio: String,
        x_handle: String,
        website: String,
        updated_at: u64,
        edits: u64,
    }

    // ============================================================
    // Write
    // ============================================================

    // Create or replace the caller's own profile. Rejects an empty name and
    // anything over the byte limits.
    public entry fun set_profile(
        account: &signer,
        name: String,
        avatar: String,
        bio: String,
        x_handle: String,
        website: String,
    ) acquires Profile {
        let name_len = byte_len(&name);
        // A name is optional: a wallet can set a picture first and a name later,
        // and the form that saves it should not be blocked on the other field.
        assert!(name_len <= MAX_NAME, E_NAME_TOO_LONG);
        assert!(byte_len(&avatar) <= MAX_AVATAR, E_AVATAR_TOO_LONG);
        assert!(byte_len(&bio) <= MAX_BIO, E_BIO_TOO_LONG);
        assert!(byte_len(&x_handle) <= MAX_HANDLE, E_HANDLE_TOO_LONG);
        assert!(byte_len(&website) <= MAX_WEBSITE, E_WEBSITE_TOO_LONG);

        let who = signer::address_of(account);
        let now = timestamp::now_seconds();

        if (exists<Profile>(who)) {
            let p = borrow_global_mut<Profile>(who);
            p.name = name;
            p.avatar = avatar;
            p.bio = bio;
            p.x_handle = x_handle;
            p.website = website;
            p.updated_at = now;
            p.edits = p.edits + 1;
        } else {
            move_to(
                account,
                Profile {
                    name,
                    avatar,
                    bio,
                    x_handle,
                    website,
                    updated_at: now,
                    edits: 1,
                },
            );
        };

        event::emit(ProfileUpdated { who, name, avatar, timestamp: now });
    }

    // Delete the caller's profile. The site falls back to the address.
    public entry fun clear_profile(account: &signer) acquires Profile {
        let who = signer::address_of(account);
        if (exists<Profile>(who)) {
            let Profile {
                name: _,
                avatar: _,
                bio: _,
                x_handle: _,
                website: _,
                updated_at: _,
                edits: _,
            } = move_from<Profile>(who);
            event::emit(ProfileCleared { who, timestamp: timestamp::now_seconds() });
        };
    }

    // ============================================================
    // Views
    // ============================================================

    #[view]
    public fun has_profile(who: address): bool {
        exists<Profile>(who)
    }

    // Everything about one profile. Empty strings and zeros when there is none,
    // so a caller never has to handle a missing resource.
    #[view]
    public fun profile_of(who: address): (String, String, String, String, String, u64, u64) acquires Profile {
        if (!exists<Profile>(who)) {
            return (utf8(b""), utf8(b""), utf8(b""), utf8(b""), utf8(b""), 0, 0)
        };
        let p = borrow_global<Profile>(who);
        (p.name, p.avatar, p.bio, p.x_handle, p.website, p.updated_at, p.edits)
    }

    // Profiles for a whole page in ONE call. A holders or trades list is up to a
    // hundred addresses, and one view per address would be a hundred calls; the
    // five vectors come back index-aligned with the input, with empty strings
    // where an address has no profile.
    #[view]
    public fun profiles_of(who: vector<address>): (vector<String>, vector<String>, vector<String>, vector<String>, vector<String>) acquires Profile {
        let names = vector::empty<String>();
        let avatars = vector::empty<String>();
        let bios = vector::empty<String>();
        let handles = vector::empty<String>();
        let websites = vector::empty<String>();

        let i = 0;
        let n = vector::length(&who);
        while (i < n) {
            let addr = *vector::borrow(&who, i);
            if (exists<Profile>(addr)) {
                let p = borrow_global<Profile>(addr);
                vector::push_back(&mut names, p.name);
                vector::push_back(&mut avatars, p.avatar);
                vector::push_back(&mut bios, p.bio);
                vector::push_back(&mut handles, p.x_handle);
                vector::push_back(&mut websites, p.website);
            } else {
                vector::push_back(&mut names, utf8(b""));
                vector::push_back(&mut avatars, utf8(b""));
                vector::push_back(&mut bios, utf8(b""));
                vector::push_back(&mut handles, utf8(b""));
                vector::push_back(&mut websites, utf8(b""));
            };
            i = i + 1;
        };

        (names, avatars, bios, handles, websites)
    }

    // ============================================================
    // Helpers
    // ============================================================

    fun byte_len(s: &String): u64 {
        vector::length(string::bytes(s))
    }
}
