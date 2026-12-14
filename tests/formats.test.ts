import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { load } from 'cheerio';
import { unzipSync, strToU8, strFromU8 } from 'fflate';
import { parseDocument, assertMarkers } from '../src/formats.js';
import { epubFixture } from './helpers.js';

test('TXT preserves BOM, blank lines and unprocessed content during a trial', () => {
  const source = '\uFEFFFirst paragraph.\r\n\r\nSecond paragraph.\r\n';
  const doc = parseDocument(Buffer.from(source), '.txt');
  assert.equal(doc.units.length, 2);
  const result = doc
    .render(new Map([[doc.units[0].id, '第一段。']]), true, '简体中文')
    .toString();
  assert.equal(
    result,
    '\uFEFFFirst paragraph.\r\n\r\n第一段。\r\n\r\nSecond paragraph.\r\n',
  );
  assert.throws(
    () => parseDocument(Buffer.from([0xff, 0xfe, 0]), '.txt'),
    /UTF-8/,
  );
});

test('SRT keeps timestamps, cue order, formatting and original line endings', () => {
  const source =
    '1\r\n00:00:01,000 --> 00:00:04,000\r\n<i>Hello</i>\r\nreader.\r\n\r\n2\r\n00:00:05,000 --> 00:00:07,000\r\nGoodbye.\r\n';
  const doc = parseDocument(Buffer.from(source), '.srt');
  assert.equal(doc.units.length, 2);
  const results = new Map(
    doc.units.map((u) => [
      u.id,
      u.text
        .replace('Hello', '你好')
        .replace('reader.', '读者。')
        .replace('Goodbye.', '再见。'),
    ]),
  );
  const output = doc.render(results, false, '简体中文').toString();
  assert.equal(
    output,
    source
      .replace('Hello', '你好')
      .replace('reader.', '读者。')
      .replace('Goodbye.', '再见。'),
  );
  const bilingual = doc.render(results, true, '简体中文').toString();
  assert.equal((bilingual.match(/ --> /g) || []).length, 2);
  assert.match(bilingual, /<i>你好<\/i>\r\n读者。/);
  assert.throws(
    () => parseDocument(Buffer.from('hello\ninvalid'), '.srt'),
    /SRT/,
  );
});

test('Markdown protects code, front matter, destinations and formatting while translating blocks', () => {
  const source =
    '---\ntitle: untouched\n---\n\n# Hello **world**\n\nA [link](https://example.org/a?q=x) and `code` plus ![image](pic.png).\n\n> Quote here.\n\n- List item.\n\n| Header | Second |\n| --- | --- |\n| Text | More |\n\n```js\nconst test = "unchanged";\n```\n';
  const doc = parseDocument(Buffer.from(source), '.md');
  assert(
    doc.units.every(
      (u) =>
        !u.text.includes('https://') &&
        !u.text.includes('const test') &&
        !u.text.includes('title: untouched') &&
        !u.text.includes('pic.png'),
    ),
  );
  const results = new Map(doc.units.map((u) => [u.id, '译：' + u.text]));
  const output = doc.render(results, true, '简体中文').toString();
  assert.match(output, /^---\ntitle: untouched\n---/);
  assert.match(output, /# Hello \*\*world\*\* \/ 译：Hello \*\*world\*\*/);
  assert.match(output, /\[link\]\(https:\/\/example.org\/a\?q=x\)/);
  assert.match(output, /\n> 译：Quote here\./);
  assert.match(output, /\n  译：List item\./);
  assert.match(output, /\| Text<br \/>译：Text \|/);
  assert.match(output, /```js\nconst test = "unchanged";\n```/);
});

test('EPUB preserves navigation, links and source IDs, escapes model HTML and renders repeatably', () => {
  const input = epubFixture(
    '<h1 id="chapter">A title</h1><p id="p">Hello <em id="em">dear</em> <a href="#note">reader<sup id="n">1</sup></a>.</p><p class="hidden">Secret hidden text</p><pre>untouched</pre><p id="note">A footnote.</p>',
  );
  const doc = parseDocument(input, '.epub');
  assert.equal(doc.units.length, 3);
  assert(
    !doc.units.some(
      (u) => u.text.includes('Secret') || u.text.includes('untouched'),
    ),
  );
  const results = new Map(
    doc.units.map((u) => [u.id, `译：${u.text} <script>bad</script>`]),
  );
  const first = unzipSync(doc.render(results, true, '简体中文'));
  const second = unzipSync(doc.render(results, true, '简体中文'));
  assert.equal(
    strFromU8(first['OPS/chapter.xhtml']),
    strFromU8(second['OPS/chapter.xhtml']),
  );
  assert.deepEqual(first['OPS/nav.xhtml'], unzipSync(input)['OPS/nav.xhtml']);
  const xml = strFromU8(first['OPS/chapter.xhtml']);
  const $ = load(xml, { xml: true });
  assert.equal($('[id="em"]').length, 1);
  assert.equal($('[id="n"]').length, 1);
  assert.equal($('[href="#note"]').length, 2);
  assert.equal($('script').length, 0);
  assert.equal($('[data-bbm-translation="true"]').length, 3);
  assert.equal(
    $('[data-bbm-translation="true"]').first().attr('xml:lang'),
    'zh-Hans',
  );
  assert.equal(
    strFromU8(first['OPS/style.css']),
    strFromU8(unzipSync(input)['OPS/style.css']),
  );
  assert.equal(first['mimetype'].length, 'application/epub+zip'.length);
  const zip = doc.render(results, true, '简体中文');
  assert.equal(zip.readUInt16LE(8), 0); // The first ZIP entry must be uncompressed mimetype.
  assert.equal(zip.subarray(30, 38).toString(), 'mimetype');
});

test('EPUB translates bare prose and leaves SVG, code and protected content untouched', () => {
  const doc = parseDocument(
    epubFixture(
      '<div>Hello bare text <strong>emphasis</strong><p>Child paragraph.</p>Trailing prose.</div><p>Keep <code>x = 1</code> and <svg><text>Shape</text></svg>.</p>',
    ),
    '.epub',
  );
  assert.equal(doc.units.length, 4);
  assert(doc.units.some((u) => u.text.includes('Hello bare text')));
  assert(doc.units.some((u) => u.text.includes('Trailing prose')));
  assert(
    !doc.units.some(
      (u) => u.text.includes('x = 1') || u.text.includes('Shape'),
    ),
  );
});

test('EPUB rejects DRM and archive traversal before translating', () => {
  assert.throws(
    () =>
      parseDocument(
        epubFixture(undefined, { 'META-INF/rights.xml': strToU8('<rights/>') }),
        '.epub',
      ),
    /DRM/,
  );
  assert.throws(
    () =>
      parseDocument(
        epubFixture(undefined, { '../escape': strToU8('bad') }),
        '.epub',
      ),
    /不安全/,
  );
  assert.throws(
    () =>
      parseDocument(
        epubFixture(undefined, {
          'META-INF/encryption.xml': strToU8(
            '<encryption><EncryptionMethod Algorithm="AES"/></encryption>',
          ),
        }),
        '.epub',
      ),
    /加密/,
  );
});

test('EPUB rekeys obfuscated fonts when generating a new publication identifier', () => {
  const id = 'urn:uuid:12345678-1234-1234-1234-123456789abc';
  const font = Buffer.from(Array.from({ length: 1600 }, (_, i) => i % 256));
  const scrambled = Buffer.from(font),
    key = createHash('sha1').update(id).digest();
  for (let i = 0; i < 1040; i++) {
    scrambled[i] ^= key[i % key.length];
  }
  const encryption =
    '<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/><CipherData><CipherReference URI="OPS/font.otf"/></CipherData></EncryptedData></encryption>';
  const doc = parseDocument(
    epubFixture(undefined, {
      'META-INF/encryption.xml': strToU8(encryption),
      'OPS/font.otf': scrambled,
    }),
    '.epub',
  );
  const output = unzipSync(doc.render(new Map(), true, '简体中文'));
  const opf = load(strFromU8(output['OPS/book.opf']), { xml: true });
  const nextId = opf('[id="uid"]').text();
  assert.notEqual(nextId, id);
  const newKey = createHash('sha1').update(nextId).digest(),
    decrypted = Buffer.from(output['OPS/font.otf']);
  for (let i = 0; i < 1040; i++) {
    decrypted[i] ^= newKey[i % newKey.length];
  }
  assert.deepEqual(decrypted, font);
});

test('inline marker validation rejects missing, duplicated, invented and reordered tags', () => {
  const source = 'Hello ⟦BBM0⟧world⟦BBM1⟧';
  assertMarkers(source, '你好⟦BBM0⟧世界⟦BBM1⟧');
  for (const text of [
    '你好世界',
    '⟦BBM1⟧世界⟦BBM0⟧',
    '⟦BBM0⟧世界⟦BBM1⟧⟦BBM2⟧',
  ]) {
    assert.throws(() => assertMarkers(source, text));
  }
});

test('EPUB keeps prose translatable when CSS has visibility overrides', () => {
  const doc = parseDocument(
    epubFixture('<p class="hidden">Visible after override.</p>', {
      'OPS/style.css': strToU8('.hidden {display:none}.hidden {display:block}'),
    }),
    '.epub',
  );
  assert.equal(doc.units.length, 1);
});
