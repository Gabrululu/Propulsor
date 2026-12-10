#![cfg(test)]

use super::*;
use soroban_sdk::{testutils::{Address as _, Ledger as _}, Address, Env};

const BASE_TS: u64 = 1_000_000;

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

fn make_env() -> (Env, Address) {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| li.timestamp = BASE_TS);
    let user = Address::generate(&env);
    (env, user)
}

/// A vault wired to a test USDC; every user from make_env() gets funds.
fn register(env: &Env) -> TimeVaultClient<'_> {
    let id = env.register(TimeVault, (Address::generate(env),));
    let client = TimeVaultClient::new(env, &id);
    client.set_token(&usdc(env));
    client
}

fn usdc(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env)).address()
}

fn fund(env: &Env, client: &TimeVaultClient, user: &Address, amount: i128) {
    let token = client.get_token().unwrap();
    soroban_sdk::token::StellarAssetClient::new(env, &token).mint(user, &amount);
}

fn balance(env: &Env, client: &TimeVaultClient, who: &Address) -> i128 {
    soroban_sdk::token::Client::new(env, &client.get_token().unwrap()).balance(who)
}

// ---------------------------------------------------------------------------
// 1. Time-locked vault: condition NOT yet met
// ---------------------------------------------------------------------------

#[test]
fn test_lock_by_time_not_yet() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 10_000_000_000);

    client.lock_vault(&user, &1u32, &500_000_000_i128, &Some(BASE_TS + 3600), &None);

    assert!(!client.check_release(&user, &1u32));

    let remaining = client.get_time_remaining(&user, &1u32);
    assert!(remaining > 0 && remaining <= 3600);
}

// ---------------------------------------------------------------------------
// 2. Time-locked vault: released after time advances
// ---------------------------------------------------------------------------

#[test]
fn test_lock_by_time_released() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 10_000_000_000);

    client.lock_vault(&user, &1u32, &500_000_000_i128, &Some(BASE_TS + 3600), &None);

    env.ledger().with_mut(|li| li.timestamp = BASE_TS + 4000);

    assert!(client.check_release(&user, &1u32));

    let released = client.release_vault(&user, &1u32);
    assert_eq!(released, 500_000_000);
    assert!(client.get_lock(&user, &1u32).is_none());
}

// ---------------------------------------------------------------------------
// 3. Goal-locked vault: condition NOT yet met
// ---------------------------------------------------------------------------

#[test]
fn test_lock_by_goal_not_met() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 10_000_000_000);

    client.lock_vault(&user, &2u32, &100_000_i128, &None, &Some(1_000_000_000_i128));

    assert!(!client.check_release(&user, &2u32));
}

// ---------------------------------------------------------------------------
// 4. Goal met via add_to_lock → release succeeds
// ---------------------------------------------------------------------------

#[test]
fn test_lock_by_goal_met_via_add() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 10_000_000_000);

    client.lock_vault(&user, &2u32, &300_000_000_i128, &None, &Some(500_000_000_i128));

    assert!(!client.check_release(&user, &2u32));

    client.add_to_lock(&user, &2u32, &200_000_000_i128);

    assert!(client.check_release(&user, &2u32));

    let released = client.release_vault(&user, &2u32);
    assert_eq!(released, 500_000_000);
}

// ---------------------------------------------------------------------------
// 5. release_vault before conditions met → LockNotMet
// ---------------------------------------------------------------------------

#[test]
#[should_panic]
fn test_release_before_conditions() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 10_000_000_000);

    client.lock_vault(&user, &1u32, &500_000_000_i128, &Some(BASE_TS + 3600), &None);

    // Time has NOT advanced — should panic
    client.release_vault(&user, &1u32);
}

// ---------------------------------------------------------------------------
// 6. No lock on vault → check_release returns true
// ---------------------------------------------------------------------------

#[test]
fn test_no_lock_is_free() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 10_000_000_000);
    assert!(client.check_release(&user, &0u32));
}

// ---------------------------------------------------------------------------
// 7. Locking an already-locked vault → AlreadyLocked
// ---------------------------------------------------------------------------

#[test]
#[should_panic]
fn test_already_locked() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 10_000_000_000);

    client.lock_vault(&user, &1u32, &100_000_i128, &Some(BASE_TS + 100), &None);
    // Second lock on same (user, vault_id) → should panic
    client.lock_vault(&user, &1u32, &100_000_i128, &Some(BASE_TS + 200), &None);
}

// ---------------------------------------------------------------------------
// 8. No condition provided → InvalidParams
// ---------------------------------------------------------------------------

#[test]
#[should_panic]
fn test_invalid_params_no_condition() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 10_000_000_000);
    client.lock_vault(&user, &0u32, &100_000_i128, &None, &None);
}

// ---------------------------------------------------------------------------
// 9. unlock_timestamp in the past → TimestampPast
// ---------------------------------------------------------------------------

#[test]
#[should_panic]
fn test_timestamp_in_past() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 10_000_000_000);
    client.lock_vault(&user, &0u32, &100_000_i128, &Some(BASE_TS - 1), &None);
}

// ---------------------------------------------------------------------------
// 10. goal_amount = 0 → InvalidParams (FIX #2)
// ---------------------------------------------------------------------------

#[test]
#[should_panic]
fn test_goal_amount_zero_rejected() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 10_000_000_000);
    // goal = 0 would make the lock immediately releasable — must be rejected.
    client.lock_vault(&user, &2u32, &100_000_i128, &None, &Some(0_i128));
}

// ---------------------------------------------------------------------------
// 11. goal_amount negative → InvalidParams (FIX #2)
// ---------------------------------------------------------------------------

#[test]
#[should_panic]
fn test_goal_amount_negative_rejected() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 10_000_000_000);
    client.lock_vault(&user, &2u32, &100_000_i128, &None, &Some(-1_i128));
}

// ---------------------------------------------------------------------------
// 12. vault_id > 2 → InvalidParams (FIX #5)
// ---------------------------------------------------------------------------

#[test]
#[should_panic]
fn test_invalid_vault_id_rejected() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 10_000_000_000);
    client.lock_vault(&user, &99u32, &100_000_i128, &Some(BASE_TS + 100), &None);
}

// ---------------------------------------------------------------------------
// 13. Dual condition: time unlocks before goal is reached
// ---------------------------------------------------------------------------

#[test]
fn test_dual_condition_time_unlocks_first() {  // was test 10, now test 13
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 10_000_000_000);

    // Goal is enormous; will only be released by time
    client.lock_vault(
        &user,
        &1u32,
        &1_000_i128,
        &Some(BASE_TS + 100),
        &Some(999_999_999_999_i128),
    );

    assert!(!client.check_release(&user, &1u32));

    env.ledger().with_mut(|li| li.timestamp = BASE_TS + 200);

    assert!(client.check_release(&user, &1u32));
    let released = client.release_vault(&user, &1u32);
    assert_eq!(released, 1_000);
}

// ---------------------------------------------------------------------------
// v2 — changing a lock: tighten now, relax after CHANGE_DELAY
// ---------------------------------------------------------------------------

const DAY: u64 = 24 * 60 * 60;

fn locked_client(env: &Env, user: &Address) -> TimeVaultClient<'static> {
    let id = env.register(TimeVault, (Address::generate(env),));
    let client = TimeVaultClient::new(env, &id);
    client.set_token(&usdc(env));
    fund(env, &client, user, 10_000_000_000);
    client.lock_vault(user, &1u32, &100_i128, &Some(BASE_TS + 30 * DAY), &Some(1_000_i128));
    client
}

#[test]
fn test_change_stricter_applies_now() {
    let (env, user) = make_env();
    let client = locked_client(&env, &user);

    // Later date, higher goal → immediate
    let at = client.change_lock(&user, &1u32, &Some(BASE_TS + 60 * DAY), &Some(2_000_i128));
    assert_eq!(at, BASE_TS);
    let lock = client.get_lock(&user, &1u32).unwrap();
    assert_eq!(lock.unlock_timestamp, Some(BASE_TS + 60 * DAY));
    assert_eq!(lock.goal_amount, Some(2_000));
    assert!(client.get_pending_change(&user, &1u32).is_none());

    // Dropping a condition is one less way out → also immediate
    let at = client.change_lock(&user, &1u32, &Some(BASE_TS + 60 * DAY), &None);
    assert_eq!(at, BASE_TS);
    assert_eq!(client.get_lock(&user, &1u32).unwrap().goal_amount, None);
}

#[test]
fn test_change_looser_waits_then_applies() {
    let (env, user) = make_env();
    let client = locked_client(&env, &user);

    // Earlier date → scheduled, lock unchanged meanwhile
    let at = client.change_lock(&user, &1u32, &Some(BASE_TS + 2 * DAY), &Some(1_000_i128));
    assert_eq!(at, BASE_TS + CHANGE_DELAY);
    assert_eq!(client.get_lock(&user, &1u32).unwrap().unlock_timestamp, Some(BASE_TS + 30 * DAY));
    assert!(client.get_pending_change(&user, &1u32).is_some());

    // Day 3: the new date has passed, but the wait has not → still locked
    env.ledger().with_mut(|li| li.timestamp = BASE_TS + 3 * DAY);
    assert!(!client.check_release(&user, &1u32));

    // Day 7: the change took effect and its date is already past
    env.ledger().with_mut(|li| li.timestamp = BASE_TS + CHANGE_DELAY);
    assert!(client.get_pending_change(&user, &1u32).is_none());
    assert_eq!(client.get_lock(&user, &1u32).unwrap().unlock_timestamp, Some(BASE_TS + 2 * DAY));
    assert!(client.check_release(&user, &1u32));
    assert_eq!(client.release_vault(&user, &1u32), 100);
}

#[test]
fn test_adding_a_condition_is_looser() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 10_000_000_000);
    fund(&env, &client, &user, 100);
    client.lock_vault(&user, &0u32, &100_i128, &None, &Some(1_000_i128));

    // A date gives a second way out, even if far away → must wait
    let at = client.change_lock(&user, &0u32, &Some(BASE_TS + 365 * DAY), &Some(1_000_i128));
    assert_eq!(at, BASE_TS + CHANGE_DELAY);
    assert_eq!(client.get_lock(&user, &0u32).unwrap().unlock_timestamp, None);
}

#[test]
fn test_lower_goal_waits() {
    let (env, user) = make_env();
    let client = locked_client(&env, &user);
    let at = client.change_lock(&user, &1u32, &Some(BASE_TS + 30 * DAY), &Some(100_i128));
    assert_eq!(at, BASE_TS + CHANGE_DELAY);
    // locked_amount (100) would meet the new goal, but not before the wait
    assert!(!client.check_release(&user, &1u32));
    env.ledger().with_mut(|li| li.timestamp = BASE_TS + CHANGE_DELAY);
    assert!(client.check_release(&user, &1u32));
}

#[test]
fn test_discard_change_keeps_lock() {
    let (env, user) = make_env();
    let client = locked_client(&env, &user);
    client.change_lock(&user, &1u32, &Some(BASE_TS + DAY), &None);
    client.discard_change(&user, &1u32);
    assert!(client.get_pending_change(&user, &1u32).is_none());

    env.ledger().with_mut(|li| li.timestamp = BASE_TS + CHANGE_DELAY + DAY);
    assert_eq!(client.get_lock(&user, &1u32).unwrap().unlock_timestamp, Some(BASE_TS + 30 * DAY));
    assert!(!client.check_release(&user, &1u32));

    // Nothing left to discard
    assert_eq!(client.try_discard_change(&user, &1u32), Err(Ok(err(VaultError::NoPendingChange))));
}

#[test]
fn test_tightening_drops_pending_relaxation() {
    let (env, user) = make_env();
    let client = locked_client(&env, &user);
    client.change_lock(&user, &1u32, &Some(BASE_TS + DAY), &Some(1_000_i128));
    client.change_lock(&user, &1u32, &Some(BASE_TS + 40 * DAY), &Some(1_000_i128));
    assert!(client.get_pending_change(&user, &1u32).is_none());
    env.ledger().with_mut(|li| li.timestamp = BASE_TS + CHANGE_DELAY + DAY);
    assert_eq!(client.get_lock(&user, &1u32).unwrap().unlock_timestamp, Some(BASE_TS + 40 * DAY));
}

#[test]
fn test_cancel_lock_after_wait() {
    let (env, user) = make_env();
    let client = locked_client(&env, &user);
    let at = client.cancel_lock(&user, &1u32);
    assert_eq!(at, BASE_TS + CHANGE_DELAY);
    assert!(client.get_pending_change(&user, &1u32).unwrap().cancel);

    env.ledger().with_mut(|li| li.timestamp = BASE_TS + CHANGE_DELAY - 1);
    assert_eq!(client.try_release_vault(&user, &1u32), Err(Ok(err(VaultError::LockNotMet))));

    env.ledger().with_mut(|li| li.timestamp = BASE_TS + CHANGE_DELAY);
    assert_eq!(client.release_vault(&user, &1u32), 100);
    assert!(client.get_lock(&user, &1u32).is_none());
    assert!(client.get_pending_change(&user, &1u32).is_none());
}

#[test]
fn test_cancel_on_releasable_lock_rejected() {
    let (env, user) = make_env();
    let client = locked_client(&env, &user);
    env.ledger().with_mut(|li| li.timestamp = BASE_TS + 31 * DAY);
    assert_eq!(client.try_cancel_lock(&user, &1u32), Err(Ok(err(VaultError::NoChange))));
}

#[test]
fn test_change_validation() {
    let (env, user) = make_env();
    let client = locked_client(&env, &user);
    assert_eq!(
        client.try_change_lock(&user, &1u32, &Some(BASE_TS + 30 * DAY), &Some(1_000_i128)),
        Err(Ok(err(VaultError::NoChange)))
    );
    assert_eq!(client.try_change_lock(&user, &1u32, &None, &None), Err(Ok(err(VaultError::InvalidParams))));
    assert_eq!(client.try_change_lock(&user, &1u32, &Some(BASE_TS), &None), Err(Ok(err(VaultError::TimestampPast))));
    assert_eq!(client.try_change_lock(&user, &1u32, &None, &Some(0_i128)), Err(Ok(err(VaultError::InvalidParams))));
    assert_eq!(client.try_change_lock(&user, &2u32, &None, &Some(5_i128)), Err(Ok(err(VaultError::NoLockFound))));
}

#[test]
fn test_add_to_lock_keeps_pending_change() {
    let (env, user) = make_env();
    let client = locked_client(&env, &user);
    client.change_lock(&user, &1u32, &Some(BASE_TS + DAY), &Some(1_000_i128));
    client.add_to_lock(&user, &1u32, &50_i128);
    assert!(client.get_pending_change(&user, &1u32).is_some());
    assert_eq!(client.get_lock(&user, &1u32).unwrap().locked_amount, 150);
}

#[test]
fn test_change_requires_user_auth() {
    let env = Env::default();
    env.ledger().with_mut(|li| li.timestamp = BASE_TS);
    let user = Address::generate(&env);
    env.mock_all_auths();
    let client = register(&env);
    fund(&env, &client, &user, 10_000_000_000);
    fund(&env, &client, &user, 100);
    client.lock_vault(&user, &1u32, &100_i128, &Some(BASE_TS + 30 * DAY), &None);
    env.set_auths(&[]);
    assert!(client.try_cancel_lock(&user, &1u32).is_err());
    assert!(client.try_change_lock(&user, &1u32, &Some(BASE_TS + DAY), &None).is_err());
}

fn err(e: VaultError) -> soroban_sdk::Error {
    e.into()
}

// ---------------------------------------------------------------------------
// v3 — locked USDC is held by the contract
// ---------------------------------------------------------------------------

#[test]
fn test_lock_add_release_moves_usdc() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 1_000);

    client.lock_vault(&user, &1u32, &600_i128, &Some(BASE_TS + DAY), &None);
    assert_eq!(balance(&env, &client, &user), 400);
    assert_eq!(balance(&env, &client, &client.address), 600);
    assert_eq!(client.get_escrow(&user, &1u32), 600);

    client.add_to_lock(&user, &1u32, &150_i128);
    assert_eq!(balance(&env, &client, &user), 250);
    assert_eq!(client.get_escrow(&user, &1u32), 750);

    // Not before the date
    assert_eq!(client.try_release_vault(&user, &1u32), Err(Ok(err(VaultError::LockNotMet))));
    assert_eq!(balance(&env, &client, &user), 250);

    env.ledger().with_mut(|li| li.timestamp = BASE_TS + DAY);
    assert_eq!(client.release_vault(&user, &1u32), 750);
    assert_eq!(balance(&env, &client, &user), 1_000);
    assert_eq!(balance(&env, &client, &client.address), 0);
    assert_eq!(client.get_escrow(&user, &1u32), 0);
}

#[test]
fn test_lock_without_funds_fails_and_stores_nothing() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 100);
    assert!(client.try_lock_vault(&user, &1u32, &500_i128, &Some(BASE_TS + DAY), &None).is_err());
    assert!(client.get_lock(&user, &1u32).is_none());
    assert_eq!(balance(&env, &client, &user), 100);

    client.lock_vault(&user, &1u32, &100_i128, &Some(BASE_TS + DAY), &None);
    assert!(client.try_add_to_lock(&user, &1u32, &1_i128).is_err());
    assert_eq!(client.get_lock(&user, &1u32).unwrap().locked_amount, 100);
}

#[test]
fn test_users_escrows_are_separate() {
    let (env, user) = make_env();
    let other = Address::generate(&env);
    let client = register(&env);
    fund(&env, &client, &user, 100);
    fund(&env, &client, &other, 100);
    client.lock_vault(&user, &1u32, &100_i128, &Some(BASE_TS + DAY), &None);
    client.lock_vault(&other, &1u32, &100_i128, &Some(BASE_TS + 10 * DAY), &None);

    env.ledger().with_mut(|li| li.timestamp = BASE_TS + DAY);
    client.release_vault(&user, &1u32);
    assert_eq!(balance(&env, &client, &user), 100);
    assert_eq!(balance(&env, &client, &other), 0);
    assert_eq!(client.get_escrow(&other, &1u32), 100);
}

#[test]
fn test_cancelled_lock_returns_usdc_after_wait() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 300);
    client.lock_vault(&user, &2u32, &300_i128, &None, &Some(1_000_i128));
    client.cancel_lock(&user, &2u32);
    env.ledger().with_mut(|li| li.timestamp = BASE_TS + CHANGE_DELAY);
    client.release_vault(&user, &2u32);
    assert_eq!(balance(&env, &client, &user), 300);
}

#[test]
fn test_token_must_be_set_and_only_once() {
    let (env, user) = make_env();
    let id = env.register(TimeVault, (Address::generate(&env),));
    let client = TimeVaultClient::new(&env, &id);
    assert_eq!(
        client.try_lock_vault(&user, &1u32, &1_i128, &Some(BASE_TS + DAY), &None),
        Err(Ok(err(VaultError::NotConfigured)))
    );
    client.set_token(&usdc(&env));
    assert_eq!(client.try_set_token(&usdc(&env)), Err(Ok(err(VaultError::TokenAlreadySet))));
}

#[test]
fn test_set_token_requires_admin() {
    let env = Env::default();
    let id = env.register(TimeVault, (Address::generate(&env),));
    let client = TimeVaultClient::new(&env, &id);
    assert!(client.try_set_token(&Address::generate(&env)).is_err());
}

/// A lock made before v3 holds no USDC: it still releases, and returns
/// only what was added after the upgrade.
#[test]
fn test_pre_v3_lock_releases_without_escrow() {
    let (env, user) = make_env();
    let client = register(&env);
    fund(&env, &client, &user, 50);
    env.as_contract(&client.address, || {
        let lock = VaultLock {
            vault_id: 1,
            locked_amount: 500,
            unlock_timestamp: Some(BASE_TS + DAY),
            goal_amount: None,
            created_at: BASE_TS,
        };
        env.storage().persistent().set(&lock_key(&env, &user, 1), &lock);
    });
    assert_eq!(client.get_escrow(&user, &1u32), 0);
    client.add_to_lock(&user, &1u32, &50_i128);

    env.ledger().with_mut(|li| li.timestamp = BASE_TS + DAY);
    assert_eq!(client.release_vault(&user, &1u32), 550);
    assert_eq!(balance(&env, &client, &user), 50);
}
