import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const MAX_OUTCOMES = 1_000;
const WINDOW_HOURS = 24;
/** An append-only JSON-lines file that keeps its newest `max` entries. */
export class BoundedJsonl {
    path;
    max;
    options;
    constructor(path, max, options) {
        this.path = path;
        this.max = max;
        this.options = options;
    }
    read() {
        if (!existsSync(this.path))
            return [];
        const text = readFileSync(this.path, 'utf8');
        if (this.options?.durable && text && !text.endsWith('\n'))
            throw new SyntaxError('incomplete trial log');
        return text.split('\n').flatMap((line) => {
            if (!line.trim())
                return [];
            try {
                return [JSON.parse(line)];
            }
            catch (error) {
                if (this.options?.durable)
                    throw error;
                return [];
            }
        });
    }
    append(entry) {
        mkdirSync(dirname(this.path), { recursive: true });
        appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600, flush: this.options?.durable });
        const entries = this.read();
        if (entries.length <= this.max)
            return;
        const temporary = `${this.path}.${process.pid}.tmp`;
        writeFileSync(temporary, entries.slice(-this.max).map((item) => JSON.stringify(item)).join('\n') + '\n', { mode: 0o600, flush: this.options?.durable });
        renameSync(temporary, this.path);
    }
}
export function distillOutcomeOf(result, at) {
    const stamp = at.toISOString();
    if (!result.ok)
        return { at: stamp, status: 'skipped', reason: result.quality?.reason ?? result.reason };
    if (result.status === 'stored')
        return { at: stamp, status: 'stored' };
    return result.quality.ok ? { at: stamp, status: 'draft' } : { at: stamp, status: 'rejected', reason: result.quality.reason ?? 'quality_gate' };
}
export class DistillOutcomeLog {
    log;
    constructor(assetStoreDir) {
        this.log = new BoundedJsonl(join(assetStoreDir, 'distill-outcomes.jsonl'), MAX_OUTCOMES);
    }
    record(outcome) {
        this.log.append(outcome);
    }
    summary(now) {
        const since = now.getTime() - WINDOW_HOURS * 3_600_000;
        const status = { window_hours: WINDOW_HOURS, stored: 0, drafts: 0, rejected: {}, skipped: {} };
        const count = (byReason, reason = 'unknown') => { byReason[reason] = (byReason[reason] ?? 0) + 1; };
        for (const outcome of this.log.read()) {
            if (Date.parse(outcome.at) < since)
                continue;
            if (outcome.status === 'stored')
                status.stored += 1;
            else if (outcome.status === 'draft')
                status.drafts += 1;
            else
                count(outcome.status === 'skipped' ? status.skipped : status.rejected, outcome.reason);
        }
        return status;
    }
}