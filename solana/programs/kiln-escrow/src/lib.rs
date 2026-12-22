//! KILN receipt-gated escrow for agent jobs.
//!
//! A payer escrows SPL tokens for one job. The worker delivers off-chain
//! (KILN agent transfer). The designated receipt signer — normally the
//! receiver of the delivery — signs a delivery receipt
//! `kiln-escrow/1:receipt || job || manifest_id`. `submit_receipt` accepts
//! that receipt only if the transaction also carries an Ed25519 precompile
//! instruction that verified exactly that signature, by exactly that signer,
//! over exactly that message. The chain never sees file bytes: it sees the
//! 32-byte manifest id the signer attested to.
//!
//! UNAUDITED. Local validator only. See docs/KILN_ESCROW.md.
use anchor_lang::prelude::*;
use anchor_lang::solana_program::ed25519_program;
use anchor_lang::solana_program::sysvar::instructions::{
    load_current_index_checked, load_instruction_at_checked,
};
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, CloseAccount, Mint, Token, TokenAccount, TransferChecked};

declare_id!("B7SA2rcTVzLBkvxkpEDurjoikVgz59gaff5wKsR1Bzj6");

pub const CONFIG_SEED: &[u8] = b"escrow-config";
pub const JOB_SEED: &[u8] = b"job";
pub const RECEIPT_PREFIX: &[u8] = b"kiln-escrow/1:receipt";
pub const RECEIPT_MESSAGE_LEN: usize = 21 + 32 + 32;

pub const STATUS_OPEN: u8 = 0;
pub const STATUS_ACCEPTED: u8 = 1;
pub const STATUS_DELIVERED: u8 = 2;
pub const STATUS_RELEASED: u8 = 3;
pub const STATUS_REFUNDED: u8 = 4;
pub const STATUS_CANCELLED: u8 = 5;

/// The exact bytes the receipt signer signs.
pub fn receipt_message(job: &Pubkey, manifest_id: &[u8; 32]) -> Vec<u8> {
    let mut m = Vec::with_capacity(RECEIPT_MESSAGE_LEN);
    m.extend_from_slice(RECEIPT_PREFIX);
    m.extend_from_slice(job.as_ref());
    m.extend_from_slice(manifest_id);
    m
}

fn read_u16(data: &[u8], at: usize) -> Result<u16> {
    let b = data.get(at..at + 2).ok_or(EscrowError::BadReceiptInstruction)?;
    Ok(u16::from_le_bytes([b[0], b[1]]))
}

/// Check that some Ed25519 precompile instruction BEFORE the current one
/// verified `signer`'s signature over `message`. Offsets that point into
/// another instruction are refused, so the checked bytes are the bytes the
/// precompile verified in its own instruction data.
pub fn verify_receipt_precompile(
    instructions: &AccountInfo,
    signer: &Pubkey,
    message: &[u8],
) -> Result<()> {
    let current = load_current_index_checked(instructions)? as usize;
    for i in 0..current {
        let ix = load_instruction_at_checked(i, instructions)?;
        if ix.program_id != ed25519_program::ID {
            continue;
        }
        let d = &ix.data;
        if d.len() < 2 || d[0] != 1 {
            continue; // exactly one signature per receipt instruction
        }
        let sig_off = read_u16(d, 2)? as usize;
        let sig_ix = read_u16(d, 4)?;
        let pk_off = read_u16(d, 6)? as usize;
        let pk_ix = read_u16(d, 8)?;
        let msg_off = read_u16(d, 10)? as usize;
        let msg_len = read_u16(d, 12)? as usize;
        let msg_ix = read_u16(d, 14)?;
        if sig_ix != u16::MAX || pk_ix != u16::MAX || msg_ix != u16::MAX {
            continue;
        }
        let pk = match d.get(pk_off..pk_off + 32) { Some(p) => p, None => continue };
        let msg = match d.get(msg_off..msg_off + msg_len) { Some(m) => m, None => continue };
        if d.get(sig_off..sig_off + 64).is_none() {
            continue;
        }
        if pk == signer.as_ref() && msg == message {
            return Ok(());
        }
    }
    err!(EscrowError::ReceiptSignatureMissing)
}

#[program]
pub mod kiln_escrow {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>) -> Result<()> {
        let c = &mut ctx.accounts.config;
        c.admin = ctx.accounts.admin.key();
        c.paused = false;
        c.bump = ctx.bumps.config;
        Ok(())
    }

    pub fn set_paused(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
        ctx.accounts.config.paused = paused;
        emit!(PauseChanged { paused });
        Ok(())
    }

    /// Payer opens a job and funds the vault. `receipt_signer` is the key
    /// whose signature over the delivery receipt allows release.
    /// `expected_manifest` may be all zeros and bound later by the payer.
    pub fn open_job(
        ctx: Context<OpenJob>,
        job_id: u64,
        amount: u64,
        deadline: i64,
        expected_manifest: [u8; 32],
    ) -> Result<()> {
        require!(!ctx.accounts.config.paused, EscrowError::Paused);
        require!(amount > 0, EscrowError::InvalidAmount);
        let now = Clock::get()?.unix_timestamp;
        require!(deadline > now, EscrowError::InvalidDeadline);
        let payer = ctx.accounts.payer.key();
        let worker = ctx.accounts.worker.key();
        let signer = ctx.accounts.receipt_signer.key();
        require!(worker != payer, EscrowError::InvalidParties);

        let j = &mut ctx.accounts.job;
        j.bump = ctx.bumps.job;
        j.job_id = job_id;
        j.payer = payer;
        j.worker = worker;
        j.receipt_signer = signer;
        j.mint = ctx.accounts.mint.key();
        j.amount = amount;
        j.deadline = deadline;
        j.expected_manifest = expected_manifest;
        j.manifest_id = [0u8; 32];
        j.status = STATUS_OPEN;
        j.opened_at = now;

        token::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.payer_tokens.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.payer.to_account_info(),
                },
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;
        emit!(JobOpened { job: j.key(), payer, worker, amount, deadline });
        Ok(())
    }

    /// Payer binds the manifest id of the agreed delivery (once).
    pub fn bind_manifest(ctx: Context<PayerJob>, manifest_id: [u8; 32]) -> Result<()> {
        let j = &mut ctx.accounts.job;
        require!(j.status == STATUS_OPEN || j.status == STATUS_ACCEPTED, EscrowError::BadState);
        require!(j.expected_manifest == [0u8; 32], EscrowError::ManifestAlreadyBound);
        require!(manifest_id != [0u8; 32], EscrowError::ManifestMismatch);
        j.expected_manifest = manifest_id;
        Ok(())
    }

    pub fn accept_job(ctx: Context<WorkerJob>) -> Result<()> {
        require!(!ctx.accounts.config.paused, EscrowError::Paused);
        let j = &mut ctx.accounts.job;
        require!(j.status == STATUS_OPEN, EscrowError::BadState);
        require!(Clock::get()?.unix_timestamp < j.deadline, EscrowError::DeadlinePassed);
        j.status = STATUS_ACCEPTED;
        emit!(JobAccepted { job: j.key() });
        Ok(())
    }

    /// Payer cancels while the worker has not accepted; funds return.
    pub fn cancel_before_accept(ctx: Context<SettleToPayer>) -> Result<()> {
        let j = &ctx.accounts.job;
        require!(j.status == STATUS_OPEN, EscrowError::AlreadyAccepted);
        settle_to_payer(ctx, STATUS_CANCELLED)
    }

    /// Record a delivery receipt. Permissionless caller: authority comes
    /// from the receipt signer's Ed25519 signature verified by the
    /// precompile in this same transaction.
    pub fn submit_receipt(ctx: Context<SubmitReceipt>, manifest_id: [u8; 32]) -> Result<()> {
        require!(!ctx.accounts.config.paused, EscrowError::Paused);
        let j = &ctx.accounts.job;
        require!(j.status == STATUS_ACCEPTED, EscrowError::BadState);
        require!(Clock::get()?.unix_timestamp < j.deadline, EscrowError::DeadlinePassed);
        require!(j.expected_manifest != [0u8; 32], EscrowError::ManifestNotBound);
        require!(manifest_id == j.expected_manifest, EscrowError::ManifestMismatch);
        let msg = receipt_message(&j.key(), &manifest_id);
        verify_receipt_precompile(&ctx.accounts.instructions, &j.receipt_signer, &msg)?;
        let j = &mut ctx.accounts.job;
        j.manifest_id = manifest_id;
        j.status = STATUS_DELIVERED;
        emit!(ReceiptSubmitted { job: j.key(), manifest_id });
        Ok(())
    }

    /// Pay the worker. Only possible after a verified receipt.
    pub fn release(ctx: Context<Release>) -> Result<()> {
        require!(!ctx.accounts.config.paused, EscrowError::Paused);
        let j = &ctx.accounts.job;
        require!(j.status == STATUS_DELIVERED, EscrowError::NoReceipt);
        let amount = ctx.accounts.vault.amount;
        let seeds: &[&[u8]] = &[JOB_SEED, j.payer.as_ref(), &j.job_id.to_le_bytes(), &[j.bump]];
        token::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.worker_tokens.to_account_info(),
                    authority: ctx.accounts.job.to_account_info(),
                },
                &[seeds],
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;
        token::close_account(CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            CloseAccount {
                account: ctx.accounts.vault.to_account_info(),
                destination: ctx.accounts.payer.to_account_info(),
                authority: ctx.accounts.job.to_account_info(),
            },
            &[seeds],
        ))?;
        let j = &mut ctx.accounts.job;
        j.status = STATUS_RELEASED;
        emit!(JobReleased { job: j.key(), amount });
        Ok(())
    }

    /// After the deadline, with no verified receipt, anyone may return the
    /// funds to the payer (they can only go to the payer's token account).
    pub fn refund_after_deadline(ctx: Context<SettleToPayer>) -> Result<()> {
        let j = &ctx.accounts.job;
        require!(
            j.status == STATUS_OPEN || j.status == STATUS_ACCEPTED,
            EscrowError::BadState
        );
        require!(Clock::get()?.unix_timestamp >= j.deadline, EscrowError::DeadlineNotPassed);
        settle_to_payer(ctx, STATUS_REFUNDED)
    }
}

fn settle_to_payer(ctx: Context<SettleToPayer>, new_status: u8) -> Result<()> {
    let j = &ctx.accounts.job;
    let amount = ctx.accounts.vault.amount;
    let seeds: &[&[u8]] = &[JOB_SEED, j.payer.as_ref(), &j.job_id.to_le_bytes(), &[j.bump]];
    token::transfer_checked(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            TransferChecked {
                from: ctx.accounts.vault.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                to: ctx.accounts.payer_tokens.to_account_info(),
                authority: ctx.accounts.job.to_account_info(),
            },
            &[seeds],
        ),
        amount,
        ctx.accounts.mint.decimals,
    )?;
    token::close_account(CpiContext::new_with_signer(
        ctx.accounts.token_program.to_account_info(),
        CloseAccount {
            account: ctx.accounts.vault.to_account_info(),
            destination: ctx.accounts.payer.to_account_info(),
            authority: ctx.accounts.job.to_account_info(),
        },
        &[seeds],
    ))?;
    let j = &mut ctx.accounts.job;
    j.status = new_status;
    emit!(JobSettledToPayer { job: j.key(), amount, status: new_status });
    Ok(())
}

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub paused: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Job {
    pub bump: u8,
    pub job_id: u64,
    pub payer: Pubkey,
    pub worker: Pubkey,
    pub receipt_signer: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub deadline: i64,
    pub expected_manifest: [u8; 32],
    pub manifest_id: [u8; 32],
    pub status: u8,
    pub opened_at: i64,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
#[instruction(job_id: u64)]
pub struct OpenJob<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: worker identity, recorded only
    pub worker: UncheckedAccount<'info>,
    /// CHECK: receipt signer identity, recorded only
    pub receipt_signer: UncheckedAccount<'info>,
    pub mint: Account<'info, Mint>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        init, payer = payer, space = 8 + Job::INIT_SPACE,
        seeds = [JOB_SEED, payer.key().as_ref(), &job_id.to_le_bytes()], bump
    )]
    pub job: Account<'info, Job>,
    #[account(mut, token::mint = mint, token::authority = payer)]
    pub payer_tokens: Account<'info, TokenAccount>,
    #[account(
        init, payer = payer,
        associated_token::mint = mint, associated_token::authority = job
    )]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct PayerJob<'info> {
    pub payer: Signer<'info>,
    #[account(
        mut,
        seeds = [JOB_SEED, payer.key().as_ref(), &job.job_id.to_le_bytes()], bump = job.bump,
        has_one = payer @ EscrowError::Unauthorized
    )]
    pub job: Account<'info, Job>,
}

#[derive(Accounts)]
pub struct WorkerJob<'info> {
    pub worker: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [JOB_SEED, job.payer.as_ref(), &job.job_id.to_le_bytes()], bump = job.bump,
        has_one = worker @ EscrowError::Unauthorized
    )]
    pub job: Account<'info, Job>,
}

#[derive(Accounts)]
pub struct SubmitReceipt<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [JOB_SEED, job.payer.as_ref(), &job.job_id.to_le_bytes()], bump = job.bump)]
    pub job: Account<'info, Job>,
    /// CHECK: instructions sysvar
    #[account(address = anchor_lang::solana_program::sysvar::instructions::ID)]
    pub instructions: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Release<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [JOB_SEED, job.payer.as_ref(), &job.job_id.to_le_bytes()], bump = job.bump)]
    pub job: Box<Account<'info, Job>>,
    #[account(mut, address = job.payer)]
    pub payer: SystemAccount<'info>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(
        mut,
        associated_token::mint = mint, associated_token::authority = job,
        constraint = mint.key() == job.mint @ EscrowError::WrongMint
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = job.mint, token::authority = job.worker)]
    pub worker_tokens: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct SettleToPayer<'info> {
    #[account(mut, seeds = [JOB_SEED, job.payer.as_ref(), &job.job_id.to_le_bytes()], bump = job.bump)]
    pub job: Box<Account<'info, Job>>,
    #[account(mut, address = job.payer)]
    pub payer: SystemAccount<'info>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(
        mut,
        associated_token::mint = mint, associated_token::authority = job,
        constraint = mint.key() == job.mint @ EscrowError::WrongMint
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = job.mint, token::authority = job.payer)]
    pub payer_tokens: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[event]
pub struct PauseChanged { pub paused: bool }
#[event]
pub struct JobOpened { pub job: Pubkey, pub payer: Pubkey, pub worker: Pubkey, pub amount: u64, pub deadline: i64 }
#[event]
pub struct JobAccepted { pub job: Pubkey }
#[event]
pub struct ReceiptSubmitted { pub job: Pubkey, pub manifest_id: [u8; 32] }
#[event]
pub struct JobReleased { pub job: Pubkey, pub amount: u64 }
#[event]
pub struct JobSettledToPayer { pub job: Pubkey, pub amount: u64, pub status: u8 }

#[error_code]
pub enum EscrowError {
    #[msg("Escrow is paused")]
    Paused,
    #[msg("Amount must be positive")]
    InvalidAmount,
    #[msg("Deadline must be in the future")]
    InvalidDeadline,
    #[msg("Payer and worker must differ")]
    InvalidParties,
    #[msg("Job is not in the required state")]
    BadState,
    #[msg("Signer is not authorized for this job")]
    Unauthorized,
    #[msg("Worker already accepted; use refund after the deadline")]
    AlreadyAccepted,
    #[msg("Deadline has passed")]
    DeadlinePassed,
    #[msg("Deadline has not passed")]
    DeadlineNotPassed,
    #[msg("No verified delivery receipt")]
    NoReceipt,
    #[msg("Manifest id does not match the job's expected manifest")]
    ManifestMismatch,
    #[msg("Payer has not bound an expected manifest")]
    ManifestNotBound,
    #[msg("Expected manifest already bound")]
    ManifestAlreadyBound,
    #[msg("No Ed25519 precompile instruction verified this receipt")]
    ReceiptSignatureMissing,
    #[msg("Malformed Ed25519 instruction data")]
    BadReceiptInstruction,
    #[msg("Wrong mint")]
    WrongMint,
}
