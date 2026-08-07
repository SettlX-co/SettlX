#![cfg(test)]
use super::*;
use soroban_sdk::{testutils::{Address as _, Ledger}, vec, Address, Env};
use soroban_sdk::token::{StellarAssetClient, TokenClient};

fn create_token(env: &Env, admin: &Address) -> Address {
    env.register_stellar_asset_contract_v2(admin.clone()).address()
}

// The fixture owns the `Env` and only stores contract ADDRESSES, handing out
// short-lived clients through the accessors below. Storing the clients as
// fields instead makes `Fixture` self-referential — `TokenClient<'a>` and
// `EscrowContractClient<'a>` borrow the very `Env` the struct owns — which
// the borrow checker rejects (E0515/E0505), and which is why this test
// module previously did not compile at all.
struct Fixture {
    env: Env,
    buyer: Address,
    seller: Address,
    platform: Address,
    s1: Address,
    s2: Address,
    s3: Address,
    token_addr: Address,
    contract_id: Address,
    deadline: u64,
}

impl Fixture {
    fn token(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.token_addr)
    }
    fn token_admin(&self) -> StellarAssetClient<'_> {
        StellarAssetClient::new(&self.env, &self.token_addr)
    }
    fn client(&self) -> EscrowContractClient<'_> {
        EscrowContractClient::new(&self.env, &self.contract_id)
    }
}

/// Invoice-only deal (no ancillary buffer) — the classic milestone path.
fn setup(total: i128) -> Fixture {
    setup_window(60 * 24 * 3600, total)
}

// Default hard cap is a generous multiple of the window — plenty of room for
// legitimate multi-milestone deals, tight enough that tests for the
// dedicated cap behavior use `setup_capped` instead of this default.
fn setup_window(timelock_window: u64, total: i128) -> Fixture {
    setup_capped(timelock_window, timelock_window * 4, total)
}

fn setup_capped(timelock_window: u64, max_lifetime_secs: u64, total: i128) -> Fixture {
    setup_full(timelock_window, max_lifetime_secs, total, 0, 0)
}

/// Deal with an ancillary buffer on top of the invoice, e.g.
/// `setup_buffered(100, 10, 4)` = 100 invoice + 10 buffer, of which at most 4
/// may go to the platform. The contract is funded with total + buffer.
fn setup_buffered(total: i128, buffer_total: i128, platform_fee: i128) -> Fixture {
    let w = 60 * 24 * 3600;
    setup_full(w, w * 4, total, buffer_total, platform_fee)
}

fn setup_full(
    timelock_window: u64,
    max_lifetime_secs: u64,
    total: i128,
    buffer_total: i128,
    platform_fee: i128,
) -> Fixture {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let buyer = Address::generate(&env);
    let seller = Address::generate(&env);
    let platform = Address::generate(&env);
    let s1 = Address::generate(&env);
    let s2 = Address::generate(&env);
    let s3 = Address::generate(&env);

    let token_addr = create_token(&env, &admin);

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
            platform.clone(),
            token_addr.clone(),
            signers,
            2u32,
            timelock_window,
            max_lifetime_secs,
            total,
            buffer_total,
            platform_fee,
        ),
    );
    let deadline = env.ledger().timestamp() + timelock_window;

    let f = Fixture {
        env, buyer, seller, platform, s1, s2, s3, token_addr, contract_id, deadline,
    };

    // Fund the escrow with the invoice AND the ancillary buffer — one balance,
    // two independently ceilinged pots.
    f.token_admin().mint(&f.contract_id, &(total + buffer_total));

    f
}

#[test]
fn single_tranche_for_full_total_pays_the_seller_without_closing_the_escrow() {
    let f = setup(100);
    assert_eq!(f.token().balance(&f.contract_id), 100);

    f.client().release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &100);

    assert_eq!(f.token().balance(&f.seller), 100);
    assert_eq!(f.token().balance(&f.contract_id), 0);
    assert_eq!(f.client().released(), 100);
    assert_eq!(f.client().total(), 100);
    // Releasing the full invoice deliberately does NOT settle: the buffer may
    // still hold funds, and auto-settling here would strand them permanently.
    assert!(!f.client().is_settled());

    // The escrow closes explicitly, returning anything left to the buyer.
    f.client().refund(&vec![&f.env, f.s1.clone(), f.s2.clone()]);
    assert!(f.client().is_settled());
}

#[test]
fn multiple_tranches_summing_to_total_release_correctly() {
    let f = setup(100);

    // milestone 1: 30
    f.client().release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &30);
    assert_eq!(f.token().balance(&f.seller), 30);
    assert_eq!(f.client().released(), 30);

    // milestone 2: 50
    f.client().release_amount(&vec![&f.env, f.s2.clone(), f.s3.clone()], &50);
    assert_eq!(f.token().balance(&f.seller), 80);
    assert_eq!(f.client().released(), 80);

    // milestone 3: 20 -> reaches total
    f.client().release_amount(&vec![&f.env, f.s1.clone(), f.s3.clone()], &20);
    assert_eq!(f.token().balance(&f.seller), 100);
    assert_eq!(f.token().balance(&f.contract_id), 0);
    assert_eq!(f.client().released(), 100);
}

#[test]
#[should_panic(expected = "tranche exceeds remaining balance")]
fn over_release_is_rejected() {
    let f = setup(100);
    f.client().release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &60);
    // remaining is 40; asking for 50 must panic
    f.client().release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &50);
}

#[test]
#[should_panic(expected = "insufficient authorizations")]
fn release_with_one_signer_fails() {
    let f = setup(100);
    f.client().release_amount(&vec![&f.env, f.s1.clone()], &10);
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
    f.client().release_amount(&vec![&f.env, f.s1.clone(), f.s1.clone()], &10);
}

#[test]
#[should_panic(expected = "insufficient authorizations")]
fn duplicate_signer_does_not_satisfy_threshold_on_refund() {
    let f = setup(100);
    // Before the deadline, refund() needs threshold signers — a duplicated
    // single signer must still be rejected.
    f.client().refund(&vec![&f.env, f.s2.clone(), f.s2.clone()]);
}

#[test]
fn mid_deal_dispute_refunds_only_the_remainder() {
    let f = setup(100);

    // release two tranches totalling 70
    f.client().release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &40);
    f.client().release_amount(&vec![&f.env, f.s2.clone(), f.s3.clone()], &30);
    assert_eq!(f.token().balance(&f.seller), 70);
    assert_eq!(f.token().balance(&f.contract_id), 30);

    // dispute refund (2-of-3, before deadline) -> buyer gets the remaining 30
    f.client().refund(&vec![&f.env, f.s1.clone(), f.s3.clone()]);
    assert_eq!(f.token().balance(&f.buyer), 30);
    assert_eq!(f.token().balance(&f.contract_id), 0);
    assert!(f.client().is_settled());
}

#[test]
fn timelock_refund_after_deadline_needs_no_signers() {
    let f = setup(100);
    f.env.ledger().set_timestamp(f.deadline + 1);

    f.client().refund(&vec![&f.env]);
    assert_eq!(f.token().balance(&f.buyer), 100);
    assert!(f.client().is_settled());
}

#[test]
#[should_panic(expected = "insufficient authorizations")]
fn refund_before_deadline_without_signers_fails() {
    let f = setup(100);
    f.client().refund(&vec![&f.env]);
}

#[test]
#[should_panic(expected = "escrow already settled")]
fn release_after_settled_is_rejected() {
    let f = setup(100);
    f.client().release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &100);
    f.client().refund(&vec![&f.env, f.s1.clone(), f.s2.clone()]); // closes the escrow
    f.client().release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &1);
}

#[test]
#[should_panic(expected = "total must be positive")]
fn init_rejects_nonpositive_total() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let buyer = Address::generate(&env);
    let seller = Address::generate(&env);
    let platform = Address::generate(&env);
    let s1 = Address::generate(&env);
    let s2 = Address::generate(&env);
    let s3 = Address::generate(&env);
    let token_addr = create_token(&env, &admin);
    // The constructor runs at registration time now, so an invalid `total`
    // must panic right here instead of on a later `.init(...)` call.
    let _contract_id = env.register(
        EscrowContract,
        (
            buyer, seller, platform, token_addr,
            vec![&env, s1, s2, s3], 2u32,
            3600u64, 3600u64,
            0i128, // invalid
            0i128, 0i128,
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
    let platform = Address::generate(&env);
    let s1 = Address::generate(&env);
    let s2 = Address::generate(&env);
    let token_addr = create_token(&env, &admin);
    // s1 appears twice: only 1 real distinct signer behind "3 slots" — must
    // be rejected at construction, not silently accepted and left to make
    // the 2-of-3 threshold permanently unsatisfiable later.
    let _contract_id = env.register(
        EscrowContract,
        (
            buyer, seller, platform, token_addr,
            vec![&env, s1.clone(), s1, s2], 2u32,
            3600u64, 3600u64,
            100i128, 0i128, 0i128,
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
    let platform = Address::generate(&env);
    let s1 = Address::generate(&env);
    let s2 = Address::generate(&env);
    let s3 = Address::generate(&env);
    let token_addr = create_token(&env, &admin);
    let _contract_id = env.register(
        EscrowContract,
        (
            buyer, seller, platform, token_addr,
            vec![&env, s1, s2, s3], 2u32,
            3600u64,
            1800u64, // invalid: shorter than the window itself
            100i128, 0i128, 0i128,
        ),
    );
}

#[test]
#[should_panic(expected = "platform fee exceeds buffer total")]
fn init_rejects_platform_fee_larger_than_the_buffer_it_is_drawn_from() {
    let _f = setup_buffered(100, 10, 11);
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
        if f.client().released() < 95 {
            f.client().release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &1);
        }
    }

    // No matter how many resets happened, the effective deadline can never
    // exceed created_at + max_lifetime.
    assert_eq!(f.client().deadline(), t0 + max_lifetime);

    // Past the hard cap, a no-signer refund must succeed even though the
    // last (dust) release happened well within its own rolling window.
    f.env.ledger().set_timestamp(t0 + max_lifetime + 1);
    let sellers_cut = f.token().balance(&f.seller);
    f.client().refund(&vec![&f.env]);
    assert_eq!(f.token().balance(&f.seller), sellers_cut); // untouched
    assert!(f.client().is_settled());
}

#[test]
fn rolling_timelock_resets_on_each_validated_milestone() {
    // window = 30 days
    let window: u64 = 30 * 24 * 3600;
    let f = setup_window(window, 100);

    let t0 = f.env.ledger().timestamp();

    // Advance to near the end of the first window, then validate a milestone.
    f.env.ledger().set_timestamp(t0 + window - 10);
    f.client().release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &40);

    // The release reset the clock. Advancing to just before the ORIGINAL
    // deadline (t0 + window) must NOT allow a no-signer refund yet.
    let t1 = f.env.ledger().timestamp(); // == t0 + window - 10
    f.env.ledger().set_timestamp(t1 + window - 10); // still inside the new window
    assert!(!try_timelock_refund(&f)); // would need signers -> not yet

    // Advance past the NEW deadline (t1 + window) -> sweep succeeds.
    f.env.ledger().set_timestamp(t1 + window + 1);
    f.client().refund(&vec![&f.env]); // no signers needed now
    assert_eq!(f.token().balance(&f.buyer), 60); // remainder after the 40 tranche
    assert!(f.client().is_settled());
}

// Every other test in this module runs under `mock_all_auths()`, which stubs
// out `require_auth()` entirely — so the whole suite would still pass if
// `verify_threshold` never called `require_auth` at all, and a caller could
// then "approve" with addresses they do not control by simply naming them.
// The counting tests above prove the threshold ARITHMETIC; these two prove
// the signatures behind it are actually demanded.
//
// `mock_auths(&[])` replaces the blanket mock with an empty allowlist: no
// address is authorized, so the first `require_auth()` must fail.
#[test]
fn release_requires_real_authorization_from_each_approver() {
    let f = setup(100);
    f.env.mock_auths(&[]);

    let res = f
        .client()
        .try_release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &10);

    assert!(res.is_err(), "release must fail when approvers have not authorized");
    assert_eq!(f.token().balance(&f.seller), 0);
    assert_eq!(f.token().balance(&f.contract_id), 100);
    assert_eq!(f.client().released(), 0);
    assert!(!f.client().is_settled());
}

#[test]
fn pre_deadline_refund_requires_real_authorization() {
    let f = setup(100);
    f.env.mock_auths(&[]);

    let res = f.client().try_refund(&vec![&f.env, f.s1.clone(), f.s2.clone()]);

    assert!(res.is_err(), "pre-deadline refund must fail without real authorization");
    assert_eq!(f.token().balance(&f.buyer), 0);
    assert_eq!(f.token().balance(&f.contract_id), 100);
    assert!(!f.client().is_settled());
}

// Helper: returns true if a no-signer timelock refund would currently succeed,
// without consuming the escrow. We probe via `deadline()` rather than mutating.
fn try_timelock_refund(f: &Fixture) -> bool {
    f.env.ledger().timestamp() >= f.client().deadline()
}

// ===========================================================================
// Ancillary buffer ("X% overshoot") held INSIDE the escrow
// ===========================================================================

/// The whole point of moving the buffer on chain: the seller's release ceiling
/// is `Total` and nothing else. The contract now physically holds more than
/// `Total`, so without independent counters a release could quietly eat the
/// buyer's ancillary allowance.
#[test]
#[should_panic(expected = "tranche exceeds remaining balance")]
fn seller_release_cannot_reach_into_the_buffer() {
    let f = setup_buffered(100, 10, 0);
    assert_eq!(f.token().balance(&f.contract_id), 110);
    // 110 is sitting in the contract, but only 100 of it is ever the seller's.
    f.client().release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &101);
}

#[test]
fn buffer_payouts_cannot_eat_the_invoice() {
    let f = setup_buffered(100, 10, 10);
    // Spend the entire buffer on the platform fee...
    f.client().pay_platform_fee(&vec![&f.env, f.s1.clone(), f.s2.clone()], &10, &1);
    assert_eq!(f.client().buffer_remaining(), 0);
    // ...the seller's 100 is untouched and still fully releasable.
    f.client().release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &100);
    assert_eq!(f.token().balance(&f.seller), 100);
    assert_eq!(f.token().balance(&f.contract_id), 0);
}

#[test]
fn platform_fee_is_capped_at_the_amount_agreed_at_construction() {
    let f = setup_buffered(100, 10, 4);
    f.client().pay_platform_fee(&vec![&f.env, f.s1.clone(), f.s2.clone()], &3, &1);
    assert_eq!(f.token().balance(&f.platform), 3);
    assert_eq!(f.client().platform_paid(), 3);
    assert_eq!(f.client().buffer_spent(), 3);

    // 3 + 2 > 4 -> refused, even though the buffer itself still has room.
    let res = f
        .client()
        .try_pay_platform_fee(&vec![&f.env, f.s1.clone(), f.s2.clone()], &2, &2);
    assert!(res.is_err(), "platform fee ceiling must hold independently of the buffer ceiling");
    assert_eq!(f.token().balance(&f.platform), 3);
}

#[test]
fn third_party_payout_reaches_an_inspector_and_draws_only_on_the_buffer() {
    let f = setup_buffered(100, 10, 0);
    let inspector = Address::generate(&f.env);

    f.client().pay_third_party(&vec![&f.env, f.s1.clone(), f.s2.clone()], &inspector, &6, &1);

    assert_eq!(f.token().balance(&inspector), 6);
    assert_eq!(f.client().buffer_spent(), 6);
    assert_eq!(f.client().buffer_remaining(), 4);
    assert_eq!(f.client().released(), 0); // invoice side untouched
    assert_eq!(f.token().balance(&f.contract_id), 104);
}

/// The buyer's signature is what makes "declared in the milestone and validated
/// by the buyer" a real constraint rather than a convention. Without it the
/// signer quorum — both institutions of which are operated by the platform —
/// could direct buffer funds to any address it chose.
#[test]
fn third_party_payout_demands_the_buyers_own_authorization() {
    let f = setup_buffered(100, 10, 0);
    let inspector = Address::generate(&f.env);

    f.client().pay_third_party(&vec![&f.env, f.s1.clone(), f.s2.clone()], &inspector, &6, &1);

    // `auths()` reports exactly which addresses were required to authorize the
    // invocation — the buyer must be among them.
    assert!(
        f.env.auths().iter().any(|(addr, _)| addr == &f.buyer),
        "the buyer's authorization must be demanded for an arbitrary payee",
    );

    // And with no authorizations mocked at all, the call cannot go through.
    f.env.mock_auths(&[]);
    let res = f
        .client()
        .try_pay_third_party(&vec![&f.env, f.s1.clone(), f.s2.clone()], &inspector, &1, &2);
    assert!(res.is_err());
}

#[test]
#[should_panic(expected = "seller must be paid via release_amount")]
fn buffer_cannot_be_used_to_top_up_the_seller() {
    let f = setup_buffered(100, 10, 0);
    // Otherwise the buffer would be a way around the milestone release ceiling.
    let seller = f.seller.clone();
    f.client().pay_third_party(&vec![&f.env, f.s1.clone(), f.s2.clone()], &seller, &5, &1);
}

#[test]
#[should_panic(expected = "exceeds buffer allowance")]
fn combined_buffer_payouts_cannot_exceed_the_allowance() {
    let f = setup_buffered(100, 10, 5);
    let inspector = Address::generate(&f.env);
    f.client().pay_platform_fee(&vec![&f.env, f.s1.clone(), f.s2.clone()], &5, &1);
    f.client().pay_third_party(&vec![&f.env, f.s1.clone(), f.s2.clone()], &inspector, &4, &2);
    // 5 + 4 + 2 > 10
    f.client().pay_third_party(&vec![&f.env, f.s1.clone(), f.s2.clone()], &inspector, &2, &3);
}

/// On-chain equivalent of a unique index. A retried submission after a lost
/// confirmation must not be able to pay a second time.
#[test]
#[should_panic(expected = "payout already executed")]
fn a_payout_reference_can_only_ever_execute_once() {
    let f = setup_buffered(100, 10, 0);
    let inspector = Address::generate(&f.env);
    f.client().pay_third_party(&vec![&f.env, f.s1.clone(), f.s2.clone()], &inspector, &3, &77);
    f.client().pay_third_party(&vec![&f.env, f.s1.clone(), f.s2.clone()], &inspector, &3, &77);
}

#[test]
fn payout_references_are_shared_across_both_buffer_paths() {
    let f = setup_buffered(100, 10, 5);
    let inspector = Address::generate(&f.env);
    f.client().pay_platform_fee(&vec![&f.env, f.s1.clone(), f.s2.clone()], &2, &42);
    assert!(f.client().payout_executed(&42));
    assert!(!f.client().payout_executed(&43));

    // The same reference must not be reusable through the other entry point.
    let res = f
        .client()
        .try_pay_third_party(&vec![&f.env, f.s1.clone(), f.s2.clone()], &inspector, &2, &42);
    assert!(res.is_err());
}

/// The rolling timelock is the buyer's guaranteed exit if delivery stalls.
/// Ancillary payouts are not delivery progress — if they reset the clock, a
/// quorum could defer the buyer's exit indefinitely with a drip of fees.
#[test]
fn buffer_payouts_do_not_postpone_the_buyers_refund_deadline() {
    let f = setup_buffered(100, 10, 5);
    let inspector = Address::generate(&f.env);
    let deadline_before = f.client().deadline();

    f.env.ledger().set_timestamp(f.env.ledger().timestamp() + 5 * 24 * 3600);
    f.client().pay_platform_fee(&vec![&f.env, f.s1.clone(), f.s2.clone()], &5, &1);
    f.client().pay_third_party(&vec![&f.env, f.s1.clone(), f.s2.clone()], &inspector, &3, &2);

    assert_eq!(
        f.client().deadline(),
        deadline_before,
        "ancillary payouts must not push the refund deadline out",
    );

    // A seller release, by contrast, IS delivery progress and does reset it.
    f.client().release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &10);
    assert!(f.client().deadline() > deadline_before);
}

/// End-to-end of the model: invoice to the seller, fee to the platform,
/// invoice-registered cost to an inspector, a buyer-validated third party, and
/// the surplus home to the buyer — every unit accounted for exactly once.
#[test]
fn full_lifecycle_routes_every_unit_to_the_right_party() {
    let f = setup_buffered(1000, 100, 30);
    let inspector = Address::generate(&f.env);
    let third_party = Address::generate(&f.env);
    assert_eq!(f.token().balance(&f.contract_id), 1100);

    // Milestones release the invoice to the seller.
    f.client().release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &400);
    f.client().release_amount(&vec![&f.env, f.s2.clone(), f.s3.clone()], &600);
    assert_eq!(f.token().balance(&f.seller), 1000);
    assert_eq!(f.client().released(), f.client().total());

    // Ancillary costs come out of the buffer, each to its own payee.
    f.client().pay_platform_fee(&vec![&f.env, f.s1.clone(), f.s2.clone()], &30, &1);
    f.client().pay_third_party(&vec![&f.env, f.s1.clone(), f.s2.clone()], &inspector, &25, &2);
    f.client().pay_third_party(&vec![&f.env, f.s1.clone(), f.s3.clone()], &third_party, &15, &3);
    assert_eq!(f.client().buffer_spent(), 70);
    assert_eq!(f.client().buffer_remaining(), 30);

    // Closing returns the unspent surplus to the buyer.
    f.client().refund(&vec![&f.env, f.s1.clone(), f.s2.clone()]);

    assert_eq!(f.token().balance(&f.seller), 1000);
    assert_eq!(f.token().balance(&f.platform), 30);
    assert_eq!(f.token().balance(&inspector), 25);
    assert_eq!(f.token().balance(&third_party), 15);
    assert_eq!(f.token().balance(&f.buyer), 30); // surplus
    assert_eq!(f.token().balance(&f.contract_id), 0);
    assert!(f.client().is_settled());
}

/// Litigation accepted: everything still in the contract goes back to the
/// buyer — unreleased invoice AND unspent buffer alike.
#[test]
fn accepted_litigation_returns_invoice_remainder_and_buffer_together() {
    let f = setup_buffered(1000, 100, 30);
    let inspector = Address::generate(&f.env);

    f.client().release_amount(&vec![&f.env, f.s1.clone(), f.s2.clone()], &400);
    f.client().pay_third_party(&vec![&f.env, f.s1.clone(), f.s2.clone()], &inspector, &20, &1);

    f.client().refund(&vec![&f.env, f.s1.clone(), f.s3.clone()]);

    // 600 unreleased invoice + 80 unspent buffer
    assert_eq!(f.token().balance(&f.buyer), 680);
    assert_eq!(f.token().balance(&f.seller), 400); // already earned, not clawed back
    assert_eq!(f.token().balance(&inspector), 20); // already paid, not clawed back
    assert!(f.client().is_settled());
}

#[test]
fn the_buyer_can_always_recover_the_buffer_without_the_platform() {
    // The property the off-chain pooled buffer could never provide: past the
    // deadline the buyer's funds come back with NO signatures at all, so
    // recovery does not depend on the platform being alive or cooperative.
    let f = setup_buffered(100, 10, 5);
    f.env.ledger().set_timestamp(f.deadline + 1);

    f.client().refund(&vec![&f.env]);

    assert_eq!(f.token().balance(&f.buyer), 110);
    assert!(f.client().is_settled());
}

#[test]
#[should_panic(expected = "escrow already settled")]
fn buffer_payouts_are_rejected_once_the_escrow_is_closed() {
    let f = setup_buffered(100, 10, 5);
    let inspector = Address::generate(&f.env);
    f.client().refund(&vec![&f.env, f.s1.clone(), f.s2.clone()]);
    f.client().pay_third_party(&vec![&f.env, f.s1.clone(), f.s2.clone()], &inspector, &1, &1);
}

#[test]
#[should_panic(expected = "insufficient authorizations")]
fn buffer_payout_with_one_signer_fails() {
    let f = setup_buffered(100, 10, 5);
    let inspector = Address::generate(&f.env);
    f.client().pay_third_party(&vec![&f.env, f.s1.clone()], &inspector, &1, &1);
}
