(() => {
  const element = id => document.getElementById(id);
  const api = window.orca.plugin;
  const labels = {
    idle: '未绑定', loading: '正在获取二维码…', waiting: '未绑定，请用本人微信扫码并确认。',
    pin: '未绑定，请输入手机上显示的 PIN。', verifying: '未绑定，正在验证 PIN…',
    scanned: '已扫码，等待微信确认。', expired: '二维码已失效，请重新获取。',
    saving: '正在保存已确认的绑定…', connected: '已连接，可在微信 ClawBot 对话中发送文字。',
    disconnecting: '正在断开绑定…', disconnected: '已断开', 'disconnect-error': '断开未完成，请重试。',
    error: '连接失败，请检查微信服务与系统密钥存储后重试。'
  };
  let state = { phase: 'idle' };
  let pending = false;
  let lastQr;
  let revision = 0;
  function render(next) {
    state = next;
    const canDisconnect = ['connected', 'disconnect-error'].includes(next.phase);
    const locked = canDisconnect || ['disconnecting', 'saving', 'loading'].includes(next.phase);
    if (next.bot && Array.from(element('bot').options).some(option => option.value === next.bot)) {
      element('bot').value = next.bot;
    }
    element('bot').disabled = locked || Boolean(next.qr);
    element('start').disabled = pending || locked || !element('bot').value;
    element('start').hidden = canDisconnect || next.phase === 'disconnecting';
    element('disconnect').hidden = !canDisconnect;
    element('disconnect').disabled = pending;
    element('start').textContent = next.qr || next.phase === 'expired' ? '重新获取二维码' : '显示绑定二维码';
    element('status').textContent = labels[next.phase] || labels.error;
    const list = element('unknown');
    list.replaceChildren();
    for (const { key, stage } of next.unknown || []) {
      const item = document.createElement('li');
      item.textContent = (stage === 'dispatch-unknown' ? '派工状态未知' : '发送结果待确认') + ' · ' + key.slice(0, 12);
      item.title = key;
      list.append(item);
    }
    list.hidden = !list.childElementCount;
    if (lastQr !== next.qr) {
      const image = element('code');
      image.hidden = !next.qr;
      if (next.qr) {
        const code = qrcode(0, 'M');
        qrcode.stringToBytes = text => Array.from(new TextEncoder().encode(text));
        code.addData(next.qr);
        code.make();
        image.src = code.createDataURL(6, 24);
      } else image.removeAttribute('src');
      lastQr = next.qr;
    }
    element('verify').hidden = next.phase !== 'pin';
    if (next.phase !== 'pin') element('digits').value = '';
  }
  async function action(name, data) {
    pending = true;
    element('notice').textContent = '';
    const at = revision;
    render(state);
    try {
      const result = await api.request(name, data);
      if (at === revision) render(result);
    } catch { element('notice').textContent = '操作未完成，请检查连接后重试。'; }
    finally { pending = false; render(state); }
  }
  element('bind').onsubmit = event => {
    event.preventDefault();
    if (!pending) void action('binding.start', { bot: element('bot').value });
  };
  element('disconnect').onclick = () => {
    if (!pending) void action('binding.disconnect', { generation: state.generation });
  };
  element('verify').onsubmit = event => {
    event.preventDefault();
    const digits = element('digits');
    const pin = digits.value;
    digits.value = '';
    if (!pending && state.phase === 'pin') void action('binding.pin', { generation: state.generation, pin });
  };
  api.on('binding.changed', next => { revision++; render(next); });
  async function open() {
    const at = revision;
    const [bots, saved] = await Promise.all([api.request('binding.bots', {}), api.request('binding.state', {})]);
    for (const bot of bots) {
      const option = document.createElement('option');
      option.value = bot.id;
      option.textContent = bot.name;
      element('bot').append(option);
    }
    render(at === revision ? saved : state);
    if (!bots.length) element('notice').textContent = '本机还没有可选择的 Bot。';
  }
  open().catch(() => { element('status').textContent = '无法读取本机 Bot 或绑定状态。'; });
})();
