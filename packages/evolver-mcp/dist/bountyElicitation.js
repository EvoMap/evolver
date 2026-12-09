import { randomUUID } from 'node:crypto';
import { hub } from '@evomap/evolver-core';
const ELICITATION_TIMEOUT_MS = 120_000;
function record(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}
export function supportsBountyElicitation(params) {
    const version = params['protocolVersion'];
    if (version !== '2025-06-18' && version !== '2025-11-25')
        return false;
    const elicitation = record(record(params['capabilities'])?.['elicitation']);
    return !!elicitation && (Object.keys(elicitation).length === 0 || !!record(elicitation['form']));
}
export class BountyElicitation {
    send;
    pending;
    constructor(send) {
        this.send = send;
    }
    async confirm(preview, signal) {
        const { question, amount, signals, query } = preview.request;
        const reason = preview.mode === 'miss' ? 'A completed search found no matches.' : 'This is a manual request without a verified search miss.';
        const details = JSON.stringify({ question, signals, ...(query ? { query } : {}), credits: amount }, null, 2);
        await this.ask(`${reason}\nCreate this bounty on the ${preview.hubMode} Hub?\n\n${details}`, signal);
        if (amount > 0)
            await this.ask(`Authorize spending ${amount} credits on this bounty on the ${preview.hubMode} Hub?\n\n${details}`, signal);
    }
    receive(message) {
        const pending = this.pending;
        if (!pending || message['jsonrpc'] !== '2.0' || Object.hasOwn(message, 'method') || message['id'] !== pending.id)
            return false;
        const result = record(message['result']);
        const content = record(result?.['content']);
        pending.finish(!Object.hasOwn(message, 'error') && result?.['action'] === 'accept' && content?.['confirm'] === true);
        return true;
    }
    async ask(message, signal) {
        if (signal.aborted || this.pending)
            throw new hub.BountyConfirmationError(hub.BOUNTY_CONFIRMATION_REQUIRED);
        const accepted = await new Promise((resolve) => {
            const id = `bounty-${randomUUID()}`;
            const abort = () => finish(false);
            const finish = (accept) => {
                clearTimeout(timer);
                signal.removeEventListener('abort', abort);
                delete this.pending;
                resolve(accept);
            };
            const timer = setTimeout(abort, ELICITATION_TIMEOUT_MS);
            this.pending = { id, finish };
            signal.addEventListener('abort', abort, { once: true });
            try {
                this.send({ jsonrpc: '2.0', id, method: 'elicitation/create', params: {
                        message,
                        requestedSchema: {
                            type: 'object', properties: { confirm: { type: 'boolean', title: 'Confirm' } }, required: ['confirm'],
                        },
                    } });
            }
            catch {
                finish(false);
            }
        });
        if (!accepted || signal.aborted)
            throw new hub.BountyConfirmationError(hub.BOUNTY_CONFIRMATION_REQUIRED);
    }
}