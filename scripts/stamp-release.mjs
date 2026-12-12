import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const page = 'MY_MONEY.html';
const assets = ['assets.css', 'assets.js', 'manifest.webmanifest'];
const marker = /(<meta name="mymoney-release" content=")[a-f0-9]{16}(">)/;
const versionedAssets = /((?:assets\.css|assets\.js|manifest\.webmanifest)\?v=)[a-f0-9]{16}/g;
const [html, ...contents] = await Promise.all([page, ...assets].map(file => readFile(new URL(file, root), 'utf8')));
const versionLinks = html.match(versionedAssets) || [];
if (!marker.test(html) || assets.some(file => !versionLinks.some(link => link.startsWith(`${file}?v=`)))) {
  throw new Error('The dashboard release markers are missing.');
}

const unstamped = html.replace(marker, '$1{release}$2').replace(versionedAssets, '$1{release}');
const hash = createHash('sha256').update([unstamped, ...contents].map(text => text.replace(/\r\n/g, '\n')).join('\0'));
const release = hash.digest('hex').slice(0, 16);
const stamped = html.replace(marker, (_, before, after) => `${before}${release}${after}`)
  .replace(versionedAssets, (_, before) => `${before}${release}`);

if (process.argv.includes('--check')) {
  if (html !== stamped) {
    console.error('Dashboard release is out of date. Run node scripts/stamp-release.mjs before deploying.');
    process.exitCode = 1;
  }
} else {
  if (html !== stamped) await writeFile(new URL(page, root), stamped);
  console.log(release);
}
