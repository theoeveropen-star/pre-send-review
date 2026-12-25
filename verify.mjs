// Every file of the package is here and unchanged. Files you added yourself are ignored.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
const {files} = JSON.parse(readFileSync(new URL('./MANIFEST.sha256.json', import.meta.url), 'utf8'));
const wrong = Object.entries(files).filter(([name, sum]) => {
  try { return createHash('sha256').update(readFileSync(new URL('./' + name, import.meta.url))).digest('hex') !== sum; } catch { return true; }
}).map(([name]) => name);
if (wrong.length) { console.error('和发出来的不一样：' + wrong.join('、')); process.exit(1); }
console.log(`${Object.keys(files).length} 个文件都对得上`);
