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
    /// Lists `who` as a destination and as a vault, as the real registry does for its own vaults.
    pub fn list_vault(env: Env, who: Address) { Self::list(env.clone(), who.clone()); let mut m: Map<Address, bool> = env.storage().instance().get(&2u32).unwrap_or(Map::new(&env)); m.set(who, true); env.storage().instance().set(&2u32, &m); }
    pub fn set_admin(env: Env, who: Address) { env.storage().instance().set(&3u32, &who); }
    pub fn admin(env: Env) -> Address { env.storage().instance().get(&3u32).unwrap() }
    /// Marks `who` a senior guardian (a guardian of a full delay's standing, not declared).
    pub fn set_senior(env: Env, who: Address) { let mut m: Map<Address, bool> = env.storage().instance().get(&4u32).unwrap_or(Map::new(&env)); m.set(who, true); env.storage().instance().set(&4u32, &m); }
    pub fn is_senior_guardian(env: Env, who: Address) -> bool { env.storage().instance().get::<u32, Map<Address, bool>>(&4u32).map(|m| m.contains_key(who)).unwrap_or(false) }
    pub fn is_vault(env: Env, who: Address) -> bool { env.storage().instance().get::<u32, Map<Address, bool>>(&2u32).map(|m| m.contains_key(who)).unwrap_or(false) }
    pub fn is_destination(env: Env, who: Address) -> bool { env.storage().instance().get::<u32, Map<Address, bool>>(&0u32).map(|m| m.contains_key(who)).unwrap_or(false) }
    pub fn is_compromised(env: Env, who: Address) -> bool { env.storage().instance().get::<u32, Map<Address, bool>>(&1u32).map(|m| m.contains_key(who)).unwrap_or(false) }
    /// Vetoes `who` as a rescue target, as one guardian (or the admin) does on the real registry.
    pub fn veto(env: Env, who: Address) { let mut m: Map<Address, bool> = env.storage().instance().get(&5u32).unwrap_or(Map::new(&env)); m.set(who, true); env.storage().instance().set(&5u32, &m); }
    pub fn is_rescue_vetoed(env: Env, who: Address) -> bool { env.storage().instance().get::<u32, Map<Address, bool>>(&5u32).map(|m| m.contains_key(who)).unwrap_or(false) }
}

const DAY: u64 = 86_400;

struct T { admin: Address, env: Env, v: ReserveVaultClient<'static>, reg: FakeRegistryClient<'static>, tok: token::Client<'static>, o: [Address; 3], hot: Address, g: Address }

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
    let reg_admin = Address::generate(&env);
    reg.set_admin(&reg_admin);
    let g = Address::generate(&env);
    reg.set_senior(&g);
    T { admin: reg_admin, tok: token::Client::new(&env, &sac.address()), env, v, reg, o, hot, g }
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

// ---- rescue: a vault left with fewer than two healthy owners ----

/// A second registry vault to rescue into: a real vault on the same registry,
/// so its health can be asked, listed as a vault and a destination.
fn sibling(t: &T) -> Address {
    let owners = soroban_sdk::vec![&t.env, Address::generate(&t.env), Address::generate(&t.env), Address::generate(&t.env)];
    let other = t.env.register(ReserveVault, (t.tok.address.clone(), t.reg.address.clone(), DAY, owners));
    t.reg.list_vault(&other);
    other
}

#[test]
fn healthy_owners_counts_the_owners_not_declared() {
    let t = setup();
    assert_eq!(t.v.healthy_owners(), 3);
    t.reg.declare(&t.o[0]);
    assert_eq!(t.v.healthy_owners(), 2);
    t.reg.declare(&t.o[2]);
    assert_eq!(t.v.healthy_owners(), 1);
    t.reg.declare(&t.o[1]);
    assert_eq!(t.v.healthy_owners(), 0);
}

#[test]
fn one_healthy_owner_rescues_into_another_vault_after_the_delay() {
    let t = setup();
    let other = sibling(&t);
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    let s = salt(&t.env, 30);
    let id = t.v.rescue(&t.o[2], &other, &1_000, &s);
    assert_eq!(id, t.v.transfer_id(&other, &1_000, &s));
    assert_eq!(t.v.pending(&id).unwrap().ready_at, t.env.ledger().timestamp() + DAY);
    assert!(t.v.try_execute(&id).is_err());
    t.env.ledger().with_mut(|l| l.timestamp += DAY - 1);
    assert!(t.v.try_execute(&id).is_err());
    t.env.ledger().with_mut(|l| l.timestamp += 1);
    t.v.execute(&id);
    assert_eq!(t.tok.balance(&other), 1_000);
    assert_eq!(t.tok.balance(&t.v.address), 0);
    assert!(t.v.spent(&id));
}

#[test]
fn only_a_healthy_owner_can_rescue_when_one_is_left() {
    // two declared, the third is the only healthy signer; a declared one cannot.
    let t = setup();
    let other = sibling(&t);
    t.reg.declare(&t.o[1]);
    t.reg.declare(&t.o[2]);
    assert!(t.v.try_rescue(&t.o[1], &other, &1, &salt(&t.env, 31)).is_err());
    t.v.rescue(&t.o[0], &other, &1, &salt(&t.env, 31));
}

#[test]
#[should_panic(expected = "not stranded")]
fn rescue_is_refused_while_three_owners_are_healthy() {
    let t = setup();
    let other = sibling(&t);
    t.v.rescue(&t.o[0], &other, &1, &salt(&t.env, 32));
}

#[test]
#[should_panic(expected = "not stranded")]
fn rescue_is_refused_while_two_owners_are_healthy_even_for_the_server_key() {
    // One declared owner leaves two healthy; the stolen-key case: the server
    // key alone cannot rescue, whichever key is declared.
    let t = setup();
    let other = sibling(&t);
    t.reg.declare(&t.o[1]);
    t.v.rescue(&t.o[0], &other, &1, &salt(&t.env, 33));
}

#[test]
#[should_panic(expected = "not a vault")]
fn rescue_to_a_plain_destination_is_refused() {
    let t = setup();
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    t.v.rescue(&t.o[2], &t.hot, &1, &salt(&t.env, 34));
}

#[test]
#[should_panic(expected = "not a vault")]
fn rescue_to_an_unlisted_address_is_refused() {
    let t = setup();
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    t.v.rescue(&t.o[2], &Address::generate(&t.env), &1, &salt(&t.env, 35));
}

#[test]
#[should_panic(expected = "not a vault")]
fn rescue_to_itself_is_refused() {
    let t = setup();
    t.reg.list_vault(&t.v.address);
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    t.v.rescue(&t.o[2], &t.v.address, &1, &salt(&t.env, 36));
}

#[test]
#[should_panic(expected = "signer compromised")]
fn a_declared_owner_cannot_rescue() {
    let t = setup();
    let other = sibling(&t);
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    t.v.rescue(&t.o[0], &other, &1, &salt(&t.env, 37));
}

#[test]
#[should_panic(expected = "not an owner")]
fn a_stranger_cannot_rescue() {
    let t = setup();
    let other = sibling(&t);
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    t.v.rescue(&Address::generate(&t.env), &other, &1, &salt(&t.env, 38));
}

#[test]
#[should_panic(expected = "zero amount")]
fn a_zero_rescue_is_refused() {
    let t = setup();
    let other = sibling(&t);
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    t.v.rescue(&t.o[2], &other, &0, &salt(&t.env, 39));
}

#[test]
fn a_rescue_id_cannot_be_reused_pending_or_spent() {
    let t = setup();
    let other = sibling(&t);
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    let s = salt(&t.env, 40);
    let id = t.v.rescue(&t.o[2], &other, &5, &s);
    assert!(t.v.try_rescue(&t.o[2], &other, &5, &s).is_err());
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    t.v.execute(&id);
    assert!(t.v.try_rescue(&t.o[2], &other, &5, &s).is_err());
}

#[test]
fn a_rescue_is_cancelled_by_a_healthy_owner() {
    let t = setup();
    let other = sibling(&t);
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    let id = t.v.rescue(&t.o[2], &other, &5, &salt(&t.env, 41));
    t.v.cancel(&t.o[2], &id);
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(t.v.try_execute(&id).is_err());
}

#[test]
fn a_rescue_target_delisted_before_execution_is_not_paid() {
    let t = setup();
    let other = sibling(&t);
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    let id = t.v.rescue(&t.o[2], &other, &5, &salt(&t.env, 42));
    t.reg.declare(&other);
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(t.v.try_execute(&id).is_err());
}

#[test]
fn rescue_needs_only_the_one_owner_auth_and_is_its_own_call() {
    let t = setup();
    let other = sibling(&t);
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    t.v.rescue(&t.o[2], &other, &5, &salt(&t.env, 43));
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, t.o[2]);
    // The authorised invocation is `rescue` itself, which a `propose`
    // signature (a different function name and argument list) can never satisfy.
    use soroban_sdk::{testutils::AuthorizedFunction, Symbol};
    match &auths[0].1.function {
        AuthorizedFunction::Contract((addr, f, _)) => { assert_eq!(addr, &t.v.address); assert_eq!(f, &Symbol::new(&t.env, "rescue")); }
        _ => panic!("expected a contract call"),
    }
}

#[test]
fn rescue_publishes_proposed_and_rescue_events() {
    use soroban_sdk::{testutils::Events, vec, IntoVal, Val, Vec as SVec};
    let t = setup();
    let other = sibling(&t);
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    let id = t.v.rescue(&t.o[2], &other, &5, &salt(&t.env, 44));
    let ready = t.env.ledger().timestamp() + DAY;
    let ev = t.env.events().all().filter_by_contract(&t.v.address);
    let t1: SVec<Val> = (symbol_short!("proposed"), id.clone()).into_val(&t.env);
    let t2: SVec<Val> = (symbol_short!("rescue"), id.clone()).into_val(&t.env);
    assert_eq!(ev, vec![&t.env,
        (t.v.address.clone(), t1, (other.clone(), 5i128, ready).into_val(&t.env)),
        (t.v.address.clone(), t2, t.o[2].clone().into_val(&t.env)),
    ]);
}

#[test]
#[should_panic(expected = "target vault not healthy")]
fn rescue_into_a_vault_with_one_healthy_owner_is_refused() {
    let t = setup();
    let other = sibling(&t);
    let theirs = ReserveVaultClient::new(&t.env, &other).owners();
    t.reg.declare(&theirs.get(0).unwrap());
    assert_eq!(ReserveVaultClient::new(&t.env, &other).healthy_owners(), 2);
    t.reg.declare(&theirs.get(1).unwrap());
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    t.v.rescue(&t.o[2], &other, &1, &salt(&t.env, 50));
}

#[test]
fn rescue_into_a_vault_with_two_healthy_owners_is_accepted() {
    let t = setup();
    let other = sibling(&t);
    let theirs = ReserveVaultClient::new(&t.env, &other).owners();
    t.reg.declare(&theirs.get(0).unwrap());
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    t.v.rescue(&t.o[2], &other, &1, &salt(&t.env, 51));
}

#[test]
fn a_rescue_whose_target_turns_unhealthy_during_the_delay_is_not_paid() {
    let t = setup();
    let other = sibling(&t);
    let theirs = ReserveVaultClient::new(&t.env, &other).owners();
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    let id = t.v.rescue(&t.o[2], &other, &5, &salt(&t.env, 52));
    t.reg.declare(&theirs.get(0).unwrap());
    t.reg.declare(&theirs.get(1).unwrap());
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(t.v.try_execute(&id).is_err());
    assert_eq!(t.tok.balance(&other), 0);
    // It can still be cancelled, and then it is spent for good.
    t.v.cancel(&t.o[2], &id);
    assert!(t.v.spent(&id));
}

#[test]
fn an_ordinary_transfer_is_not_held_back_by_the_target_health_check() {
    // propose to a destination that is no contract at all still executes.
    let t = setup();
    let id = t.v.propose(&t.o[0], &t.o[1], &t.hot, &7, &salt(&t.env, 53));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    t.v.execute(&id);
    assert_eq!(t.tok.balance(&t.hot), 7);
}

// ---- admin_rescue: every owner declared, the admin multisig is the way out ----

fn strand(t: &T) { for o in &t.o { t.reg.declare(o); } }

#[test]
fn the_admin_rescues_a_vault_with_no_healthy_owner_after_the_delay() {
    let t = setup();
    let other = sibling(&t);
    strand(&t);
    assert_eq!(t.v.healthy_owners(), 0);
    let s = salt(&t.env, 60);
    let id = t.v.admin_rescue(&t.g, &other, &1_000, &s);
    assert_eq!(id, t.v.transfer_id(&other, &1_000, &s));
    assert_eq!(t.v.pending(&id).unwrap().ready_at, t.env.ledger().timestamp() + DAY);
    assert!(t.v.try_execute(&id).is_err());
    assert_eq!(t.tok.balance(&other), 0);
    t.env.ledger().with_mut(|l| l.timestamp += DAY - 1);
    assert!(t.v.try_execute(&id).is_err());
    t.env.ledger().with_mut(|l| l.timestamp += 1);
    t.v.execute(&id);
    assert_eq!(t.tok.balance(&other), 1_000);
    assert!(t.v.spent(&id));
}

#[test]
#[should_panic(expected = "not stranded")]
fn admin_rescue_is_refused_while_one_owner_is_healthy() {
    let t = setup();
    let other = sibling(&t);
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    t.v.admin_rescue(&t.g, &other, &1, &salt(&t.env, 61));
}

#[test]
#[should_panic(expected = "not stranded")]
fn admin_rescue_is_refused_while_all_owners_are_healthy() {
    let t = setup();
    let other = sibling(&t);
    t.v.admin_rescue(&t.g, &other, &1, &salt(&t.env, 62));
}

#[test]
fn admin_rescue_needs_the_admins_and_the_guardians_own_auth() {
    use soroban_sdk::{testutils::{MockAuth, MockAuthInvoke}, IntoVal};
    let t = setup();
    let other = sibling(&t);
    strand(&t);
    let s = salt(&t.env, 63);
    t.env.set_auths(&[]);
    let id = t.v.transfer_id(&other, &5, &s);
    let call = |who: &[&Address]| {
        let invoke = MockAuthInvoke { contract: &t.v.address, fn_name: "admin_rescue", args: (t.g.clone(), other.clone(), 5i128, s.clone()).into_val(&t.env), sub_invokes: &[] };
        match who {
            [a] => t.v.mock_auths(&[MockAuth { address: a, invoke: &invoke }]).try_admin_rescue(&t.g, &other, &5, &s),
            [a, b] => t.v.mock_auths(&[MockAuth { address: a, invoke: &invoke }, MockAuth { address: b, invoke: &invoke }]).try_admin_rescue(&t.g, &other, &5, &s),
            _ => unreachable!(),
        }
    };
    // The admin alone, the guardian alone, an owner or a stranger in the admin's place: refused.
    assert!(call(&[&t.admin]).is_err());
    assert!(call(&[&t.g]).is_err());
    assert!(call(&[&t.o[2], &t.g]).is_err());
    assert!(call(&[&Address::generate(&t.env), &t.g]).is_err());
    // Another address's auth does not stand in for the named guardian's.
    assert!(call(&[&t.admin, &Address::generate(&t.env)]).is_err());
    assert!(t.v.pending(&id).is_none());
    assert!(call(&[&t.admin, &t.g]).is_ok());
    assert!(t.v.pending(&id).is_some());
}

#[test]
fn the_guardians_auth_binds_this_vault_and_these_exact_arguments() {
    use soroban_sdk::{testutils::{MockAuth, MockAuthInvoke}, IntoVal};
    let t = setup();
    let other = sibling(&t);
    let elsewhere = sibling(&t);
    strand(&t);
    let s = salt(&t.env, 73);
    t.env.set_auths(&[]);
    // The admin authorises the real call; the guardian's auth is for another amount, salt, target, contract or function: refused.
    let try_with = |fn_name: &'static str, contract: &Address, to: &Address, amount: i128, salt: &BytesN<32>| {
        let invoke = MockAuthInvoke { contract, fn_name, args: (t.g.clone(), to.clone(), amount, salt.clone()).into_val(&t.env), sub_invokes: &[] };
        let real = MockAuthInvoke { contract: &t.v.address, fn_name: "admin_rescue", args: (t.g.clone(), other.clone(), 5i128, s.clone()).into_val(&t.env), sub_invokes: &[] };
        t.v.mock_auths(&[MockAuth { address: &t.admin, invoke: &real }, MockAuth { address: &t.g, invoke: &invoke }])
            .try_admin_rescue(&t.g, &other, &5, &s)
    };
    assert!(try_with("admin_rescue", &t.v.address, &other, 6, &s).is_err());
    assert!(try_with("admin_rescue", &t.v.address, &other, 5, &salt(&t.env, 74)).is_err());
    assert!(try_with("admin_rescue", &t.v.address, &elsewhere, 5, &s).is_err());
    assert!(try_with("admin_rescue", &t.reg.address, &other, 5, &s).is_err());
    assert!(try_with("rescue", &t.v.address, &other, 5, &s).is_err());
    assert!(t.v.pending(&t.v.transfer_id(&other, &5, &s)).is_none());
    assert!(try_with("admin_rescue", &t.v.address, &other, 5, &s).is_ok());
}

#[test]
fn the_admin_rescue_auths_are_the_admins_and_the_guardians_own_calls() {
    use soroban_sdk::{testutils::AuthorizedFunction, Symbol};
    let t = setup();
    let other = sibling(&t);
    strand(&t);
    t.v.admin_rescue(&t.g, &other, &5, &salt(&t.env, 64));
    let auths = t.env.auths();
    assert_eq!(auths.len(), 2);
    let who = soroban_sdk::vec![&t.env, auths[0].0.clone(), auths[1].0.clone()];
    assert!(who.contains(&t.admin) && who.contains(&t.g));
    for (_, inv) in auths.iter() {
        match &inv.function {
            AuthorizedFunction::Contract((addr, f, _)) => { assert_eq!(addr, &t.v.address); assert_eq!(f, &Symbol::new(&t.env, "admin_rescue")); }
            _ => panic!("expected a contract call"),
        }
    }
}

#[test]
#[should_panic(expected = "not a senior guardian")]
fn admin_rescue_is_refused_for_a_guardian_who_is_not_senior() {
    let t = setup();
    let other = sibling(&t);
    strand(&t);
    // A fresh or declared guardian, or a stranger: the registry does not call it senior.
    t.v.admin_rescue(&Address::generate(&t.env), &other, &5, &salt(&t.env, 75));
}

#[test]
fn a_refused_admin_rescue_for_want_of_a_senior_guardian_queues_nothing() {
    let t = setup();
    let other = sibling(&t);
    strand(&t);
    let s = salt(&t.env, 76);
    assert!(t.v.try_admin_rescue(&Address::generate(&t.env), &other, &5, &s).is_err());
    assert!(t.v.pending(&t.v.transfer_id(&other, &5, &s)).is_none());
}

#[test]
#[should_panic(expected = "target vault not healthy")]
fn admin_rescue_into_an_unhealthy_vault_is_refused() {
    let t = setup();
    let other = sibling(&t);
    let theirs = ReserveVaultClient::new(&t.env, &other).owners();
    t.reg.declare(&theirs.get(0).unwrap());
    t.reg.declare(&theirs.get(1).unwrap());
    strand(&t);
    t.v.admin_rescue(&t.g, &other, &1, &salt(&t.env, 65));
}

#[test]
#[should_panic(expected = "not a vault")]
fn admin_rescue_to_a_plain_destination_is_refused() {
    let t = setup();
    strand(&t);
    t.v.admin_rescue(&t.g, &t.hot, &1, &salt(&t.env, 66));
}

#[test]
#[should_panic(expected = "not a vault")]
fn admin_rescue_to_itself_is_refused() {
    let t = setup();
    t.reg.list_vault(&t.v.address);
    strand(&t);
    t.v.admin_rescue(&t.g, &t.v.address, &1, &salt(&t.env, 67));
}

#[test]
#[should_panic(expected = "zero amount")]
fn a_zero_admin_rescue_is_refused() {
    let t = setup();
    let other = sibling(&t);
    strand(&t);
    t.v.admin_rescue(&t.g, &other, &0, &salt(&t.env, 68));
}

#[test]
fn an_admin_rescue_target_declared_or_unhealthy_during_the_delay_is_not_paid() {
    let t = setup();
    strand(&t);
    // declared during the delay
    let a = sibling(&t);
    let id = t.v.admin_rescue(&t.g, &a, &5, &salt(&t.env, 69));
    t.reg.declare(&a);
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(t.v.try_execute(&id).is_err());
    // owners declared during the delay
    let b = sibling(&t);
    let theirs = ReserveVaultClient::new(&t.env, &b).owners();
    let id2 = t.v.admin_rescue(&t.g, &b, &5, &salt(&t.env, 70));
    t.reg.declare(&theirs.get(0).unwrap());
    t.reg.declare(&theirs.get(1).unwrap());
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(t.v.try_execute(&id2).is_err());
    assert_eq!(t.tok.balance(&b), 0);
}

#[test]
fn admin_rescue_publishes_proposed_rescue_and_cosigned_events() {
    use soroban_sdk::{testutils::Events, vec, IntoVal, Val, Vec as SVec};
    let t = setup();
    let other = sibling(&t);
    strand(&t);
    let id = t.v.admin_rescue(&t.g, &other, &5, &salt(&t.env, 71));
    let ready = t.env.ledger().timestamp() + DAY;
    let ev = t.env.events().all().filter_by_contract(&t.v.address);
    let t1: SVec<Val> = (symbol_short!("proposed"), id.clone()).into_val(&t.env);
    let t2: SVec<Val> = (symbol_short!("rescue"), id.clone()).into_val(&t.env);
    let t3: SVec<Val> = (symbol_short!("cosigned"), id.clone()).into_val(&t.env);
    assert_eq!(ev, vec![&t.env,
        (t.v.address.clone(), t1, (other.clone(), 5i128, ready).into_val(&t.env)),
        (t.v.address.clone(), t2, t.admin.clone().into_val(&t.env)),
        (t.v.address.clone(), t3, t.g.clone().into_val(&t.env)),
    ]);
}

#[test]
fn an_admin_rescue_id_cannot_be_reused() {
    let t = setup();
    let other = sibling(&t);
    strand(&t);
    let s = salt(&t.env, 72);
    t.v.admin_rescue(&t.g, &other, &5, &s);
    assert!(t.v.try_admin_rescue(&t.g, &other, &5, &s).is_err());
}

// ---- a vetoed rescue target: one guardian (or the admin) stops every rescue into it, and nothing else ----

#[test]
#[should_panic(expected = "rescue target vetoed")]
fn an_owners_rescue_into_a_vetoed_vault_is_refused() {
    let t = setup();
    let other = sibling(&t);
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    t.reg.veto(&other);
    t.v.rescue(&t.o[2], &other, &1_000, &salt(&t.env, 80));
}

#[test]
#[should_panic(expected = "rescue target vetoed")]
fn an_admin_rescue_into_a_vetoed_vault_is_refused() {
    let t = setup();
    let other = sibling(&t);
    strand(&t);
    t.reg.veto(&other);
    t.v.admin_rescue(&t.g, &other, &1_000, &salt(&t.env, 81));
}

#[test]
#[should_panic(expected = "rescue target vetoed")]
fn a_rescue_queued_before_the_veto_is_refused_at_execute() {
    let t = setup();
    let other = sibling(&t);
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    let id = t.v.rescue(&t.o[2], &other, &1_000, &salt(&t.env, 82));
    t.reg.veto(&other);
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    t.v.execute(&id);
}

#[test]
#[should_panic(expected = "rescue target vetoed")]
fn an_admin_rescue_queued_before_the_veto_is_refused_at_execute() {
    let t = setup();
    let other = sibling(&t);
    strand(&t);
    let id = t.v.admin_rescue(&t.g, &other, &1_000, &salt(&t.env, 83));
    t.reg.veto(&other);
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    t.v.execute(&id);
}

#[test]
fn a_refused_vetoed_rescue_leaves_the_balance_where_it_was() {
    let t = setup();
    let other = sibling(&t);
    strand(&t);
    let id = t.v.admin_rescue(&t.g, &other, &1_000, &salt(&t.env, 84));
    t.reg.veto(&other);
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(t.v.try_execute(&id).is_err());
    assert!(t.v.pending(&id).is_some());
    assert!(!t.v.spent(&id));
    assert_eq!(t.tok.balance(&other), 0);
    assert_eq!(t.tok.balance(&t.v.address), 1_000);
}

#[test]
fn an_ordinary_transfer_into_a_vetoed_vault_still_runs_even_if_proposed_before_the_veto() {
    let t = setup();
    let other = sibling(&t);
    let before = t.v.propose(&t.o[0], &t.o[1], &other, &300, &salt(&t.env, 85));
    t.reg.veto(&other);
    let after = t.v.propose(&t.o[1], &t.o[2], &other, &200, &salt(&t.env, 86));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    t.v.execute(&before);
    t.v.execute(&after);
    assert_eq!(t.tok.balance(&other), 500);
}

#[test]
fn a_veto_on_one_vault_leaves_rescues_into_another_open() {
    let t = setup();
    let vetoed = sibling(&t);
    let other = sibling(&t);
    t.reg.declare(&t.o[0]);
    t.reg.declare(&t.o[1]);
    t.reg.veto(&vetoed);
    let id = t.v.rescue(&t.o[2], &other, &1_000, &salt(&t.env, 87));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    t.v.execute(&id);
    assert_eq!(t.tok.balance(&other), 1_000);
}
