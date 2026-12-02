import test from 'node:test';
import assert from 'node:assert/strict';
import { Receiver } from '../delivery.mjs';
import { BotSession } from '../orca.mjs';
import { ILink } from '../ilink.mjs';
import { assistant, botId, chatId, envelope, memory, message, response } from './helpers.mjs';

for (const ambiguous of [false, true]) {
  test('unrelated request while B is pending: ' + (ambiguous ? 'intervening user' : 'settled before B opens'), async t => {
    const msgs = [message('A', 'Remember the sample word.'), message('B', 'What was the sample word?')];
    const partsA = ['First request received.', 'The sample word is violet.'];
    const partsB = ['Second request received.', 'Violet.'];
    const account = { epoch: 'replay', account: 'fixture-account', owner: 'fixture-owner', bot: botId,
      token: 'fixture-only', origin: 'https://ilinkai.weixin.qq.com' };
    const dest = 'orca_session_id:' + chatId, source = 'plugin:example-receiver';
    const mail = [], sent = [], received = [], reads = [], duplicates = [];
    const foreign = { id: 'msg_other', sequence: 2, from_handle: 'plugin:independent-test',
      to_handle: dest, type: 'handoff', subject: '对照', body: '重放的同会话请求' };
    let frame = 0;
    const bot = new BotSession(async (args, body) => {
      const option = name => args[args.indexOf(name) + 1];
      if (args[1] === 'send') {
        const isA = !mail.length;
        assert.equal(option('--chat'), isA ? 'new' : chatId);
        assert.equal(option('--to'), 'bot:' + botId);
        assert.equal(body, msgs[isA ? 0 : 1].item_list[0].text_item.text);
        if (!isA) mail.push(foreign);
        const r = { id: isA ? 'msg_a' : 'msg_b', sequence: isA ? 1 : 3, from_handle: source,
          to_handle: dest, type: 'handoff', subject: option('--subject'), body };
        mail.push(r);
        return { message: r };
      }
      if (args[1] === 'inbox') {
        assert.equal(option('--terminal'), dest);
        return { messages: [...mail].reverse().slice(0, Number(option('--limit'))) };
      }
      assert.deepEqual(args.slice(0, 3), ['agent', 'read', dest]);
      let state = 'done';
      const entries = [envelope(mail[0]), ...partsA.map(assistant)];
      if (mail.length > 1) {
        frame++;
        if (ambiguous) entries.push(envelope(mail.at(-1)), assistant(partsB[0]), envelope(foreign), assistant(foreign.body));
        else {
          entries.push(envelope(foreign), assistant(foreign.body));
          if (frame >= 3) entries.push(envelope(mail.at(-1)), assistant(partsB[0]), { kind: 'tool', text: '重放工具正文' });
          if (frame === 4) entries.push(...partsB.slice(1).map(assistant));
          if (frame === 1 || frame === 3) state = 'working';
        }
      }
      return { kind: 'chat', source: 'chat', orcaSessionId: chatId, state, limited: false, entries };
    }, source);
    const stop = new AbortController();
    const ilink = new ILink(async (url, opts) => {
      const data = JSON.parse(opts.body);
      if (url.pathname.endsWith('/getupdates')) {
        if (data.get_updates_buf === 'repeated') { stop.abort(); stop.signal.throwIfAborted(); }
        return response({ msgs, get_updates_buf: data.get_updates_buf ? 'repeated' : 'first' });
      }
      assert.ok(url.pathname.endsWith('/sendmessage'));
      const index = received.length;
      assert.equal(data.msg.to_user_id, msgs[index].from_user_id);
      assert.equal(data.msg.context_token, msgs[index].context_token);
      received.push(data.msg.item_list[0].text_item.text);
      return response({ ret: 0 });
    }, (_, m, body) => sent.push({ id: m.id, body }));
    const receiver = new Receiver({ account, secrets: memory(), storage: memory(), bot, ilink,
      pause: async ms => assert.equal(ms, 800), trace(row) {
        if (row.event === 'read') reads.push([row.reason, sent.length]);
        if (row.event === 'duplicate') duplicates.push(row.stage);
      } });
    await assert.rejects(receiver.run(stop.signal), { name: 'AbortError' });
    const expected = (ambiguous ? [partsA] : [partsA, partsB]).map(parts => parts.join('\n\n'));
    assert.deepEqual(received, expected);
    assert.deepEqual(sent, expected.map((body, i) => ({ id: msgs[i].message_id, body })));
    assert.deepEqual(duplicates, ['sent', ambiguous ? 'refused' : 'sent']);
    assert.deepEqual(reads, ambiguous ? [['complete', 0], ['other-request', 1]] :
      [['complete', 0], ['other-request-working', 1], ['other-request-ended', 1], ['working', 1], ['complete', 1]]);
    t.diagnostic(JSON.stringify({ reads, duplicates, entries: sent.length, deliveries: received.length }));
  });
}
