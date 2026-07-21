#![no_std]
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
}

#[contract]
pub struct EscrowContract;

#[contractimpl]
impl EscrowContract {
    pub fn init(
        env: Env,
        buyer: Address,
        seller: Address,
        token: Address,
        signers: Vec<Address>,
        threshold: u32,
        timelock_window: u64,
        total: i128,
    ) {
        if env.storage().instance().has(&DataKey::Config) {
            panic!("already initialized");
        }
        if threshold == 0 || threshold > signers.len() {
            panic!("invalid threshold");
        }
        if total <= 0 {
            panic!("total must be positive");
        }
        if timelock_window == 0 {
            panic!("timelock window must be positive");
        }
        env.storage().instance().set(
            &DataKey::Config,
            &Config { buyer, seller, token, signers, threshold, timelock_window },
        );
        env.storage().instance().set(&DataKey::Released, &0i128);
        env.storage().instance().set(&DataKey::Total, &total);
        env.storage().instance().set(&DataKey::Settled, &false);
        // Rolling timelock starts ticking from deal open.
        env.storage().instance().set(&DataKey::LastActivity, &env.ledger().timestamp());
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

        let token_client = token::Client::new(&env, &cfg.token);
        token_client.transfer(&env.current_contract_address(), &cfg.seller, &amount);

        env.storage().instance().set(&DataKey::Released, &new_released);
        // Reset the rolling timelock anchor.
        env.storage().instance().set(&DataKey::LastActivity, &env.ledger().timestamp());

        if new_released == total {
            env.storage().instance().set(&DataKey::Settled, &true);
        }
    }

    /// Refund the buyer the REMAINING balance. Allowed by EITHER the rolling
    /// timelock (now >= last_activity + window, no signer) OR threshold signers
    /// (dispute / mutual cancel). Closes the escrow.
    pub fn refund(env: Env, approvers: Vec<Address>) {
        let cfg: Config = env.storage().instance().get(&DataKey::Config).unwrap();
        Self::ensure_not_settled(&env);

        let last_activity: u64 = env.storage().instance().get(&DataKey::LastActivity).unwrap();
        let past_deadline = env.ledger().timestamp() >= last_activity + cfg.timelock_window;
        if !past_deadline {
            Self::verify_threshold(&env, &cfg, &approvers);
        }

        let token_client = token::Client::new(&env, &cfg.token);
        let balance = token_client.balance(&env.current_contract_address());
        if balance > 0 {
            token_client.transfer(&env.current_contract_address(), &cfg.buyer, &balance);
        }

        env.storage().instance().set(&DataKey::Settled, &true);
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
    /// The current effective refund deadline (last_activity + window).
    pub fn deadline(env: Env) -> u64 {
        let cfg: Config = env.storage().instance().get(&DataKey::Config).unwrap();
        let last: u64 = env.storage().instance().get(&DataKey::LastActivity).unwrap();
        last + cfg.timelock_window
    }

    fn ensure_not_settled(env: &Env) {
        let settled: bool = env.storage().instance().get(&DataKey::Settled).unwrap_or(false);
        if settled { panic!("escrow already settled"); }
    }

    fn verify_threshold(_env: &Env, cfg: &Config, approvers: &Vec<Address>) {
        let mut count: u32 = 0;
        for approver in approvers.iter() {
            if cfg.signers.contains(&approver) {
                approver.require_auth();
                count += 1;
            }
        }
        if count < cfg.threshold {
            panic!("insufficient authorizations");
        }
    }
}

mod test;
