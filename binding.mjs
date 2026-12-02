import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { LOGIN_ORIGIN, nonempty, serviceOrigin } from './ilink.mjs';
import { Receiver } from './delivery.mjs';

export class Binding {
  constructor({ ilink, bot, host, now = Date.now, pause = (ms, signal) => sleep(ms, undefined, { signal }), trace }) {
    Object.assign(this, { ilink, bot, host, now, pause, trace });
    this.view = { phase: 'idle' };
    this.life = new AbortController();
    this.ready = this.restore();
  }
  async restore() {
    const stored = await this.host.secrets.get('binding');
    if (!stored || this.life.signal.aborted) return;
    const account = JSON.parse(stored);
    if (account.disconnected) {
      await this.host.secrets.delete('cursor.' + account.disconnected);
      this.show({ phase: 'disconnected' });
    } else await this.receive(account, true);
  }
  show(view) {
    this.view = view;
    this.host.panels.post('binding.changed', view);
  }
  expire() {
    clearTimeout(this.expiryTimer);
    this.pending?.controller.abort();
    this.pending = null;
    this.show({ phase: 'expired' });
  }
  active(login) {
    if (this.life.signal.aborted || login !== this.pending) return false;
    if (login.expires <= this.now()) { this.expire(); return false; }
    return true;
  }
  state() {
    if (this.pending && this.view.phase !== 'saving') this.active(this.pending);
    return this.view;
  }
  async start(botId) {
    await this.ready;
    if (this.connection || this.view.phase === 'saving') throw new Error('绑定已确认');
    this.pending?.controller.abort();
    const controller = new AbortController();
    const login = { id: randomUUID(), bot: botId, origin: LOGIN_ORIGIN, controller,
      signal: controller.signal, expires: this.now() + 300000 };
    this.pending = login;
    clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => {
      if (this.pending === login && this.view.phase !== 'saving') this.expire();
    }, 300000);
    this.show({ phase: 'loading', bot: botId });
    try {
      if (!(await this.bot.bots()).some(b => b.id === botId)) throw new Error('Bot 不可用');
      if (!this.active(login)) return this.view;
      const qr = await this.ilink.qr(login.signal);
      if (!this.active(login)) return this.view;
      if (!nonempty(qr.qrcode) || !nonempty(qr.qrcode_img_content)) throw new Error('微信未返回二维码');
      login.ticket = qr.qrcode;
      login.content = qr.qrcode_img_content;
      this.loginState(login, 'waiting');
      void this.poll(login);
    } catch {
      if (this.active(login)) this.stopLogin('error');
    }
    return this.view;
  }
  loginState(login, phase) {
    this.show({ phase, bot: login.bot, generation: login.id, qr: login.content });
  }
  stopLogin(phase) {
    clearTimeout(this.expiryTimer);
    this.pending?.controller.abort();
    this.pending = null;
    this.show({ phase });
  }
  pin(generation, value) {
    const login = this.pending;
    if (!login || !this.active(login) || this.view.phase !== 'pin' || generation !== login.id ||
        typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('验证码无效或二维码已过期');
    this.loginState(login, 'verifying');
    void this.poll(login, value);
    return this.view;
  }
  async poll(login, pin) {
    try {
      while (this.active(login)) {
        let response;
        try { response = await this.ilink.poll(login, pin); }
        catch {
          if (!this.active(login)) return;
          await this.pause(1000, login.signal);
          continue;
        }
        if (!this.active(login)) return;
        const status = response.status;
        if (typeof status === 'string' && status.includes('need_verifycode')) {
          this.loginState(login, 'pin');
          return;
        }
        if (status === 'confirmed') {
          if (![response.bot_token, response.ilink_bot_id, response.ilink_user_id].every(nonempty)) {
            this.stopLogin('error'); return;
          }
          const account = { token: response.bot_token, owner: response.ilink_user_id,
            account: response.ilink_bot_id, origin: serviceOrigin(response.baseurl || LOGIN_ORIGIN),
            bot: login.bot, epoch: login.id };
          this.show({ phase: 'saving', bot: login.bot });
          clearTimeout(this.expiryTimer);
          await this.host.secrets.set('binding', JSON.stringify(account));
          if (this.life.signal.aborted) return;
          this.pending = null;
          await this.receive(account);
          return;
        }
        if (status === 'expired' || status === 'verify_code_blocked') { this.expire(); return; }
        if (status === 'scaned_but_redirect') login.origin = serviceOrigin('https://' + response.redirect_host);
        else if (status === 'scaned') { pin = undefined; this.loginState(login, 'scanned'); }
        else if (status !== 'wait') { this.stopLogin('error'); return; }
        await this.pause(800, login.signal);
      }
    } catch {
      if (login === this.pending && !this.life.signal.aborted) this.stopLogin('error');
    }
  }
  async receive(account, restored = false) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.life.signal]);
    const unknown = new Map();
    const connected = () => this.show({ phase: 'connected', bot: account.bot, generation: account.epoch,
      unknown: Array.from(unknown, ([key, stage]) => ({ key, stage })) });
    const receiver = new Receiver({ account, ilink: this.ilink, bot: this.bot, secrets: this.host.secrets,
      storage: this.host.storage, trace: this.trace, pause: this.pause, onUnknown: (key, stage) => {
        if (signal.aborted || unknown.get(key) === stage) return;
        unknown.set(key, stage);
        if (this.view.phase === 'connected') connected();
      } });
    this.connection = { controller, receiver, epoch: account.epoch };
    if (restored) await receiver.recover(signal);
    if (signal.aborted) return;
    connected();
    this.running = receiver.run(signal).catch(async error => {
      if (signal.aborted) return;
      if (error.sessionExpired) await this.host.secrets.delete('binding');
      if (signal.aborted) return;
      this.connection = null;
      this.show({ phase: 'error' });
    });
  }
  async disconnect(generation) {
    const connection = this.connection;
    if (!connection || generation !== connection.epoch) throw new Error('绑定已变更');
    if (connection.disconnecting) return connection.disconnecting;
    connection.controller.abort();
    this.show({ phase: 'disconnecting', generation });
    connection.disconnecting = (async () => {
      // Replace the credential and persist revocation in the same secret write.
      await this.host.secrets.set('binding', JSON.stringify({ disconnected: generation }));
      await connection.receiver.cursorWrite?.catch(() => {});
      await this.host.secrets.delete('cursor.' + generation);
      this.connection = null;
      this.show({ phase: 'disconnected' });
      return this.view;
    })();
    try { return await connection.disconnecting; } catch (error) {
      connection.disconnecting = null;
      this.show({ phase: 'disconnect-error', generation });
      throw error;
    }
  }
  close() {
    clearTimeout(this.expiryTimer);
    this.life.abort();
    this.pending?.controller.abort();
    return this.running;
  }
}
