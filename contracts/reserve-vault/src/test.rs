#![cfg(test)]
use super::*;
use soroban_sdk::{contract, contractimpl, testutils::{Address as _, Ledger}, token, Address, BytesN, Env, Map};

/// A registry stand-in: lists and declares on demand.
#[contract]
pub struct FakeRegistry;
#[contractimpl]
impl FakeRegistry {
    pub fn list(env: Env, who: Address) { let mut m: Map<Address, bool> = env.storage().instance().get(&0u32).unwrap_or(Map::new(&env)); m.set(who, true); env.storage().instance().set(&0u32, &m); }
    pub fn declare(env: Env, who: Address) { let mut m: Map<Address, bool> = env.storage().instance().get(&1u32).unwrap_or(Map::new(&env)); m.set(who.clone(), true); env.storage().instance().set(&1u32, &m);
        let mut l: Map<Address, bool> = env.storage().instance().get(&0u32).unwrap_or(Map::new(&env)); l.remove(who); env.storage().instance().set(&0u32, &l); }
    pub fn is_destination(env: Env, who: Address) -> bool { env.storage().instance().get::<u32, Map<Address, bool>>(&0u32).map(|m| m.contains_key(who)).unwrap_or(false) }
    pub fn is_compromised(env: Env, who: Address) -> bool { env.storage().instance().get::<u32, Map<Address, bool>>(&1u32).map(|m| m.contains_key(who)).unwrap_or(false) }
}

const DAY: u64 = 86_400;

struct T { env: Env, v: ReserveVaultClient<'static>, reg: FakeRegistryClient<'static>, tok: token::Client<'static>, o: [Address; 3], hot: Address }

fn setup() -> T {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin);
    let reg_id = env.register(FakeRegistry, ());
    let reg = FakeRegistryClient::new(&env, &reg_id);
    let o = [Address::generate(&env), Address::generate(&env), Address::generate(&env)];
    let owners = soroban_sdk::vec![&env, o[0].clone(), o[1].clone(), o[2].clone()];
    let id = env.register(ReserveVault, (sac.address(), reg_id.clone(), DAY, owners));
    let v = ReserveVaultClient::new(&env, &id);
    token::StellarAssetClient::new(&env, &sac.address()).mint(&id, &1_000);
    let hot = Address::generate(&env);
    reg.list(&hot);
    T { tok: token::Client::new(&env, &sac.address()), env, v, reg, o, hot }
}

fn salt(env: &Env, n: u8) -> BytesN<32> { BytesN::from_array(env, &[n; 32]) }

#[test]
fn two_owners_propose_and_it_runs_after_the_delay() {
    let t = setup();
    let id = t.v.propose(&t.o[0], &t.o[1], &t.hot, &400, &salt(&t.env, 1));
    assert!(t.v.try_execute(&id).is_err());
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    t.v.execute(&id);
    assert_eq!(t.tok.balance(&t.hot), 400);
    assert!(t.v.spent(&id));
}

#[test]
#[should_panic(expected = "two distinct owners")]
fn one_owner_twice_is_not_two() {
    let t = setup();
    t.v.propose(&t.o[0], &t.o[0], &t.hot, &1, &salt(&t.env, 2));
}

#[test]
#[should_panic(expected = "not a destination")]
fn cannot_propose_to_an_unlisted_address() {
    let t = setup();
    let stranger = Address::generate(&t.env);
    t.v.propose(&t.o[0], &t.o[1], &stranger, &1, &salt(&t.env, 3));
}

#[test]
fn one_owner_cancels() {
    let t = setup();
    let id = t.v.propose(&t.o[0], &t.o[1], &t.hot, &1, &salt(&t.env, 4));
    t.v.cancel(&t.o[2], &id);
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(t.v.try_execute(&id).is_err());
}

#[test]
#[should_panic(expected = "signer compromised")]
fn a_declared_key_cannot_cancel() {
    let t = setup();
    let id = t.v.propose(&t.o[1], &t.o[2], &t.hot, &1, &salt(&t.env, 5));
    t.reg.declare(&t.o[0]);
    t.v.cancel(&t.o[0], &id);
}

#[test]
#[should_panic(expected = "signer compromised")]
fn a_declared_key_cannot_propose() {
    let t = setup();
    t.reg.declare(&t.o[0]);
    t.v.propose(&t.o[0], &t.o[1], &t.hot, &1, &salt(&t.env, 6));
}

#[test]
fn a_declared_destination_cannot_be_paid_even_if_already_proposed() {
    let t = setup();
    let id = t.v.propose(&t.o[0], &t.o[1], &t.hot, &1, &salt(&t.env, 7));
    t.reg.declare(&t.hot);
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(t.v.try_execute(&id).is_err());
}

#[test]
fn the_id_is_what_transfer_id_says() {
    let t = setup();
    let s = salt(&t.env, 8);
    let id = t.v.propose(&t.o[0], &t.o[1], &t.hot, &9, &s);
    assert_eq!(id, t.v.transfer_id(&t.hot, &9, &s));
}

#[test]
fn requires_both_signers_auth() {
    let t = setup();
    t.v.propose(&t.o[0], &t.o[2], &t.hot, &1, &salt(&t.env, 9));
    let auths = t.env.auths();
    let who: soroban_sdk::Vec<Address> = soroban_sdk::Vec::from_iter(&t.env, auths.iter().map(|(a, _)| a.clone()));
    assert!(who.contains(&t.o[0]) && who.contains(&t.o[2]));
}

#[test]
#[should_panic(expected = "zero amount")]
fn a_zero_amount_is_refused() {
    let t = setup();
    t.v.propose(&t.o[0], &t.o[1], &t.hot, &0, &salt(&t.env, 10));
}

#[test]
#[should_panic(expected = "zero amount")]
fn a_negative_amount_is_refused() {
    let t = setup();
    t.v.propose(&t.o[0], &t.o[1], &t.hot, &-5, &salt(&t.env, 11));
}

#[test]
#[should_panic(expected = "two distinct owners")]
fn a_stranger_cannot_be_the_second_signer() {
    let t = setup();
    let stranger = Address::generate(&t.env);
    t.v.propose(&t.o[0], &stranger, &t.hot, &1, &salt(&t.env, 12));
}

#[test]
#[should_panic(expected = "not an owner")]
fn a_stranger_cannot_cancel() {
    let t = setup();
    let id = t.v.propose(&t.o[0], &t.o[1], &t.hot, &1, &salt(&t.env, 13));
    t.v.cancel(&Address::generate(&t.env), &id);
}

#[test]
fn an_executed_transfer_cannot_run_or_be_proposed_again() {
    let t = setup();
    let s = salt(&t.env, 14);
    let id = t.v.propose(&t.o[0], &t.o[1], &t.hot, &100, &s);
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    t.v.execute(&id);
    assert!(t.v.try_execute(&id).is_err());
    assert!(t.v.try_propose(&t.o[0], &t.o[1], &t.hot, &100, &s).is_err());
    assert_eq!(t.tok.balance(&t.hot), 100);
}

#[test]
fn a_cancelled_id_stays_spent_and_cannot_be_proposed_again() {
    let t = setup();
    let s = salt(&t.env, 15);
    let id = t.v.propose(&t.o[0], &t.o[1], &t.hot, &1, &s);
    t.v.cancel(&t.o[2], &id);
    assert!(t.v.spent(&id));
    assert!(t.v.pending(&id).is_none());
    assert!(t.v.try_propose(&t.o[0], &t.o[1], &t.hot, &1, &s).is_err());
    assert!(t.v.try_cancel(&t.o[2], &id).is_err());
}

#[test]
fn a_pending_id_cannot_be_proposed_twice() {
    let t = setup();
    let s = salt(&t.env, 16);
    t.v.propose(&t.o[0], &t.o[1], &t.hot, &1, &s);
    assert!(t.v.try_propose(&t.o[1], &t.o[2], &t.hot, &1, &s).is_err());
}

#[test]
fn the_ready_time_is_now_plus_the_delay_and_not_a_second_earlier() {
    let t = setup();
    let id = t.v.propose(&t.o[0], &t.o[1], &t.hot, &1, &salt(&t.env, 17));
    let p = t.v.pending(&id).unwrap();
    assert_eq!(p.ready_at, t.env.ledger().timestamp() + DAY);
    t.env.ledger().with_mut(|l| l.timestamp += DAY - 1);
    assert!(t.v.try_execute(&id).is_err());
    t.env.ledger().with_mut(|l| l.timestamp += 1);
    t.v.execute(&id);
}

#[test]
fn executing_an_unknown_id_fails() {
    let t = setup();
    assert!(t.v.try_execute(&salt(&t.env, 18)).is_err());
}

#[test]
fn a_declared_second_signer_cannot_propose_either() {
    let t = setup();
    t.reg.declare(&t.o[1]);
    assert!(t.v.try_propose(&t.o[0], &t.o[1], &t.hot, &1, &salt(&t.env, 19)).is_err());
}

fn build(t: &T, owners: soroban_sdk::Vec<Address>, delay: u64) {
    t.env.register(ReserveVault, (t.tok.address.clone(), t.reg.address.clone(), delay, owners));
}

#[test]
#[should_panic(expected = "owners must differ")]
fn the_constructor_refuses_duplicate_owners() {
    let t = setup();
    build(&t, soroban_sdk::vec![&t.env, t.o[0].clone(), t.o[0].clone(), t.o[2].clone()], DAY);
}

#[test]
#[should_panic(expected = "three owners")]
fn the_constructor_refuses_two_owners() {
    let t = setup();
    build(&t, soroban_sdk::vec![&t.env, t.o[0].clone(), t.o[1].clone()], DAY);
}

#[test]
#[should_panic(expected = "zero delay")]
fn the_constructor_refuses_a_zero_delay() {
    let t = setup();
    build(&t, soroban_sdk::vec![&t.env, t.o[0].clone(), t.o[1].clone(), t.o[2].clone()], 0);
}

#[test]
fn views_report_the_configuration() {
    let t = setup();
    assert_eq!(t.v.delay(), DAY);
    assert_eq!(t.v.owners().len(), 3);
    assert_eq!(t.v.owners().get(0).unwrap(), t.o[0]);
    assert_eq!(t.v.token(), t.tok.address);
    assert_eq!(t.v.registry(), t.reg.address);
}
