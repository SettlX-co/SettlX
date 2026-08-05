#![no_std]
use core::cmp::min;
use soroban_sdk::{
    contract, contractimpl, contracttype, token, Address, Env, Vec,
};

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    Config,
    Released,      // i128: cumulative amount released to the seller
    Total,         // i128: deal total (release ceiling)
    Settled,       // bool: fully closed
    LastActivity,  // u64: timestamp of init or last validated milestone (rolling timelock anchor)
    CreatedAt,     // u64: timestamp of init — fixed, never reset (absolute hard-cap anchor)
}

#[derive(Clone)]
#[contracttype]
pub struct Config {
    pub buyer: Address,
    pub seller: Address,
    pub token: Address,
    pub signers: Vec<Address>,
    pub threshold: u32,
    pub timelock_window: u64,   // seconds; refund allowed if now >= last_activity + window
    // Absolute hard cap on how long the rolling timelock can be pushed out,
    // measured from CreatedAt (not from the last reset). Without this, an
    // arbitrarily small release_amount tranche (e.g. 1 stroop) — as long as
    // it clears the 2-of-3 threshold — resets `LastActivity` exactly like a
    // real milestone would, letting a stalled or colluding deal push the
    // buyer's refund fallback out forever ("salami-slicing" the timelock).
    // The buyer is guaranteed a no-signer refund path by
    // `created_at + max_lifetime_secs` at the very latest, no matter how
    // many tiny releases happen in between.
    pub max_lifetime_secs: u64,
}

#[contract]
pub struct EscrowContract;

#[contractimpl]
impl EscrowContract {
    /// A real Soroban constructor (not a plain method the ABI happens to
    /// call `init`): the network runs this atomically as part of contract
    /// creation itself (`CreateContractV2` / `Operation.createCustomContract`
    /// with `constructorArgs`), so there is no ledger state where the
    /// contract exists but is not yet configured. That in-between state is
    /// exactly what a plain post-deploy `init()` call left open — anyone
    /// watching the network could race the deployer's own init transaction
    /// and take over an uninitialized contract with their own
    /// buyer/seller/signers. A constructor closes that window entirely.
    pub fn __constructor(
        env: Env,
        buyer: Address,
        seller: Address,
        token: Address,
        signers: Vec<Address>,
        threshold: u32,
        timelock_window: u64,
        max_lifetime_secs: u64,
        total: i128,
    ) {
        if threshold == 0 || threshold > signers.len() {
            panic!("invalid threshold");
        }
        // A repeated address in `signers` (e.g. the same key wired in twice
        // by a config mistake) would silently shrink the real number of
        // distinct parties below `threshold` — since verify_threshold now
        // only counts each distinct approver once, that config could make
        // the threshold permanently unsatisfiable (funds stuck until the
        // timelock/hard-cap fallback). Reject it up front instead.
        let mut seen: Vec<Address> = Vec::new(&env);
        for s in signers.iter() {
            if seen.contains(&s) {
                panic!("signers must be distinct");
            }
            seen.push_back(s);
        }
        if total <= 0 {
            panic!("total must be positive");
        }
        if timelock_window == 0 {
            panic!("timelock window must be positive");
        }
        if max_lifetime_secs < timelock_window {
            panic!("max lifetime must be at least one timelock window");
        }
        env.storage().instance().set(
            &DataKey::Config,
            &Config { buyer, seller, token, signers, threshold, timelock_window, max_lifetime_secs },
        );
        env.storage().instance().set(&DataKey::Released, &0i128);
        env.storage().instance().set(&DataKey::Total, &total);
        env.storage().instance().set(&DataKey::Settled, &false);
        // Rolling timelock starts ticking from deal open.
        let now = env.ledger().timestamp();
        env.storage().instance().set(&DataKey::LastActivity, &now);
        env.storage().instance().set(&DataKey::CreatedAt, &now);
    }

    /// Release a milestone tranche to the seller (2-of-3). Resets the rolling
    /// timelock: each validated milestone pushes the refund deadline forward by
    /// `timelock_window` from now.
    pub fn release_amount(env: Env, approvers: Vec<Address>, amount: i128) {
        let cfg: Config = env.storage().instance().get(&DataKey::Config).unwrap();
        Self::ensure_not_settled(&env);
        Self::verify_threshold(&env, &cfg, &approvers);

        if amount <= 0 {
            panic!("amount must be positive");
        }
        let total: i128 = env.storage().instance().get(&DataKey::Total).unwrap();
        let released: i128 = env.storage().instance().get(&DataKey::Released).unwrap();
        let new_released = released + amount;
        if new_released > total {
            panic!("tranche exceeds remaining balance");
        }

        // Checks-effects-interactions: all state is finalized BEFORE the
        // external token transfer, so nothing depends on code that runs
        // after we've already handed control to another contract.
        env.storage().instance().set(&DataKey::Released, &new_released);
        // Reset the rolling timelock anchor.
        env.storage().instance().set(&DataKey::LastActivity, &env.ledger().timestamp());
        if new_released == total {
            env.storage().instance().set(&DataKey::Settled, &true);
        }

        let token_client = token::Client::new(&env, &cfg.token);
        token_client.transfer(&env.current_contract_address(), &cfg.seller, &amount);
    }

    /// Refund the buyer the REMAINING balance. Allowed by EITHER the rolling
    /// timelock (now >= last_activity + window, no signer) OR threshold signers
    /// (dispute / mutual cancel). Closes the escrow.
    pub fn refund(env: Env, approvers: Vec<Address>) {
        let cfg: Config = env.storage().instance().get(&DataKey::Config).unwrap();
        Self::ensure_not_settled(&env);

        let past_deadline = env.ledger().timestamp() >= Self::effective_deadline(&env, &cfg);
        if !past_deadline {
            Self::verify_threshold(&env, &cfg, &approvers);
        }

        let token_client = token::Client::new(&env, &cfg.token);
        let balance = token_client.balance(&env.current_contract_address());

        // Checks-effects-interactions: close the escrow before the external
        // transfer, not after.
        env.storage().instance().set(&DataKey::Settled, &true);

        if balance > 0 {
            token_client.transfer(&env.current_contract_address(), &cfg.buyer, &balance);
        }
    }

    pub fn config(env: Env) -> Config {
        env.storage().instance().get(&DataKey::Config).unwrap()
    }
    pub fn released(env: Env) -> i128 {
        env.storage().instance().get(&DataKey::Released).unwrap_or(0)
    }
    pub fn total(env: Env) -> i128 {
        env.storage().instance().get(&DataKey::Total).unwrap_or(0)
    }
    pub fn is_settled(env: Env) -> bool {
        env.storage().instance().get(&DataKey::Settled).unwrap_or(false)
    }
    /// The current effective refund deadline: whichever comes FIRST of
    /// (a) the rolling window from the last validated milestone, or
    /// (b) the absolute hard cap from contract creation. (b) exists so that
    /// repeatedly resetting (a) with trivial releases can't push the
    /// buyer's no-signer refund fallback out indefinitely.
    pub fn deadline(env: Env) -> u64 {
        let cfg: Config = env.storage().instance().get(&DataKey::Config).unwrap();
        Self::effective_deadline(&env, &cfg)
    }

    fn effective_deadline(env: &Env, cfg: &Config) -> u64 {
        let last_activity: u64 = env.storage().instance().get(&DataKey::LastActivity).unwrap();
        let created_at: u64 = env.storage().instance().get(&DataKey::CreatedAt).unwrap();
        min(last_activity + cfg.timelock_window, created_at + cfg.max_lifetime_secs)
    }

    fn ensure_not_settled(env: &Env) {
        let settled: bool = env.storage().instance().get(&DataKey::Settled).unwrap_or(false);
        if settled { panic!("escrow already settled"); }
    }

    /// Counts DISTINCT authorized signers only — repeating the same address
    /// in `approvers` must never count twice, or a single compromised/
    /// malicious signer could satisfy a threshold of 2 alone by listing
    /// themselves twice (collapsing "2-of-3" down to "1-of-3").
    fn verify_threshold(env: &Env, cfg: &Config, approvers: &Vec<Address>) {
        let mut counted: Vec<Address> = Vec::new(env);
        for approver in approvers.iter() {
            if cfg.signers.contains(&approver) && !counted.contains(&approver) {
                approver.require_auth();
                counted.push_back(approver);
            }
        }
        if counted.len() < cfg.threshold {
            panic!("insufficient authorizations");
        }
    }
}

mod test;
