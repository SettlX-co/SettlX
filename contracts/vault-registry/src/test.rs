#![cfg(test)]
use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke},
    token, Address, Bytes, BytesN, Env, IntoVal,
};

mod vault {
    soroban_sdk::contractimport!(file = "../target/wasm32v1-none/release/reserve_vault.wasm");
}

const DAY: u64 = 86_400;
/// The guardian-removal delay of every `setup` registry: the deploy script's default, 14 days.
const REMOVAL: u64 = 14 * DAY;

struct T { env: Env, reg: VaultRegistryClient<'static>, token: Address, hot: Address, cosigner: Address, cold: Address, creator: Address, admin: Address }

fn testnet(env: &Env) {
    let h = env.crypto().sha256(&Bytes::from_slice(env, TESTNET_PASSPHRASE.as_bytes()));
    env.ledger().set_network_id(h.to_array());
}

fn setup(delay: u64) -> T {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let hot = Address::generate(&env);
    let cosigner = Address::generate(&env);
    let cold = Address::generate(&env);
    let creator = Address::generate(&env);
    let wasm = env.deployer().upload_contract_wasm(vault::WASM);
    let id = env.register(VaultRegistry, (admin.clone(), delay, REMOVAL, wasm, sac.address(), cosigner.clone(), cold.clone(), hot.clone()));
    let reg = VaultRegistryClient::new(&env, &id);
    reg.add_creator(&creator);
    T { env, reg, token: sac.address(), hot, cosigner, cold, creator, admin }
}

fn salt(t: &T, n: u8) -> BytesN<32> { BytesN::from_array(&t.env, &[n; 32]) }

#[test]
fn hot_wallet_is_listed_at_once_and_a_new_vault_waits_the_delay() {
    let t = setup(DAY);
    assert!(t.reg.is_destination(&t.hot));
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &BytesN::from_array(&t.env, &[1; 32]));
    assert!(!t.reg.is_vault(&v));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(t.reg.is_vault(&v));
    assert!(t.reg.from_registry(&v));
}

#[test]
fn a_created_vault_is_owned_by_owner0_cosigner_cold() {
    let t = setup(DAY);
    let owner0 = Address::generate(&t.env);
    let v = t.reg.create_vault(&t.creator, &owner0, &BytesN::from_array(&t.env, &[2; 32]));
    let owners = vault::Client::new(&t.env, &v).owners();
    assert_eq!(owners, soroban_sdk::vec![&t.env, owner0, t.cosigner.clone(), t.cold.clone()]);
}

#[test]
#[should_panic(expected = "not a creator")]
fn only_a_creator_may_create() {
    let t = setup(DAY);
    let stranger = Address::generate(&t.env);
    t.reg.create_vault(&stranger, &stranger, &BytesN::from_array(&t.env, &[3; 32]));
}

#[test]
#[should_panic(expected = "delay below one day")]
fn refuses_a_short_delay_off_testnet() {
    setup(60);
}

#[test]
fn testnet_may_run_a_short_delay() {
    let env = Env::default();
    testnet(&env);
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let wasm = env.deployer().upload_contract_wasm(vault::WASM);
    let id = env.register(VaultRegistry, (admin.clone(), 60u64, 180u64, wasm, sac.address(), Address::generate(&env), Address::generate(&env), Address::generate(&env)));
    let reg = VaultRegistryClient::new(&env, &id);
    assert_eq!(reg.delay(), 60);
    assert_eq!(reg.guardian_removal_delay(), 180);
}

#[test]
fn a_two_guardian_declaration_is_final_and_unlists() {
    let t = setup(DAY);
    let (g1, g2) = two_guardians(&t);
    t.reg.declare_compromised(&g1, &t.hot);
    assert!(!t.reg.is_compromised(&t.hot));
    t.reg.declare_compromised(&g2, &t.hot);
    assert!(t.reg.is_compromised(&t.hot));
    assert!(!t.reg.is_destination(&t.hot));
}

#[test]
#[should_panic(expected = "not a guardian")]
fn a_stranger_cannot_declare() {
    let t = setup(DAY);
    let s = Address::generate(&t.env);
    t.reg.declare_compromised(&s, &t.hot);
}

#[test]
#[should_panic(expected = "vault not empty")]
fn retire_refuses_a_vault_with_money() {
    let t = setup(DAY);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &BytesN::from_array(&t.env, &[4; 32]));
    token::StellarAssetClient::new(&t.env, &t.token).mint(&v, &5);
    t.reg.retire_vault(&t.creator, &v);
}

#[test]
fn retire_unlists_an_empty_vault() {
    let t = setup(DAY);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &BytesN::from_array(&t.env, &[5; 32]));
    t.reg.retire_vault(&t.creator, &v);
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(!t.reg.is_vault(&v));
    let _ = &t.admin;
}

// ---- additions beyond the brief: the security properties ----

#[test]
#[should_panic(expected = "address is compromised")]
fn a_declared_address_can_never_be_announced_again() {
    let t = setup(DAY);
    let x = Address::generate(&t.env);
    t.reg.declare_compromised(&t.admin, &x);
    t.reg.announce(&x, &KIND_HOT);
}

#[test]
fn a_declared_address_is_unlisted_and_compromised() {
    let t = setup(DAY);
    let x = Address::generate(&t.env);
    t.reg.announce(&x, &KIND_HOT);
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(t.reg.is_destination(&x));
    t.reg.declare_compromised(&t.admin, &x);
    assert!(!t.reg.is_destination(&x));
    assert!(t.reg.is_compromised(&x));
    assert_eq!(t.reg.kind_of(&x), 0);
}

#[test]
fn an_announced_address_waits_the_delay_and_a_hot_one_is_not_a_vault() {
    let t = setup(DAY);
    let x = Address::generate(&t.env);
    t.reg.announce(&x, &KIND_HOT);
    assert!(!t.reg.is_destination(&x));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(t.reg.is_destination(&x));
    assert!(!t.reg.is_vault(&x));
    assert_eq!(t.reg.kind_of(&x), KIND_HOT);
}

#[test]
#[should_panic(expected = "already listed")]
fn listing_twice_is_refused() {
    let t = setup(DAY);
    t.reg.announce(&t.hot, &KIND_HOT);
}

#[test]
#[should_panic(expected = "unknown kind")]
fn an_unknown_kind_is_refused() {
    let t = setup(DAY);
    t.reg.announce(&Address::generate(&t.env), &9);
}

#[test]
fn remove_unlists_at_once() {
    let t = setup(DAY);
    assert!(t.reg.is_destination(&t.hot));
    t.reg.remove(&t.hot);
    assert!(!t.reg.is_destination(&t.hot));
}

#[test]
fn a_removed_address_waits_the_delay_again_when_relisted() {
    let t = setup(DAY);
    t.reg.remove(&t.hot);
    t.reg.announce(&t.hot, &KIND_HOT);
    assert!(!t.reg.is_destination(&t.hot));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(t.reg.is_destination(&t.hot));
}

#[test]
fn the_admin_may_declare_too() {
    let t = setup(DAY);
    t.reg.declare_compromised(&t.admin, &t.hot);
    assert!(t.reg.is_compromised(&t.hot));
    assert!(!t.reg.is_destination(&t.hot));
}

#[test]
#[should_panic(expected = "not a guardian")]
fn a_removed_guardian_can_no_longer_declare() {
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    assert!(t.reg.is_guardian(&g));
    t.reg.remove_guardian(&g);
    t.env.ledger().with_mut(|l| l.timestamp += REMOVAL);
    t.reg.finalize_guardian_removal(&g);
    assert!(!t.reg.is_guardian(&g));
    t.reg.declare_compromised(&g, &t.hot);
}

#[test]
#[should_panic(expected = "not from this registry")]
fn the_admin_cannot_announce_a_stranger_as_a_vault() {
    let t = setup(DAY);
    t.reg.announce(&Address::generate(&t.env), &KIND_VAULT);
}

#[test]
fn a_retired_registry_vault_may_be_announced_again_as_a_vault() {
    let t = setup(DAY);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 14));
    t.reg.retire_vault(&t.creator, &v);
    t.reg.announce(&v, &KIND_VAULT);
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(t.reg.is_vault(&v));
}

#[test]
fn only_registry_built_addresses_are_vault_kind() {
    let t = setup(DAY);
    assert!(!t.reg.from_registry(&t.hot));
    assert_eq!(t.reg.kind_of(&t.hot), KIND_HOT);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 15));
    assert_eq!(t.reg.kind_of(&v), KIND_VAULT);
}

#[test]
fn a_declared_vault_is_unlisted_and_cannot_return() {
    let t = setup(DAY);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 16));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    t.reg.declare_compromised(&t.admin, &v);
    assert!(!t.reg.is_destination(&v));
    assert!(t.reg.try_announce(&v, &KIND_VAULT).is_err());
}

#[test]
#[should_panic(expected = "not from this registry")]
fn retire_refuses_a_vault_not_built_here() {
    let t = setup(DAY);
    t.reg.retire_vault(&t.creator, &t.hot);
}

#[test]
#[should_panic(expected = "not a creator")]
fn only_a_creator_may_retire() {
    let t = setup(DAY);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 6));
    t.reg.retire_vault(&Address::generate(&t.env), &v);
}

#[test]
fn set_keys_applies_to_vaults_created_afterwards_only() {
    let t = setup(DAY);
    let before = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 7));
    let (c2, k2) = (Address::generate(&t.env), Address::generate(&t.env));
    t.reg.set_keys(&c2, &k2);
    assert_eq!(t.reg.keys(), (c2.clone(), k2.clone()));
    let o = Address::generate(&t.env);
    let after = t.reg.create_vault(&t.creator, &o, &salt(&t, 8));
    assert_eq!(vault::Client::new(&t.env, &after).owners(), soroban_sdk::vec![&t.env, o, c2, k2]);
    let old = vault::Client::new(&t.env, &before).owners();
    assert_eq!(old.get(1).unwrap(), t.cosigner);
    assert_eq!(old.get(2).unwrap(), t.cold);
}

#[test]
fn a_created_vault_trusts_this_registry() {
    let t = setup(DAY);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 9));
    assert_eq!(vault::Client::new(&t.env, &v).registry(), t.reg.address);
    assert_eq!(t.reg.delay(), DAY);
    assert_eq!(t.reg.admin(), t.admin);
}

#[test]
fn a_vault_is_born_unlisted_for_the_whole_delay() {
    let t = setup(DAY);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 12));
    t.env.ledger().with_mut(|l| l.timestamp += DAY - 1);
    assert!(!t.reg.is_destination(&v));
    t.env.ledger().with_mut(|l| l.timestamp += 1);
    assert!(t.reg.is_destination(&v));
}

// The default test network id is not the testnet's, so the floor applies;
// setting the testnet passphrase hash (see testnet_may_run_a_short_delay)
// lifts exactly that floor, and one second under it is still refused here.
#[test]
#[should_panic(expected = "delay below one day")]
fn one_second_under_the_floor_is_refused_off_testnet() {
    setup(DAY - 1);
}

// Auth: when only a stranger authorises, admin-gated and creator-gated calls fail.
#[test]
fn gated_calls_fail_without_the_right_auth() {
    let t = setup(DAY);
    let (env, reg, id) = (&t.env, &t.reg, t.reg.address.clone());
    let x = Address::generate(env);
    let stranger = Address::generate(env);
    let s = salt(&t, 13);
    env.set_auths(&[]);

    // Positive control: the same mocking with the admin's auth does succeed.
    let ok = reg
        .mock_auths(&[MockAuth { address: &t.admin, invoke: &MockAuthInvoke { contract: &id, fn_name: "announce", args: (x.clone(), KIND_HOT).into_val(env), sub_invokes: &[] } }])
        .try_announce(&x, &KIND_HOT);
    assert!(ok.is_ok());
    let x = Address::generate(env);

    macro_rules! only_stranger {
        ($name:literal, $args:expr, $m:ident($($a:expr),*)) => {{
            let r = reg
                .mock_auths(&[MockAuth { address: &stranger, invoke: &MockAuthInvoke { contract: &id, fn_name: $name, args: $args.into_val(env), sub_invokes: &[] } }])
                .$m($($a),*);
            assert!(r.is_err(), $name);
        }};
    }
    only_stranger!("announce", (x.clone(), KIND_HOT), try_announce(&x, &KIND_HOT));
    only_stranger!("remove", (x.clone(),), try_remove(&x));
    only_stranger!("add_creator", (x.clone(),), try_add_creator(&x));
    only_stranger!("add_guardian", (x.clone(),), try_add_guardian(&x));
    only_stranger!("remove_guardian", (x.clone(),), try_remove_guardian(&x));
    only_stranger!("set_keys", (x.clone(), x.clone()), try_set_keys(&x, &x));
    // Impersonating a real creator: the creator's own auth is absent.
    only_stranger!("create_vault", (t.creator.clone(), x.clone(), s.clone()), try_create_vault(&t.creator, &x, &s));
    // Impersonating a guardian/admin on declare.
    only_stranger!("declare_compromised", (t.admin.clone(), t.hot.clone()), try_declare_compromised(&t.admin, &t.hot));
    assert!(!t.reg.is_compromised(&t.hot));
    assert!(t.reg.is_destination(&t.hot));
}

// ---- fix round 1: revoking a creator, and events on configuration changes ----

#[test]
#[should_panic(expected = "not a creator")]
fn a_removed_creator_can_no_longer_create() {
    let t = setup(DAY);
    t.reg.remove_creator(&t.creator);
    t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 20));
}

#[test]
#[should_panic(expected = "not a creator")]
fn a_removed_creator_can_no_longer_retire() {
    let t = setup(DAY);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 21));
    t.reg.remove_creator(&t.creator);
    t.reg.retire_vault(&t.creator, &v);
}

#[test]
#[should_panic(expected = "creator is compromised")]
fn a_compromised_creator_can_no_longer_create() {
    let t = setup(DAY);
    t.reg.declare_compromised(&t.admin, &t.creator);
    t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 22));
}

#[test]
#[should_panic(expected = "creator is compromised")]
fn a_compromised_creator_can_no_longer_retire() {
    let t = setup(DAY);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 23));
    t.reg.declare_compromised(&t.admin, &t.creator);
    t.reg.retire_vault(&t.creator, &v);
}

#[test]
#[should_panic(expected = "owner is compromised")]
fn a_vault_cannot_be_created_for_a_compromised_owner() {
    let t = setup(DAY);
    let o = Address::generate(&t.env);
    t.reg.declare_compromised(&t.admin, &o);
    t.reg.create_vault(&t.creator, &o, &salt(&t, 24));
}

#[test]
fn only_the_admin_may_remove_a_creator() {
    let t = setup(DAY);
    let (env, id) = (&t.env, t.reg.address.clone());
    let stranger = Address::generate(env);
    env.set_auths(&[]);
    let r = t.reg
        .mock_auths(&[MockAuth { address: &stranger, invoke: &MockAuthInvoke { contract: &id, fn_name: "remove_creator", args: (t.creator.clone(),).into_val(env), sub_invokes: &[] } }])
        .try_remove_creator(&t.creator);
    assert!(r.is_err());
    t.reg.mock_auths(&[MockAuth { address: &t.admin, invoke: &MockAuthInvoke { contract: &id, fn_name: "remove_creator", args: (t.creator.clone(),).into_val(env), sub_invokes: &[] } }])
        .remove_creator(&t.creator);
}

#[test]
fn every_configuration_change_publishes_an_event() {
    use soroban_sdk::{symbol_short, testutils::Events, vec, Val, Vec as SVec};
    let t = setup(DAY);
    let id = t.reg.address.clone();
    let who = Address::generate(&t.env);
    let (c2, k2) = (Address::generate(&t.env), Address::generate(&t.env));

    let expect = |topics: SVec<Val>, data: Val| vec![&t.env, (id.clone(), topics, data)];
    let seen = || t.env.events().all().filter_by_contract(&id);

    t.reg.add_creator(&who);
    assert_eq!(seen(), expect((symbol_short!("crt_add"), who.clone()).into_val(&t.env), ().into_val(&t.env)));
    t.reg.remove_creator(&who);
    assert_eq!(seen(), expect((symbol_short!("crt_rm"), who.clone()).into_val(&t.env), ().into_val(&t.env)));
    t.reg.add_guardian(&who);
    assert_eq!(seen(), expect((symbol_short!("grd_add"), who.clone()).into_val(&t.env), ().into_val(&t.env)));
    t.reg.remove_guardian(&who);
    let due = t.env.ledger().timestamp() + REMOVAL;
    assert_eq!(seen(), expect((symbol_short!("grd_rm"), who.clone()).into_val(&t.env), due.into_val(&t.env)));
    t.env.ledger().with_mut(|l| l.timestamp += REMOVAL);
    t.reg.finalize_guardian_removal(&who);
    assert_eq!(seen(), expect((symbol_short!("grd_out"), who.clone()).into_val(&t.env), ().into_val(&t.env)));
    t.reg.set_keys(&c2, &k2);
    assert_eq!(seen(), expect((symbol_short!("keys"),).into_val(&t.env), (c2, k2).into_val(&t.env)));
}

// ---- stamped keys: only the admin declares the shared co-signer and cold key ----

#[test]
fn the_constructor_protects_the_cosigner_and_the_cold_key_and_nothing_else() {
    let t = setup(DAY);
    assert!(t.reg.is_protected(&t.cosigner));
    assert!(t.reg.is_protected(&t.cold));
    assert!(!t.reg.is_protected(&t.hot));
    assert!(!t.reg.is_protected(&Address::generate(&t.env)));
}

#[test]
#[should_panic(expected = "only the admin declares a stamped key")]
fn a_guardian_cannot_declare_the_cosigner() {
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    t.reg.declare_compromised(&g, &t.cosigner);
}

#[test]
#[should_panic(expected = "only the admin declares a stamped key")]
fn a_guardian_cannot_declare_the_cold_key() {
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    t.reg.declare_compromised(&g, &t.cold);
}

#[test]
fn a_refused_guardian_declaration_changes_nothing() {
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    assert!(t.reg.try_declare_compromised(&g, &t.cosigner).is_err());
    assert!(t.reg.try_declare_compromised(&g, &t.cold).is_err());
    assert!(!t.reg.is_compromised(&t.cosigner));
    assert!(!t.reg.is_compromised(&t.cold));
}

#[test]
fn a_stranger_cannot_declare_a_stamped_key_either() {
    let t = setup(DAY);
    assert!(t.reg.try_declare_compromised(&Address::generate(&t.env), &t.cold).is_err());
    assert!(!t.reg.is_compromised(&t.cold));
}

#[test]
fn the_admin_declares_a_stamped_key() {
    let t = setup(DAY);
    t.reg.declare_compromised(&t.admin, &t.cosigner);
    assert!(t.reg.is_compromised(&t.cosigner));
    t.reg.declare_compromised(&t.admin, &t.cold);
    assert!(t.reg.is_compromised(&t.cold));
}

#[test]
fn two_guardians_still_declare_a_destination_or_a_server_key() {
    let t = setup(DAY);
    let (g1, g2) = two_guardians(&t);
    let owner0 = Address::generate(&t.env);
    for g in [&g1, &g2] {
        t.reg.declare_compromised(g, &owner0);
        t.reg.declare_compromised(g, &t.hot);
    }
    assert!(t.reg.is_compromised(&owner0));
    assert!(t.reg.is_compromised(&t.hot));
}


#[test]
fn set_keys_protects_the_new_pair_and_never_unprotects_the_old_one() {
    let t = setup(DAY);
    let (c2, k2) = (Address::generate(&t.env), Address::generate(&t.env));
    assert!(!t.reg.is_protected(&c2));
    t.reg.set_keys(&c2, &k2);
    assert!(t.reg.is_protected(&c2));
    assert!(t.reg.is_protected(&k2));
    assert!(t.reg.is_protected(&t.cosigner));
    assert!(t.reg.is_protected(&t.cold));
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    assert!(t.reg.try_declare_compromised(&g, &c2).is_err());
    assert!(t.reg.try_declare_compromised(&g, &t.cosigner).is_err());
}

#[test]
fn declaring_a_stamped_key_needs_the_admins_own_auth() {
    let t = setup(DAY);
    let (env, id) = (&t.env, t.reg.address.clone());
    let g = Address::generate(env);
    t.reg.add_guardian(&g);
    env.set_auths(&[]);
    // A guardian authorising a call that names the admin as `by` is not enough.
    let r = t.reg
        .mock_auths(&[MockAuth { address: &g, invoke: &MockAuthInvoke { contract: &id, fn_name: "declare_compromised", args: (t.admin.clone(), t.cold.clone()).into_val(env), sub_invokes: &[] } }])
        .try_declare_compromised(&t.admin, &t.cold);
    assert!(r.is_err());
    assert!(!t.reg.is_compromised(&t.cold));
    t.reg
        .mock_auths(&[MockAuth { address: &t.admin, invoke: &MockAuthInvoke { contract: &id, fn_name: "declare_compromised", args: (t.admin.clone(), t.cold.clone()).into_val(env), sub_invokes: &[] } }])
        .declare_compromised(&t.admin, &t.cold);
    assert!(t.reg.is_compromised(&t.cold));
}

/// Two registry vaults, both live, the first holding `held`.
fn two_vaults(t: &T, held: i128) -> (vault::Client<'static>, vault::Client<'static>, Address) {
    let owner0 = Address::generate(&t.env);
    let a = t.reg.create_vault(&t.creator, &owner0, &salt(t, 20));
    let b = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(t, 21));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    token::StellarAssetClient::new(&t.env, &t.token).mint(&a, &held);
    (vault::Client::new(&t.env, &a), vault::Client::new(&t.env, &b), owner0)
}

#[test]
fn a_stranded_vault_is_rescued_into_another_registry_vault_end_to_end() {
    let t = setup(DAY);
    let (a, b, owner0) = two_vaults(&t, 500);
    let (g, g2) = two_guardians(&t);
    // A guardian cannot take the shared keys; the admin can.
    assert!(t.reg.try_declare_compromised(&g, &t.cosigner).is_err());
    t.reg.declare_compromised(&t.admin, &t.cosigner);
    // Two guardians declare the vault's own server key.
    t.reg.declare_compromised(&g, &owner0);
    t.reg.declare_compromised(&g2, &owner0);
    assert_eq!(a.healthy_owners(), 1);

    let s = salt(&t, 22);
    // A compromised key cannot rescue; the healthy cold key can.
    assert!(a.try_rescue(&owner0, &b.address, &500, &s).is_err());
    assert!(a.try_rescue(&t.cosigner, &b.address, &500, &s).is_err());
    // Nowhere but a vault: not the hot wallet.
    assert!(a.try_rescue(&t.cold, &t.hot, &500, &s).is_err());
    let id = a.rescue(&t.cold, &b.address, &500, &s);
    assert!(a.try_execute(&id).is_err());
    t.env.ledger().with_mut(|l| l.timestamp += DAY - 1);
    assert!(a.try_execute(&id).is_err());
    t.env.ledger().with_mut(|l| l.timestamp += 1);
    a.execute(&id);
    let tok = token::Client::new(&t.env, &t.token);
    assert_eq!(tok.balance(&b.address), 500);
    assert_eq!(tok.balance(&a.address), 0);
}

#[test]
fn guardians_alone_cannot_strand_a_vault_so_rescue_stays_closed() {
    let t = setup(DAY);
    let (a, b, owner0) = two_vaults(&t, 500);
    let (g, g2) = two_guardians(&t);
    t.reg.declare_compromised(&g, &owner0);
    t.reg.declare_compromised(&g2, &owner0);
    for x in [&g, &g2] {
        assert!(t.reg.try_declare_compromised(x, &t.cosigner).is_err());
        assert!(t.reg.try_declare_compromised(x, &t.cold).is_err());
    }
    assert_eq!(a.healthy_owners(), 2);
    // Neither the healthy owners nor the declared one can rescue.
    assert!(a.try_rescue(&t.cold, &b.address, &500, &salt(&t, 23)).is_err());
    assert!(a.try_rescue(&t.cosigner, &b.address, &500, &salt(&t, 23)).is_err());
    assert!(a.try_rescue(&owner0, &b.address, &500, &salt(&t, 23)).is_err());
}

#[test]
fn a_rescue_into_a_vault_not_yet_live_is_refused() {
    let t = setup(DAY);
    let (a, _b, owner0) = two_vaults(&t, 500);
    let fresh = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 24));
    t.reg.declare_compromised(&t.admin, &t.cosigner);
    t.reg.declare_compromised(&t.admin, &owner0);
    assert!(a.try_rescue(&t.cold, &fresh, &500, &salt(&t, 25)).is_err());
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    a.rescue(&t.cold, &fresh, &500, &salt(&t, 25));
}

#[test]
fn a_rescue_into_a_vault_with_no_usable_owner_is_refused_end_to_end() {
    let t = setup(DAY);
    let (a, b, owner0) = two_vaults(&t, 500);
    let (g, g2) = two_guardians(&t);
    t.reg.declare_compromised(&t.admin, &t.cosigner);
    t.reg.declare_compromised(&g, &owner0);
    t.reg.declare_compromised(&g2, &owner0);
    // b's own server key is declared too: with the cosigner gone it has one
    // healthy owner (cold), so it is no place to park a stranded balance.
    let b_owner0 = b.owners().get(0).unwrap();
    t.reg.declare_compromised(&g, &b_owner0);
    t.reg.declare_compromised(&g2, &b_owner0);
    assert_eq!(b.healthy_owners(), 1);
    assert!(a.try_rescue(&t.cold, &b.address, &500, &salt(&t, 26)).is_err());
}

// ---- a declared key cannot be (re)stamped into new vaults ----

#[test]
#[should_panic(expected = "key is compromised")]
fn set_keys_refuses_a_declared_cosigner() {
    let t = setup(DAY);
    let (c2, k2) = (Address::generate(&t.env), Address::generate(&t.env));
    let (g1, g2) = two_guardians(&t);
    // announced rotation, declared by two guardians before it ran
    t.reg.declare_compromised(&g1, &c2);
    t.reg.declare_compromised(&g2, &c2);
    t.reg.set_keys(&c2, &k2);
}

#[test]
fn set_keys_refuses_either_declared_key_and_changes_nothing() {
    let t = setup(DAY);
    let (c2, k2) = (Address::generate(&t.env), Address::generate(&t.env));
    t.reg.declare_compromised(&t.admin, &k2);
    assert!(t.reg.try_set_keys(&c2, &k2).is_err());
    assert_eq!(t.reg.keys(), (t.cosigner.clone(), t.cold.clone()));
    assert!(!t.reg.is_protected(&c2));
}

#[test]
#[should_panic(expected = "key is compromised")]
fn a_vault_cannot_be_created_while_the_configured_cosigner_is_declared() {
    let t = setup(DAY);
    t.reg.declare_compromised(&t.admin, &t.cosigner);
    t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 30));
}

#[test]
fn a_vault_cannot_be_created_while_the_configured_cold_key_is_declared_until_keys_are_rotated() {
    let t = setup(DAY);
    t.reg.declare_compromised(&t.admin, &t.cold);
    assert!(t.reg.try_create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 31)).is_err());
    let (c2, k2) = (Address::generate(&t.env), Address::generate(&t.env));
    t.reg.set_keys(&c2, &k2);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 31));
    assert_eq!(vault::Client::new(&t.env, &v).healthy_owners(), 3);
}

// ---- admin_rescue end to end ----

#[test]
fn the_admin_rescues_a_vault_whose_three_owners_are_all_declared() {
    let t = setup(DAY);
    let (g, g2) = two_guardians(&t);
    let (a, _b, owner0) = two_vaults(&t, 500);
    // Admin declares both stamped keys, then rotates to a fresh pair.
    t.reg.declare_compromised(&t.admin, &t.cosigner);
    t.reg.declare_compromised(&t.admin, &t.cold);
    let (c2, k2) = (Address::generate(&t.env), Address::generate(&t.env));
    t.reg.set_keys(&c2, &k2);
    // Two guardians declare the stranded vault's own key before it rescues.
    t.reg.declare_compromised(&g, &owner0);
    t.reg.declare_compromised(&g2, &owner0);
    assert_eq!(a.healthy_owners(), 0);
    let healthy = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 40));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    let h = vault::Client::new(&t.env, &healthy);
    assert_eq!(h.healthy_owners(), 3);

    // No owner can act; the admin can.
    let s = salt(&t, 41);
    assert!(a.try_rescue(&owner0, &h.address, &500, &s).is_err());
    assert!(a.try_rescue(&t.cold, &h.address, &500, &s).is_err());
    assert!(t.reg.is_senior_guardian(&g));
    let id = a.admin_rescue(&g, &h.address, &500, &s);
    assert!(a.try_execute(&id).is_err());
    t.env.ledger().with_mut(|l| l.timestamp += DAY - 1);
    assert!(a.try_execute(&id).is_err());
    let tok = token::Client::new(&t.env, &t.token);
    assert_eq!(tok.balance(&h.address), 0);
    t.env.ledger().with_mut(|l| l.timestamp += 1);
    a.execute(&id);
    assert_eq!(tok.balance(&h.address), 500);
    assert_eq!(tok.balance(&a.address), 0);
}

#[test]
fn admin_rescue_is_closed_while_any_owner_is_healthy() {
    let t = setup(DAY);
    let (g, g2) = two_guardians(&t);
    let (a, b, owner0) = two_vaults(&t, 500);
    assert!(t.reg.is_senior_guardian(&g));
    t.reg.declare_compromised(&g, &owner0);
    t.reg.declare_compromised(&g2, &owner0);
    // cosigner and cold healthy: not stranded
    assert!(a.try_admin_rescue(&g, &b.address, &500, &salt(&t, 42)).is_err());
    t.reg.declare_compromised(&t.admin, &t.cosigner);
    assert_eq!(a.healthy_owners(), 1);
    assert!(a.try_admin_rescue(&g, &b.address, &500, &salt(&t, 42)).is_err());
}

// ---- guardians: seniority, and removal only after the delay ----

fn at(t: &T, secs: u64) { t.env.ledger().with_mut(|l| l.timestamp = secs); }

#[test]
fn a_fresh_guardian_is_not_senior_until_a_full_delay_has_passed() {
    let t = setup(DAY);
    at(&t, 1_000);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    assert!(t.reg.is_guardian(&g));
    assert!(!t.reg.is_senior_guardian(&g));
    at(&t, 1_000 + DAY - 1);
    assert!(!t.reg.is_senior_guardian(&g));
    at(&t, 1_000 + DAY);
    assert!(t.reg.is_senior_guardian(&g));
}

#[test]
fn a_stranger_is_not_a_senior_guardian_however_long_ago() {
    let t = setup(DAY);
    at(&t, 10 * DAY);
    assert!(!t.reg.is_senior_guardian(&Address::generate(&t.env)));
    // Neither is the admin, unless it was added as a guardian.
    assert!(!t.reg.is_senior_guardian(&t.admin));
}

#[test]
fn a_declared_guardian_is_not_senior_but_stays_a_guardian() {
    let t = setup(DAY);
    let (g, g2) = two_guardians(&t);
    at(&t, DAY);
    assert!(t.reg.is_senior_guardian(&g));
    t.reg.declare_compromised(&t.admin, &g);
    assert!(!t.reg.is_senior_guardian(&g));
    assert!(t.reg.is_guardian(&g));
    // Declared, its vote still counts.
    t.reg.declare_compromised(&g2, &t.hot);
    t.reg.declare_compromised(&g, &t.hot);
    assert!(t.reg.is_compromised(&t.hot));
}

#[test]
fn adding_an_existing_guardian_does_not_reset_its_seniority() {
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    at(&t, DAY);
    assert!(t.reg.is_senior_guardian(&g));
    t.reg.add_guardian(&g);
    assert!(t.reg.is_senior_guardian(&g));
}

#[test]
fn removing_a_guardian_only_schedules_it_and_it_keeps_all_its_powers() {
    use soroban_sdk::{symbol_short, testutils::Events, vec, Val, Vec as SVec};
    let t = setup(DAY);
    let (g, g2) = two_guardians(&t);
    at(&t, DAY);
    t.reg.remove_guardian(&g);
    let due = DAY + REMOVAL;
    let topics: SVec<Val> = (symbol_short!("grd_rm"), g.clone()).into_val(&t.env);
    assert_eq!(t.env.events().all().filter_by_contract(&t.reg.address), vec![&t.env, (t.reg.address.clone(), topics, due.into_val(&t.env))]);
    assert!(t.reg.is_guardian(&g));
    assert!(t.reg.is_senior_guardian(&g));
    // It still votes and vetoes, in the meantime.
    t.reg.declare_compromised(&g2, &t.hot);
    t.reg.declare_compromised(&g, &t.hot);
    assert!(t.reg.is_compromised(&t.hot));
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 17));
    t.reg.veto_rescue_target(&g, &v);
    assert!(t.reg.is_rescue_vetoed(&v));
    at(&t, due - 1);
    assert!(t.reg.is_guardian(&g));
}

#[test]
#[should_panic(expected = "not a guardian")]
fn only_a_guardian_can_be_scheduled_for_removal() {
    let t = setup(DAY);
    t.reg.remove_guardian(&Address::generate(&t.env));
}

#[test]
#[should_panic(expected = "removal already scheduled")]
fn a_removal_already_scheduled_is_not_restarted() {
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    t.reg.remove_guardian(&g);
    t.reg.remove_guardian(&g);
}

#[test]
#[should_panic(expected = "removal not due")]
fn finalizing_a_removal_that_was_never_scheduled_panics() {
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    at(&t, 10 * DAY);
    t.reg.finalize_guardian_removal(&g);
}

#[test]
fn finalizing_before_it_is_due_panics_and_after_it_removes_the_guardian() {
    use soroban_sdk::{symbol_short, testutils::Events, vec, Val, Vec as SVec};
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    t.reg.remove_guardian(&g);
    assert!(t.reg.try_finalize_guardian_removal(&g).is_err());
    at(&t, REMOVAL - 1);
    assert!(t.reg.try_finalize_guardian_removal(&g).is_err());
    assert!(t.reg.is_guardian(&g));
    at(&t, REMOVAL);
    // Anyone may finalize: no auth at all is needed.
    t.env.set_auths(&[]);
    t.reg.finalize_guardian_removal(&g);
    let topics: SVec<Val> = (symbol_short!("grd_out"), g.clone()).into_val(&t.env);
    assert_eq!(t.env.events().all().filter_by_contract(&t.reg.address), vec![&t.env, (t.reg.address.clone(), topics, ().into_val(&t.env))]);
    assert!(!t.reg.is_guardian(&g));
    assert!(!t.reg.is_senior_guardian(&g));
    // The schedule is gone with it: nothing left to finalize.
    assert!(t.reg.try_finalize_guardian_removal(&g).is_err());
    assert!(t.reg.try_declare_compromised(&g, &t.hot).is_err());
}

#[test]
fn re_adding_a_removed_guardian_restarts_its_seniority() {
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    at(&t, DAY);
    assert!(t.reg.is_senior_guardian(&g));
    t.reg.remove_guardian(&g);
    at(&t, DAY + REMOVAL);
    t.reg.finalize_guardian_removal(&g);
    t.reg.add_guardian(&g);
    assert!(t.reg.is_guardian(&g));
    assert!(!t.reg.is_senior_guardian(&g));
    at(&t, 2 * DAY + REMOVAL - 1);
    assert!(!t.reg.is_senior_guardian(&g));
    at(&t, 2 * DAY + REMOVAL);
    assert!(t.reg.is_senior_guardian(&g));
}

#[test]
fn re_adding_while_a_removal_is_scheduled_neither_resets_seniority_nor_hastens_the_exit() {
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    at(&t, DAY);
    t.reg.remove_guardian(&g);
    at(&t, DAY + DAY / 2);
    t.reg.add_guardian(&g);
    // Same standing as before, and the schedule is still the original one.
    assert!(t.reg.is_senior_guardian(&g));
    assert!(t.reg.try_finalize_guardian_removal(&g).is_err());
    at(&t, DAY + REMOVAL);
    t.reg.finalize_guardian_removal(&g);
    assert!(!t.reg.is_guardian(&g));
}

#[test]
fn no_sequence_of_admin_calls_removes_a_guardian_before_the_delay() {
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    t.reg.remove_guardian(&g);
    t.reg.add_guardian(&g);
    assert!(t.reg.try_remove_guardian(&g).is_err());
    assert!(t.reg.try_finalize_guardian_removal(&g).is_err());
    at(&t, REMOVAL - 1);
    assert!(t.reg.try_finalize_guardian_removal(&g).is_err());
    assert!(t.reg.is_guardian(&g));
}

/// The stranded vault `a` (every owner declared), a healthy sibling to rescue into, and a guardian
/// added before everything else so it is senior once `two_vaults` has moved the clock a day.
fn stranded(t: &T) -> (vault::Client<'static>, Address, Address, Address) {
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    let (a, _b, owner0) = two_vaults(t, 500);
    t.reg.declare_compromised(&t.admin, &t.cosigner);
    t.reg.declare_compromised(&t.admin, &t.cold);
    t.reg.declare_compromised(&t.admin, &owner0);
    let (c2, k2) = (Address::generate(&t.env), Address::generate(&t.env));
    t.reg.set_keys(&c2, &k2);
    let healthy = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(t, 50));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert_eq!(a.healthy_owners(), 0);
    (a, healthy, g, owner0)
}

#[test]
fn admin_rescue_is_refused_for_a_guardian_without_a_full_delays_standing() {
    let t = setup(DAY);
    let (a, healthy, g, owner0) = stranded(&t);
    assert!(t.reg.is_senior_guardian(&g));
    // Added one second short of the delay ago: refused, and accepted the second after.
    let fresh = Address::generate(&t.env);
    t.reg.add_guardian(&fresh);
    t.env.ledger().with_mut(|l| l.timestamp += DAY - 1);
    assert!(a.try_admin_rescue(&fresh, &healthy, &500, &salt(&t, 51)).is_err());
    t.env.ledger().with_mut(|l| l.timestamp += 1);
    assert!(a.try_admin_rescue(&fresh, &healthy, &500, &salt(&t, 51)).is_ok());
    // A stranger and an owner of the vault are never accepted.
    assert!(a.try_admin_rescue(&Address::generate(&t.env), &healthy, &500, &salt(&t, 52)).is_err());
    assert!(a.try_admin_rescue(&owner0, &healthy, &500, &salt(&t, 52)).is_err());
    // Nor is a declared guardian.
    t.reg.declare_compromised(&t.admin, &g);
    assert!(a.try_admin_rescue(&g, &healthy, &500, &salt(&t, 53)).is_err());
}

#[test]
fn a_guardian_scheduled_for_removal_still_cosigns_until_the_delay_is_out() {
    let t = setup(DAY);
    let (a, healthy, g, _owner0) = stranded(&t);
    t.reg.remove_guardian(&g);
    assert!(a.try_admin_rescue(&g, &healthy, &1, &salt(&t, 55)).is_ok());
    t.env.ledger().with_mut(|l| l.timestamp += REMOVAL);
    t.reg.finalize_guardian_removal(&g);
    assert!(a.try_admin_rescue(&g, &healthy, &1, &salt(&t, 56)).is_err());
}

#[test]
fn removing_every_guardian_does_not_open_the_fallback_to_the_admin_alone() {
    let t = setup(DAY);
    let (a, healthy, g, _owner0) = stranded(&t);
    t.reg.remove_guardian(&g);
    t.env.ledger().with_mut(|l| l.timestamp += REMOVAL);
    t.reg.finalize_guardian_removal(&g);
    // No guardian left: the admin cannot name one, not even itself.
    assert!(a.try_admin_rescue(&g, &healthy, &1, &salt(&t, 57)).is_err());
    assert!(a.try_admin_rescue(&t.admin, &healthy, &1, &salt(&t, 57)).is_err());
}

// ---- protecting an address must not take it out of the guardians' reach ----

/// Marks `who` protected as a corrupted or legacy state would, which no public call can do for a vault.
fn force_protected(t: &T, who: &Address) {
    t.env.as_contract(&t.reg.address, || set_flag(&t.env, Key::Protected(who.clone())));
}

#[test]
fn guardians_declare_a_protected_registry_vault() {
    let t = setup(DAY);
    let (g, g2) = two_guardians(&t);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 60));
    force_protected(&t, &v);
    t.reg.declare_compromised(&g, &v);
    assert!(!t.reg.is_compromised(&v));
    t.reg.declare_compromised(&g2, &v);
    assert!(t.reg.is_compromised(&v));
}

#[test]
fn guardians_declare_a_protected_listed_address_but_never_a_stamped_key() {
    let t = setup(DAY);
    let (g, g2) = two_guardians(&t);
    let (c2, k2) = (Address::generate(&t.env), Address::generate(&t.env));
    t.reg.set_keys(&c2, &k2);
    // Stamped keys stay the admin's alone, old pair and new...
    assert!(t.reg.try_declare_compromised(&g, &c2).is_err());
    assert!(t.reg.try_declare_compromised(&g, &k2).is_err());
    assert!(t.reg.try_declare_compromised(&g, &t.cosigner).is_err());
    assert!(!t.reg.is_compromised(&c2));
    // ...and can no longer be listed as a destination to open them to a guardian.
    assert!(t.reg.try_announce(&c2, &KIND_HOT).is_err());
    assert!(t.reg.try_announce(&t.cold, &KIND_HOT).is_err());
    assert!(!t.reg.is_destination(&c2));
    // A listed address that is protected nonetheless (forced: no public call
    // produces it) is one a guardian can judge.
    let listed = Address::generate(&t.env);
    t.reg.announce(&listed, &KIND_HOT);
    force_protected(&t, &listed);
    t.reg.declare_compromised(&g, &listed);
    t.reg.declare_compromised(&g2, &listed);
    assert!(t.reg.is_compromised(&listed));
    assert!(!t.reg.is_destination(&listed));
}

#[test]
#[should_panic(expected = "key is protected")]
fn the_constructor_refuses_a_hot_wallet_that_is_a_stamped_key() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let (cosigner, cold) = (Address::generate(&env), Address::generate(&env));
    let wasm = env.deployer().upload_contract_wasm(vault::WASM);
    env.register(VaultRegistry, (admin, DAY, REMOVAL, wasm, sac.address(), cosigner.clone(), cold, cosigner));
}

#[test]
fn re_adding_an_existing_guardian_refreshes_its_ttl_but_announces_nothing() {
    use soroban_sdk::testutils::storage::Persistent as _;
    use soroban_sdk::testutils::Events;
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    let ttl = |t: &T| t.env.as_contract(&t.reg.address, || t.env.storage().persistent().get_ttl(&Key::Guardian(g.clone())));
    let fresh = ttl(&t);
    // Run the ledger most of the way to expiry (inside the extension threshold).
    t.env.ledger().with_mut(|l| l.sequence_number += TTL_EXTEND_TO - 1_000);
    let aged = ttl(&t);
    assert!(aged < TTL_THRESHOLD);
    t.reg.add_guardian(&g);
    assert_eq!(t.env.events().all().filter_by_contract(&t.reg.address).events().len(), 0);
    let refreshed = ttl(&t);
    assert!(refreshed > aged && refreshed >= TTL_EXTEND_TO - 1, "{fresh} {aged} {refreshed}");
}

#[test]
fn a_protected_key_cannot_be_added_as_a_guardian_and_is_never_senior() {
    let t = setup(DAY);
    assert!(t.reg.try_add_guardian(&t.cosigner).is_err());
    assert!(t.reg.try_add_guardian(&t.cold).is_err());
    assert!(!t.reg.is_guardian(&t.cosigner));
    // Even a guardian record that got protected some other way is not senior.
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    at(&t, DAY);
    assert!(t.reg.is_senior_guardian(&g));
    force_protected(&t, &g);
    assert!(t.reg.is_guardian(&g));
    assert!(!t.reg.is_senior_guardian(&g));
}

#[test]
#[should_panic(expected = "cannot be a guardian")]
fn the_admin_cannot_be_a_guardian() {
    let t = setup(DAY);
    t.reg.add_guardian(&t.admin);
}

#[test]
fn set_keys_refuses_a_guardian_a_vault_and_a_listed_address() {
    let t = setup(DAY);
    let fresh = Address::generate(&t.env);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 61));
    // As the co-signer or as the cold key: a guardian (even one aging for a delay), a vault, the hot wallet.
    for bad in [&g, &v, &t.hot] {
        assert!(t.reg.try_set_keys(bad, &fresh).is_err());
        assert!(t.reg.try_set_keys(&fresh, bad).is_err());
    }
    assert_eq!(t.reg.keys(), (t.cosigner.clone(), t.cold.clone()));
    assert!(!t.reg.is_protected(&g));
    assert!(!t.reg.is_protected(&v));
    assert!(!t.reg.is_protected(&fresh));
    // A guardian removed after its delay is just an address again.
    t.reg.remove_guardian(&g);
    at(&t, REMOVAL);
    t.reg.finalize_guardian_removal(&g);
    t.reg.set_keys(&g, &fresh);
    assert!(t.reg.is_protected(&g));
}

#[test]
#[should_panic(expected = "vault address is protected")]
fn a_vault_cannot_be_created_at_an_address_already_protected() {
    let t = setup(DAY);
    let s = salt(&t, 62);
    let predicted = t.env.deployer().with_address(t.reg.address.clone(), s.clone()).deployed_address();
    force_protected(&t, &predicted);
    t.reg.create_vault(&t.creator, &Address::generate(&t.env), &s);
}

#[test]
fn a_guardian_vetoes_an_admin_rescue_target_even_if_the_admin_protected_it() {
    let t = setup(DAY);
    let (a, healthy, g, _owner0) = stranded(&t);
    let id = a.admin_rescue(&g, &healthy, &500, &salt(&t, 63));
    // The admin protects the target; the guardian vetoes it anyway.
    force_protected(&t, &healthy);
    t.reg.veto_rescue_target(&g, &healthy);
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(a.try_execute(&id).is_err());
    let tok = token::Client::new(&t.env, &t.token);
    assert_eq!(tok.balance(&healthy), 0);
    assert_eq!(tok.balance(&a.address), 500);
}

#[test]
fn adding_an_existing_guardian_publishes_nothing() {
    use soroban_sdk::testutils::Events;
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    t.reg.add_guardian(&g);
    assert_eq!(t.env.events().all().filter_by_contract(&t.reg.address).events().len(), 0);
}

// ---- the guardian-removal delay: long enough that an honest guardian outlasts one the admin adds ----

/// A registry with the given delays, on the Stellar testnet or off it.
fn registry_with(testnet_net: bool, delay: u64, removal: u64) -> u64 {
    let env = Env::default();
    if testnet_net { testnet(&env); }
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let wasm = env.deployer().upload_contract_wasm(vault::WASM);
    let id = env.register(VaultRegistry, (admin, delay, removal, wasm, sac.address(), Address::generate(&env), Address::generate(&env), Address::generate(&env)));
    VaultRegistryClient::new(&env, &id).guardian_removal_delay()
}

#[test]
fn the_guardian_removal_delay_is_published() {
    let t = setup(DAY);
    assert_eq!(t.reg.guardian_removal_delay(), REMOVAL);
    assert_eq!(MIN_GUARDIAN_REMOVAL_DELAY, 7 * DAY);
}

#[test]
#[should_panic(expected = "guardian-removal delay below three delays")]
fn the_guardian_removal_delay_is_at_least_three_delays_on_the_testnet_too() {
    registry_with(true, 60, 179);
}

#[test]
#[should_panic(expected = "guardian-removal delay below three delays")]
fn the_guardian_removal_delay_is_at_least_three_delays_off_the_testnet() {
    registry_with(false, 3 * DAY, 9 * DAY - 1);
}

#[test]
#[should_panic(expected = "guardian-removal delay below seven days")]
fn the_guardian_removal_delay_is_at_least_seven_days_off_the_testnet() {
    registry_with(false, DAY, 7 * DAY - 1);
}

#[test]
fn the_guardian_removal_floors_are_inclusive_and_the_testnet_lifts_only_the_seven_days() {
    assert_eq!(registry_with(false, DAY, 7 * DAY), 7 * DAY);
    assert_eq!(registry_with(false, 3 * DAY, 9 * DAY), 9 * DAY);
    assert_eq!(registry_with(true, 60, 180), 180);
    assert_eq!(registry_with(true, DAY, 3 * DAY), 3 * DAY);
}

#[test]
fn a_guardian_removal_waits_the_guardian_removal_delay_not_the_delay() {
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    t.reg.remove_guardian(&g);
    // One delay, then three: what a removal used to take, and the attack window. Still a guardian, still voting.
    for when in [DAY, 3 * DAY, REMOVAL - 1] {
        at(&t, when);
        assert!(t.reg.try_finalize_guardian_removal(&g).is_err());
        assert!(t.reg.is_guardian(&g));
        t.reg.declare_compromised(&g, &Address::generate(&t.env));
    }
    at(&t, REMOVAL);
    t.reg.finalize_guardian_removal(&g);
    assert!(!t.reg.is_guardian(&g));
}

#[test]
fn an_honest_guardian_whose_removal_the_admin_starts_vetoes_the_rescue_of_a_guardian_it_adds_at_once() {
    let t = setup(DAY);
    let (a, healthy, g, _owner0) = stranded(&t);
    let start = t.env.ledger().timestamp();
    // The admin turns against the guardians: it schedules the removal of the only honest one
    // and adds its own, in the same moment. Both publish an event.
    t.reg.remove_guardian(&g);
    let planted = Address::generate(&t.env);
    t.reg.add_guardian(&planted);
    // The planted guardian alone cannot even strip the honest one's seniority: that is only a vote.
    t.reg.declare_compromised(&planted, &g);
    assert!(t.reg.is_senior_guardian(&g));
    assert!(t.reg.is_guardian(&g));

    at(&t, start + DAY);
    assert!(t.reg.is_senior_guardian(&planted));
    let id = a.admin_rescue(&planted, &healthy, &500, &salt(&t, 70));
    // The honest guardian, still in its role, vetoes the rescue target.
    t.reg.veto_rescue_target(&g, &healthy);
    at(&t, start + 2 * DAY);
    assert!(a.try_execute(&id).is_err());
    let tok = token::Client::new(&t.env, &t.token);
    assert_eq!(tok.balance(&healthy), 0);
    assert_eq!(tok.balance(&a.address), 500);

    // Only after the guardian-removal delay is the honest guardian gone.
    at(&t, start + REMOVAL - 1);
    assert!(t.reg.try_finalize_guardian_removal(&g).is_err());
    assert!(t.reg.is_guardian(&g));
    at(&t, start + REMOVAL);
    t.reg.finalize_guardian_removal(&g);
    assert!(!t.reg.is_guardian(&g));

    // Past that window a compromised multisig is not contained: with no honest guardian left,
    // the one it added co-signs and the rescue runs. This is the limit the documentation states.
    let another = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 71));
    at(&t, start + REMOVAL + DAY);
    let id2 = a.admin_rescue(&planted, &another, &500, &salt(&t, 72));
    at(&t, start + REMOVAL + 2 * DAY);
    a.execute(&id2);
    assert_eq!(tok.balance(&another), 500);
}

// ---- the guardian split: one guardian votes and vetoes; two guardians or the admin declare ----

/// Two guardians, added now.
fn two_guardians(t: &T) -> (Address, Address) {
    let (g1, g2) = (Address::generate(&t.env), Address::generate(&t.env));
    t.reg.add_guardian(&g1);
    t.reg.add_guardian(&g2);
    (g1, g2)
}

type Evs = soroban_sdk::Vec<(Address, soroban_sdk::Vec<soroban_sdk::Val>, soroban_sdk::Val)>;

/// The registry's own events from the last call.
fn last_events(t: &T) -> soroban_sdk::testutils::ContractEvents {
    use soroban_sdk::testutils::Events as _;
    t.env.events().all().filter_by_contract(&t.reg.address)
}

fn one_event(t: &T, name: soroban_sdk::Symbol, who: &Address, data: soroban_sdk::Val) -> Evs {
    soroban_sdk::vec![&t.env, (t.reg.address.clone(), (name, who.clone()).into_val(&t.env), data)]
}

/// The recorded first vote on `who`, if any: (voter, when).
fn vote_of(t: &T, who: &Address) -> Option<(Address, u64)> { t.reg.compromise_vote(who) }

/// rr2 CS:H1, inverted. One rogue guardian votes against the hot wallet, every vault, a
/// replacement hot wallet and a fresh vault during their announcement; each is only a vote, so
/// every destination stays listed and the honest owners still move reserves to each of them.
#[test]
fn one_rogue_guardian_declaring_every_destination_only_votes_and_every_propose_still_works() {
    use soroban_sdk::symbol_short;
    let t = setup(DAY);
    let e = &t.env;
    let srv = Address::generate(e);
    let v1 = t.reg.create_vault(&t.creator, &srv, &salt(&t, 90));
    let v2 = t.reg.create_vault(&t.creator, &Address::generate(e), &salt(&t, 91));
    e.ledger().with_mut(|l| l.timestamp += DAY);
    token::StellarAssetClient::new(e, &t.token).mint(&v1, &1_000);

    let rogue = Address::generate(e);
    t.reg.add_guardian(&rogue);
    for who in [&t.hot, &v1, &v2] {
        t.reg.declare_compromised(&rogue, who);
        assert_eq!(last_events(&t), one_event(&t, symbol_short!("cmp_vote"), who, rogue.clone().into_val(e)));
        assert!(!t.reg.is_compromised(who));
        assert!(t.reg.is_destination(who));
    }
    // The multisig starts its removal and announces a replacement hot wallet; a new vault is built.
    t.reg.remove_guardian(&rogue);
    let hot2 = Address::generate(e);
    t.reg.announce(&hot2, &KIND_HOT);
    let v3 = t.reg.create_vault(&t.creator, &Address::generate(e), &salt(&t, 92));
    for who in [&hot2, &v3] {
        t.reg.declare_compromised(&rogue, who);
        assert_eq!(last_events(&t), one_event(&t, symbol_short!("cmp_vote"), who, rogue.clone().into_val(e)));
    }
    e.ledger().with_mut(|l| l.timestamp += DAY);

    // v1's healthy owners move to every one of them, and every transfer runs.
    let vc = vault::Client::new(e, &v1);
    let mut ids = soroban_sdk::Vec::new(e);
    let mut n = 100u8;
    for to in [&t.hot, &hot2, &v2, &v3] {
        assert!(t.reg.is_destination(to));
        ids.push_back(vc.propose(&srv, &t.cosigner, to, &10, &salt(&t, n)));
        n += 1;
    }
    e.ledger().with_mut(|l| l.timestamp += DAY);
    for id in ids.iter() { vc.execute(&id); }
    let tok = token::Client::new(e, &t.token);
    for to in [&t.hot, &hot2, &v2, &v3] { assert_eq!(tok.balance(to), 10); }
}

#[test]
fn a_second_different_guardian_makes_the_declaration_take_effect() {
    use soroban_sdk::symbol_short;
    let t = setup(DAY);
    let (g1, g2) = two_guardians(&t);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 93));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    t.reg.declare_compromised(&g1, &v);
    assert_eq!(vote_of(&t, &v), Some((g1.clone(), DAY)));
    t.reg.declare_compromised(&g2, &v);
    // Published with the guardian whose vote completed it.
    assert_eq!(last_events(&t), one_event(&t, symbol_short!("compromis"), &v, g2.clone().into_val(&t.env)));
    assert!(t.reg.is_compromised(&v));
    assert!(!t.reg.is_destination(&v));
    assert_eq!(t.reg.kind_of(&v), 0);
    assert_eq!(vote_of(&t, &v), None);
}

/// A guardian leaves only through a removal at least three delays long, so by then its vote has
/// expired anyway; the role check is defence in depth. Forced here: the guardian record goes.
#[test]
fn a_vote_whose_guardian_has_left_the_role_does_not_count_and_the_next_guardian_becomes_the_voter() {
    use soroban_sdk::symbol_short;
    let t = setup(DAY);
    let (g1, g2) = two_guardians(&t);
    let g3 = Address::generate(&t.env);
    t.reg.add_guardian(&g3);
    let key = Address::generate(&t.env);
    t.reg.declare_compromised(&g1, &key);
    t.env.as_contract(&t.reg.address, || t.env.storage().persistent().remove(&Key::Guardian(g1.clone())));
    assert!(!t.reg.is_guardian(&g1));
    t.reg.declare_compromised(&g2, &key);
    assert_eq!(last_events(&t), one_event(&t, symbol_short!("cmp_vote"), &key, g2.clone().into_val(&t.env)));
    assert!(!t.reg.is_compromised(&key));
    assert_eq!(vote_of(&t, &key).unwrap().0, g2);
    t.reg.declare_compromised(&g3, &key);
    assert_eq!(last_events(&t), one_event(&t, symbol_short!("compromis"), &key, g3.clone().into_val(&t.env)));
    assert!(t.reg.is_compromised(&key));
}

/// The realistic path: a guardian under removal keeps its vote, and casts it in its last second.
/// The next vote comes within one delay of it, so only the role check stops it completing.
#[test]
fn a_removed_guardians_vote_does_not_count_either() {
    use soroban_sdk::symbol_short;
    let t = setup(DAY);
    let (g1, g2) = two_guardians(&t);
    let key = Address::generate(&t.env);
    t.reg.remove_guardian(&g1);
    at(&t, REMOVAL - 1);
    t.reg.declare_compromised(&g1, &key);
    assert_eq!(vote_of(&t, &key), Some((g1.clone(), REMOVAL - 1)));
    at(&t, REMOVAL);
    t.reg.finalize_guardian_removal(&g1);
    // One second after the vote, well inside its delay: g2 becomes the voter instead of completing it.
    t.reg.declare_compromised(&g2, &key);
    assert_eq!(last_events(&t), one_event(&t, symbol_short!("cmp_vote"), &key, g2.clone().into_val(&t.env)));
    assert!(!t.reg.is_compromised(&key));
    assert_eq!(vote_of(&t, &key), Some((g2.clone(), REMOVAL)));
    let g3 = Address::generate(&t.env);
    t.reg.add_guardian(&g3);
    t.reg.declare_compromised(&g3, &key);
    assert!(t.reg.is_compromised(&key));
}

#[test]
fn a_guardians_vote_needs_that_guardians_own_auth() {
    let t = setup(DAY);
    let (env, id) = (&t.env, t.reg.address.clone());
    let (g1, g2) = two_guardians(&t);
    let key = Address::generate(env);
    env.set_auths(&[]);
    let vote = |signer: &Address, by: &Address| t.reg
        .mock_auths(&[MockAuth { address: signer, invoke: &MockAuthInvoke { contract: &id, fn_name: "declare_compromised", args: (by.clone(), key.clone()).into_val(env), sub_invokes: &[] } }])
        .try_declare_compromised(by, &key);
    // Neither a stranger, the admin nor another guardian can cast g1's vote.
    for signer in [&Address::generate(env), &t.admin, &g2] {
        assert!(vote(signer, &g1).is_err());
        assert_eq!(vote_of(&t, &key), None);
    }
    assert!(vote(&g1, &g1).is_ok());
    assert_eq!(vote_of(&t, &key).unwrap().0, g1);
    // Nor can g1 complete its own vote by signing as g2.
    assert!(vote(&g1, &g2).is_err());
    assert!(!t.reg.is_compromised(&key));
    assert!(vote(&g2, &g2).is_ok());
    assert!(t.reg.is_compromised(&key));
}

#[test]
fn the_admin_declares_alone_at_once_and_over_a_pending_vote() {
    use soroban_sdk::symbol_short;
    let t = setup(DAY);
    let (g1, _g2) = two_guardians(&t);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 94));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    t.reg.declare_compromised(&t.admin, &v);
    assert_eq!(last_events(&t), one_event(&t, symbol_short!("compromis"), &v, t.admin.clone().into_val(&t.env)));
    assert!(!t.reg.is_destination(&v));
    t.reg.declare_compromised(&g1, &t.hot);
    assert!(vote_of(&t, &t.hot).is_some());
    t.reg.declare_compromised(&t.admin, &t.hot);
    assert_eq!(last_events(&t), one_event(&t, symbol_short!("compromis"), &t.hot, t.admin.clone().into_val(&t.env)));
    assert_eq!(vote_of(&t, &t.hot), None);
    assert!(!t.reg.is_destination(&t.hot));
}

#[test]
#[should_panic(expected = "already voted")]
fn the_same_guardian_cannot_vote_twice() {
    let t = setup(DAY);
    let (g1, _g2) = two_guardians(&t);
    let key = Address::generate(&t.env);
    t.reg.declare_compromised(&g1, &key);
    t.reg.declare_compromised(&g1, &key);
}

#[test]
#[should_panic(expected = "already compromised")]
fn a_guardian_cannot_vote_on_an_address_already_compromised() {
    let t = setup(DAY);
    let (g1, g2) = two_guardians(&t);
    let key = Address::generate(&t.env);
    t.reg.declare_compromised(&g1, &key);
    t.reg.declare_compromised(&g2, &key);
    t.reg.declare_compromised(&g1, &key);
}

#[test]
#[should_panic(expected = "already compromised")]
fn the_admin_cannot_declare_an_address_twice() {
    let t = setup(DAY);
    let key = Address::generate(&t.env);
    t.reg.declare_compromised(&t.admin, &key);
    t.reg.declare_compromised(&t.admin, &key);
}

#[test]
fn a_guardian_still_cannot_vote_on_a_stamped_key_and_the_admin_alone_declares_it() {
    let t = setup(DAY);
    let (g1, _g2) = two_guardians(&t);
    assert!(t.reg.try_declare_compromised(&g1, &t.cosigner).is_err());
    assert_eq!(vote_of(&t, &t.cosigner), None);
    t.reg.declare_compromised(&t.admin, &t.cosigner);
    assert!(t.reg.is_compromised(&t.cosigner));
}

#[test]
fn a_declared_guardian_keeps_both_powers_it_still_votes_and_vetoes() {
    use soroban_sdk::symbol_short;
    let t = setup(DAY);
    let (g1, g2) = two_guardians(&t);
    t.reg.declare_compromised(&t.admin, &g2);
    let key = Address::generate(&t.env);
    t.reg.declare_compromised(&g1, &key);
    t.reg.declare_compromised(&g2, &key);
    assert_eq!(last_events(&t), one_event(&t, symbol_short!("compromis"), &key, g2.clone().into_val(&t.env)));
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 95));
    t.reg.veto_rescue_target(&g2, &v);
    assert!(t.reg.is_rescue_vetoed(&v));
}

#[test]
fn a_vote_older_than_one_delay_no_longer_completes_and_the_next_guardians_vote_replaces_it() {
    use soroban_sdk::symbol_short;
    let t = setup(DAY);
    let (g1, g2) = two_guardians(&t);
    let g3 = Address::generate(&t.env);
    t.reg.add_guardian(&g3);
    let key = Address::generate(&t.env);
    at(&t, 1_000);
    t.reg.declare_compromised(&g1, &key);
    assert_eq!(vote_of(&t, &key), Some((g1.clone(), 1_000)));
    at(&t, 1_000 + DAY); // exactly one delay later: expired
    t.reg.declare_compromised(&g2, &key);
    assert_eq!(last_events(&t), one_event(&t, symbol_short!("cmp_vote"), &key, g2.clone().into_val(&t.env)));
    assert!(!t.reg.is_compromised(&key));
    assert_eq!(vote_of(&t, &key), Some((g2.clone(), 1_000 + DAY)));
    // The replacing vote is fresh, and a third guardian completes it.
    t.reg.declare_compromised(&g3, &key);
    assert!(t.reg.is_compromised(&key));
    assert_eq!(vote_of(&t, &key), None);
}

#[test]
fn a_vote_still_inside_its_delay_completes() {
    let t = setup(DAY);
    let (g1, g2) = two_guardians(&t);
    let key = Address::generate(&t.env);
    at(&t, 1_000);
    t.reg.declare_compromised(&g1, &key);
    at(&t, 1_000 + DAY - 1);
    t.reg.declare_compromised(&g2, &key);
    assert!(t.reg.is_compromised(&key));
}

#[test]
fn a_guardian_may_cast_its_own_expired_vote_afresh_but_not_repeat_a_live_one() {
    use soroban_sdk::symbol_short;
    let t = setup(DAY);
    let (g1, _g2) = two_guardians(&t);
    let key = Address::generate(&t.env);
    at(&t, 1_000);
    t.reg.declare_compromised(&g1, &key);
    assert!(t.reg.try_declare_compromised(&g1, &key).is_err());
    at(&t, 1_000 + DAY);
    t.reg.declare_compromised(&g1, &key);
    assert_eq!(last_events(&t), one_event(&t, symbol_short!("cmp_vote"), &key, g1.clone().into_val(&t.env)));
    assert_eq!(vote_of(&t, &key), Some((g1.clone(), 1_000 + DAY)));
    assert!(!t.reg.is_compromised(&key));
}

// ---- vetoing a rescue target ----

#[test]
fn one_guardian_or_the_admin_vetoes_for_good_and_the_target_stays_listed() {
    use soroban_sdk::symbol_short;
    let t = setup(DAY);
    let (g1, _g2) = two_guardians(&t);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 96));
    let w = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 97));
    assert!(!t.reg.is_rescue_vetoed(&v));
    t.reg.veto_rescue_target(&g1, &v);
    assert_eq!(last_events(&t), one_event(&t, symbol_short!("veto"), &v, g1.clone().into_val(&t.env)));
    t.reg.veto_rescue_target(&t.admin, &w);
    assert_eq!(last_events(&t), one_event(&t, symbol_short!("veto"), &w, t.admin.clone().into_val(&t.env)));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    for x in [&v, &w] {
        assert!(t.reg.is_rescue_vetoed(x));
        assert!(t.reg.is_vault(x));
        assert!(t.reg.is_destination(x));
        assert!(!t.reg.is_compromised(x));
    }
    // It outlives the guardian.
    t.reg.remove_guardian(&g1);
    t.env.ledger().with_mut(|l| l.timestamp += REMOVAL);
    t.reg.finalize_guardian_removal(&g1);
    assert!(t.reg.is_rescue_vetoed(&v));
}

#[test]
#[should_panic(expected = "already vetoed")]
fn a_second_veto_is_refused() {
    let t = setup(DAY);
    let (g1, g2) = two_guardians(&t);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 98));
    t.reg.veto_rescue_target(&g1, &v);
    t.reg.veto_rescue_target(&g2, &v);
}

#[test]
#[should_panic(expected = "not a guardian")]
fn a_stranger_cannot_veto() {
    let t = setup(DAY);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 99));
    t.reg.veto_rescue_target(&Address::generate(&t.env), &v);
}

#[test]
#[should_panic(expected = "not a vault")]
fn a_guardian_cannot_veto_an_address_this_registry_did_not_build() {
    let t = setup(DAY);
    let (g1, _g2) = two_guardians(&t);
    t.reg.veto_rescue_target(&g1, &Address::generate(&t.env));
}

/// So one rogue guardian cannot pre-veto the registry's future (predictable) vault addresses and
/// leave no rescue target even after its removal. A vault is vetoable from its creation, a full
/// delay before it can be a rescue target.
#[test]
fn no_one_can_veto_the_hot_wallet_or_a_vault_address_before_it_is_built() {
    let t = setup(DAY);
    let (g1, _g2) = two_guardians(&t);
    let s = salt(&t, 110);
    let predicted = t.env.deployer().with_address(t.reg.address.clone(), s.clone()).deployed_address();
    for by in [&g1, &t.admin] {
        assert!(t.reg.try_veto_rescue_target(by, &predicted).is_err());
        assert!(t.reg.try_veto_rescue_target(by, &t.hot).is_err());
    }
    assert!(!t.reg.is_rescue_vetoed(&predicted));
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &s);
    assert_eq!(v, predicted);
    assert!(!t.reg.is_vault(&v)); // still pending
    t.reg.veto_rescue_target(&g1, &v);
    assert!(t.reg.is_rescue_vetoed(&v));
}

#[test]
fn veto_needs_the_callers_own_auth() {
    let t = setup(DAY);
    let (env, id) = (&t.env, t.reg.address.clone());
    let g = Address::generate(env);
    t.reg.add_guardian(&g);
    let v = t.reg.create_vault(&t.creator, &Address::generate(env), &salt(&t, 111));
    env.set_auths(&[]);
    let stranger = Address::generate(env);
    for by in [&g, &t.admin] {
        let r = t.reg
            .mock_auths(&[MockAuth { address: &stranger, invoke: &MockAuthInvoke { contract: &id, fn_name: "veto_rescue_target", args: (by.clone(), v.clone()).into_val(env), sub_invokes: &[] } }])
            .try_veto_rescue_target(by, &v);
        assert!(r.is_err());
    }
    assert!(!t.reg.is_rescue_vetoed(&v));
    t.reg
        .mock_auths(&[MockAuth { address: &g, invoke: &MockAuthInvoke { contract: &id, fn_name: "veto_rescue_target", args: (g.clone(), v.clone()).into_val(env), sub_invokes: &[] } }])
        .veto_rescue_target(&g, &v);
    assert!(t.reg.is_rescue_vetoed(&v));
}

/// End to end with the real vault: a vetoed target refuses the admin's rescue (co-signed by a
/// senior guardian) and an owner's; a rescue queued before the veto is refused when it runs; an
/// ordinary 2-of-3 transfer into the vetoed vault still runs.
#[test]
fn a_vetoed_target_refuses_every_rescue_but_not_an_ordinary_transfer() {
    let t = setup(DAY);
    let (a, healthy, g, _owner0) = stranded(&t);
    let tok = token::Client::new(&t.env, &t.token);
    // Queued before the veto: refused at execute.
    let early = a.admin_rescue(&g, &healthy, &100, &salt(&t, 112));
    t.reg.veto_rescue_target(&g, &healthy);
    assert!(a.try_admin_rescue(&g, &healthy, &100, &salt(&t, 113)).is_err());
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(a.try_execute(&early).is_err());
    assert_eq!(tok.balance(&healthy), 0);
    assert_eq!(tok.balance(&a.address), 500);

    // A vault on the rotated keys; an ordinary transfer from it into the vetoed vault runs.
    let (c2, k2) = t.reg.keys();
    let o = Address::generate(&t.env);
    let b = t.reg.create_vault(&t.creator, &o, &salt(&t, 114));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    token::StellarAssetClient::new(&t.env, &t.token).mint(&b, &50);
    let bc = vault::Client::new(&t.env, &b);
    let id = bc.propose(&o, &c2, &healthy, &20, &salt(&t, 115));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    bc.execute(&id);
    assert_eq!(tok.balance(&healthy), 20);
    // Stranded with its cold key alone, its owner's rescue into the vetoed vault is refused...
    t.reg.declare_compromised(&t.admin, &o);
    t.reg.declare_compromised(&t.admin, &c2);
    assert_eq!(bc.healthy_owners(), 1);
    assert!(bc.try_rescue(&k2, &healthy, &30, &salt(&t, 116)).is_err());
    // ...while a rescue into a vault nobody vetoed is accepted.
    t.reg.set_keys(&Address::generate(&t.env), &Address::generate(&t.env));
    let other = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &salt(&t, 117));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(bc.try_rescue(&k2, &other, &30, &salt(&t, 116)).is_ok());
}

// ---- the guardian-removal delay is bounded, and a scheduled removal lapses ----

/// rr2 CS:I1, inverted: a delay given in ms by mistake, or u64::MAX, is refused at construction.
#[test]
#[should_panic(expected = "guardian-removal delay above 365 days")]
fn an_unbounded_guardian_removal_delay_is_refused() {
    registry_with(false, DAY, u64::MAX);
}

#[test]
#[should_panic(expected = "guardian-removal delay above 365 days")]
fn one_second_above_365_days_is_refused_on_the_testnet_too() {
    registry_with(true, 60, MAX_GUARDIAN_REMOVAL_DELAY + 1);
}

#[test]
fn the_guardian_removal_ceiling_is_inclusive() {
    assert_eq!(MAX_GUARDIAN_REMOVAL_DELAY, 365 * DAY);
    assert_eq!(registry_with(false, DAY, 365 * DAY), 365 * DAY);
    assert_eq!(GUARDIAN_REMOVAL_WINDOW, 7 * DAY);
}

/// rr2 CS:L1, inverted: a removal scheduled and then left alone does not stay armed; a year later
/// it cannot be finalized, and only a fresh schedule (a fresh delay, a fresh grd_rm) removes.
#[test]
fn a_stale_scheduled_removal_lapses_instead_of_staying_armed() {
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    t.reg.remove_guardian(&g);
    at(&t, 365 * DAY);
    assert!(t.reg.try_finalize_guardian_removal(&g).is_err());
    assert!(t.reg.is_guardian(&g));
}

#[test]
fn a_removal_is_carried_out_up_to_the_windows_last_second_and_not_after() {
    let t = setup(DAY);
    let (g1, g2) = two_guardians(&t);
    t.reg.remove_guardian(&g1);
    t.reg.remove_guardian(&g2);
    at(&t, REMOVAL + GUARDIAN_REMOVAL_WINDOW - 1);
    t.reg.finalize_guardian_removal(&g1);
    assert!(!t.reg.is_guardian(&g1));
    at(&t, REMOVAL + GUARDIAN_REMOVAL_WINDOW);
    assert!(t.reg.try_finalize_guardian_removal(&g2).is_err());
    assert!(t.reg.is_guardian(&g2));
}

#[test]
#[should_panic(expected = "removal lapsed")]
fn finalizing_a_lapsed_removal_panics() {
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    t.reg.remove_guardian(&g);
    at(&t, REMOVAL + GUARDIAN_REMOVAL_WINDOW);
    t.reg.finalize_guardian_removal(&g);
}

#[test]
fn past_the_window_anyone_clears_the_stale_schedule_and_a_fresh_one_then_works() {
    use soroban_sdk::symbol_short;
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    t.reg.remove_guardian(&g);
    // Not lapsed yet: nothing to clear, before or after it falls due.
    for when in [0, REMOVAL, REMOVAL + GUARDIAN_REMOVAL_WINDOW - 1] {
        at(&t, when);
        assert!(t.reg.try_expire_guardian_removal(&g).is_err());
    }
    let start = REMOVAL + GUARDIAN_REMOVAL_WINDOW;
    at(&t, start);
    // Anyone: no auth at all is needed.
    t.env.set_auths(&[]);
    t.reg.expire_guardian_removal(&g);
    assert_eq!(last_events(&t), one_event(&t, symbol_short!("grd_lapse"), &g, ().into_val(&t.env)));
    assert!(t.reg.is_guardian(&g));
    assert!(t.reg.try_expire_guardian_removal(&g).is_err());
    assert!(t.reg.try_finalize_guardian_removal(&g).is_err());
    t.env.mock_all_auths();
    t.reg.remove_guardian(&g);
    assert_eq!(last_events(&t), one_event(&t, symbol_short!("grd_rm"), &g, (start + REMOVAL).into_val(&t.env)));
    at(&t, start + REMOVAL - 1);
    assert!(t.reg.try_finalize_guardian_removal(&g).is_err());
    at(&t, start + REMOVAL);
    t.reg.finalize_guardian_removal(&g);
    assert!(!t.reg.is_guardian(&g));
}

#[test]
#[should_panic(expected = "removal not lapsed")]
fn expiring_a_removal_never_scheduled_panics() {
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    at(&t, 365 * DAY);
    t.reg.expire_guardian_removal(&g);
}

#[test]
fn a_live_schedule_cannot_be_pushed_out_but_a_lapsed_one_is_replaced_and_its_lapse_announced() {
    use soroban_sdk::symbol_short;
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    t.reg.remove_guardian(&g);
    for when in [1, REMOVAL, REMOVAL + GUARDIAN_REMOVAL_WINDOW - 1] {
        at(&t, when);
        assert!(t.reg.try_remove_guardian(&g).is_err());
    }
    let now = REMOVAL + GUARDIAN_REMOVAL_WINDOW;
    at(&t, now);
    t.reg.remove_guardian(&g);
    assert_eq!(last_events(&t), soroban_sdk::vec![&t.env,
        (t.reg.address.clone(), (symbol_short!("grd_lapse"), g.clone()).into_val(&t.env), ().into_val(&t.env)),
        (t.reg.address.clone(), (symbol_short!("grd_rm"), g.clone()).into_val(&t.env), (now + REMOVAL).into_val(&t.env)),
    ]);
    assert!(t.reg.try_remove_guardian(&g).is_err());
}
