mod common;

use common::World;
use solana_keypair::Keypair;
use solana_signer::Signer;

const USDC: u64 = 1_000_000;

#[test]
fn deposit_and_withdraw_keep_the_ledger_and_vault_in_step() {
    let mut world = World::new();
    assert!(world.open_margin());
    assert!(world.deposit(500 * USDC));

    assert_eq!(world.margin().free, 500 * USDC);
    assert_eq!(world.config().total_credited, 500 * USDC);
    assert_eq!(world.vault_amount(), 500 * USDC);

    assert!(world.withdraw(200 * USDC));
    assert_eq!(world.margin().free, 300 * USDC);
    assert_eq!(world.config().total_credited, 300 * USDC);
    assert_eq!(world.vault_amount(), 300 * USDC);
    assert_eq!(world.owner_amount(), 700 * USDC);

    assert!(!world.withdraw(301 * USDC), "withdraw above free must fail");
    assert_eq!(world.margin().free, 300 * USDC);
}

#[test]
fn a_position_locks_once_and_settles_once() {
    let mut world = World::new();
    assert!(world.open_margin());
    assert!(world.deposit(100 * USDC));

    assert!(world.lock(1, 60 * USDC));
    assert_eq!(world.margin().free, 40 * USDC);
    assert_eq!(world.margin().locked, 60 * USDC);

    assert!(
        !world.lock(1, 10 * USDC),
        "the same key must not lock twice"
    );
    assert!(!world.withdraw(50 * USDC), "locked margin must not leave");

    assert!(world.settle(1, 0));
    assert_eq!(world.margin().free, 100 * USDC);
    assert_eq!(world.margin().locked, 0);
    assert!(
        !world.settle(1, 0),
        "a settled receipt must not settle twice"
    );

    assert!(world.withdraw(100 * USDC));
    assert_eq!(world.owner_amount(), 1000 * USDC);
}

#[test]
fn a_loss_can_never_exceed_the_position_receipt() {
    let mut world = World::new();
    assert!(world.open_margin());
    assert!(world.deposit(100 * USDC));
    assert!(world.lock(7, 60 * USDC));

    assert!(world.settle(7, -(61 * USDC as i64)));
    assert_eq!(world.margin().locked, 0);
    assert_eq!(world.margin().free, 40 * USDC);
    assert_eq!(world.config().total_credited, 40 * USDC);
    // The consumed margin stays in the vault and becomes house equity.
    assert_eq!(world.vault_amount(), 100 * USDC);
}

#[test]
fn a_profit_is_bounded_by_the_vault_balance() {
    let mut world = World::new();
    assert!(world.open_margin());
    assert!(world.deposit(100 * USDC));
    assert!(world.lock(1, 100 * USDC));

    assert!(
        !world.settle(1, 50 * USDC as i64),
        "profit with no house equity must fail"
    );
    assert_eq!(world.margin().locked, 100 * USDC);

    assert!(world.donate(50 * USDC));
    assert!(world.settle(1, 50 * USDC as i64));
    assert_eq!(world.margin().free, 150 * USDC);
    assert_eq!(world.config().total_credited, 150 * USDC);
    assert_eq!(world.vault_amount(), 150 * USDC);

    assert!(world.lock(2, 100 * USDC));
    assert!(world.settle(2, -(100 * USDC as i64)));
    assert_eq!(world.margin().free, 50 * USDC);
    assert_eq!(world.config().total_credited, 50 * USDC);

    assert!(world.lock(3, 50 * USDC));
    assert!(world.settle(3, 100 * USDC as i64));
    assert_eq!(world.margin().free, 150 * USDC);
    assert_eq!(world.config().total_credited, 150 * USDC);
    assert!(
        !world.settle(3, USDC as i64),
        "settled receipt must not credit"
    );
}

#[test]
fn pause_stops_new_locks_but_never_an_exit() {
    let mut world = World::new();
    assert!(world.open_margin());
    assert!(world.deposit(100 * USDC));
    assert!(world.lock(1, 10 * USDC));

    assert!(world.pause(true));
    assert!(!world.lock(2, 10 * USDC), "new risk must wait for unpause");
    assert!(world.withdraw(10 * USDC), "free balance must stay theirs");
    assert!(world.settle(1, 0), "a position must still be closable");

    assert!(world.pause(false));
    assert!(world.lock(3, 10 * USDC));
    assert!(world.settle(3, 0));
}

#[test]
fn authority_rotation_needs_the_successor_to_accept() {
    let mut world = World::new();
    let next = Keypair::new();
    world.svm.airdrop(&next.pubkey(), 10_000_000_000).unwrap();

    assert!(world.propose_authority(next.pubkey()));
    assert_eq!(world.config().pending_authority, next.pubkey());
    assert_eq!(world.config().authority, world.desk.pubkey());

    assert!(world.accept_authority(&next));
    assert_eq!(world.config().authority, next.pubkey());
    assert_eq!(world.config().pending_authority, Default::default());

    // The old desk is no longer allowed to pause.
    assert!(!world.pause(true));
}

#[test]
fn a_margin_account_closes_only_when_empty() {
    let mut world = World::new();
    assert!(world.open_margin());
    assert!(world.deposit(USDC));
    assert!(!world.close_margin(), "a funded ledger must not close");

    assert!(world.withdraw(USDC));
    assert!(world.close_margin());
    let margin = common::margin_address(world.program_id, world.owner.pubkey());
    assert!(world.svm.get_account(&margin).is_none());
}
