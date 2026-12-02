export declare const DEFAULT_BOUNTY_MAX_PER_SESSION = 5;
export declare const DEFAULT_BOUNTY_MAX_PER_DAY = 20;
export interface BountyBudgetConfig {
    maxBountiesPerSession: number;
    maxBountiesPerDay: number;
    /** Paid bounties (amount > 0) are disabled by default; requires explicit host opt-in. */
    paidEnabled: boolean;
    maxCreditsPerBounty: number;
    maxCreditsPerSession: number;
    maxCreditsPerDay: number;
}
export interface BountyBudgetStore {
    read(): string | undefined;
    write(serialized: string): void;
}
export interface BountyBudgetSnapshot {
    day: string;
    sessionCount: number;
    maxBountiesPerSession: number;
    dailyCount: number;
    maxBountiesPerDay: number;
    paidEnabled: boolean;
    sessionCredits: number;
    maxCreditsPerSession: number;
    dailyCredits: number;
    maxCreditsPerDay: number;
    maxCreditsPerBounty: number;
}
export type BountyBudgetErrorCode = 'bounty_invalid_amount' | 'bounty_paid_consent_required' | 'bounty_amount_exceeds_per_bounty_cap' | 'bounty_session_rate_limit_exceeded' | 'bounty_daily_rate_limit_exceeded' | 'bounty_session_credit_budget_exceeded' | 'bounty_daily_credit_budget_exceeded' | 'bounty_budget_state_corrupt';
export interface BountyBudgetReservation {
    ok: true;
    commit(): void;
    release(): void;
    snapshot: BountyBudgetSnapshot;
}
export interface BountyBudgetDenial {
    ok: false;
    code: BountyBudgetErrorCode;
    reason: string;
    httpStatus: 400 | 403 | 429 | 503;
    snapshot?: BountyBudgetSnapshot;
}
export type BountyBudgetReserveResult = BountyBudgetReservation | BountyBudgetDenial;
export declare function resolveBountyBudgetConfig(env?: Record<string, string | undefined>): BountyBudgetConfig;
export declare class BountyBudgetGuard {
    private readonly store?;
    private readonly config;
    private readonly sessions;
    private readonly inflightDaily;
    private memoryDaily;
    constructor(config?: Partial<BountyBudgetConfig>, store?: BountyBudgetStore | undefined);
    private readDaily;
    private writeDaily;
    private sessionCounters;
    private buildSnapshot;
    snapshot(sessionId?: string, nowMs?: number): BountyBudgetSnapshot;
    private checkLimits;
    /** Atomically reserve rate + credit budget before dispatching to the Hub. Fails closed on corrupt persisted state. */
    reserve(amount: number, sessionId?: string, nowMs?: number): BountyBudgetReserveResult;
}