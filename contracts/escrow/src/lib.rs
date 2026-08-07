#![no_std]
use core::cmp::min;
use soroban_sdk::{
    contract, contractimpl, contracttype, token, Address, Env, Vec,
};

// ~5s per ledger. State is touched on every release/payout, so a deal that is
// making any progress keeps extending itself; a dormant one still survives
// well past the longest realistic timelock window.
const LEDGERS_PER_DAY: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * LEDGERS_PER_DAY;
const TTL_EXTEND_TO: u32 = 90 * LEDGERS_PER_DAY;

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    Config,
    Released,      // i128: cumulative amount released to the seller
    Total,         // i128: deal total (seller release ceiling)
    BufferSpent,   // i128: cumulative amount paid out of the ancillary buffer
    PlatformPaid,  // i128: cumulative amount paid to the platform (subset of BufferSpent)
    Settled,       // bool: fully closed
    LastActivity,  // u64: timestamp of init or last validated milestone (rolling timelock anchor)
    CreatedAt,     // u64: timestamp of init — fixed, never reset (absolute hard-cap anchor)
    Payout(u64),   // marker: this payout reference has already executed (idempotency)
}

#[derive(Clone)]
#[contracttype]
pub struct Config {
    pub buyer: Address,
    pub seller: Address,
    /// Destination for the platform fee. Fixed at construction, so paying the
    /// fee needs no per-payment destination check.
    pub platform: Address,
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
    /// The "X% overshoot" allowance, held IN this contract alongside the
    /// invoice and funded with it. Spendable only via `pay_platform_fee` and
    /// `pay_third_party`, never via `release_amount` — the seller can never be
    /// paid out of it. Whatever is left belongs to the buyer.
    pub buffer_total: i128,
    /// Ceiling on what may be paid to `platform`, drawn from `buffer_total`.
    /// Fixed at construction so the fee cannot be inflated mid-deal.
    pub platform_fee: i128,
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
    ///
    /// The contract expects to be funded with `total + buffer_total`.
    pub fn __constructor(
        env: Env,
        buyer: Address,
        seller: Address,
        platform: Address,
        token: Address,
        signers: Vec<Address>,
        threshold: u32,
        timelock_window: u64,
        max_lifetime_secs: u64,
        total: i128,
        buffer_total: i128,
        platform_fee: i128,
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
        if buffer_total < 0 {
            panic!("buffer total must not be negative");
        }
        if platform_fee < 0 {
            panic!("platform fee must not be negative");
        }
        // The platform fee is drawn FROM the buffer, so a fee larger than the
        // whole allowance could never be paid in full — reject the config
        // rather than discover it at payment time.
        if platform_fee > buffer_total {
            panic!("platform fee exceeds buffer total");
        }
        if timelock_window == 0 {
            panic!("timelock window must be positive");
        }
        if max_lifetime_secs < timelock_window {
            panic!("max lifetime must be at least one timelock window");
        }
        env.storage().instance().set(
            &DataKey::Config,
            &Config {
                buyer, seller, platform, token, signers, threshold,
                timelock_window, max_lifetime_secs, buffer_total, platform_fee,
            },
        );
        env.storage().instance().set(&DataKey::Released, &0i128);
        env.storage().instance().set(&DataKey::Total, &total);
        env.storage().instance().set(&DataKey::BufferSpent, &0i128);
        env.storage().instance().set(&DataKey::PlatformPaid, &0i128);
        env.storage().instance().set(&DataKey::Settled, &false);
        // Rolling timelock starts ticking from deal open.
        let now = env.ledger().timestamp();
        env.storage().instance().set(&DataKey::LastActivity, &now);
        env.storage().instance().set(&DataKey::CreatedAt, &now);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Release a milestone tranche to the seller (2-of-3). Resets the rolling
    /// timelock: each validated milestone pushes the refund deadline forward by
    /// `timelock_window` from now.
    ///
    /// Draws ONLY against `Total`. The buffer is a separate allowance with its
    /// own ceiling and its own payees — the seller can never be paid from it.
    ///
    /// Note that fully releasing `Total` deliberately does NOT settle the
    /// contract: the buffer may still hold unspent funds, and auto-settling
    /// here would strand them forever (the original reason the buffer was kept
    /// out of the contract entirely). The escrow closes via `refund`, which
    /// returns everything left to the buyer.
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
        // Reset the rolling timelock anchor. Only seller releases do this —
        // see the note on pay_third_party.
        env.storage().instance().set(&DataKey::LastActivity, &env.ledger().timestamp());
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);

        let token_client = token::Client::new(&env, &cfg.token);
        token_client.transfer(&env.current_contract_address(), &cfg.seller, &amount);
    }

    /// Pay the platform fee out of the buffer allowance (2-of-3).
    ///
    /// Needs no buyer signature because BOTH the destination (`cfg.platform`)
    /// and the ceiling (`cfg.platform_fee`) are fixed at construction — the
    /// buyer already agreed to both when the deal was created, and neither can
    /// be changed afterwards. Contrast `pay_third_party`, where the payee is
    /// arbitrary and the buyer must therefore sign.
    ///
    /// `payout_ref` makes the call idempotent — see `pay_third_party`.
    pub fn pay_platform_fee(env: Env, approvers: Vec<Address>, amount: i128, payout_ref: u64) {
        let cfg: Config = env.storage().instance().get(&DataKey::Config).unwrap();
        Self::ensure_not_settled(&env);
        Self::verify_threshold(&env, &cfg, &approvers);
        Self::claim_payout_ref(&env, payout_ref);

        if amount <= 0 {
            panic!("amount must be positive");
        }
        let platform_paid: i128 = env.storage().instance().get(&DataKey::PlatformPaid).unwrap();
        if platform_paid + amount > cfg.platform_fee {
            panic!("exceeds platform fee");
        }
        let spent = Self::charge_buffer(&env, &cfg, amount);
        env.storage().instance().set(&DataKey::PlatformPaid, &(platform_paid + amount));
        env.storage().instance().set(&DataKey::BufferSpent, &spent);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);

        let token_client = token::Client::new(&env, &cfg.token);
        token_client.transfer(&env.current_contract_address(), &cfg.platform, &amount);
    }

    /// Pay an ancillary cost out of the buffer allowance to an arbitrary payee
    /// — an inspector against a registered invoice, or any third party whose
    /// amount was declared in the milestone.
    ///
    /// Requires the 2-of-3 threshold AND the buyer's own signature. The buyer
    /// signature is the point: the payee is not fixed anywhere in the config,
    /// so without it the signer quorum alone could direct buffer funds to any
    /// address it liked. Since the quorum institutions are operated by the
    /// platform, that would leave the buffer effectively unprotected. "Declared
    /// in the milestone and validated by the buyer" is enforced here, on chain,
    /// not merely recorded off chain.
    ///
    /// Paying the seller through this path is refused outright: it would be a
    /// way to top the seller up beyond `Total` while bypassing the milestone
    /// release ceiling.
    ///
    /// Deliberately does NOT reset the rolling timelock. The timelock protects
    /// the buyer against a stalled *delivery*, and delivery progress is
    /// measured by seller releases alone. If ancillary payouts pushed the
    /// deadline out, a quorum could defer the buyer's guaranteed exit
    /// indefinitely with a drip of small fee payments.
    ///
    /// `payout_ref` is caller-assigned (the deal engine uses the milestone /
    /// mission id) and can only ever execute once — a retried submission after
    /// a lost confirmation cannot pay twice.
    pub fn pay_third_party(
        env: Env,
        approvers: Vec<Address>,
        payee: Address,
        amount: i128,
        payout_ref: u64,
    ) {
        let cfg: Config = env.storage().instance().get(&DataKey::Config).unwrap();
        Self::ensure_not_settled(&env);
        Self::verify_threshold(&env, &cfg, &approvers);
        cfg.buyer.require_auth();
        Self::claim_payout_ref(&env, payout_ref);

        if amount <= 0 {
            panic!("amount must be positive");
        }
        if payee == cfg.seller {
            panic!("seller must be paid via release_amount");
        }
        if payee == env.current_contract_address() {
            panic!("payee must not be the escrow itself");
        }

        let spent = Self::charge_buffer(&env, &cfg, amount);
        env.storage().instance().set(&DataKey::BufferSpent, &spent);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);

        let token_client = token::Client::new(&env, &cfg.token);
        token_client.transfer(&env.current_contract_address(), &payee, &amount);
    }

    /// Return the ENTIRE remaining balance to the buyer and close the escrow.
    ///
    /// This is deliberately one operation for what are two situations
    /// commercially but the same thing financially:
    ///   - the deal completed and the unspent buffer surplus goes back; and
    ///   - litigation was accepted and everything left goes back.
    /// In both cases the destination is the buyer and the amount is "whatever
    /// is left", so there is one code path and one set of guarantees.
    /// (If litigation is overruled instead, nothing special happens here —
    /// releases and buffer payouts simply continue as foreseen.)
    ///
    /// Allowed by EITHER the rolling timelock (now >= effective deadline, no
    /// signer needed — safe to be permissionless because the destination is
    /// hardcoded to the buyer) OR threshold signers.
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
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);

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
    pub fn buffer_total(env: Env) -> i128 {
        let cfg: Config = env.storage().instance().get(&DataKey::Config).unwrap();
        cfg.buffer_total
    }
    pub fn buffer_spent(env: Env) -> i128 {
        env.storage().instance().get(&DataKey::BufferSpent).unwrap_or(0)
    }
    /// What is still available for ancillary payouts.
    pub fn buffer_remaining(env: Env) -> i128 {
        let cfg: Config = env.storage().instance().get(&DataKey::Config).unwrap();
        let spent: i128 = env.storage().instance().get(&DataKey::BufferSpent).unwrap_or(0);
        cfg.buffer_total - spent
    }
    pub fn platform_paid(env: Env) -> i128 {
        env.storage().instance().get(&DataKey::PlatformPaid).unwrap_or(0)
    }
    pub fn is_settled(env: Env) -> bool {
        env.storage().instance().get(&DataKey::Settled).unwrap_or(false)
    }
    /// Whether a given payout reference has already been executed.
    pub fn payout_executed(env: Env, payout_ref: u64) -> bool {
        env.storage().persistent().has(&DataKey::Payout(payout_ref))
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

    /// Returns the new cumulative buffer spend, panicking if it would exceed
    /// the allowance. The invoice side (`Total` / `Released`) and the buffer
    /// side are tracked by separate counters against separate ceilings, so
    /// neither can ever consume the other's funds.
    fn charge_buffer(env: &Env, cfg: &Config, amount: i128) -> i128 {
        let spent: i128 = env.storage().instance().get(&DataKey::BufferSpent).unwrap();
        let new_spent = spent + amount;
        if new_spent > cfg.buffer_total {
            panic!("exceeds buffer allowance");
        }
        new_spent
    }

    /// Burns a payout reference so the same payout can never execute twice.
    /// This is the on-chain equivalent of a unique index: a duplicate or
    /// retried submission fails here rather than paying a second time.
    fn claim_payout_ref(env: &Env, payout_ref: u64) {
        let key = DataKey::Payout(payout_ref);
        if env.storage().persistent().has(&key) {
            panic!("payout already executed");
        }
        env.storage().persistent().set(&key, &true);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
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
