import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { startWorker, deactivate } from '../worker.mjs';
import { BotSession } from '../orca.mjs';
import { ILink } from '../ilink.mjs';
import { aborted, assistant, botId, chatId, confirmed, envelope, hostStub, message, response, sidebar, until } from './helpers.mjs';

const cases = [
  ['ordered', 'complete'], ['handoff-only', 'complete'], ['restore-window', 'complete'],
  ['long-unicode', 'complete'], ['unknown-source', 'unknown-source'], ['wrong-request', 'unattributed'],
  ['unfinished', 'working'], ['missing-state', 'no-explicit-done'],
  ['lost-start', 'missing-or-ambiguous-anchor'], ['shortened', 'incomplete-text'],
  ['system-placeholder', 'incomplete-text'], ['mixed-user', 'intervening-user'],
  ['wrong-session', 'unknown-source'], ['foreign-mail', 'other-request'], ['other-bot', 'unattributed'],
  ['foreign-finishes-first', 'complete'], ['shortened-recovers', 'complete']
];

for (const [name, expected] of cases) {
  test('sidebar to iLink send entry: ' + name, async t => {
    const host = hostStub(), rows = [], entries = [], http = [], frames = [];
    const source = 'plugin:wechat-binding';
    const number = 'example-' + name;
    const inbound = message('18446744073709551615', number);
    let receipt, handoffs = 0, terminal = false, reads = 0;
    const textA = '接手 ' + number;
    const textB = name === 'long-unicode' ? '答复 ' + '界😀'.repeat(1000) : '答复 ' + number + '\n\n完毕';
    const parts = name === 'handoff-only' ? [textA] : [textA, textB];
    const foreign = { id: 'msg_foreign', from_handle: 'plugin:another', to_handle: 'orca_session_id:' + chatId,
      type: 'handoff', subject: '独立请求', body: number, sequence: 2 };
    const previous = { ...foreign, id: 'msg_previous', subject: '前一轮', sequence: 1 };
    const resumed = name === 'shortened' || name === 'shortened-recovers';
    if (resumed) {
      const read = host.storage.get;
      host.storage.get = async key => key.startsWith('chat.') ? chatId : read(key);
    }
    const command = async (args, body) => {
      const arg = n => args[args.indexOf(n) + 1];
      if (args[0] === 'bot') return { bots: [{ id: botId, name: 'Selected Bot' }] };
      if (args[1] === 'send') {
        assert.equal(arg('--to'), 'bot:' + botId); assert.equal(arg('--chat'), resumed ? chatId : 'new');
        assert.equal(body, number); handoffs++;
        receipt = { id: 'msg_first', from_handle: source, to_handle: 'orca_session_id:' + chatId,
          subject: arg('--subject'), body, type: 'handoff', sequence: resumed ? 2 : 1 };
        return { message: receipt };
      }
      if (args[1] === 'inbox') {
        assert.equal(arg('--terminal'), 'orca_session_id:' + chatId);
        if (resumed) return { messages: receipt ? [receipt, previous] : [previous] };
        const mail = name === 'wrong-request' ? { ...receipt, id: 'msg_else' } : receipt;
        if (name === 'other-bot') return { messages: [{ ...mail, from_handle: 'bot:another' }] };
        return { messages: ['foreign-mail', 'foreign-finishes-first'].includes(name) ? [foreign, mail] : [mail] };
      }
      assert.deepEqual(args.slice(0, 3), ['agent', 'read', 'orca_session_id:' + chatId]);
      const limit = Number(arg('--limit')); reads++;
      if (resumed && !receipt) return { kind: 'chat', source: 'chat', orcaSessionId: chatId, state: 'done',
        limited: false, entries: [envelope(previous), assistant('前一轮完毕')] };
      const h = { kind: 'chat', source: 'chat', orcaSessionId: chatId, state: 'done', limited: false,
        entries: [envelope(receipt), assistant(textA), { kind: 'tool', text: '工具私有输出' }] };
      if (name !== 'handoff-only') h.entries.push(assistant(textB));
      if (name === 'unknown-source') h.source = undefined;
      if (name === 'wrong-session') h.orcaSessionId = 'foreign-chat';
      if (name === 'unfinished') h.state = 'working';
      if (name === 'missing-state') delete h.state;
      if (name === 'mixed-user') h.entries.splice(2, 0, envelope(foreign));
      if (resumed) {
        h.entries[3].shortened = name === 'shortened' || limit === 40;
        h.limited = h.entries[3].shortened;
        h.entries.unshift(envelope(previous), assistant('前一轮完毕'));
      }
      if (name === 'system-placeholder') h.entries[3] = { kind: 'message', role: 'system', shortened: true };
      if (name === 'lost-start' || (name === 'restore-window' && limit === 40)) {
        h.entries.shift(); h.limited = true;
      }
      if (expected === 'complete' && reads === 1) delete h.state;
      if (name === 'foreign-finishes-first') {
        const separate = [envelope(foreign), assistant('另一个请求的答案')];
        if (reads <= 2) { h.state = reads === 1 ? 'working' : 'done'; h.entries = separate; }
        else h.entries.unshift(...separate);
      }
      frames.push({ state: h.state || 'unknown', limit, limited: h.limited,
        source: h.source || 'unknown', sameChat: h.orcaSessionId === chatId,
        entries: h.entries.map(e => e.role === 'user' ? { role: 'user', target: e.text === envelope(receipt).text } :
          { role: e.role || e.kind, text: e.text, shortened: e.shortened === true }) });
      return h;
    };
    const transport = async (url, opts) => {
      const endpoint = url.pathname.split('/').pop();
      if (endpoint === 'get_bot_qrcode') return response({ qrcode: 'opaque', qrcode_img_content: 'fixture-link' });
      if (endpoint === 'get_qrcode_status') return response(confirmed);
      const payload = JSON.parse(opts.body);
      assert.equal(opts.headers.Authorization, 'Bearer ' + confirmed.bot_token);
      if (endpoint === 'getupdates') {
        if (payload.get_updates_buf) { terminal = true; return aborted(opts.signal); }
        return response({ msgs: [{ ...inbound, from_user_id: 'other' }, { ...inbound, group_id: 'group' },
          inbound, inbound], get_updates_buf: 'consumed' });
      }
      assert.equal(endpoint, 'sendmessage');
      const msg = payload.msg;
      assert.equal(msg.to_user_id, inbound.from_user_id);
      assert.equal(msg.context_token, inbound.context_token);
      assert.equal(msg.message_type, 2); assert.equal(msg.message_state, 2);
      assert.deepEqual(msg.item_list, [{ type: 1, text_item: { text: parts.join('\n\n') } }]);
      http.push(msg.item_list[0].text_item.text);
      return response({ ret: 0 });
    };
    await startWorker(host, { bot: new BotSession(command), ilink: new ILink(transport,
      (key, msg, body) => entries.push({ key, body })), trace: row => rows.push(row),
      pause: (ms, signal) => sleep(5, undefined, { signal }) });
    const ui = await sidebar(host.bridge);
    t.after(async () => { ui.close(); await deactivate(); });
    await until(() => ui.doc.querySelector('#bot').value === botId);
    ui.submit('bind');
    const waiting = ['working', 'no-explicit-done'].includes(expected);
    await until(() => waiting ? rows.filter(r => r.reason === expected).length >= 2 : terminal);
    assert.equal(handoffs, 1);
    assert.equal(entries.length, expected === 'complete' ? 1 : 0);
    assert.equal(http.length, entries.length);
    assert.ok(rows.some(r => r.reason === expected));
    if (!waiting) assert.equal(rows.filter(r => r.event === 'duplicate').length, 1);
    if (['lost-start', 'shortened', 'restore-window'].includes(name)) assert.ok(rows.some(r => r.limit === 100));
    if (expected === 'complete') {
      assert.deepEqual(rows.find(r => r.reason === 'complete').parts, parts);
      assert.equal(http[0], entries[0].body);
    }
    const output = { type: 'constructed CLI and iLink via sidebar', name, input: number,
      decision: expected, rows, frames, sendEntryCount: entries.length, entries, controlledHttp: http };
    await mkdir('.test-output/controlled', { recursive: true });
    await writeFile('.test-output/controlled/' + name + '.json', JSON.stringify(output, null, 2) + '\n');
  });
}
