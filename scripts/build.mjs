import { readFile, writeFile } from 'node:fs/promises';

let html = await readFile(new URL('./panel.html', import.meta.url), 'utf8');
for (const [name, source] of [
  ['qrcode.js', '../node_modules/qrcode-generator/dist/qrcode.js'],
  ['panel.js', '../panel.js'],
]) {
  const marker = '<script src="./' + name + '"></script>';
  if (!html.includes(marker)) throw new Error('Missing script in panel template: ' + name);
  const script = await readFile(new URL(source, import.meta.url), 'utf8');
  html = html.replace(marker, () => '<script>\n' + script + '\n</script>');
}
await writeFile(new URL('../panel.html', import.meta.url), html);
