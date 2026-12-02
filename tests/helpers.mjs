import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

export const botId = '32000000-0000-4000-8000-000000000001';
export const chatId = '32000000-0000-4000-8000-000000000002';

export function memory() {
  const map = new Map();
  return { get: async k => structuredClone(map.get(k) ?? null),
    set: async (k, v) => map.set(k, structuredClone(v)), delete: async k => map.delete(k),
    keys: async () => [...map.keys()], map };
}
export function hostStub() {
  const events = new EventEmitter(), handlers = new Map();
  const panel = { surface: 'panel', contributionId: 'wechat' };
  return { secrets: memory(), storage: memory(),
    panels: { handle: (n, fn) => handlers.set(n, fn), post: (n, data) => events.emit(n, data) },
    bridge: { on: (n, fn) => events.on(n, fn), request: (n, data) => handlers.get(n)(data, { panel }) } };
}
export async function sidebar(bridge) {
  const html = await readFile(new URL('../panel.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'dangerously', beforeParse(window) {
    window.orca = { plugin: bridge };
    window.TextEncoder = TextEncoder;
  } });
  const doc = dom.window.document;
  return { doc, close: () => dom.window.close(),
    submit(id) { doc.getElementById(id).dispatchEvent(new dom.window.Event('submit', { cancelable: true })); } };
}
export async function until(read, timeout = 5000) {
  const limit = Date.now() + timeout;
  while (Date.now() < limit) {
    const value = await read();
    if (value) return value;
    await delay(5);
  }
  assert.fail('Timed out waiting for the specified state');
}
export function message(id, text) {
  return { message_type: 1, message_state: 2, message_id: id, from_user_id: 'fixture-owner',
    to_user_id: 'fixture-account', session_id: 'fixture-private', context_token: 'fixture-route-' + id,
    item_list: [{ type: 1, text_item: { text } }] };
}
export const confirmed = { status: 'confirmed', bot_token: 'fixture-secret', ilink_bot_id: 'fixture-account',
  ilink_user_id: 'fixture-owner', baseurl: 'https://ilinkai.weixin.qq.com' };
export const response = data => new Response(JSON.stringify(data));
export function aborted(signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
export const envelope = r => ({ kind: 'message', role: 'user', text:
  '──── From: SOURCE (' + r.from_handle + ') (' + r.type + ') ────\nSubject: ' + r.subject + '\n' + r.body +
  '\n[Reply: orca orchestration reply --id ' + r.id + ' --from ' + r.to_handle + ' --body "..."]' });
export const assistant = text => ({ kind: 'message', role: 'assistant', text });
