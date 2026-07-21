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
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let buyer = Address::generate(&env);
    let seller = Address::generate(&env);
    let s1 = Address::generate(&env);
    let s2 = Address::generate(&env);
    let s3 = Address::generate(&env);

    let (token_addr, token, token_admin) = create_token(&env, &admin);
    let contract_id = env.register(EscrowContract, ());
    let client = EscrowContractClient::new(&env, &contract_id);

    let deadline = env.ledger().timestamp() + 60 * 24 * 3600;
    client.init(
        &buyer, &seller, &token_addr,
        &vec![&env, s1.clone(), s2.clone(), s3.clone()],
        &2u32,
        &deadline,
        &total,
    );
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
    let contract_id = env.register(EscrowContract, ());
    let client = EscrowContractClient::new(&env, &contract_id);
    client.init(
        &buyer, &seller, &token_addr,
        &vec![&env, s1, s2, s3], &2u32,
        &(env.ledger().timestamp() + 3600),
        &0,   // invalid
    );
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

