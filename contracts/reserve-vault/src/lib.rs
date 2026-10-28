#![no_std]
use soroban_sdk::{contract, contractclient, contractimpl, contracttype, symbol_short, token, xdr::ToXdr, Address, Bytes, BytesN, Env, Vec};

const LEDGERS_PER_DAY: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * LEDGERS_PER_DAY;
const TTL_EXTEND_TO: u32 = 120 * LEDGERS_PER_DAY;

#[contractclient(name = "RegistryClient")]
pub trait Registry {
    fn is_destination(env: Env, who: Address) -> bool;
    fn is_compromised(env: Env, who: Address) -> bool;
}

#[derive(Clone)]
#[contracttype]
pub struct Pending {
    pub to: Address,
    pub amount: i128,
    pub ready_at: u64,
}

#[derive(Clone)]
#[contracttype]
pub enum Key {
    Token,
    Registry,
    Delay,
    Owners,
    Pending(BytesN<32>),
    Spent(BytesN<32>),
}

/// One of several Stellar wallets the reserves are spread over. Two of three
/// owners start a transfer; it waits `delay` -- enforced here, not by the
/// caller -- and any one owner not declared compromised can cancel it. It can
/// only ever pay an address the registry lists, checked again at execution.
#[contract]
pub struct ReserveVault;

fn get<V: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(env: &Env, k: Key) -> V {
    env.storage().instance().get(&k).unwrap()
}

fn registry(env: &Env) -> RegistryClient<'_> {
    RegistryClient::new(env, &get::<Address>(env, Key::Registry))
}

fn owners(env: &Env) -> Vec<Address> { get(env, Key::Owners) }

fn is_owner(env: &Env, who: &Address) -> bool { owners(env).contains(who) }

fn not_compromised(env: &Env, who: &Address) {
    if registry(env).is_compromised(who) { panic!("signer compromised"); }
}

#[contractimpl]
impl ReserveVault {
    pub fn __constructor(env: Env, token: Address, registry: Address, delay: u64, owners: Vec<Address>) {
        if owners.len() != 3 { panic!("three owners"); }
        let (a, b, c) = (owners.get_unchecked(0), owners.get_unchecked(1), owners.get_unchecked(2));
        if a == b || a == c || b == c { panic!("owners must differ"); }
        if delay == 0 { panic!("zero delay"); }
        let s = env.storage().instance();
        s.set(&Key::Token, &token);
        s.set(&Key::Registry, &registry);
        s.set(&Key::Delay, &delay);
        s.set(&Key::Owners, &owners);
        s.extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    pub fn transfer_id(env: Env, to: Address, amount: i128, salt: BytesN<32>) -> BytesN<32> {
        let mut b = Bytes::new(&env);
        b.append(&to.to_xdr(&env));
        b.extend_from_array(&amount.to_be_bytes());
        b.extend_from_array(&salt.to_array());
        env.crypto().sha256(&b).to_bytes()
    }

    pub fn propose(env: Env, a: Address, b: Address, to: Address, amount: i128, salt: BytesN<32>) -> BytesN<32> {
        if a == b || !is_owner(&env, &a) || !is_owner(&env, &b) { panic!("two distinct owners"); }
        a.require_auth();
        b.require_auth();
        not_compromised(&env, &a);
        not_compromised(&env, &b);
        if amount <= 0 { panic!("zero amount"); }
        if !registry(&env).is_destination(&to) { panic!("not a destination"); }
        let id = Self::transfer_id(env.clone(), to.clone(), amount, salt);
        let pk = Key::Pending(id.clone());
        if env.storage().persistent().has(&pk) || env.storage().persistent().has(&Key::Spent(id.clone())) { panic!("already used"); }
        let ready_at = env.ledger().timestamp() + get::<u64>(&env, Key::Delay);
        env.storage().persistent().set(&pk, &Pending { to: to.clone(), amount, ready_at });
        env.storage().persistent().extend_ttl(&pk, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        env.events().publish((symbol_short!("proposed"), id.clone()), (to, amount, ready_at));
        id
    }

    pub fn execute(env: Env, id: BytesN<32>) {
        let pk = Key::Pending(id.clone());
        let p: Pending = env.storage().persistent().get(&pk).unwrap_or_else(|| panic!("not proposed"));
        if env.ledger().timestamp() < p.ready_at { panic!("not ready"); }
        if !registry(&env).is_destination(&p.to) { panic!("not a destination"); }
        env.storage().persistent().remove(&pk);
        let sk = Key::Spent(id.clone());
        env.storage().persistent().set(&sk, &true);
        env.storage().persistent().extend_ttl(&sk, TTL_THRESHOLD, TTL_EXTEND_TO);
        token::Client::new(&env, &get::<Address>(&env, Key::Token)).transfer(&env.current_contract_address(), &p.to, &p.amount);
        env.events().publish((symbol_short!("executed"), id), (p.to, p.amount));
    }

    pub fn cancel(env: Env, owner: Address, id: BytesN<32>) {
        if !is_owner(&env, &owner) { panic!("not an owner"); }
        owner.require_auth();
        not_compromised(&env, &owner);
        let pk = Key::Pending(id.clone());
        if !env.storage().persistent().has(&pk) { panic!("not proposed"); }
        env.storage().persistent().remove(&pk);
        let sk = Key::Spent(id.clone());
        env.storage().persistent().set(&sk, &true);
        env.storage().persistent().extend_ttl(&sk, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.events().publish((symbol_short!("cancelled"), id), owner);
    }

    pub fn owners(env: Env) -> Vec<Address> { owners(&env) }
    pub fn delay(env: Env) -> u64 { get(&env, Key::Delay) }
    pub fn registry(env: Env) -> Address { get(&env, Key::Registry) }
    pub fn token(env: Env) -> Address { get(&env, Key::Token) }
    pub fn pending(env: Env, id: BytesN<32>) -> Option<Pending> { env.storage().persistent().get(&Key::Pending(id)) }
    pub fn spent(env: Env, id: BytesN<32>) -> bool { env.storage().persistent().has(&Key::Spent(id)) }
}

mod test;
