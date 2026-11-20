#![no_std]
use soroban_sdk::{contract, contractimpl, contracttype, symbol_short, token, Address, Bytes, BytesN, Env, Vec};

pub const KIND_VAULT: u32 = 1;
pub const KIND_HOT: u32 = 2;
pub const MIN_DELAY: u64 = 86_400;
/// The shortest guardian-removal delay off the Stellar testnet. On every network it is also at least three delays.
pub const MIN_GUARDIAN_REMOVAL_DELAY: u64 = 7 * 86_400;
/// The longest guardian-removal delay, on every network: beyond it a typo would make guardians unremovable.
pub const MAX_GUARDIAN_REMOVAL_DELAY: u64 = 365 * 86_400;
/// How long after it falls due a scheduled removal can still be finalized; after that it lapses.
pub const GUARDIAN_REMOVAL_WINDOW: u64 = 7 * 86_400;
pub const TESTNET_PASSPHRASE: &str = "Test SDF Network ; September 2015";

const LEDGERS_PER_DAY: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * LEDGERS_PER_DAY;
const TTL_EXTEND_TO: u32 = 120 * LEDGERS_PER_DAY;

#[derive(Clone)]
#[contracttype]
pub struct Config {
    pub admin: Address,
    pub delay: u64,
    /// How long a scheduled guardian removal waits before it can be finalized. Fixed at deployment.
    pub guardian_removal_delay: u64,
    pub vault_wasm: BytesN<32>,
    pub token: Address,
    pub cosigner: Address,
    pub cold: Address,
}

#[derive(Clone)]
#[contracttype]
pub struct Entry {
    pub kind: u32,
    pub active_at: u64,
}

/// A guardian's vote to declare an address compromised: the first voter and when it voted.
#[derive(Clone)]
#[contracttype]
pub struct Vote {
    pub voter: Address,
    pub at: u64,
}

#[derive(Clone)]
#[contracttype]
pub enum Key {
    Config,
    Entry(Address),
    Compromised(Address),
    /// Holds the ledger timestamp (u64) at which the address became a guardian.
    Guardian(Address),
    /// Holds the time (u64) a scheduled guardian removal becomes final.
    GuardianRemoval(Address),
    Creator(Address),
    FromRegistry(Address),
    /// The shared co-signer and cold keys stamped into every vault.
    Protected(Address),
    /// Never a rescue target, for good. Registry-built vaults only.
    Vetoed(Address),
    /// The pending guardian vote (Vote) to declare the address. A second, different guardian completes it.
    CompromiseVote(Address),
}

/// Where reserves on Stellar may go, and the only way a vault is born.
/// Same rules as the EVM VaultRegistry + VaultFactory: additions wait the
/// delay, listing removals are immediate, a declaration is final, and every
/// vault is owned by [owner0, cosigner, cold] with the last two set here.
///
/// Declaring an address compromised. Two guardians, or the admin, declare a
/// leaked hot wallet, a vault's server key or a vault. One guardian alone only
/// votes (cmp_vote); the declaration takes effect (compromis) when a second,
/// different guardian votes within one `delay` of the first, while the first
/// still holds the role. One key is not enough because a declaration delists
/// for good: one rogue guardian could otherwise declare every destination, and
/// each replacement during its announcement, and freeze all reserve movement
/// until its removal. The admin declares alone, at once. The co-signer and
/// cold keys are stamped into every vault, so they are the admin's alone to
/// declare; guardians cannot, not even two of them.
///
/// Vetoing a rescue target. What one guardian (or the admin) does alone is
/// veto a rescue target (veto): from then on, for good, no rescue -- an
/// owner's or the admin's -- can be queued into that vault, or run into it if
/// queued before. Nothing else changes: it stays listed, a destination for
/// ordinary 2-of-3 transfers, and a source. One key is enough here because a
/// veto only ever stops a rescue, and a rescue is the only way a compromised
/// multisig can move reserves. Only a vault this registry built can be vetoed,
/// as only one can be a rescue target, so a guardian cannot veto the addresses
/// of vaults not yet built. A vault can be vetoed from its creation, a full
/// `delay` before it can receive a rescue, so a guardian should veto a vault it
/// did not expect when it is created, not wait for the rescue.
///
/// Guardians. The admin's fallback rescue (reserve-vault `admin_rescue`) needs
/// a senior guardian: one that has held the role for a full `delay`, is not
/// declared and is not a stamped key. A guardian leaves only through
/// `remove_guardian`, which takes effect `guardian_removal_delay` later (at
/// least three delays, and at least seven days off the Stellar testnet; at
/// most 365 days, since a typo beyond that would make guardians unremovable;
/// 14 days by default), and until then it keeps every power it has: its veto
/// and its vote. A removal not finalized within GUARDIAN_REMOVAL_WINDOW after
/// it falls due lapses (grd_lapse), and the admin must schedule afresh, with a
/// fresh delay and a fresh grd_rm: a schedule left armed would give a multisig
/// compromised months later an instant removal. The admin's fastest path to a
/// rescue is to add a guardian of its own (one delay until it is senior) and
/// propose (one delay until it runs); a removal at least three delays long
/// keeps every honest guardian in its role, able to veto the rescue target,
/// until that rescue could run. A later rescue gains the admin nothing as long
/// as the target was vetoed at its creation: the veto outlives the guardian.
///
/// What this guarantees, and what it does not: no single key, machine or
/// guardian can take vault reserves, and no single guardian can freeze routine
/// reserve movement; a stolen stamped key can cancel pending transfers until
/// the admin declares it (see reserve-vault). While one honest guardian holds
/// the role and watches, a compromised admin multisig cannot rescue a vault
/// into a target of its choosing for at least the guardian-removal delay. The
/// hot wallet is a classic account this registry lists: the host's hot key
/// can spend its float (at most the hot ceiling), which is not reserves. The
/// admin has no lever on it beyond announcing a destination, which pages
/// (announced), counts only one delay later, and which two guardians can
/// declare compromised in that window. Every step pages (grd_add, grd_rm,
/// grd_lapse, announced, veto, cmp_vote, compromis, and the vault's rescue
/// events). Past that window a compromised multisig is
/// not contained: once the honest guardians are
/// gone, a guardian it added can co-sign its rescues into a target nobody
/// vetoed. This is time, not a cryptographic guarantee, and nothing here helps
/// if no honest guardian is left. What one rogue guardian can still do: veto
/// every existing vault as a rescue target, and cast single votes, which do
/// nothing alone. Its vetoes outlive its removal, so a stranded vault's rescue
/// then goes to a vault built afterwards (one delay to list). Two rogue
/// guardians together can declare, and so freeze, as one could before. A
/// guardian keeps its role, its veto and its vote even when it is declared
/// (that only strips its seniority).
#[contract]
pub struct VaultRegistry;

fn config(env: &Env) -> Config {
    env.storage().instance().get(&Key::Config).unwrap()
}

fn bump(env: &Env, k: &Key) {
    env.storage().persistent().extend_ttl(k, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn on_testnet(env: &Env) -> bool {
    let h = env.crypto().sha256(&Bytes::from_slice(env, TESTNET_PASSPHRASE.as_bytes()));
    env.ledger().network_id() == h.to_bytes()
}

fn entry(env: &Env, who: &Address) -> Option<Entry> {
    env.storage().persistent().get(&Key::Entry(who.clone()))
}

fn flag(env: &Env, k: Key) -> bool {
    env.storage().persistent().get::<Key, bool>(&k).unwrap_or(false)
}

fn set_flag(env: &Env, k: Key) {
    env.storage().persistent().set(&k, &true);
    bump(env, &k);
}

/// When `who` became a guardian, if it is one. Guardian is not a bare flag, so
/// presence is tested with `has`, never read as a bool.
fn guardian_since(env: &Env, who: &Address) -> Option<u64> {
    env.storage().persistent().get(&Key::Guardian(who.clone()))
}

fn is_guardian(env: &Env, who: &Address) -> bool {
    env.storage().persistent().has(&Key::Guardian(who.clone()))
}

/// A schedule left armed would later give a compromised multisig an instant removal, with no fresh page.
fn lapsed(env: &Env, due: u64) -> bool {
    env.ledger().timestamp() >= due + GUARDIAN_REMOVAL_WINDOW
}

fn list(env: &Env, who: &Address, kind: u32, active_at: u64) {
    if flag(env, Key::Compromised(who.clone())) { panic!("address is compromised"); }
    if entry(env, who).is_some() { panic!("already listed"); }
    let k = Key::Entry(who.clone());
    env.storage().persistent().set(&k, &Entry { kind, active_at });
    bump(env, &k);
    env.events().publish((symbol_short!("announced"), who.clone()), (kind, active_at));
}

#[contractimpl]
impl VaultRegistry {
    pub fn __constructor(env: Env, admin: Address, delay: u64, guardian_removal_delay: u64, vault_wasm: BytesN<32>, token: Address, cosigner: Address, cold: Address, hot: Address) {
        if delay < MIN_DELAY && !on_testnet(&env) { panic!("delay below one day"); }
        // Three delays everywhere: a guardian the admin adds (one delay to seniority) and its rescue
        // (one more) must not outlast the honest guardians' removal.
        if guardian_removal_delay < delay.saturating_mul(3) { panic!("guardian-removal delay below three delays"); }
        // The same test-network allowance as the delay floor above.
        if guardian_removal_delay < MIN_GUARDIAN_REMOVAL_DELAY && !on_testnet(&env) { panic!("guardian-removal delay below seven days"); }
        // On every network: a huge value would make every schedule overflow, so no guardian could ever leave.
        if guardian_removal_delay > MAX_GUARDIAN_REMOVAL_DELAY { panic!("guardian-removal delay above 365 days"); }
        // A stamped key listed as a destination could be declared by two guardians.
        if hot == cosigner || hot == cold { panic!("key is protected"); }
        set_flag(&env, Key::Protected(cosigner.clone()));
        set_flag(&env, Key::Protected(cold.clone()));
        env.storage().instance().set(&Key::Config, &Config { admin, delay, guardian_removal_delay, vault_wasm, token, cosigner, cold });
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        // The hot wallet is the deployment's first destination, live at once.
        list(&env, &hot, KIND_HOT, env.ledger().timestamp());
    }

    pub fn create_vault(env: Env, creator: Address, owner0: Address, salt: BytesN<32>) -> Address {
        creator.require_auth();
        if !flag(&env, Key::Creator(creator.clone())) { panic!("not a creator"); }
        if flag(&env, Key::Compromised(creator.clone())) { panic!("creator is compromised"); }
        if flag(&env, Key::Compromised(owner0.clone())) { panic!("owner is compromised"); }
        let c = config(&env);
        // A key declared before it was stamped would be born into every new vault dead.
        if flag(&env, Key::Compromised(c.cosigner.clone())) || flag(&env, Key::Compromised(c.cold.clone())) { panic!("key is compromised"); }
        let owners: Vec<Address> = soroban_sdk::vec![&env, owner0, c.cosigner.clone(), c.cold.clone()];
        let vault = env.deployer().with_current_contract(salt)
            .deploy_v2(c.vault_wasm.clone(), (c.token.clone(), env.current_contract_address(), c.delay, owners));
        // The address is predictable from the salt; one the admin already
        // protected through set_keys would be a vault guardians cannot judge.
        if flag(&env, Key::Protected(vault.clone())) { panic!("vault address is protected"); }
        set_flag(&env, Key::FromRegistry(vault.clone()));
        list(&env, &vault, KIND_VAULT, env.ledger().timestamp() + c.delay);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        vault
    }

    pub fn retire_vault(env: Env, creator: Address, vault: Address) {
        creator.require_auth();
        if !flag(&env, Key::Creator(creator.clone())) { panic!("not a creator"); }
        if flag(&env, Key::Compromised(creator.clone())) { panic!("creator is compromised"); }
        if !flag(&env, Key::FromRegistry(vault.clone())) { panic!("not from this registry"); }
        let held = token::Client::new(&env, &config(&env).token).balance(&vault);
        if held != 0 { panic!("vault not empty"); }
        env.storage().persistent().remove(&Key::Entry(vault.clone()));
        env.events().publish((symbol_short!("removed"), vault), ());
    }

    pub fn announce(env: Env, who: Address, kind: u32) {
        config(&env).admin.require_auth();
        if kind != KIND_VAULT && kind != KIND_HOT { panic!("unknown kind"); }
        // Vault kind belongs to what this registry built; the admin cannot
        // dress an arbitrary address up as a vault.
        if kind == KIND_VAULT && !flag(&env, Key::FromRegistry(who.clone())) { panic!("not from this registry"); }
        // A listed address is one two guardians may declare, so a stamped key
        // (admin-only to declare) can never be listed.
        if flag(&env, Key::Protected(who.clone())) { panic!("key is protected"); }
        let c = config(&env);
        list(&env, &who, kind, env.ledger().timestamp() + c.delay);
    }

    pub fn remove(env: Env, who: Address) {
        config(&env).admin.require_auth();
        env.storage().persistent().remove(&Key::Entry(who.clone()));
        env.events().publish((symbol_short!("removed"), who), ());
    }

    // Configuration changes each publish an event so a monitor can alert on
    // them: crt_add, crt_rm, grd_add, grd_rm (scheduled, with its due time),
    // grd_out (final), keys.
    pub fn add_creator(env: Env, who: Address) {
        config(&env).admin.require_auth();
        set_flag(&env, Key::Creator(who.clone()));
        env.events().publish((symbol_short!("crt_add"), who), ());
    }
    pub fn remove_creator(env: Env, who: Address) {
        config(&env).admin.require_auth();
        env.storage().persistent().remove(&Key::Creator(who.clone()));
        env.events().publish((symbol_short!("crt_rm"), who), ());
    }
    /// A guardian carries the ledger time it joined; adding one that already
    /// is does not move it, so seniority cannot be reset (or earned) by re-adding.
    pub fn add_guardian(env: Env, who: Address) {
        let admin = config(&env).admin;
        admin.require_auth();
        // The admin vouching for itself, or for a stamped key, would make the
        // co-signature the admin's own.
        if who == admin || flag(&env, Key::Protected(who.clone())) { panic!("cannot be a guardian"); }
        // Already a guardian: its record is kept alive, nothing else changes, nothing is announced.
        if is_guardian(&env, &who) { bump(&env, &Key::Guardian(who)); return; }
        let k = Key::Guardian(who.clone());
        env.storage().persistent().set(&k, &env.ledger().timestamp());
        bump(&env, &k);
        env.events().publish((symbol_short!("grd_add"), who), ());
    }
    /// Only schedules the removal, `guardian_removal_delay` out: until
    /// `finalize_guardian_removal` the guardian keeps every power, so the admin
    /// cannot dismiss the people who could object to what it is about to do.
    /// A lapsed schedule is replaced, and its lapse announced.
    pub fn remove_guardian(env: Env, who: Address) {
        let c = config(&env);
        c.admin.require_auth();
        if !is_guardian(&env, &who) { panic!("not a guardian"); }
        let k = Key::GuardianRemoval(who.clone());
        // While a schedule is live, a second call must not push the exit further out, nor pull it in.
        if let Some(previous) = env.storage().persistent().get::<Key, u64>(&k) {
            if !lapsed(&env, previous) { panic!("removal already scheduled"); }
            env.events().publish((symbol_short!("grd_lapse"), who.clone()), ());
        }
        let due = env.ledger().timestamp() + c.guardian_removal_delay;
        env.storage().persistent().set(&k, &due);
        bump(&env, &k);
        env.events().publish((symbol_short!("grd_rm"), who), due);
    }
    /// Anyone may complete a removal once its delay is out, and before it lapses.
    pub fn finalize_guardian_removal(env: Env, who: Address) {
        let k = Key::GuardianRemoval(who.clone());
        let due: u64 = env.storage().persistent().get(&k).unwrap_or_else(|| panic!("removal not due"));
        if env.ledger().timestamp() < due { panic!("removal not due"); }
        if lapsed(&env, due) { panic!("removal lapsed"); }
        env.storage().persistent().remove(&Key::Guardian(who.clone()));
        env.storage().persistent().remove(&k);
        env.events().publish((symbol_short!("grd_out"), who), ());
    }
    /// Anyone may clear a removal not finalized within GUARDIAN_REMOVAL_WINDOW of falling due.
    pub fn expire_guardian_removal(env: Env, who: Address) {
        let k = Key::GuardianRemoval(who.clone());
        let due: u64 = env.storage().persistent().get(&k).unwrap_or_else(|| panic!("removal not lapsed"));
        if !lapsed(&env, due) { panic!("removal not lapsed"); }
        env.storage().persistent().remove(&k);
        env.events().publish((symbol_short!("grd_lapse"), who), ());
    }

    /// For vaults created from now on. The new pair is protected like the old
    /// one, and the old pair stays protected: vaults already built keep it.
    pub fn set_keys(env: Env, cosigner: Address, cold: Address) {
        let mut c = config(&env);
        c.admin.require_auth();
        // A rotation is public before it runs; a key declared in the meantime
        // (by two guardians or the admin) must not be stamped into new vaults.
        if flag(&env, Key::Compromised(cosigner.clone())) || flag(&env, Key::Compromised(cold.clone())) { panic!("key is compromised"); }
        // Protecting an address takes it out of the guardians' reach, so a
        // guardian, a vault or a listed address cannot be made a key.
        for k in [&cosigner, &cold] {
            if is_guardian(&env, k) || flag(&env, Key::FromRegistry(k.clone())) || entry(&env, k).is_some() { panic!("not a key"); }
        }
        c.cosigner = cosigner.clone();
        c.cold = cold.clone();
        set_flag(&env, Key::Protected(cosigner.clone()));
        set_flag(&env, Key::Protected(cold.clone()));
        env.storage().instance().set(&Key::Config, &c);
        env.events().publish((symbol_short!("keys"),), (cosigner, cold));
    }

    /// Declares `who` compromised, for good: unlisted and never listed again.
    /// The admin declares alone, at once. A guardian casts a vote: the first
    /// is recorded, and a second, different guardian's vote makes it take
    /// effect -- while the first voter still holds the role, and within one
    /// `delay` of the first vote. A vote by a guardian who has since left, or
    /// older than that, is replaced, not counted (its own guardian may cast it
    /// afresh): otherwise an honest guardian's vote, never seconded, would wait
    /// for any guardian added years later to complete it alone. Two guardians,
    /// because a declaration delists: one rogue guardian alone could otherwise
    /// keep every vault and the hot wallet without a destination until its
    /// removal.
    pub fn declare_compromised(env: Env, by: Address, who: Address) {
        by.require_auth();
        let c = config(&env);
        let is_admin = by == c.admin;
        // Even two guardians must not be able to leave every vault with a single
        // usable owner, so the shared keys are the admin's alone to declare.
        // A vault is never a stamped key, so protecting its address (as the admin
        // can through set_keys) must not take it out of the guardians' reach.
        let vault_like = flag(&env, Key::FromRegistry(who.clone())) || entry(&env, &who).is_some();
        if flag(&env, Key::Protected(who.clone())) && !is_admin && !vault_like { panic!("only the admin declares a stamped key"); }
        if !is_guardian(&env, &by) && !is_admin { panic!("not a guardian"); }
        if flag(&env, Key::Compromised(who.clone())) { panic!("already compromised"); }
        let vk = Key::CompromiseVote(who.clone());
        if !is_admin {
            let now = env.ledger().timestamp();
            let live = env.storage().persistent().get::<Key, Vote>(&vk)
                .filter(|v| is_guardian(&env, &v.voter) && now < v.at.saturating_add(c.delay));
            match live {
                Some(v) if v.voter == by => panic!("already voted"),
                Some(_) => {}
                None => {
                    env.storage().persistent().set(&vk, &Vote { voter: by.clone(), at: now });
                    bump(&env, &vk);
                    env.events().publish((symbol_short!("cmp_vote"), who), by);
                    return;
                }
            }
        }
        set_flag(&env, Key::Compromised(who.clone()));
        env.storage().persistent().remove(&Key::Entry(who.clone()));
        env.storage().persistent().remove(&vk);
        env.events().publish((symbol_short!("compromis"), who), by);
    }

    /// Never let a rescue go to this vault. One guardian suffices (the admin
    /// may too), and it is for good. It only ever stops a rescue: the vault
    /// stays listed, a destination for ordinary 2-of-3 transfers, and a
    /// source, so it cannot freeze routine movement. Only a vault this
    /// registry built, the only kind a rescue can go to: otherwise one rogue
    /// guardian could veto the registry's future (predictable) vault addresses
    /// and leave no rescue target even after its removal.
    pub fn veto_rescue_target(env: Env, by: Address, who: Address) {
        by.require_auth();
        if by != config(&env).admin && !is_guardian(&env, &by) { panic!("not a guardian"); }
        if !flag(&env, Key::FromRegistry(who.clone())) { panic!("not a vault"); }
        let k = Key::Vetoed(who.clone());
        if flag(&env, k.clone()) { panic!("already vetoed"); }
        set_flag(&env, k);
        env.events().publish((symbol_short!("veto"), who), by);
    }

    pub fn is_vault(env: Env, who: Address) -> bool {
        matches!(entry(&env, &who), Some(e) if e.kind == KIND_VAULT && e.active_at <= env.ledger().timestamp())
    }

    pub fn is_destination(env: Env, who: Address) -> bool {
        matches!(entry(&env, &who), Some(e) if e.active_at <= env.ledger().timestamp())
    }

    pub fn is_compromised(env: Env, who: Address) -> bool { flag(&env, Key::Compromised(who)) }
    pub fn is_rescue_vetoed(env: Env, who: Address) -> bool { flag(&env, Key::Vetoed(who)) }
    /// The recorded guardian vote on `who`, if any: (first voter, when it voted). It may have
    /// expired, or its voter left the role; then the next guardian's vote replaces it.
    pub fn compromise_vote(env: Env, who: Address) -> Option<(Address, u64)> {
        env.storage().persistent().get::<Key, Vote>(&Key::CompromiseVote(who)).map(|v| (v.voter, v.at))
    }
    pub fn is_protected(env: Env, who: Address) -> bool { flag(&env, Key::Protected(who)) }
    pub fn is_guardian(env: Env, who: Address) -> bool { is_guardian(&env, &who) }
    /// A guardian for at least the registry delay, not declared and not a stamped key: the only
    /// kind whose co-signature the admin's fallback rescue accepts.
    pub fn is_senior_guardian(env: Env, who: Address) -> bool {
        match guardian_since(&env, &who) {
            Some(since) => since + config(&env).delay <= env.ledger().timestamp() && !flag(&env, Key::Compromised(who.clone())) && !flag(&env, Key::Protected(who)),
            None => false,
        }
    }
    pub fn admin(env: Env) -> Address { config(&env).admin }
    pub fn from_registry(env: Env, who: Address) -> bool { flag(&env, Key::FromRegistry(who)) }
    pub fn delay(env: Env) -> u64 { config(&env).delay }
    pub fn guardian_removal_delay(env: Env) -> u64 { config(&env).guardian_removal_delay }
    pub fn keys(env: Env) -> (Address, Address) { let c = config(&env); (c.cosigner, c.cold) }
    pub fn kind_of(env: Env, who: Address) -> u32 { entry(&env, &who).map(|e| e.kind).unwrap_or(0) }
}

mod test;
