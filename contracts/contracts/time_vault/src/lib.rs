#![no_std]

use soroban_sdk::{
    ContractExecutable,
    contract, contractevent, contractimpl, contracttype, contracterror, panic_with_error, symbol_short,
    token, Address, BytesN, Env, Symbol,
};

// ---------------------------------------------------------------------------
// TTL constants — same rationale as split_protocol.
// A vault for "Meta grande" may be untouched for years; persistent entries
// must be explicitly extended or they get archived by the network.
// ---------------------------------------------------------------------------
const LEDGER_THRESHOLD: u32 = 518_400;   // 30 days  (~5s/ledger)
const LEDGER_EXTEND_TO: u32 = 3_110_400; // 180 days (network max)

/// Waiting period before a lock can be relaxed (earlier date, lower goal,
/// a new way to release, or cancellation). Tightening applies at once.
/// The wait takes the pressure of the moment out of the decision.
pub const CHANGE_DELAY: u64 = 7 * 24 * 60 * 60;

// ---------------------------------------------------------------------------
// Data structures
// ---------------------------------------------------------------------------

#[contracttype]
#[derive(Clone)]
pub struct VaultLock {
    pub vault_id:         u32,
    pub locked_amount:    i128,
    pub unlock_timestamp: Option<u64>,   // Unix timestamp; None = no time lock
    pub goal_amount:      Option<i128>,  // None = no goal lock; must be > 0
    pub created_at:       u64,           // env.ledger().timestamp() at lock time
}

/// A relaxation waiting for CHANGE_DELAY. While pending, the lock keeps its
/// current conditions and the user can discard the change.
/// `cancel` = release the vault once `effective_at` is reached.
#[contracttype]
#[derive(Clone)]
pub struct PendingChange {
    pub unlock_timestamp: Option<u64>,
    pub goal_amount:      Option<i128>,
    pub cancel:           bool,
    pub requested_at:     u64,
    pub effective_at:     u64,
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

const ADMIN_KEY: Symbol = symbol_short!("admin");
/// The USDC token the vault holds while locked (v3). Set once by the admin.
const TOKEN_KEY: Symbol = symbol_short!("token");

#[contracterror]
#[derive(Copy, Clone, PartialEq, Eq)]
pub enum VaultError {
    LockNotMet    = 1,
    NoLockFound   = 2,
    InvalidParams = 3, // bad vault_id, bad goal_amount, or no condition given
    AlreadyLocked = 4,
    InvalidAmount = 5,
    TimestampPast = 6,
    NoPendingChange = 7,
    NoChange      = 8, // the requested conditions equal the current ones
    NotConfigured = 9, // the token was not set yet
    TokenAlreadySet = 10,
}

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Events. Same topics and data as the earlier env.events().publish calls, so
// anything reading them sees no change.
// ---------------------------------------------------------------------------

#[contractevent(topics = ["locked"], data_format = "single-value")]
pub struct Locked {
    #[topic]
    pub user: Address,
    #[topic]
    pub vault_id: u32,
    pub amount: i128,
}

#[contractevent(topics = ["released"], data_format = "single-value")]
pub struct Released {
    #[topic]
    pub user: Address,
    #[topic]
    pub vault_id: u32,
    pub amount: i128,
}

/// `amount` is what was added, not the new total.
#[contractevent(topics = ["added"], data_format = "single-value")]
pub struct Added {
    #[topic]
    pub user: Address,
    #[topic]
    pub vault_id: u32,
    pub amount: i128,
}

/// The lock's conditions changed (tightened at once, or a relaxation took effect).
#[contractevent(topics = ["changed"], data_format = "single-value")]
pub struct Changed {
    #[topic]
    pub user: Address,
    #[topic]
    pub vault_id: u32,
    pub cancelled: bool,
}

/// A relaxation was requested; `effective_at` is when it applies.
#[contractevent(topics = ["change_req"], data_format = "single-value")]
pub struct ChangeRequested {
    #[topic]
    pub user: Address,
    #[topic]
    pub vault_id: u32,
    pub effective_at: u64,
}

#[contractevent(topics = ["change_drop"], data_format = "single-value")]
pub struct ChangeDiscarded {
    #[topic]
    pub user: Address,
    #[topic]
    pub vault_id: u32,
    pub effective_at: u64,
}

/// USDC this contract holds for a lock. Kept apart from VaultLock so locks
/// made before v3 (which hold nothing) still decode; for them it is absent.
fn escrow_key(env: &Env, user: &Address, vault_id: u32) -> (Symbol, Address, u32) {
    (Symbol::new(env, "escrow"), user.clone(), vault_id)
}

fn token_client(env: &Env) -> token::Client<'_> {
    let token: Address = match env.storage().instance().get(&TOKEN_KEY) {
        Some(t) => t,
        None => panic_with_error!(env, VaultError::NotConfigured),
    };
    token::Client::new(env, &token)
}

fn escrowed(env: &Env, user: &Address, vault_id: u32) -> i128 {
    env.storage().persistent().get(&escrow_key(env, user, vault_id)).unwrap_or(0)
}

/// Move `amount` of the user's USDC into this contract and record it.
fn take_into_escrow(env: &Env, user: &Address, vault_id: u32, amount: i128) {
    token_client(env).transfer(user, &env.current_contract_address(), &amount);
    let key = escrow_key(env, user, vault_id);
    let total = match escrowed(env, user, vault_id).checked_add(amount) {
        Some(v) => v,
        None => panic_with_error!(env, VaultError::InvalidAmount),
    };
    env.storage().persistent().set(&key, &total);
    env.storage().persistent().extend_ttl(&key, LEDGER_THRESHOLD, LEDGER_EXTEND_TO);
}

fn lock_key(env: &Env, user: &Address, vault_id: u32) -> (Symbol, Address, u32) {
    (Symbol::new(env, "lock"), user.clone(), vault_id)
}

fn pending_key(env: &Env, user: &Address, vault_id: u32) -> (Symbol, Address, u32) {
    (Symbol::new(env, "pending"), user.clone(), vault_id)
}

/// The lock as it stands now: a pending change whose wait is over counts as
/// applied. Returns the lock and whether a pending change is still waiting.
fn current_lock(env: &Env, user: &Address, vault_id: u32) -> Option<(VaultLock, Option<PendingChange>)> {
    let mut lock: VaultLock = env.storage().persistent().get(&lock_key(env, user, vault_id))?;
    let pending: Option<PendingChange> = env.storage().persistent().get(&pending_key(env, user, vault_id));
    match pending {
        Some(change) if env.ledger().timestamp() >= change.effective_at => {
            apply_change(&mut lock, &change);
            Some((lock, None))
        }
        other => Some((lock, other)),
    }
}

fn apply_change(lock: &mut VaultLock, change: &PendingChange) {
    if change.cancel {
        // Releasable from the moment the wait ended; the goal no longer matters.
        lock.unlock_timestamp = Some(change.effective_at);
        lock.goal_amount = None;
    } else {
        lock.unlock_timestamp = change.unlock_timestamp;
        lock.goal_amount = change.goal_amount;
    }
}

/// Persist the lock after a write, dropping a pending change that took effect.
fn store_lock(env: &Env, user: &Address, vault_id: u32, lock: &VaultLock, pending: &Option<PendingChange>) {
    let key = lock_key(env, user, vault_id);
    env.storage().persistent().set(&key, lock);
    env.storage().persistent().extend_ttl(&key, LEDGER_THRESHOLD, LEDGER_EXTEND_TO);
    let pkey = pending_key(env, user, vault_id);
    match pending {
        Some(change) => {
            env.storage().persistent().set(&pkey, change);
            env.storage().persistent().extend_ttl(&pkey, LEDGER_THRESHOLD, LEDGER_EXTEND_TO);
        }
        None => env.storage().persistent().remove(&pkey),
    }
}

fn is_releasable(env: &Env, lock: &VaultLock) -> bool {
    let now = env.ledger().timestamp();
    let time_ok = lock.unlock_timestamp.map(|ts| now >= ts).unwrap_or(false);
    let goal_ok = lock.goal_amount.map(|goal| lock.locked_amount >= goal).unwrap_or(false);
    time_ok || goal_ok
}

/// Release happens when ANY condition is met, so a change is stricter only if
/// every condition it keeps is at least as hard as before, and it adds none.
/// Dropping a condition is stricter (one less way out).
pub fn is_stricter(lock: &VaultLock, unlock_timestamp: Option<u64>, goal_amount: Option<i128>) -> bool {
    let time_ok = match (unlock_timestamp, lock.unlock_timestamp) {
        (None, _) => true,
        (Some(new), Some(old)) => new >= old,
        (Some(_), None) => false,
    };
    let goal_ok = match (goal_amount, lock.goal_amount) {
        (None, _) => true,
        (Some(new), Some(old)) => new >= old,
        (Some(_), None) => false,
    };
    time_ok && goal_ok
}

fn validate_conditions(env: &Env, unlock_timestamp: Option<u64>, goal_amount: Option<i128>) {
    if unlock_timestamp.is_none() && goal_amount.is_none() {
        panic_with_error!(env, VaultError::InvalidParams);
    }
    if let Some(ts) = unlock_timestamp {
        if ts <= env.ledger().timestamp() {
            panic_with_error!(env, VaultError::TimestampPast);
        }
    }
    if let Some(goal) = goal_amount {
        if goal <= 0 {
            panic_with_error!(env, VaultError::InvalidParams);
        }
    }
}

#[contract]
pub struct TimeVault;

#[contractimpl]
impl TimeVault {
    /// `admin` may upgrade the contract's code and nothing else.
    pub fn __constructor(env: Env, admin: Address) {
        env.storage().instance().set(&ADMIN_KEY, &admin);
        env.storage().instance().extend_ttl(LEDGER_THRESHOLD, LEDGER_EXTEND_TO);
    }

    /// Set the USDC token held while locked. Admin only, once: changing it
    /// later would strand what was already deposited.
    pub fn set_token(env: Env, token: Address) {
        let admin: Address = env.storage().instance().get(&ADMIN_KEY).unwrap();
        admin.require_auth();
        if env.storage().instance().has(&TOKEN_KEY) {
            panic_with_error!(&env, VaultError::TokenAlreadySet);
        }
        env.storage().instance().set(&TOKEN_KEY, &token);
        env.storage().instance().extend_ttl(LEDGER_THRESHOLD, LEDGER_EXTEND_TO);
    }

    pub fn get_token(env: Env) -> Option<Address> {
        env.storage().instance().get(&TOKEN_KEY)
    }

    /// USDC this contract holds for the lock (0 for locks made before v3).
    pub fn get_escrow(env: Env, user: Address, vault_id: u32) -> i128 {
        escrowed(&env, &user, vault_id)
    }

    /// Replace this contract's code, keeping its address and data.
    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        let admin: Address = env.storage().instance().get(&ADMIN_KEY).unwrap();
        admin.require_auth();
        env.deployer().update_current_contract(ContractExecutable::Wasm(new_wasm_hash));
    }

    /// Lock funds in a vault under a time condition, a goal condition, or both.
    ///
    /// Constraints enforced:
    ///   - vault_id must be 0, 1, or 2
    ///   - amount must be > 0
    ///   - at least one of unlock_timestamp / goal_amount must be Some
    ///   - unlock_timestamp (if set) must be strictly in the future
    ///   - goal_amount (if set) must be > 0
    pub fn lock_vault(
        env: Env,
        user: Address,
        vault_id: u32,
        amount: i128,
        unlock_timestamp: Option<u64>,
        goal_amount: Option<i128>,
    ) {
        user.require_auth();

        // FIX #5 — constrain vault_id to the three defined vaults.
        if vault_id > 2 {
            panic_with_error!(&env, VaultError::InvalidParams);
        }

        if amount <= 0 {
            panic_with_error!(&env, VaultError::InvalidAmount);
        }

        // FIX #2 — goal_amount = 0 or negative would make the lock immediately
        // releasable (locked_amount >= 0 is always true), defeating the purpose.
        validate_conditions(&env, unlock_timestamp, goal_amount);

        let key = lock_key(&env, &user, vault_id);
        if env.storage().persistent().has(&key) {
            panic_with_error!(&env, VaultError::AlreadyLocked);
        }

        let lock = VaultLock {
            vault_id,
            locked_amount: amount,
            unlock_timestamp,
            goal_amount,
            created_at: env.ledger().timestamp(),
        };
        // FIX #1 — store_lock extends TTL so the lock survives while the user saves.
        store_lock(&env, &user, vault_id, &lock, &None);
        // v3 — the locked USDC really leaves the wallet until release.
        take_into_escrow(&env, &user, vault_id, amount);

        Locked { user, vault_id, amount }.publish(&env);
    }

    /// Returns true when the vault is free to release.
    /// A vault with no lock is considered already released (returns true).
    /// At least ONE of the configured conditions must be satisfied.
    pub fn check_release(env: Env, user: Address, vault_id: u32) -> bool {
        match current_lock(&env, &user, vault_id) {
            None => true,
            Some((lock, _)) => is_releasable(&env, &lock),
        }
    }

    /// Release the vault and return the locked amount.
    /// Panics with `LockNotMet` if neither condition is satisfied yet.
    pub fn release_vault(env: Env, user: Address, vault_id: u32) -> i128 {
        user.require_auth();

        let (lock, _) = match current_lock(&env, &user, vault_id) {
            Some(l) => l,
            None => panic_with_error!(&env, VaultError::NoLockFound),
        };

        if !is_releasable(&env, &lock) {
            panic_with_error!(&env, VaultError::LockNotMet);
        }

        let amount = lock.locked_amount;
        // Remove before emitting the event — checks-effects-interactions order.
        // A pending change belongs to this lock and goes with it.
        let held = escrowed(&env, &user, vault_id);
        env.storage().persistent().remove(&lock_key(&env, &user, vault_id));
        env.storage().persistent().remove(&pending_key(&env, &user, vault_id));
        env.storage().persistent().remove(&escrow_key(&env, &user, vault_id));

        // Return what the contract holds, after state is cleared.
        if held > 0 {
            token_client(&env).transfer(&env.current_contract_address(), &user, &held);
        }

        Released { user, vault_id, amount }.publish(&env);

        amount
    }

    /// Add more funds to an existing lock (called by split_protocol over time).
    pub fn add_to_lock(env: Env, user: Address, vault_id: u32, amount: i128) {
        user.require_auth();

        if amount <= 0 {
            panic_with_error!(&env, VaultError::InvalidAmount);
        }

        let (mut lock, pending) = match current_lock(&env, &user, vault_id) {
            Some(l) => l,
            None => panic_with_error!(&env, VaultError::NoLockFound),
        };

        lock.locked_amount = match lock.locked_amount.checked_add(amount) {
            Some(v) => v,
            None => panic_with_error!(&env, VaultError::InvalidAmount),
        };
        // FIX #1 — refresh TTL on every deposit so the lock doesn't expire
        // between the user's periodic contributions.
        store_lock(&env, &user, vault_id, &lock, &pending);
        take_into_escrow(&env, &user, vault_id, amount);

        Added { user, vault_id, amount }.publish(&env);
    }

    /// Change the conditions of an existing lock. Same rules as lock_vault
    /// (at least one condition, date in the future, goal > 0).
    ///
    /// Stricter conditions (later date, higher goal, dropping a condition)
    /// apply at once and return the current time. Anything else is scheduled
    /// for now + CHANGE_DELAY and returns that time; until then the lock keeps
    /// its conditions. A new request replaces a pending one.
    pub fn change_lock(
        env: Env,
        user: Address,
        vault_id: u32,
        unlock_timestamp: Option<u64>,
        goal_amount: Option<i128>,
    ) -> u64 {
        user.require_auth();
        validate_conditions(&env, unlock_timestamp, goal_amount);

        let (mut lock, _) = match current_lock(&env, &user, vault_id) {
            Some(l) => l,
            None => panic_with_error!(&env, VaultError::NoLockFound),
        };
        if lock.unlock_timestamp == unlock_timestamp && lock.goal_amount == goal_amount {
            panic_with_error!(&env, VaultError::NoChange);
        }

        let now = env.ledger().timestamp();
        if is_stricter(&lock, unlock_timestamp, goal_amount) {
            lock.unlock_timestamp = unlock_timestamp;
            lock.goal_amount = goal_amount;
            // Tightening also drops a relaxation that was waiting.
            store_lock(&env, &user, vault_id, &lock, &None);
            Changed { user, vault_id, cancelled: false }.publish(&env);
            return now;
        }

        let effective_at = now + CHANGE_DELAY;
        let change = PendingChange { unlock_timestamp, goal_amount, cancel: false, requested_at: now, effective_at };
        store_lock(&env, &user, vault_id, &lock, &Some(change));
        ChangeRequested { user, vault_id, effective_at }.publish(&env);
        effective_at
    }

    /// Ask to end a lock early. The vault becomes releasable after
    /// CHANGE_DELAY; returns that time. Replaces a pending change.
    pub fn cancel_lock(env: Env, user: Address, vault_id: u32) -> u64 {
        user.require_auth();

        let (lock, _) = match current_lock(&env, &user, vault_id) {
            Some(l) => l,
            None => panic_with_error!(&env, VaultError::NoLockFound),
        };
        if is_releasable(&env, &lock) {
            // Nothing to wait for: the user can release it now.
            panic_with_error!(&env, VaultError::NoChange);
        }

        let now = env.ledger().timestamp();
        let effective_at = now + CHANGE_DELAY;
        let change = PendingChange {
            unlock_timestamp: None,
            goal_amount: None,
            cancel: true,
            requested_at: now,
            effective_at,
        };
        store_lock(&env, &user, vault_id, &lock, &Some(change));
        ChangeRequested { user, vault_id, effective_at }.publish(&env);
        effective_at
    }

    /// Withdraw a change that is still waiting; the lock stays as it is.
    pub fn discard_change(env: Env, user: Address, vault_id: u32) {
        user.require_auth();

        let (lock, pending) = match current_lock(&env, &user, vault_id) {
            Some(l) => l,
            None => panic_with_error!(&env, VaultError::NoLockFound),
        };
        let change = match pending {
            Some(c) => c,
            None => panic_with_error!(&env, VaultError::NoPendingChange),
        };
        store_lock(&env, &user, vault_id, &lock, &None);
        ChangeDiscarded { user, vault_id, effective_at: change.effective_at }.publish(&env);
    }

    /// The change still waiting for its CHANGE_DELAY, if any.
    pub fn get_pending_change(env: Env, user: Address, vault_id: u32) -> Option<PendingChange> {
        current_lock(&env, &user, vault_id).and_then(|(_, pending)| pending)
    }

    /// Return the lock for a vault, or None if there is no active lock.
    pub fn get_lock(env: Env, user: Address, vault_id: u32) -> Option<VaultLock> {
        current_lock(&env, &user, vault_id).map(|(lock, _)| lock)
    }

    /// Seconds remaining until time condition is met.
    /// Returns 0 if there is no lock or no time condition.
    /// Returns a negative value when the unlock time has already passed.
    pub fn get_time_remaining(env: Env, user: Address, vault_id: u32) -> i64 {
        match current_lock(&env, &user, vault_id) {
            None => 0,
            Some((lock, _)) => match lock.unlock_timestamp {
                None => 0,
                Some(ts) => (ts as i64) - (env.ledger().timestamp() as i64),
            },
        }
    }
}

#[cfg(test)]
mod test;
