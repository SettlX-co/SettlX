#![no_std]
use soroban_sdk::{contract, contractclient, contractimpl, contracttype, symbol_short, token, xdr::ToXdr, Address, Bytes, BytesN, Env, Vec};

const LEDGERS_PER_DAY: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * LEDGERS_PER_DAY;
const TTL_EXTEND_TO: u32 = 120 * LEDGERS_PER_DAY;

#[contractclient(name = "RegistryClient")]
pub trait Registry {
    fn is_destination(env: Env, who: Address) -> bool;
    fn is_compromised(env: Env, who: Address) -> bool;
    fn is_vault(env: Env, who: Address) -> bool;
    fn admin(env: Env) -> Address;
    fn is_senior_guardian(env: Env, who: Address) -> bool;
    fn is_rescue_vetoed(env: Env, who: Address) -> bool;
}

/// The one thing asked of another vault: how many of its owners are healthy.
/// Only ever called on an address the registry lists as a vault it built.
#[contractclient(name = "VaultClient")]
pub trait Vault {
    fn healthy_owners(env: Env) -> u32;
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
    /// Marks a pending transfer as a rescue, so execute re-checks the target's health.
    Rescue(BytesN<32>),
}

/// One of several Stellar wallets the reserves are spread over. Two of three
/// owners start a transfer; it waits `delay` -- enforced here, not by the
/// caller -- and any one owner not declared compromised can cancel it. It can
/// only ever pay an address the registry lists, checked again at execution.
///
/// Declaring a leaked owner key compromised (two guardians, or the registry
/// admin; only the admin for a stamped key) stops that key from proposing,
/// cancelling or rescuing. So a stolen owner 0 -- the vault's own server key --
/// can neither move nor freeze the vault. A stolen stamped key (the co-signer
/// or the cold key, owners of every vault) can cancel every pending transfer on
/// every vault until the admin declares it: a freeze bounded by the multisig's
/// reaction time.
///
/// Stranded. With fewer than two healthy owners, one healthy owner may queue a
/// rescue (`rescue`), and with none the admin may, co-signed by a senior
/// guardian (`admin_rescue`): only into another vault the registry built and
/// lists, with two healthy owners, and that no guardian has vetoed as a rescue
/// target (registry `veto_rescue_target`). The target is checked again when it
/// runs, so one guardian can stop a rescue by vetoing its target, before it is
/// queued or during its delay. While one honest guardian holds the role and
/// watches, a compromised admin multisig cannot rescue a vault into a target of
/// its choosing for at least the registry's guardian-removal delay (see
/// vault-registry, "What this guarantees").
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

/// A stranded balance may only move to a vault that can itself act: at least
/// two healthy owners, so its funds are neither frozen nor one key from theft.
fn target_is_healthy(env: &Env, to: &Address) {
    if VaultClient::new(env, to).healthy_owners() < 2 { panic!("target vault not healthy"); }
}

fn healthy_owners(env: &Env) -> u32 {
    let r = registry(env);
    owners(env).iter().filter(|o| !r.is_compromised(o)).count() as u32
}

/// Queues a transfer behind the delay. Callers have already checked who may
/// ask and where it may go; this checks the amount and that the id is fresh.
fn queue(env: &Env, to: Address, amount: i128, salt: BytesN<32>) -> BytesN<32> {
    if amount <= 0 { panic!("zero amount"); }
    let id = ReserveVault::transfer_id(env.clone(), to.clone(), amount, salt);
    let pk = Key::Pending(id.clone());
    if env.storage().persistent().has(&pk) || env.storage().persistent().has(&Key::Spent(id.clone())) { panic!("already used"); }
    let ready_at = env.ledger().timestamp() + get::<u64>(env, Key::Delay);
    env.storage().persistent().set(&pk, &Pending { to: to.clone(), amount, ready_at });
    env.storage().persistent().extend_ttl(&pk, TTL_THRESHOLD, TTL_EXTEND_TO);
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    env.events().publish((symbol_short!("proposed"), id.clone()), (to, amount, ready_at));
    id
}

/// A guardian (or the admin) vetoed this vault as a rescue target: the
/// guardians' answer to a compromised admin rescuing into a vault of its own.
fn target_not_vetoed(env: &Env, to: &Address) {
    if registry(env).is_rescue_vetoed(to) { panic!("rescue target vetoed"); }
}

/// A rescue's target rules and queueing, shared by `rescue` and `admin_rescue`:
/// another registry vault, never this one, not vetoed as a rescue target, with
/// two healthy owners of its own.
fn queue_rescue(env: &Env, to: Address, amount: i128, salt: BytesN<32>, by: Address) -> BytesN<32> {
    if to == env.current_contract_address() || !registry(env).is_vault(&to) { panic!("not a vault"); }
    target_not_vetoed(env, &to);
    target_is_healthy(env, &to);
    let id = queue(env, to, amount, salt);
    let rk = Key::Rescue(id.clone());
    env.storage().persistent().set(&rk, &true);
    env.storage().persistent().extend_ttl(&rk, TTL_THRESHOLD, TTL_EXTEND_TO);
    env.events().publish((symbol_short!("rescue"), id.clone()), by);
    id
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
        if !registry(&env).is_destination(&to) { panic!("not a destination"); }
        queue(&env, to, amount, salt)
    }

    /// The way out for a vault that has fewer than two healthy owners: one
    /// healthy owner queues the whole balance, or part of it, to another
    /// vault the registry lists and no guardian has vetoed as a rescue target.
    /// It waits the same delay as any transfer, and any healthy owner can
    /// cancel it. While two owners are healthy it is refused, so no single key
    /// can use it.
    pub fn rescue(env: Env, owner: Address, to: Address, amount: i128, salt: BytesN<32>) -> BytesN<32> {
        owner.require_auth();
        if !is_owner(&env, &owner) { panic!("not an owner"); }
        not_compromised(&env, &owner);
        if healthy_owners(&env) >= 2 { panic!("not stranded"); }
        queue_rescue(&env, to, amount, salt, owner)
    }

    /// The last way out: when every owner has been declared, the registry
    /// admin (a multisig) can queue the balance to a healthy vault, under the
    /// same target rules and delay as `rescue`. While any owner is healthy it
    /// is refused, so the admin does not stand in for the owners. The admin
    /// does not act alone: a guardian who has held the role for a full registry
    /// delay and is not declared must authorise this same call, so the admin
    /// cannot first dismiss or outwait every guardian who could object; and
    /// any one guardian can still stop it by vetoing the target.
    pub fn admin_rescue(env: Env, guardian: Address, to: Address, amount: i128, salt: BytesN<32>) -> BytesN<32> {
        let r = registry(&env);
        let admin = r.admin();
        admin.require_auth();
        guardian.require_auth();
        if healthy_owners(&env) != 0 { panic!("not stranded"); }
        if !r.is_senior_guardian(&guardian) { panic!("not a senior guardian"); }
        let id = queue_rescue(&env, to, amount, salt, admin);
        env.events().publish((symbol_short!("cosigned"), id.clone()), guardian);
        id
    }

    pub fn healthy_owners(env: Env) -> u32 { healthy_owners(&env) }

    pub fn execute(env: Env, id: BytesN<32>) {
        let pk = Key::Pending(id.clone());
        let p: Pending = env.storage().persistent().get(&pk).unwrap_or_else(|| panic!("not proposed"));
        if env.ledger().timestamp() < p.ready_at { panic!("not ready"); }
        if !registry(&env).is_destination(&p.to) { panic!("not a destination"); }
        let rk = Key::Rescue(id.clone());
        if env.storage().persistent().has(&rk) {
            // A veto cast during the delay stops the rescue; an ordinary transfer ignores it.
            target_not_vetoed(&env, &p.to);
            target_is_healthy(&env, &p.to);
            env.storage().persistent().remove(&rk);
        }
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
        env.storage().persistent().remove(&Key::Rescue(id.clone()));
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
