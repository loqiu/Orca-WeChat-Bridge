import { randomBytes, randomUUID } from 'node:crypto';

export const LOGIN_ORIGIN = 'https://ilinkai.weixin.qq.com';
const baseInfo = { channel_version: '2.4.10/orca-0.1.0', bot_agent: 'Orca/0.1.0' };
const idFields = new Set(['message_id', 'msg_id', 'svr_id']);
export const nonempty = value => typeof value === 'string' && value.trim().length > 0;

export function serviceOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      url.pathname !== '/' || url.search || url.hash ||
      !['.weixin.qq.com', '.wechat.com'].some(suffix => url.hostname.endsWith(suffix))) {
    throw new Error('微信服务地址无效');
  }
  return url.origin;
}

export function inbound(account, msg) {
  if (!msg || msg.message_type !== 1 || msg.group_id || msg.delete_time_ms ||
      msg.from_user_id !== account.owner || (msg.to_user_id && msg.to_user_id !== account.account) ||
      !nonempty(msg.context_token)) return null;
  const items = msg.item_list;
  if (!Array.isArray(items) || !items.length ||
      !items.every(item => item?.type === 1 && nonempty(item.text_item?.text))) return null;
  const id = msg.message_id || items[0].msg_id;
  if (!nonempty(id)) return null;
  return { id, peer: msg.from_user_id, session: msg.session_id || '', context: msg.context_token,
    text: items.map(item => item.text_item.text).join('\n') };
}

export class ILink {
  constructor(transport = fetch, onSendEntry = () => {}) {
    this.transport = transport;
    this.onSendEntry = onSendEntry;
  }
  async request(origin, path, { body, token, signal, timeout = 15000 } = {}) {
    const headers = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(0x02040a) };
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers.AuthorizationType = 'ilink_bot_token';
      headers['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64');
    }
    if (token) headers.Authorization = 'Bearer ' + token;
    const deadline = AbortSignal.timeout(timeout);
    const response = await this.transport(new URL('/ilink/bot/' + path, serviceOrigin(origin)), {
      method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body),
      redirect: 'error', signal: signal ? AbortSignal.any([deadline, signal]) : deadline
    });
    if (!response.ok) throw new Error('微信服务请求失败');
    const result = JSON.parse(await response.text(), (key, value, context) =>
      idFields.has(key) && typeof value === 'number' ? context.source : value);
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('微信响应无效');
    if (result.ret || result.errcode) {
      const error = new Error('微信服务拒绝请求');
      error.sessionExpired = result.ret === -14 || result.errcode === -14;
      throw error;
    }
    return result;
  }
  qr(signal) {
    return this.request(LOGIN_ORIGIN, 'get_bot_qrcode?bot_type=3', { body: { local_token_list: [] }, signal });
  }
  poll(login, pin) {
    const query = new URLSearchParams({ qrcode: login.ticket });
    if (pin) query.set('verify_code', pin);
    return this.request(login.origin, 'get_qrcode_status?' + query, { signal: login.signal, timeout: 35000 });
  }
  updates(account, cursor, signal) {
    return this.request(account.origin, 'getupdates', { token: account.token, signal, timeout: 35000,
      body: { get_updates_buf: cursor, base_info: baseInfo } });
  }
  async send(account, message, text, key, signal, countEntry) {
    this.onSendEntry(key, message, text);
    await countEntry();
    signal.throwIfAborted();
    return this.request(account.origin, 'sendmessage', { token: account.token, signal,
      body: { base_info: baseInfo, msg: { from_user_id: '', to_user_id: message.peer,
        client_id: randomUUID(), message_type: 2, message_state: 2, context_token: message.context,
        item_list: [{ type: 1, text_item: { text } }] } } });
  }
}
