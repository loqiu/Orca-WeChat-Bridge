import { Binding } from './binding.mjs';
import { ILink } from './ilink.mjs';
import { BotSession } from './orca.mjs';

let current;
export function startWorker(host, options = {}) {
  const bot = options.bot || new BotSession();
  current = new Binding({ ilink: new ILink(), ...options, bot, host });
  const binding = current;
  host.panels.handle('binding.state', async () => { await binding.ready; return binding.state(); });
  host.panels.handle('binding.bots', () => bot.bots());
  host.panels.handle('binding.start', ({ bot }) => binding.start(bot));
  host.panels.handle('binding.disconnect', ({ generation }, { panel }) => {
    if (panel.surface !== 'panel' || panel.contributionId !== 'wechat') throw new Error('请在微信侧栏断开');
    return binding.disconnect(generation);
  });
  host.panels.handle('binding.pin', ({ generation, pin }, { panel }) => {
    if (panel.surface !== 'panel' || panel.contributionId !== 'wechat') throw new Error('请在微信侧栏输入');
    return binding.pin(generation, pin);
  });
  return binding.ready;
}
export default function activate(host) { return startWorker(host); }
export function deactivate() { return current?.close(); }
