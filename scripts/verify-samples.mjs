import { readdir, readFile, writeFile, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { parseDocument } from '../dist/formats.js';
import { unzipSync } from 'fflate';
import { load } from 'cheerio';

if (!process.argv[2]) {
  throw new Error('Usage: node scripts/verify-samples.mjs /path/to/samples');
}
const output = await mkdtemp(path.join(tmpdir(), 'bbm-samples-'));
for (const name of await readdir(process.argv[2])) {
  if (!name.endsWith('.epub') || name.includes('bilingual')) {
    continue;
  }
  const source = await readFile(path.join(process.argv[2], name));
  const doc = parseDocument(source, '.epub');
  const results = new Map(doc.units.map((u) => [u.id, `译：${u.text}`]));
  const rendered = doc.render(results, true, '简体中文');
  const original = unzipSync(source),
    generated = unzipSync(rendered);
  let duplicates = 0;
  for (const [file, data] of Object.entries(generated)) {
    if (!/\.x?html$/.test(file)) {
      continue;
    }
    const countDuplicates = (bytes) => {
      const $ = load(Buffer.from(bytes).toString(), { xml: true }),
        ids = $('[id]')
          .toArray()
          .map((el) => $(el).attr('id'));
      return ids.length - new Set(ids).size;
    };
    duplicates += Math.max(
      0,
      countDuplicates(data) -
        (original[file] ? countDuplicates(original[file]) : 0),
    );
  }
  if (duplicates) {
    throw new Error(`${name}: introduced ${duplicates} duplicate IDs`);
  }
  await writeFile(path.join(output, name), rendered);
  console.log(
    `${name}: ${doc.units.length} segments, ${doc.candidates.length} signatures, no introduced duplicate IDs`,
  );
}
console.log(`OUTPUT=${output}`);
