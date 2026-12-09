import { type SqliteDatabase } from './sqlite.js';
export declare function stableJson(value: unknown): string;
export declare const journalDigest: (value: unknown) => string;
export declare const bytesDigest: (value: string | Buffer) => string;
interface FileStamp {
    dev: bigint;
    ino: bigint;
    birthtimeNs: bigint;
}
/** A persisted identity leaves st_dev out: APFS reassigns it across a reboot while inode and birth time stay (#1736). */
export declare const durableFileIdentity: (stat: FileStamp) => string;
export declare const journalFileIdentity: (path: string) => string;
export declare function journalParentIdentity(path: string): string;
/** Identities recorded before #1736 still carry st_dev as the field before inode and birth time. */
export declare function durableIdentityOf(recorded: string): string;
export declare const sameDurableIdentity: (recorded: string, live: string) => boolean;
export declare function journalNamespace(path: string): string;
export declare function sameJournalNamespace(recorded: string, path: string): boolean;
export declare function sqliteTransaction<T>(db: SqliteDatabase, run: () => T): T;
export declare const journalWitnessPath: (path: string) => string;
export interface DurableJournalOptions {
    existingOnly?: boolean;
}
export declare const journalInitializationPending: (path: string) => boolean;
/** Existing-only opens, a witnessed physical namespace, FULL durability and retained native cleanup.
 * The caller owns its filesystem lock; no operation data may precede namespace readiness. */
export declare function withDurableJournal<T>(path: string, kind: string, write: boolean, run: (db: SqliteDatabase) => T, options?: DurableJournalOptions): T | undefined;
/** One lock-owned asynchronous session. No SQLite transaction is held across an await. */
export declare function withDurableJournalAsync<T>(path: string, kind: string, write: boolean, run: (db: SqliteDatabase, check: () => void) => Promise<T>, options?: DurableJournalOptions): Promise<T | undefined>;
export {};