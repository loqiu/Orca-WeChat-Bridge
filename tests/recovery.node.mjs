import assert from 'node:assert/strict';
import test from 'node:test';
import { startWorker, deactivate } from '../worker.mjs';
import { hash } from '../orca.mjs';
import { ILink } from '../ilink.mjs';
import { aborted, botId, chatId, confirmed, hostStub, message, response, sidebar, until } from './helpers.mjs';

const account = { epoch: 'restart-test', account: confirmed.ilink_bot_id, owner: confirmed.ilink_user_id,
  token: confirmed.bot_token, origin: confirmed.baseurl, bot: botId };
const digest = (...values) => hash(JSON.stringify([account.epoch, ...values]));
const key = id => 'request.' + digest(account.account, account.owner, id);
const bots = async () => [{ id: botId, name: 'Fixture' }];

test('loss of the claim-write response before submit leaves A unknown and allows B then C', async t => {
  const host = hostStub(), claimed = Promise.withResolvers();
  const submit = [], entries = [], receipts = [];
  await host.secrets.set('binding', JSON.stringify(account));
  const write = host.storage.set;
  host.storage.set = async (key, value) => {
    await write(key, value);
    if (value.stage === 'submitting') {
      claimed.resolve();
      throw new Error('lost claim-write response');
    }
  };
  const options = { bot: { bots, boundary: async () => ({ previous: null }),
    submit: async (_bot, _chat, _marker, text) => {
      submit.push(text);
      return { bot: botId, chat: chatId, request: 'msg_' + text };
    }, observe: async (_ticket, text) => ({ reason: 'complete', body: text, parts: [text] }) },
    ilink: new ILink(async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (url.pathname.endsWith('getupdates')) {
        if (body.get_updates_buf) return aborted(opts.signal);
        return response({ msgs: [...'ABC'].map(n => message(n, n)), get_updates_buf: 'next' });
      }
      const text = body.msg.item_list[0].text_item.text;
      assert.equal(body.msg.context_token, 'fixture-route-' + text);
      receipts.push(text);
      return response({});
    }, (_key, m) => entries.push(m.id)) };
  await startWorker(host, options);
  t.after(deactivate);
  await claimed.promise;
  await deactivate();
  assert.deepEqual(submit, []);
  host.storage.set = write;
  await startWorker(host, options);
  await until(() => host.secrets.get('cursor.' + account.epoch));
  assert.equal((await host.storage.get(key('A'))).stage, 'dispatch-unknown');
  assert.deepEqual(submit, ['B', 'C']);
  assert.deepEqual(entries, submit);
  assert.deepEqual(receipts, submit);
  const state = await host.bridge.request('binding.state', {});
  assert.deepEqual(state.unknown, [{ key: key('A').slice(8), stage: 'dispatch-unknown' }]);
});

test('sidebar restores old sending records before redelivery and preserves confirmed receipts', async t => {
  const host = hostStub();
  await host.secrets.set('binding', JSON.stringify(account));
  for (const [id, stage] of [['A', 'sending'], ['B', 'sent'], ['C', 'send-unknown']]) {
    await host.storage.set(key(id), { bot: digest(botId), stage, attempts: 1 });
  }
  await host.storage.set(key('foreign'), { bot: 'another-binding', stage: 'sending', attempts: 1 });
  await startWorker(host, { bot: { bots }, ilink: { updates: (_a, _c, signal) => aborted(signal) } });
  t.after(deactivate);
  const ui = await sidebar(host.bridge);
  t.after(ui.close);
  await until(() => ui.doc.querySelector('#status').textContent.startsWith('已连接'));
  assert.equal(ui.doc.querySelectorAll('#unknown li').length, 2);
  assert.match(ui.doc.querySelector('#unknown').textContent, /发送结果待确认/);
  assert.equal((await host.storage.get(key('A'))).stage, 'send-unknown');
  assert.equal((await host.storage.get(key('B'))).stage, 'sent');
  assert.equal((await host.storage.get(key('foreign'))).stage, 'sending');
});

test('redelivery identifies an unscoped legacy submitting claim by binding and stable inbound id', async t => {
  const host = hostStub(), submissions = [], entries = [];
  await host.secrets.set('binding', JSON.stringify(account));
  await host.storage.set(key('A'), { stage: 'submitting', attempts: 0 });
  await host.storage.set('chat.' + account.epoch, chatId);
  const options = { bot: { bots, boundary: async () => ({ previous: null }), submit: async (_bot, chat, _marker, text) => {
    assert.equal(chat, chatId);
    submissions.push(text);
    return { bot: botId, chat, request: 'msg_' + text };
  }, observe: async (_ticket, text) => ({ reason: 'complete', body: text, parts: [text] }) },
    ilink: new ILink(async (url, opts) => {
      if (url.pathname.endsWith('getupdates')) {
        if (JSON.parse(opts.body).get_updates_buf) return aborted(opts.signal);
        const replay = { ...message('A', 'replayed text'), context_token: 'replayed-context' };
        return response({ msgs: [replay, message('B', 'B'), message('C', 'C')], get_updates_buf: 'done' });
      }
      return response({});
    }, (_key, m) => entries.push(m.id)) };
  await startWorker(host, options);
  t.after(deactivate);
  await until(() => host.secrets.get('cursor.' + account.epoch));
  assert.deepEqual(submissions, ['B', 'C']);
  assert.deepEqual(entries, submissions);
  assert.deepEqual(await host.storage.get(key('A')), { stage: 'dispatch-unknown', attempts: 0, bot: digest(botId) });
});

test('transport failure before controlled acceptance cannot trigger a second attempt', async t => {
  const host = hostStub(), submitted = [], sent = [], outbound = [], received = [];
  const polls = [];
  let page = 'first';
  await host.secrets.set('binding', JSON.stringify(account));
  const options = { bot: { bots, boundary: async () => ({ previous: null }), submit: async (_bot, _chat, _marker, text) => {
    submitted.push(text);
    return { bot: botId, chat: chatId, request: 'msg_' + text };
  }, observe: async (_ticket, text) => ({ reason: 'complete', body: text, parts: [text] }) },
    ilink: new ILink(async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (url.pathname.endsWith('getupdates')) {
        polls.push(body.get_updates_buf);
        if (body.get_updates_buf === page) return aborted(opts.signal);
        return response({ msgs: [...'AB'].map(n => message(n, n)), get_updates_buf: page });
      }
      const text = body.msg.item_list[0].text_item.text;
      outbound.push(text);
      assert.equal(body.msg.to_user_id, account.owner);
      assert.equal(body.msg.context_token, 'fixture-route-' + text);
      if (text === 'A') throw new Error('transport cut before controlled recipient');
      received.push(text);
      return response({});
    }, (_key, m) => sent.push(m.id)) };
  await startWorker(host, options);
  t.after(deactivate);
  await until(() => polls.includes('first'));
  const before = structuredClone({ submitted, sent, outbound, received });
  assert.deepEqual(before, { submitted: ['A', 'B'], sent: ['A', 'B'], outbound: ['A', 'B'], received: ['B'] });
  await deactivate();
  page = 'second';
  await startWorker(host, options);
  await until(() => polls.includes('second'));
  assert.deepEqual({ submitted, sent, outbound, received }, before);
  assert.equal((await host.storage.get(key('A'))).stage, 'send-unknown');
});

test('a cursor write already in flight settles before disconnect finishes clearing it', async t => {
  const host = hostStub(), writing = Promise.withResolvers(), resume = Promise.withResolvers();
  await host.secrets.set('binding', JSON.stringify(account));
  const store = host.secrets.set;
  host.secrets.set = async (key, value) => {
    if (key === 'cursor.' + account.epoch) { writing.resolve(); await resume.promise; }
    await store(key, value);
  };
  const options = { bot: { bots }, ilink: { updates: async () => ({ msgs: [], get_updates_buf: 'inflight' }) } };
  await startWorker(host, options);
  t.after(async () => { resume.resolve(); await deactivate(); });
  await writing.promise;
  const done = host.bridge.request('binding.disconnect', { generation: account.epoch });
  await until(async () => JSON.parse(await host.secrets.get('binding')).disconnected);
  assert.equal((await host.bridge.request('binding.state', {})).phase, 'disconnecting');
  resume.resolve();
  assert.equal((await done).phase, 'disconnected');
  assert.equal(await host.secrets.get('cursor.' + account.epoch), null);
});

for (const hold of ['updates', 'boundary', 'submit', 'observe']) {
  test('sidebar disconnect fences late ' + hold + ' and old queue after restore', async t => {
    const host = hostStub(), held = Promise.withResolvers(), entered = Promise.withResolvers();
    const counts = { updates: 0, submit: 0, send: 0, transport: 0 };
    const wait = async (name, value) => {
      if (name === hold) { entered.resolve(); await held.promise; }
      return value;
    };
    await host.secrets.set('binding', JSON.stringify(account));
    const options = { bot: { bots, boundary: () => wait('boundary', { previous: null }),
      submit: (_bot, _chat, marker) => { counts.submit++; return wait('submit', {
        bot: botId, chat: chatId, subject: marker, request: 'msg_test' }); },
      observe: () => wait('observe', { reason: 'complete', parts: ['reply'], body: 'reply' }) },
      ilink: new ILink(async (url, options) => {
        if (url.pathname.endsWith('getupdates')) {
          if (++counts.updates > 1) return aborted(options.signal);
          return wait('updates', response({ msgs: [message('A', 'A'), message('B', 'B')], get_updates_buf: 'next' }));
        }
        counts.transport++;
        return response({ ret: 0 });
      }, () => counts.send++) };
    await startWorker(host, options);
    const ui = await sidebar(host.bridge);
    t.after(async () => { held.resolve(); await deactivate(); ui.close(); });
    await entered.promise;
    await until(() => ui.doc.querySelector('#status').textContent.startsWith('已连接'));
    const button = ui.doc.querySelector('#disconnect');
    assert.ok(button && !button.hidden);
    await assert.rejects(host.bridge.request('binding.disconnect', { generation: 'stale' }), /绑定已变更/);
    button.click();
    await until(() => ui.doc.querySelector('#status').textContent === '已断开');
    assert.ok(!(await host.secrets.get('binding'))?.includes(account.token));
    held.resolve();
    await deactivate();
    await startWorker(host, options);
    assert.equal((await host.bridge.request('binding.state', {})).phase, 'disconnected');
    assert.deepEqual(counts, { updates: 1, submit: ['observe', 'submit'].includes(hold) ? 1 : 0, send: 0, transport: 0 });
  });
}
