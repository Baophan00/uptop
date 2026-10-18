/// Module: onchain_chat
/// On-chain chat for each token — messages are sent as Aptos transactions.
/// Messages are stored per-token and indexed by the frontend.

module memelaunchpad::onchain_chat {
    use std::string::{Self, String, utf8};
    use std::vector;
    use std::signer;
    use aptos_framework::object::{Self, Object};
    use aptos_framework::fungible_asset::Metadata;
    use aptos_framework::event;
    use aptos_framework::timestamp;
    use aptos_framework::table::{Self, Table};

    // ============================================================
    // Errors
    // ============================================================

    const E_MESSAGE_TOO_LONG: u64 = 1;
    const E_INVALID_SENDER: u64 = 2;
    const E_RATE_LIMITED: u64 = 3;

    // ============================================================
    // Constants
    // ============================================================

    const MAX_MESSAGE_LENGTH: u64 = 280;
    const RATE_LIMIT_SECONDS: u64 = 5;
    const MAX_MESSAGES_PER_TOKEN: u64 = 1000;

    // ============================================================
    // Events
    // ============================================================

    #[event]
    struct MessageSent has drop, store {
        token_metadata: Object<Metadata>,
        sender: address,
        message: String,
        timestamp: u64,
        message_index: u64,
    }

    // ============================================================
    // Data Structures
    // ============================================================

    /// Chat state per token — stored at @memelaunchpad in a Table.
    struct ChatRegistry has key {
        chats: Table<Object<Metadata>, ChatState>,
    }

    struct ChatState has store {
        messages: Table<u64, Message>,
        message_count: u64,
        last_message_at: u64,
    }

    struct Message has store {
        sender: address,
        content: String,
        timestamp: u64,
    }

    // ============================================================
    // Init
    // ============================================================

    fun init_module(deployer: &signer) {
        move_to(deployer, ChatRegistry {
            chats: table::new<Object<Metadata>, ChatState>(),
        });
    }

    // ============================================================
    // Send Message
    // ============================================================

    public entry fun send_message(
        sender: &signer,
        token_metadata: Object<Metadata>,
        content: String,
    ) acquires ChatRegistry {
        let sender_addr = signer::address_of(sender);
        let content_bytes = string::bytes(&content);
        assert!(vector::length(content_bytes) > 0, E_INVALID_SENDER);
        assert!(vector::length(content_bytes) <= MAX_MESSAGE_LENGTH, E_MESSAGE_TOO_LONG);
        let now = timestamp::now_seconds();

        let registry = borrow_global_mut<ChatRegistry>(@memelaunchpad);
        if (!table::contains(&registry.chats, token_metadata)) {
            table::add(&mut registry.chats, token_metadata, ChatState {
                messages: table::new<u64, Message>(),
                message_count: 0,
                last_message_at: 0,
            });
        };

        let state = table::borrow_mut(&mut registry.chats, token_metadata);

        if (now < state.last_message_at + RATE_LIMIT_SECONDS) {
            abort E_RATE_LIMITED
        };

        let message_index = state.message_count;
        assert!(message_index < MAX_MESSAGES_PER_TOKEN, E_MESSAGE_TOO_LONG);

        table::add(&mut state.messages, message_index, Message {
            sender: sender_addr,
            content,
            timestamp: now,
        });

        state.message_count = state.message_count + 1;
        state.last_message_at = now;

        event::emit(MessageSent {
            token_metadata,
            sender: sender_addr,
            message: content,
            timestamp: now,
            message_index,
        });
    }

    // ============================================================
    // View Functions
    // ============================================================

    #[view]
    public fun get_message_count(token_metadata: Object<Metadata>): u64 acquires ChatRegistry {
        let registry = borrow_global<ChatRegistry>(@memelaunchpad);
        if (!table::contains(&registry.chats, token_metadata)) return 0;
        let state = table::borrow(&registry.chats, token_metadata);
        state.message_count
    }

    #[view]
    public fun get_message(token_metadata: Object<Metadata>, index: u64): (address, String, u64) acquires ChatRegistry {
        let registry = borrow_global<ChatRegistry>(@memelaunchpad);
        if (!table::contains(&registry.chats, token_metadata)) {
            return (@0x0, utf8(b""), 0)
        };
        let state = table::borrow(&registry.chats, token_metadata);
        if (!table::contains(&state.messages, index)) {
            return (@0x0, utf8(b""), 0)
        };
        let msg = table::borrow(&state.messages, index);
        (msg.sender, msg.content, msg.timestamp)
    }
}
