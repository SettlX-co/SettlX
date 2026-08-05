#![cfg(test)]
use super::*;
use soroban_sdk::{testutils::{Address as _, Ledger}, vec, Address, Env};
use soroban_sdk::token::{StellarAssetClient, TokenClient};

fn create_token<'a>(env: &'a Env, admin: &'a Address) -> (Address, TokenClient<'a>, StellarAssetClient<'a>) {
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let addr = sac.address();
    (addr.clone(), TokenClient::new(env, &addr), StellarAssetClient::new(env, &addr))
}

struct Fixture<'a> {
    env: Env,
    buyer: Address,
    seller: Address,
    s1: Address,
    s2: Address,
    s3: Address,
    token: TokenClient<'a>,
    token_admin: StellarAssetClient<'a>,
    client: EscrowContractClient<'a>,
    deadline: u64,
}

fn setup<'a>(total: i128) -> Fixture<'a> {
    setup_window(60 * 24 * 3600, total)
}

// Default hard cap is a generous multiple of the window — plenty of room for
// legitimate multi-milestone deals, tight enough that tests for the
// dedicated cap behavior use `setup_capped` instead of this default.
fn setup_window<'a>(timelock_window: u64, total: i128) -> Fixture<'a> {
    setup_capped(timelock_window, timelock_window * 4, total)
}

fn setup_capped<'a>(timelock_window: u64, max_lifetime_secs: u64, total: i128) -> Fixture<'a> {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let buyer = Address::generate(&env);
    let seller = Address::generate(&env);
    let s1 = Address::generate(&env);
    let s2 = Address::generate(&env);
    let s3 = Address::generate(&env);

    let (token_addr, token, token_admin) = create_token(&env, &admin);

    // The contract now takes its config via a real constructor, run
    // atomically at registration/deployment — there's no separate `init`
    // call (and so no post-deploy window to race), matching how it's
    // actually deployed on-chain (`Operation.createCustomContract` with
    // `constructorArgs`).
    let signers = vec![&env, s1.clone(), s2.clone(), s3.clone()];
    let contract_id = env.register(
        EscrowContract,
        (
            buyer.clone(),
            seller.clone(),
            token_addr,
            signers,
            2u32,
            timelock_window,
            max_lifetime_secs,
            total,
        ),
    );
    let client = EscrowContractClient::new(&env, &contract_id);
    let deadline = env.ledger().timestamp() + timelock_window;

    // Fund the escrow with the full total
    token_admin.mint(&contract_id, &total);

    Fixture { env, buyer, seller, s1, s2, s3, token, token_admin, client, deadline }
}

#[test]
fn single_tranche_for_full_total_marks_settled() {
    let f = setup(100);
    assert_eq!(f.token.balance(&f.client.address), 100);

    f.client.release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &100);

    assert_eq!(f.token.balance(&f.seller), 100);
    assert_eq!(f.token.balance(&f.client.address), 0);
    assert_eq!(f.client.released(), 100);
    assert_eq!(f.client.total(), 100);
    assert!(f.client.is_settled());
}

#[test]
fn multiple_tranches_summing_to_total_release_correctly() {
    let f = setup(100);

    // milestone 1: 30
    f.client.release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &30);
    assert_eq!(f.token.balance(&f.seller), 30);
    assert_eq!(f.client.released(), 30);
    assert!(!f.client.is_settled());

    // milestone 2: 50
    f.client.release_amount(&vec![&f.env, f.s2.clone(), f.s3.clone()], &50);
    assert_eq!(f.token.balance(&f.seller), 80);
    assert_eq!(f.client.released(), 80);
    assert!(!f.client.is_settled());

    // milestone 3: 20 -> reaches total, settles
    f.client.release_amount(&vec![&f.env, f.s1.clone(), f.s3.clone()], &20);
    assert_eq!(f.token.balance(&f.seller), 100);
    assert_eq!(f.token.balance(&f.client.address), 0);
    assert_eq!(f.client.released(), 100);
    assert!(f.client.is_settled());
}

#[test]
#[should_panic(expected = "tranche exceeds remaining balance")]
fn over_release_is_rejected() {
    let f = setup(100);
    f.client.release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &60);
    // remaining is 40; asking for 50 must panic
    f.client.release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &50);
}

#[test]
#[should_panic(expected = "insufficient authorizations")]
fn release_with_one_signer_fails() {
    let f = setup(100);
    f.client.release_amount(&vec![&f.env, f.s1.clone()], &10);
}

// Regression test for the critical audit finding: repeating the SAME signer
// twice in `approvers` must NOT satisfy a threshold of 2. Before the fix,
// `verify_threshold` counted every occurrence instead of distinct addresses,
// so a single compromised/malicious signer could pass `[s1, s1]` and drain
// the escrow alone — collapsing the "2-of-3" governance to "1-of-3".
#[test]
#[should_panic(expected = "insufficient authorizations")]
fn duplicate_signer_does_not_satisfy_threshold_on_release() {
    let f = setup(100);
    f.client.release_amount(&vec![&f.env, f.s1.clone(), f.s1.clone()], &10);
}

#[test]
#[should_panic(expected = "insufficient authorizations")]
fn duplicate_signer_does_not_satisfy_threshold_on_refund() {
    let f = setup(100);
    // Before the deadline, refund() needs threshold signers — a duplicated
    // single signer must still be rejected.
    f.client.refund(&vec![&f.env, f.s2.clone(), f.s2.clone()]);
}

#[test]
fn mid_deal_dispute_refunds_only_the_remainder() {
    let f = setup(100);

    // release two tranches totalling 70
    f.client.release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &40);
    f.client.release_amount(&vec![&f.env, f.s2.clone(), f.s3.clone()], &30);
    assert_eq!(f.token.balance(&f.seller), 70);
    assert_eq!(f.token.balance(&f.client.address), 30);

    // dispute refund (2-of-3, before deadline) -> buyer gets the remaining 30
    f.client.refund(&vec![&f.env, f.s1.clone(), f.s3.clone()]);
    assert_eq!(f.token.balance(&f.buyer), 30);
    assert_eq!(f.token.balance(&f.client.address), 0);
    assert!(f.client.is_settled());
}

#[test]
fn timelock_refund_after_deadline_needs_no_signers() {
    let f = setup(100);
    f.env.ledger().set_timestamp(f.deadline + 1);

    f.client.refund(&vec![&f.env]);
    assert_eq!(f.token.balance(&f.buyer), 100);
    assert!(f.client.is_settled());
}

#[test]
#[should_panic(expected = "insufficient authorizations")]
fn refund_before_deadline_without_signers_fails() {
    let f = setup(100);
    f.client.refund(&vec![&f.env]);
}

#[test]
#[should_panic(expected = "escrow already settled")]
fn release_after_settled_is_rejected() {
    let f = setup(100);
    f.client.release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &100);
    // already settled; another release must panic
    f.client.release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &1);
}

#[test]
#[should_panic(expected = "total must be positive")]
fn init_rejects_nonpositive_total() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let buyer = Address::generate(&env);
    let seller = Address::generate(&env);
    let s1 = Address::generate(&env);
    let s2 = Address::generate(&env);
    let s3 = Address::generate(&env);
    let (token_addr, _t, _ta) = create_token(&env, &admin);
    // The constructor runs at registration time now, so an invalid `total`
    // must panic right here instead of on a later `.init(...)` call.
    let _contract_id = env.register(
        EscrowContract,
        (
            buyer, seller, token_addr,
            vec![&env, s1, s2, s3], 2u32,
            3600u64,
            3600u64,
            0i128, // invalid
        ),
    );
}

#[test]
#[should_panic(expected = "signers must be distinct")]
fn init_rejects_duplicate_signers() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let buyer = Address::generate(&env);
    let seller = Address::generate(&env);
    let s1 = Address::generate(&env);
    let s2 = Address::generate(&env);
    let (token_addr, _t, _ta) = create_token(&env, &admin);
    // s1 appears twice: only 1 real distinct signer behind "3 slots" — must
    // be rejected at construction, not silently accepted and left to make
    // the 2-of-3 threshold permanently unsatisfiable later.
    let _contract_id = env.register(
        EscrowContract,
        (
            buyer, seller, token_addr,
            vec![&env, s1.clone(), s1, s2], 2u32,
            3600u64,
            3600u64,
            100i128,
        ),
    );
}

#[test]
#[should_panic(expected = "max lifetime must be at least one timelock window")]
fn init_rejects_max_lifetime_shorter_than_window() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let buyer = Address::generate(&env);
    let seller = Address::generate(&env);
    let s1 = Address::generate(&env);
    let s2 = Address::generate(&env);
    let s3 = Address::generate(&env);
    let (token_addr, _t, _ta) = create_token(&env, &admin);
    let _contract_id = env.register(
        EscrowContract,
        (
            buyer, seller, token_addr,
            vec![&env, s1, s2, s3], 2u32,
            3600u64,
            1800u64, // invalid: shorter than the window itself
            100i128,
        ),
    );
}

// Regression test for the audit finding: repeatedly releasing dust-sized
// tranches (each one clearing the 2-of-3 threshold) resets `LastActivity`
// just like a real milestone would, and — without a hard cap — could push
// the buyer's no-signer refund fallback out forever. The absolute
// `max_lifetime_secs` cap (anchored to CreatedAt, never reset) must win
// regardless of how many times the rolling window gets renewed.
#[test]
fn dust_releases_cannot_push_the_deadline_past_the_hard_cap() {
    let window: u64 = 10 * 24 * 3600; // 10 days
    let max_lifetime: u64 = 20 * 24 * 3600; // 20 days hard cap from creation
    let f = setup_capped(window, max_lifetime, 100);
    let t0 = f.env.ledger().timestamp();

    // Release a 1-unit dust tranche every ~9 days (just inside each rolling
    // window) — if nothing capped it, this would push the deadline forever.
    for _ in 0..5 {
        f.env.ledger().set_timestamp(f.env.ledger().timestamp() + (window - 3600));
        // still funds left? keep releasing dust as long as possible
        if f.client.released() < 95 {
            f.client.release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &1);
        }
    }

    // No matter how many resets happened, the effective deadline can never
    // exceed created_at + max_lifetime.
    assert_eq!(f.client.deadline(), t0 + max_lifetime);

    // Past the hard cap, a no-signer refund must succeed even though the
    // last (dust) release happened well within its own rolling window.
    f.env.ledger().set_timestamp(t0 + max_lifetime + 1);
    let sellers_cut = f.token.balance(&f.seller);
    f.client.refund(&vec![&f.env]);
    assert_eq!(f.token.balance(&f.seller), sellers_cut); // untouched
    assert!(f.client.is_settled());
}

#[test]
fn rolling_timelock_resets_on_each_validated_milestone() {
    // window = 30 days
    let window: u64 = 30 * 24 * 3600;
    let f = setup_window(window, 100);

    let t0 = f.env.ledger().timestamp();

    // Advance to near the end of the first window, then validate a milestone.
    f.env.ledger().set_timestamp(t0 + window - 10);
    f.client.release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &40);

    // The release reset the clock. Advancing to just before the ORIGINAL
    // deadline (t0 + window) must NOT allow a no-signer refund yet.
    let t1 = f.env.ledger().timestamp(); // == t0 + window - 10
    f.env.ledger().set_timestamp(t1 + window - 10); // still inside the new window
    assert!(!try_timelock_refund(&f)); // would need signers -> not yet

    // Advance past the NEW deadline (t1 + window) -> sweep succeeds.
    f.env.ledger().set_timestamp(t1 + window + 1);
    f.client.refund(&vec![&f.env]); // no signers needed now
    assert_eq!(f.token.balance(&f.buyer), 60); // remainder after the 40 tranche
    assert!(f.client.is_settled());
}

// Helper: returns true if a no-signer timelock refund would currently succeed,
// without consuming the escrow. We probe via `deadline()` rather than mutating.
fn try_timelock_refund(f: &Fixture) -> bool {
    f.env.ledger().timestamp() >= f.client.deadline()
}

