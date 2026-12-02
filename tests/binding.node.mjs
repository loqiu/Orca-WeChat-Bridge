import test from 'node:test';
import assert from 'node:assert/strict';
import { startWorker, deactivate } from '../worker.mjs';
import { ILink, inbound, serviceOrigin } from '../ilink.mjs';
import { aborted, botId, confirmed, hostStub, message, response, sidebar, until } from './helpers.mjs';

async function setup(t) {
  const host = hostStub();
  const polls = [], renders = [];
  let time = 1000, qr = 0;
  host.bridge.on('binding.changed', s => renders.push(s));
  const transport = async (url, opts) => {
    const endpoint = url.pathname.split('/').pop();
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers['iLink-App-Id'], 'bot');
    assert.equal(opts.headers['iLink-App-ClientVersion'], '132106');
    if (endpoint === 'get_bot_qrcode') {
      assert.equal(opts.method, 'POST'); assert.equal(url.searchParams.get('bot_type'), '3');
      assert.equal(opts.headers.Authorization, undefined);
      assert.deepEqual(JSON.parse(opts.body), { local_token_list: [] });
      return response({ qrcode: 'ticket-' + ++qr, qrcode_img_content: 'fixture-scan-' + qr });
    }
    if (endpoint === 'get_qrcode_status') {
      assert.equal(opts.method, 'GET'); assert.equal(opts.headers.AuthorizationType, undefined);
      return new Promise(resolve => polls.push({ url, answer: data => resolve(response(data)) }));
    }
    assert.equal(endpoint, 'getupdates');
    return aborted(opts.signal);
  };
  await startWorker(host, { ilink: new ILink(transport), bot: { bots: async () => [{ id: botId, name: 'Test Bot' }] },
    now: () => time, pause: async () => {} });
  const ui = await sidebar(host.bridge);
  t.after(async () => { ui.close(); await deactivate(); });
  await until(() => !ui.doc.querySelector('#start').disabled);
  ui.submit('bind');
  await until(() => polls.length);
  assert.match(ui.doc.querySelector('#code').src, /^data:image\/gif;base64,/);
  assert.equal(host.secrets.map.size, 0);
  return { ui, host, polls, renders, expire: () => { time += 300001; } };
}

test('sidebar QR → PIN challenge → wrong PIN → accepted → confirmed with OS secret storage', async t => {
  const { ui, host, polls, renders } = await setup(t);
  assert.equal(polls[0].url.searchParams.has('verify_code'), false);
  polls[0].answer({ ...confirmed, status: 'confirmed_but_need_verifycode' });
  await until(() => !ui.doc.querySelector('#verify').hidden);
  assert.equal(host.secrets.map.size, 0);
  for (const [i, digits, status] of [[1, '0000', 'need_verifycode'], [2, '1234', 'scaned']]) {
    ui.doc.querySelector('#digits').value = digits;
    ui.submit('verify');
    await until(() => polls[i]);
    assert.equal(polls[i].url.searchParams.get('verify_code'), digits);
    assert.equal(ui.doc.querySelector('#digits').value, '');
    polls[i].answer({ status });
    await until(() => i === 1 ? !ui.doc.querySelector('#verify').hidden : polls[3]);
    assert.equal(host.secrets.map.size, 0);
  }
  assert.equal(polls[3].url.searchParams.has('verify_code'), false);
  polls[3].answer(confirmed);
  await until(() => ui.doc.querySelector('#status').textContent.startsWith('已连接'));
  assert.equal(ui.doc.querySelector('#code').hidden, true);
  assert.equal(JSON.parse(await host.secrets.get('binding')).bot, botId);
  assert.ok(renders.every(s => !JSON.stringify(s).includes('fixture-secret')));
});
test('replaced, expired and locally timed-out QR polls cannot connect', async t => {
  const { ui, host, polls, expire } = await setup(t);
  ui.submit('bind');
  await until(() => polls[1]);
  polls[0].answer(confirmed);
  polls[1].answer({ status: 'expired' });
  await until(() => ui.doc.querySelector('#status').textContent.includes('失效'));
  assert.equal(host.secrets.map.size, 0);
  ui.submit('bind');
  await until(() => polls[2]);
  expire();
  polls[2].answer(confirmed);
  await until(() => ui.doc.querySelector('#code').hidden);
  assert.equal(host.secrets.map.size, 0);
});
test('blocked PIN or incomplete confirmation leaves the binding empty', async t => {
  const { ui, polls, host } = await setup(t);
  polls[0].answer({ status: 'verify_code_blocked' });
  await until(() => ui.doc.querySelector('#status').textContent.includes('失效'));
  ui.submit('bind');
  await until(() => polls[1]);
  polls[1].answer({ ...confirmed, bot_token: '' });
  await until(() => ui.doc.querySelector('#status').textContent.includes('失败'));
  assert.equal(host.secrets.map.size, 0);
});
test('PIN from an expired challenge cannot verify its replacement', async t => {
  const { ui, polls, expire, host } = await setup(t);
  polls[0].answer({ status: 'need_verifycode' });
  await until(() => !ui.doc.querySelector('#verify').hidden);
  const { generation } = await host.bridge.request('binding.state', {});
  expire();
  assert.throws(() => host.bridge.request('binding.pin', { generation, pin: '1111' }));
  assert.equal((await host.bridge.request('binding.state', {})).phase, 'expired');
  ui.submit('bind');
  await until(() => polls[1]);
  polls[1].answer({ status: 'need_verifycode' });
  await until(() => !ui.doc.querySelector('#verify').hidden);
  assert.throws(() => host.bridge.request('binding.pin', { generation, pin: '1111' }));
  assert.equal(polls.length, 2);
  assert.equal(host.secrets.map.size, 0);
});
test('lossless uint64 ids, trusted origins and owner-only direct text', async () => {
  const api = new ILink(async () => new Response('{"msgs":[{"message_id":18446744073709551615}]}'));
  const id = (await api.request('https://ilinkai.weixin.qq.com', 'getupdates')).msgs[0].message_id;
  assert.equal(id, '18446744073709551615');
  assert.throws(() => serviceOrigin('https://ilinkai.weixin.qq.com.invalid'));
  const account = { owner: confirmed.ilink_user_id, account: confirmed.ilink_bot_id };
  const original = message(id, '唯一编号');
  assert.equal(inbound(account, original).id, id);
  for (const patch of [{ group_id: 'group' }, { from_user_id: 'foreign' }, { to_user_id: 'other-bot' },
    { context_token: '' }, { message_type: 2 }, { item_list: [{ type: 2 }] }]) {
    assert.equal(inbound(account, { ...original, ...patch }), null);
  }
});
