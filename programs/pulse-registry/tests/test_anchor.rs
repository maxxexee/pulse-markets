use anchor_lang::{
    prelude::Pubkey,
    solana_program::{instruction::Instruction, system_program},
    AccountDeserialize, InstructionData, ToAccountMetas,
};
use litesvm::LiteSVM;
use solana_keypair::Keypair;
use solana_message::{Message, VersionedMessage};
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;

use pulse_registry::{
    accounts,
    constants::{DAY_SEED, REGISTRY_SEED},
    instruction,
    state::{DayRecord, Registry},
};

const URI: &str = "https://pulsemarkets.tech/api/trend-epoch/2026-12-01";

fn registry_address(program_id: Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[REGISTRY_SEED], &program_id).0
}

fn record_address(program_id: Pubkey, day: [u8; 10]) -> Pubkey {
    Pubkey::find_program_address(&[DAY_SEED, day.as_ref()], &program_id).0
}

fn send(svm: &mut LiteSVM, instruction: Instruction, payer: &Keypair) -> bool {
    let blockhash = svm.latest_blockhash();
    let message = Message::new_with_blockhash(&[instruction], Some(&payer.pubkey()), &blockhash);
    let transaction =
        VersionedTransaction::try_new(VersionedMessage::Legacy(message), &[payer]).unwrap();
    svm.send_transaction(transaction).is_ok()
}

fn initialize_ix(program_id: Pubkey, payer: Pubkey, publisher: Pubkey) -> Instruction {
    Instruction::new_with_bytes(
        program_id,
        &instruction::Initialize { publisher }.data(),
        accounts::Initialize {
            payer,
            registry: registry_address(program_id),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    )
}

fn anchor_ix(
    program_id: Pubkey,
    publisher: Pubkey,
    day: [u8; 10],
    payload_sha256: [u8; 32],
    prev_digest: Option<[u8; 32]>,
    signature: [u8; 64],
    uri: &str,
) -> Instruction {
    Instruction::new_with_bytes(
        program_id,
        &instruction::AnchorDay {
            day,
            payload_sha256,
            prev_digest,
            signature,
            uri: uri.to_string(),
        }
        .data(),
        accounts::AnchorDay {
            publisher,
            registry: registry_address(program_id),
            record: record_address(program_id, day),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    )
}

fn read_registry(svm: &LiteSVM, program_id: Pubkey) -> Registry {
    let account = svm.get_account(&registry_address(program_id)).unwrap();
    Registry::try_deserialize(&mut account.data.as_slice()).unwrap()
}

fn read_record(svm: &LiteSVM, program_id: Pubkey, day: [u8; 10]) -> DayRecord {
    let account = svm.get_account(&record_address(program_id, day)).unwrap();
    DayRecord::try_deserialize(&mut account.data.as_slice()).unwrap()
}

fn setup() -> (LiteSVM, Pubkey, Keypair, Keypair) {
    let program_id = pulse_registry::id();
    let payer = Keypair::new();
    let publisher = Keypair::new();
    let mut svm = LiteSVM::new();
    let bytes = include_bytes!(concat!(
        env!("CARGO_TARGET_TMPDIR"),
        "/../deploy/pulse_registry.so"
    ));
    svm.add_program(program_id, bytes).unwrap();
    svm.airdrop(&payer.pubkey(), 10_000_000_000).unwrap();
    svm.airdrop(&publisher.pubkey(), 10_000_000_000).unwrap();
    let ix = initialize_ix(program_id, payer.pubkey(), publisher.pubkey());
    assert!(send(&mut svm, ix, &payer));
    (svm, program_id, payer, publisher)
}

/// Sets up a registry with two valid days: 2026-12-01 and 2026-12-02.
fn seeded_chain() -> (LiteSVM, Pubkey, Keypair) {
    let (mut svm, program_id, _payer, publisher) = setup();
    let first = anchor_ix(
        program_id,
        publisher.pubkey(),
        *b"2026-12-01",
        [1u8; 32],
        None,
        [9u8; 64],
        URI,
    );
    assert!(send(&mut svm, first, &publisher));
    let second = anchor_ix(
        program_id,
        publisher.pubkey(),
        *b"2026-12-02",
        [2u8; 32],
        Some([1u8; 32]),
        [8u8; 64],
        URI,
    );
    assert!(send(&mut svm, second, &publisher));
    (svm, program_id, publisher)
}

#[test]
fn anchors_a_chain_and_records_the_fields() {
    let (svm, program_id, publisher) = seeded_chain();
    let day_one = *b"2026-12-01";
    let hash_one = [1u8; 32];

    let registry = read_registry(&svm, program_id);
    assert_eq!(registry.publisher, publisher.pubkey());
    assert_eq!(registry.latest_day, Some(*b"2026-12-02"));
    assert_eq!(registry.latest_digest, Some([2u8; 32]));

    let record = read_record(&svm, program_id, day_one);
    assert_eq!(record.day, day_one);
    assert_eq!(record.payload_sha256, hash_one);
    assert_eq!(record.prev_digest, None);
    assert_eq!(record.signature, [9u8; 64]);
    assert_eq!(record.signer, publisher.pubkey());
    assert_eq!(record.uri, URI);
}

#[test]
fn rejects_a_broken_link_and_an_unauthorized_writer() {
    let (mut svm, program_id, publisher) = seeded_chain();
    let broken = anchor_ix(
        program_id,
        publisher.pubkey(),
        *b"2026-12-03",
        [3u8; 32],
        Some([7u8; 32]),
        [7u8; 64],
        URI,
    );
    assert!(!send(&mut svm, broken, &publisher));

    let unauthorized = Keypair::new();
    svm.airdrop(&unauthorized.pubkey(), 1_000_000_000).unwrap();
    let stolen = anchor_ix(
        program_id,
        unauthorized.pubkey(),
        *b"2026-12-03",
        [3u8; 32],
        Some([2u8; 32]),
        [7u8; 64],
        URI,
    );
    assert!(!send(&mut svm, stolen, &unauthorized));

    let registry = read_registry(&svm, program_id);
    assert_eq!(registry.latest_day, Some(*b"2026-12-02"));
    assert_eq!(registry.latest_digest, Some([2u8; 32]));
}

#[test]
fn rejects_a_duplicate_day_and_a_backwards_day() {
    let (mut svm, program_id, publisher) = seeded_chain();
    let duplicate = anchor_ix(
        program_id,
        publisher.pubkey(),
        *b"2026-12-02",
        [4u8; 32],
        Some([1u8; 32]),
        [6u8; 64],
        URI,
    );
    assert!(!send(&mut svm, duplicate, &publisher));

    let backwards = anchor_ix(
        program_id,
        publisher.pubkey(),
        *b"2026-11-30",
        [5u8; 32],
        Some([2u8; 32]),
        [5u8; 64],
        URI,
    );
    assert!(!send(&mut svm, backwards, &publisher));

    let registry = read_registry(&svm, program_id);
    assert_eq!(registry.latest_day, Some(*b"2026-12-02"));
    assert_eq!(registry.latest_digest, Some([2u8; 32]));
}

#[test]
fn rejects_a_malformed_day_and_a_long_uri() {
    let (mut svm, program_id, _payer, publisher) = setup();
    let bad_day = *b"2026/12-01";
    let malformed = anchor_ix(
        program_id,
        publisher.pubkey(),
        bad_day,
        [1u8; 32],
        None,
        [9u8; 64],
        URI,
    );
    assert!(!send(&mut svm, malformed, &publisher));

    let long_uri = "x".repeat(201);
    let too_long = anchor_ix(
        program_id,
        publisher.pubkey(),
        *b"2026-12-01",
        [1u8; 32],
        None,
        [9u8; 64],
        &long_uri,
    );
    assert!(!send(&mut svm, too_long, &publisher));
}
