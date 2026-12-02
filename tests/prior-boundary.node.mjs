import test from 'node:test';
import assert from 'node:assert/strict';
import { Receiver } from '../delivery.mjs';
import { BotSession, hash } from '../orca.mjs';
import { ILink, inbound } from '../ilink.mjs';
import { botId, chatId, envelope, assistant, memory, message, response } from './helpers.mjs';

const account = { epoch: 'isolated', account: 'fixture-account', owner: 'fixture-owner', bot: botId,
  token: 'fixture', origin: 'https://ilinkai.weixin.qq.com' };
const source = 'plugin:boundary-test';
const dest = 'orca_session_id:' + chatId;
const local = { kind: 'message', role: 'user', text: 'ordinary local input' };

function fixture(mode = 'local') {
  const storage = memory(), rows = [], handoffs = [], entries = [], http = [], tickets = [];
  storage.map.set('chat.' + account.epoch, chatId);
  const prior = { id: 'msg_seed', sequence: 1, to_handle: dest, from_handle: source, type: 'handoff',
    subject: 'seed', body: 'previous plugin input' };
  const mail = [prior];
  const history = [envelope(prior), assistant('previous plugin answer')];
  if (mode !== 'legacy') history.push(local, assistant('ordinary local answer'));
  const bot = new BotSession(async (args, body) => {
    if (args[1] === 'inbox') {
      assert.equal(args[3], dest);
      if (mode === 'unavailable' && !handoffs.length) throw new Error('observation unavailable');
      return { messages: [...mail].reverse().slice(0, Number(args[5])) };
    }
    if (args[1] === 'read') {
      assert.equal(args[2], dest);
      return { orcaSessionId: chatId, source: 'chat', kind: 'chat', limited: false,
        entries: structuredClone(history), state: mode === 'busy' && !handoffs.length ? 'working' : 'done' };
    }
    assert.equal(args[1], 'send');
    assert.equal(args[args.indexOf('--chat') + 1], chatId);
    assert.equal(args[args.indexOf('--to') + 1], 'bot:' + botId);
    handoffs.push(body);
    const r = { ...prior, sequence: mail.length + 1, id: 'msg_' + (mail.length + 1),
      subject: args[args.indexOf('--subject') + 1], body };
    mail.push(r);
    if (mode === 'race') history.push(local, assistant('second ordinary local answer'));
    if (mode === 'copied-prefix') history.push(envelope(prior), local, assistant('second ordinary local answer'));
    history.push(envelope(r), assistant('reply ' + body));
    if (mode === 'intervening') history.push(local, assistant('other answer'));
    return { message: r };
  }, source);
  const ilink = new ILink(async (url, options) => {
    assert.ok(url.pathname.endsWith('/sendmessage'));
    const msg = JSON.parse(options.body).msg;
    assert.equal(msg.to_user_id, account.owner);
    http.push({ contextMatches: msg.context_token === 'fixture-route-' + msg.item_list[0].text_item.text.slice(6),
      body: msg.item_list[0].text_item.text });
    return response({ ret: 0 });
  }, (_key, m, body) => entries.push({ id: m.id, body }));
  const { set } = storage;
  storage.set = async (key, v) => { if (v.stage === 'observing') tickets.push(v.ticket); await set(key, v); };
  const receiver = new Receiver({ account, storage, ilink, bot, trace: r => rows.push(r) });
  const submit = id => receiver.process(inbound(account, message(id, id)), new AbortController().signal);
  return { storage, rows, handoffs, entries, http, tickets, mail, history, bot, submit };
}

test('settled ordinary input in the fixed chat precedes two independently attributable handoffs', async t => {
  const f = fixture();
  const reads = [];
  for (const id of ['A', 'B']) {
    await f.submit(id);
    if (f.handoffs.at(-1) === id) reads.push((await f.bot.observe(f.tickets.at(-1), id, 100)).parts);
    await f.submit(id);
  }
  t.diagnostic(JSON.stringify({ inbound: ['A', 'B'], handoffs: f.handoffs, entries: f.entries, rereads: reads,
    refusals: f.rows.filter(r => r.event === 'refused').map(r => r.reason) }));
  assert.deepEqual(f.handoffs, ['A', 'B']);
  assert.deepEqual(reads, [['reply A'], ['reply B']]);
  assert.equal(new Set(f.tickets.map(t => t.request)).size, 2);
  assert.deepEqual(f.entries, [{ id: 'A', body: 'reply A' }, { id: 'B', body: 'reply B' }]);
  assert.deepEqual(f.http, f.entries.map(e => ({ body: e.body, contextMatches: true })));
});

for (const mode of ['race', 'copied-prefix', 'intervening', 'busy', 'unavailable']) {
  test(mode + ' permits one handoff and zero send entries', async t => {
    const f = fixture(mode);
    await f.submit('A');
    await f.submit('A');
    assert.deepEqual(f.handoffs, ['A']);
    const refused = f.rows.filter(r => r.event === 'refused');
    assert.deepEqual(refused.map(r => r.reason), [mode === 'intervening' ? 'intervening-user' : 'prior-boundary']);
    assert.deepEqual(f.entries, []);
    assert.deepEqual(f.http, []);
    t.diagnostic(JSON.stringify({ mode, input: 'A', handoffs: f.handoffs.length, reason: refused[0].reason,
      sendEntries: f.entries.length, controlledHttp: f.http.length }));
  });
}

test('existing observing ticket resumes and existing terminal requests stay terminal', async () => {
  const f = fixture('legacy');
  const digest = (...values) => hash(JSON.stringify([account.epoch, ...values]));
  const key = id => 'request.' + digest(account.account, account.owner, id);
  const old = f.mail[0];
  const r = { ...old, id: 'msg_saved', sequence: 2, subject: 'saved subject', body: 'A' };
  f.mail.push(r);
  f.history.push(envelope(r), assistant('reply A'));
  f.storage.map.set(key('A'), { stage: 'observing', attempts: 0, signature: digest('A', 'fixture-private', 'fixture-route-A'),
    ticket: { bot: botId, chat: chatId, request: r.id, subject: r.subject,
      baseline: { previous: old.id, sequence: 1, userHash: hash(envelope(old).text) } } });
  for (const stage of ['refused', 'sent', 'sending', 'send-unknown', 'submitting']) {
    f.storage.map.set(key(stage), { stage, reason: 'prior-boundary', attempts: 0 });
    await f.submit(stage);
  }
  await f.submit('A');
  await f.submit('A');
  assert.deepEqual(f.handoffs, []);
  assert.deepEqual(f.entries, [{ id: 'A', body: 'reply A' }]);
});
