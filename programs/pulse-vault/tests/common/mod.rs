use anchor_lang::{
    prelude::Pubkey,
    solana_program::{instruction::Instruction, system_program},
    AccountDeserialize, InstructionData, ToAccountMetas,
};
use litesvm::LiteSVM;
use solana_account::Account;
use solana_keypair::Keypair;
use solana_message::{Message, VersionedMessage};
use solana_program_option::COption;
use solana_program_pack::Pack;
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;
use spl_associated_token_account_interface::address::get_associated_token_address;
use spl_token_interface::{
    state::{Account as TokenAccountState, AccountState, Mint as MintState},
    ID as TOKEN_PROGRAM_ID,
};

use pulse_vault::{
    accounts,
    constants::{CONFIG_SEED, MARGIN_SEED, POSITION_SEED},
    instruction,
    state::{MarginAccount, VaultConfig},
};

const MINT_DECIMALS: u8 = 6;
const USER_FUNDS: u64 = 1_000_000_000;

pub struct World {
    pub svm: LiteSVM,
    pub program_id: Pubkey,
    pub desk: Keypair,
    pub owner: Keypair,
    pub mint: Pubkey,
    pub vault_token: Pubkey,
    pub owner_token: Pubkey,
}

impl World {
    pub fn new() -> Self {
        let program_id = pulse_vault::id();
        let desk = Keypair::new();
        let owner = Keypair::new();
        let mint = Pubkey::new_unique();
        let mut svm = LiteSVM::new();
        svm.add_program(
            program_id,
            include_bytes!(concat!(
                env!("CARGO_TARGET_TMPDIR"),
                "/../deploy/pulse_vault.so"
            )),
        )
        .unwrap();
        svm.airdrop(&desk.pubkey(), 100_000_000_000).unwrap();
        svm.airdrop(&owner.pubkey(), 100_000_000_000).unwrap();
        svm.set_account(mint, mint_account()).expect("mint account");

        let owner_token = get_associated_token_address(&owner.pubkey(), &mint);
        svm.set_account(owner_token, token_account(mint, owner.pubkey(), USER_FUNDS))
            .expect("owner token account");

        let vault_token = get_associated_token_address(&config_address(program_id), &mint);
        let mut world = Self {
            svm,
            program_id,
            desk,
            owner,
            mint,
            vault_token,
            owner_token,
        };
        let ix = world.initialize_ix();
        assert!(send(&mut world.svm, ix, &world.desk), "initialize failed");
        world
    }

    fn initialize_ix(&self) -> Instruction {
        Instruction::new_with_bytes(
            self.program_id,
            &instruction::Initialize {}.data(),
            accounts::Initialize {
                payer: self.desk.pubkey(),
                authority: self.desk.pubkey(),
                config: config_address(self.program_id),
                mint: self.mint,
                vault_token: self.vault_token,
                token_program: TOKEN_PROGRAM_ID,
                associated_token_program: spl_associated_token_account_interface::program::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        )
    }

    pub fn open_margin(&mut self) -> bool {
        let owner = self.owner.pubkey();
        let ix = Instruction::new_with_bytes(
            self.program_id,
            &instruction::OpenMargin {}.data(),
            accounts::OpenMargin {
                owner,
                config: config_address(self.program_id),
                margin: margin_address(self.program_id, owner),
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        send(&mut self.svm, ix, &self.owner)
    }

    pub fn deposit(&mut self, amount: u64) -> bool {
        let owner = self.owner.pubkey();
        let ix = Instruction::new_with_bytes(
            self.program_id,
            &instruction::Deposit { amount }.data(),
            accounts::Deposit {
                owner,
                config: config_address(self.program_id),
                margin: margin_address(self.program_id, owner),
                owner_token: self.owner_token,
                vault_token: self.vault_token,
                token_program: TOKEN_PROGRAM_ID,
            }
            .to_account_metas(None),
        );
        send(&mut self.svm, ix, &self.owner)
    }

    pub fn withdraw(&mut self, amount: u64) -> bool {
        let owner = self.owner.pubkey();
        let ix = Instruction::new_with_bytes(
            self.program_id,
            &instruction::Withdraw { amount }.data(),
            accounts::Withdraw {
                owner,
                config: config_address(self.program_id),
                margin: margin_address(self.program_id, owner),
                owner_token: self.owner_token,
                vault_token: self.vault_token,
                token_program: TOKEN_PROGRAM_ID,
            }
            .to_account_metas(None),
        );
        send(&mut self.svm, ix, &self.owner)
    }

    pub fn lock(&mut self, key: u64, amount: u64) -> bool {
        let ix = Instruction::new_with_bytes(
            self.program_id,
            &instruction::Lock { key, amount }.data(),
            accounts::Lock {
                authority: self.desk.pubkey(),
                config: config_address(self.program_id),
                owner: self.owner.pubkey(),
                margin: margin_address(self.program_id, self.owner.pubkey()),
                position_lock: position_address(self.program_id, self.owner.pubkey(), key),
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        send(&mut self.svm, ix, &self.desk)
    }

    pub fn settle(&mut self, key: u64, pnl: i64) -> bool {
        let ix = Instruction::new_with_bytes(
            self.program_id,
            &instruction::Settle { key, pnl }.data(),
            accounts::Settle {
                authority: self.desk.pubkey(),
                config: config_address(self.program_id),
                owner: self.owner.pubkey(),
                position_lock: position_address(self.program_id, self.owner.pubkey(), key),
                margin: margin_address(self.program_id, self.owner.pubkey()),
                vault_token: self.vault_token,
            }
            .to_account_metas(None),
        );
        send(&mut self.svm, ix, &self.desk)
    }

    pub fn donate(&mut self, amount: u64) -> bool {
        let ix = Instruction::new_with_bytes(
            self.program_id,
            &instruction::Donate { amount }.data(),
            accounts::Donate {
                donor: self.owner.pubkey(),
                config: config_address(self.program_id),
                donor_token: self.owner_token,
                vault_token: self.vault_token,
                token_program: TOKEN_PROGRAM_ID,
            }
            .to_account_metas(None),
        );
        send(&mut self.svm, ix, &self.owner)
    }

    pub fn pause(&mut self, paused: bool) -> bool {
        let data = if paused {
            instruction::Pause {}.data()
        } else {
            instruction::Unpause {}.data()
        };
        let ix = Instruction::new_with_bytes(
            self.program_id,
            &data,
            accounts::AuthorityOnly {
                authority: self.desk.pubkey(),
                config: config_address(self.program_id),
            }
            .to_account_metas(None),
        );
        send(&mut self.svm, ix, &self.desk)
    }

    pub fn propose_authority(&mut self, next: Pubkey) -> bool {
        let ix = Instruction::new_with_bytes(
            self.program_id,
            &instruction::ProposeAuthority { next }.data(),
            accounts::AuthorityOnly {
                authority: self.desk.pubkey(),
                config: config_address(self.program_id),
            }
            .to_account_metas(None),
        );
        send(&mut self.svm, ix, &self.desk)
    }

    pub fn accept_authority(&mut self, pending: &Keypair) -> bool {
        let ix = Instruction::new_with_bytes(
            self.program_id,
            &instruction::AcceptAuthority {}.data(),
            accounts::AcceptAuthority {
                pending: pending.pubkey(),
                config: config_address(self.program_id),
            }
            .to_account_metas(None),
        );
        send(&mut self.svm, ix, pending)
    }

    pub fn close_margin(&mut self) -> bool {
        let owner = self.owner.pubkey();
        let ix = Instruction::new_with_bytes(
            self.program_id,
            &instruction::CloseMargin {}.data(),
            accounts::CloseMargin {
                owner,
                margin: margin_address(self.program_id, owner),
            }
            .to_account_metas(None),
        );
        send(&mut self.svm, ix, &self.owner)
    }

    pub fn config(&self) -> VaultConfig {
        let account = self
            .svm
            .get_account(&config_address(self.program_id))
            .expect("config account");
        VaultConfig::try_deserialize(&mut account.data.as_slice()).expect("config data")
    }

    pub fn margin(&self) -> MarginAccount {
        let account = self
            .svm
            .get_account(&margin_address(self.program_id, self.owner.pubkey()))
            .expect("margin account");
        MarginAccount::try_deserialize(&mut account.data.as_slice()).expect("margin data")
    }

    pub fn vault_amount(&self) -> u64 {
        token_amount(&self.svm, self.vault_token)
    }

    pub fn owner_amount(&self) -> u64 {
        token_amount(&self.svm, self.owner_token)
    }
}

fn send(svm: &mut LiteSVM, ix: Instruction, payer: &Keypair) -> bool {
    // A fresh blockhash per send keeps a retried instruction from being
    // rejected as already processed when the test repeats it intentionally.
    svm.expire_blockhash();
    let blockhash = svm.latest_blockhash();
    let message = Message::new_with_blockhash(&[ix], Some(&payer.pubkey()), &blockhash);
    let transaction =
        VersionedTransaction::try_new(VersionedMessage::Legacy(message), &[payer]).unwrap();
    match svm.send_transaction(transaction) {
        Ok(_) => true,
        Err(error) => {
            eprintln!("transaction failed: {error:?}");
            false
        }
    }
}

pub fn config_address(program_id: Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[CONFIG_SEED], &program_id).0
}

pub fn margin_address(program_id: Pubkey, owner: Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[MARGIN_SEED, owner.as_ref()], &program_id).0
}

pub fn position_address(program_id: Pubkey, owner: Pubkey, key: u64) -> Pubkey {
    Pubkey::find_program_address(
        &[POSITION_SEED, owner.as_ref(), &key.to_le_bytes()],
        &program_id,
    )
    .0
}

fn token_amount(svm: &LiteSVM, address: Pubkey) -> u64 {
    let account = svm.get_account(&address).expect("token account");
    TokenAccountState::unpack(&account.data)
        .expect("token data")
        .amount
}

fn mint_account() -> Account {
    let mint = MintState {
        mint_authority: COption::None,
        supply: 0,
        decimals: MINT_DECIMALS,
        is_initialized: true,
        freeze_authority: COption::None,
    };
    let mut data = [0u8; MintState::LEN];
    MintState::pack(mint, &mut data).unwrap();
    Account {
        lamports: 1_000_000_000,
        data: data.to_vec(),
        owner: TOKEN_PROGRAM_ID,
        executable: false,
        rent_epoch: 0,
    }
}

fn token_account(mint: Pubkey, owner: Pubkey, amount: u64) -> Account {
    let account = TokenAccountState {
        mint,
        owner,
        amount,
        delegate: COption::None,
        state: AccountState::Initialized,
        is_native: COption::None,
        delegated_amount: 0,
        close_authority: COption::None,
    };
    let mut data = [0u8; TokenAccountState::LEN];
    TokenAccountState::pack(account, &mut data).unwrap();
    Account {
        lamports: 1_000_000_000,
        data: data.to_vec(),
        owner: TOKEN_PROGRAM_ID,
        executable: false,
        rent_epoch: 0,
    }
}
