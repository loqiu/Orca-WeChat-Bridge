import test from 'node:test';
import assert from 'node:assert/strict';
import { Receiver } from '../delivery.mjs';
import { BotSession } from '../orca.mjs';
import { ILink } from '../ilink.mjs';
import { botId, chatId, assistant, envelope, memory, message, response } from './helpers.mjs';

const cases = [
  ['still queued', 'complete'],
  ['separate envelope after certified done', 'complete'],
  ['interleaved before done', 'intervening-user'],
  ['changed completed answer', 'changed-completion'],
  ['another user before the rival', 'intervening-user'],
  ['compound user envelope', 'other-request'],
  ['incomplete answer', 'incomplete-text']
];

for (const [mode, decision] of cases) {
  test('late same-chat receipt after visible takeover: ' + mode, async t => {
    const account = { epoch: 'overlap-test', account: 'fixture-account', owner: 'fixture-owner', bot: botId,
      token: 'fixture-only', origin: 'https://ilinkai.weixin.qq.com' };
    const source = 'plugin:test-receiver', to = 'orca_session_id:' + chatId;
    const messages = [message('A', '本轮代号「WX-replay」。'), message('B', '上一条的代号是什么？')];
    const answers = ['本轮代号「WX-replay」。', '上一条的代号是「WX-replay」。'];
    const mail = [], calls = [], received = [], reads = [], duplicates = [];
    const independent = { id: 'msg_local', sequence: 3, type: 'handoff', from_handle: 'plugin:control', to_handle: to,
      subject: '菜单', body: 'LOCAL-CONTROL', read: mode === 'still queued' ? 0 : 1,
      delivered_at: mode === 'still queued' ? null : '2026-12-01T00:00:00Z' };
    let frame = 0;
    const bot = new BotSession(async (args, body) => {
      const option = k => args[args.indexOf(k) + 1];
      if (args[1] === 'send') {
        assert.equal(body, messages[mail.length].item_list[0].text_item.text);
        assert.equal(option('--chat'), mail.length ? chatId : 'new');
        assert.equal(option('--to'), 'bot:' + botId);
        const row = { id: mail.length ? 'msg_b' : 'msg_a', sequence: mail.length + 1, type: 'handoff',
          from_handle: source, to_handle: to, subject: option('--subject'), body };
        mail.push(row);
        return { message: row };
      }
      if (args[1] === 'inbox') {
        assert.equal(option('--terminal'), to);
        return { messages: mail.toReversed().slice(0, Number(option('--limit'))) };
      }
      assert.deepEqual(args.slice(0, 3), ['agent', 'read', to]);
      let state = 'done';
      const entries = [envelope(mail[0]), assistant('已接手。'), assistant(answers[0])];
      if (mail.length >= 2) {
        frame++;
        if (frame === 2) mail.push(independent);
        const user = envelope(mail[1]);
        if (frame === 3 && mode === 'compound user envelope') user.text += '\n' + envelope(independent).text;
        entries.push(user, assistant('已接手。'), { kind: 'tool', name: 'shell', state: 'completed' });
        if (frame <= 2) state = 'working';
        else {
          if (mode === 'interleaved before done') entries.push(envelope(independent));
          const final = assistant(frame >= 4 && mode === 'changed completed answer' ? '替换正文' : answers[1]);
          if (mode === 'incomplete answer') final.shortened = true;
          entries.push(final);
          if (frame >= 4) {
            state = 'working'; // Only the previous page was done.
            if (mode === 'another user before the rival') entries.push({ kind: 'message', role: 'user', text: '其他用户' });
            entries.push(envelope(independent), assistant(independent.body));
          }
        }
      }
      return { kind: 'chat', source: 'chat', orcaSessionId: chatId, limited: false, state, entries };
    }, source);
    const stop = new AbortController();
    const ilink = new ILink(async (url, opts) => {
      const data = JSON.parse(opts.body);
      if (url.pathname.endsWith('/getupdates')) {
        if (data.get_updates_buf === 'duplicates') { stop.abort(); stop.signal.throwIfAborted(); }
        return response({ msgs: messages, get_updates_buf: data.get_updates_buf ? 'duplicates' : 'original' });
      }
      assert.ok(url.pathname.endsWith('/sendmessage'));
      assert.equal(data.msg.to_user_id, account.owner);
      assert.equal(data.msg.context_token, messages[received.length].context_token);
      received.push(data.msg.item_list[0].text_item.text);
      return response({ ret: 0 });
    }, (_key, m, body) => calls.push([m.id, body]));
    const receiver = new Receiver({ account, bot, ilink, secrets: memory(), storage: memory(),
      pause: async ms => { assert.equal(ms, 800); assert.ok(frame <= 4); },
      trace(r) {
        if (r.event === 'read') reads.push([r.reason, calls.length]);
        if (r.event === 'duplicate') duplicates.push(r.stage);
      } });
    await assert.rejects(receiver.run(stop.signal), { name: 'AbortError' });
    assert.deepEqual(reads.slice(0, 3), [['complete', 0], ['working', 1], ['working', 1]]);
    assert.equal(reads.at(-1)[0], decision);
    if (frame === 4) assert.deepEqual(reads[3], ['awaiting-foreign-boundary', 1]);
    const count = decision === 'complete' ? 2 : 1;
    const expected = answers.slice(0, count).map(s => '已接手。\n\n' + s);
    assert.deepEqual(calls, expected.map((body, i) => [messages[i].message_id, body]));
    assert.deepEqual(received, expected);
    assert.deepEqual(duplicates, ['sent', count === 2 ? 'sent' : 'refused']);
    t.diagnostic(JSON.stringify({ reads, sendEntries: calls.length, controlledHttp: received.length }));
  });
}
