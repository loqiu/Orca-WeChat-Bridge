import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { hash } from './orca.mjs';
import { inbound } from './ilink.mjs';

const paused = (ms, signal) => sleep(ms, undefined, { signal });
const finalStages = new Set(['refused', 'sending', 'sent', 'send-unknown', 'submitting', 'dispatch-unknown']);

// One receiver per confirmed account. Batches, handoffs and sends run in arrival order.
// The cursor advances only after the whole batch, allowing a restarted worker to resume a receipt.
export class Receiver {
  constructor({ account, secrets, storage, bot, ilink, trace = () => {}, pause = paused, onUnknown = () => {} }) {
    Object.assign(this, { account, secrets, storage, bot, ilink, trace, pause, onUnknown });
    this.botKey = hash(JSON.stringify([account.epoch, account.bot]));
  }
  async recover(signal) {
    for (const entryKey of await this.storage.keys()) {
      signal.throwIfAborted();
      if (!entryKey.startsWith('request.')) continue;
      const record = await this.storage.get(entryKey);
      if (record?.bot === this.botKey) await this.reportUnknown(entryKey, record);
    }
  }
  async reportUnknown(entryKey, record) {
    let stage = record.stage;
    if (stage === 'submitting') stage = 'dispatch-unknown';
    if (stage === 'sending') stage = 'send-unknown';
    if (stage !== 'dispatch-unknown' && stage !== 'send-unknown') return;
    if (stage !== record.stage || record.bot !== this.botKey) {
      await this.storage.set(entryKey, { ...record, bot: this.botKey, stage });
    }
    this.onUnknown(entryKey.slice('request.'.length), stage);
  }
  async run(signal) {
    while (!signal.aborted) {
      try {
        const cursor = await this.secrets.get('cursor.' + this.account.epoch) || '';
        signal.throwIfAborted();
        const page = await this.ilink.updates(this.account, cursor, signal);
        if (page.msgs != null && !Array.isArray(page.msgs)) throw new Error('微信消息列表无效');
        for (const msg of page.msgs || []) {
          signal.throwIfAborted();
          const message = inbound(this.account, msg);
          if (message) await this.process(message, signal);
        }
        signal.throwIfAborted();
        if (typeof page.get_updates_buf === 'string' && page.get_updates_buf !== cursor) {
          this.cursorWrite = this.secrets.set('cursor.' + this.account.epoch, page.get_updates_buf);
          try { await this.cursorWrite; } finally { this.cursorWrite = null; }
        }
        if (!page.msgs?.length) await this.pause(750, signal);
      } catch (error) {
        if (error.sessionExpired || signal.aborted) throw error;
        await this.pause(1500, signal);
      }
    }
  }
  async process(message, signal) {
    const account = this.account;
    const digest = (...v) => hash(JSON.stringify([account.epoch, ...v]));
    const key = digest(account.account, message.peer, message.id);
    const entryKey = 'request.' + key;
    const chatKey = 'chat.' + account.epoch;
    let record = await this.storage.get(entryKey);
    if (record && finalStages.has(record.stage)) {
      await this.reportUnknown(entryKey, record);
      this.trace({ event: 'duplicate', key, stage: record.stage, attempts: record.attempts });
      return;
    }
    const signature = digest(message.text, message.session, message.context);
    if (record && record.signature !== signature) return;
    if (!record) {
      const chat = await this.storage.get(chatKey);
      const baseline = await this.bot.boundary(chat).catch(() => null);
      const marker = randomUUID();
      this.trace({ event: 'inbound', key, marker, bot: digest(account.bot), peer: digest(message.peer),
        session: digest(message.session), text: message.text, previous: baseline?.previous && digest(baseline.previous) });
      signal.throwIfAborted();
      await this.storage.set(entryKey, { stage: 'submitting', bot: this.botKey, attempts: 0 });
      signal.throwIfAborted();
      const ticket = await this.bot.submit(account.bot, chat, marker, message.text, baseline);
      signal.throwIfAborted();
      record = { stage: 'observing', signature, ticket, attempts: 0 };
      await this.storage.set(entryKey, record);
    }
    const { ticket } = record;
    if (ticket.bot !== account.bot) return;
    const chat = await this.storage.get(chatKey);
    if (chat && chat !== ticket.chat) return;
    if (!chat) await this.storage.set(chatKey, ticket.chat);
    const identity = { key, bot: digest(ticket.bot), chat: digest(ticket.chat), request: digest(ticket.request) };
    const evidence = { ...identity, source: this.bot.source, peer: digest(message.peer),
      route: digest(message.peer, message.session, message.context), inputHash: hash(message.text),
      previous: ticket.baseline?.previous ? digest(ticket.baseline.previous) : null };
    this.trace({ event: 'receipt', ...evidence, dedicated: true });
    for (;;) {
      signal.throwIfAborted();
      if ((await this.storage.get(entryKey))?.stage !== 'observing') return;
      let result;
      for (const limit of [40, 100]) {
        result = await this.bot.observe(ticket, message.text, limit, record.foreign, record.workingUserHash, record.completedPage);
        signal.throwIfAborted();
        this.trace({ event: 'read', ...identity, limit, ...result, foreign: undefined, workingUserHash: undefined,
          completedPage: undefined, attempts: 0 });
        if (result.foreign || result.workingUserHash || result.completedPage) {
          if (result.foreign) record.foreign = result.foreign;
          if (result.workingUserHash) record.workingUserHash = result.workingUserHash;
          if (result.completedPage) record.completedPage = result.completedPage;
          await this.storage.set(entryKey, record);
        }
        if (!result.limited || result.reason === 'complete' || result.reason === 'working') break;
      }
      signal.throwIfAborted();
      if (result.reason === 'complete') {
        // Persist the claim before crossing the non-idempotent network boundary.
        const proof = { ...evidence, state: result.state, limited: result.limited, anchor: result.anchor,
          parts: result.parts.map(hash), bodyHash: hash(result.body) };
        await this.storage.set(entryKey, { ...proof, stage: 'sending', attempts: 0 });
        signal.throwIfAborted();
        let stage;
        try {
          await this.ilink.send(account, message, result.body, key, signal, async () => {
            this.trace({ event: 'send-entry', ...proof, body: result.body, attempts: 1 });
            await this.storage.set(entryKey, { ...proof, stage: 'sending', attempts: 1 });
          });
          stage = 'sent';
        } catch {
          stage = 'send-unknown';
        }
        await this.storage.set(entryKey, { ...proof, stage, attempts: 1 });
        if (stage === 'send-unknown') this.onUnknown(key, stage);
        this.trace({ event: stage, ...identity, attempts: 1 });
        return;
      }
      // A previous done page can be returned before the new handoff opens in the journal.
      if (result.reason === 'working' || result.reason === 'no-explicit-done' ||
          result.reason === 'other-request-working' || result.reason === 'other-request-ended' ||
          result.reason === 'awaiting-input' || result.reason === 'awaiting-foreign-boundary' ||
          (result.state === 'working' && result.reason === 'missing-or-ambiguous-anchor')) {
        await this.pause(800, signal);
        continue;
      }
      await this.storage.set(entryKey, { ...evidence, stage: 'refused', reason: result.reason, attempts: 0 });
      this.trace({ event: 'refused', ...identity, reason: result.reason, attempts: 0 });
      return;
    }
  }
}
