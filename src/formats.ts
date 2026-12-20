import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { load, type CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import { unzipSync, zipSync, strFromU8, strToU8, type Zippable } from 'fflate';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkFrontmatter from 'remark-frontmatter';
import type { Document, Unit, Candidate } from './types.js';

export const EXTENSIONS = ['.epub', '.txt', '.md', '.markdown', '.srt'];
export const hash = (text: string | Uint8Array): string =>
  createHash('sha256').update(text).digest('hex');
const markerPattern = /⟦BBM\d+⟧/g;
export function assertMarkers(source: string, translation: string): void {
  if (
    JSON.stringify(source.match(markerPattern) || []) !==
    JSON.stringify(translation.match(markerPattern) || [])
  ) {
    throw new Error('译文的格式标记缺失或顺序变化，已保留进度，请重试');
  }
}
export function parseDocument(input: Buffer, ext: string): Document {
  let doc: Document;
  if (ext === '.epub') {
    doc = epubDocument(input);
  } else {
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(input);
    } catch {
      throw new Error('文本文件必须使用 UTF-8 编码，请转换编码后重试');
    }
    if (text.includes('\0')) {
      throw new Error('文件包含二进制内容，无法作为文本读取');
    }
    if (text.includes('⟦BBM')) {
      throw new Error('原文包含保留的格式标记 ⟦BBM，请先替换');
    }
    const bom = input.subarray(0, 3).equals(Buffer.from([239, 187, 191]))
      ? '\uFEFF'
      : '';
    doc =
      ext === '.srt'
        ? srtDocument(text)
        : ['.md', '.markdown'].includes(ext)
          ? markdownDocument(text)
          : plainDocument(text);
    const render = doc.render;
    doc.render = (...args) =>
      Buffer.concat([Buffer.from(bom), render(...args)]);
  }
  if (!doc.units.length) {
    throw new Error('文件中没有可翻译的正文');
  }
  if (doc.units.length > 50000) {
    throw new Error('文件超过 50,000 个翻译片段，请拆分后重试');
  }
  return doc;
}

interface Edit {
  start: number;
  end: number;
  text: string;
}
function editSource(source: string, edits: Edit[]): string {
  let output = source;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    output = output.slice(0, edit.start) + edit.text + output.slice(edit.end);
  }
  return output;
}
function protect(
  source: string,
  intervals: [number, number][],
): { text: string; restore: (text: string) => string } {
  const sorted = intervals
    .filter(([start, end]) => end > start)
    .sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const spans: [number, number][] = [];
  for (const span of sorted) {
    const last = spans.at(-1);
    if (!last || span[0] >= last[1]) {
      spans.push(span);
    } else if (span[1] > last[1]) {
      last[1] = span[1];
    }
  }
  const originals = spans.map(([start, end]) => source.slice(start, end));
  const text = editSource(
    source,
    spans.map(([start, end], i) => ({ start, end, text: `⟦BBM${i}⟧` })),
  );
  return {
    text,
    restore: (value) =>
      value.replace(
        markerPattern,
        (marker) => originals[Number(marker.slice(4, -1))] ?? marker,
      ),
  };
}
function makeUnit(
  text: string,
  location: string,
  label: string,
  group?: string,
): Unit {
  return { id: hash(`${location}\0${text}`).slice(0, 24), text, label, group };
}
function spans(text: string, limit = 2400): [number, number][] {
  const result: [number, number][] = [];
  for (const match of text.matchAll(
    /\S[\s\S]*?(?=(?:\r?\n)[ \t]*(?:\r?\n)|$)/g,
  )) {
    let start = match.index!;
    const end = start + match[0].length;
    while (start < end) {
      let stop = Math.min(end, start + limit);
      if (stop < end) {
        const tail = text.slice(start, stop);
        const breakAt = [...tail.matchAll(/[。！？.!?]\s|\n|\s/g)].at(-1);
        if (breakAt && breakAt.index! > limit / 2) {
          stop = start + breakAt.index! + breakAt[0].length;
        }
        if (/[\uD800-\uDBFF]/.test(text[stop - 1])) {
          stop--;
        }
      }
      result.push([start, stop]);
      start = stop;
    }
  }
  return result;
}
function plainDocument(source: string): Document {
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const pieces = spans(source)
    .filter(([s, e]) => /[\p{L}\p{N}]/u.test(source.slice(s, e)))
    .map(([start, end], i) => ({
      start,
      end,
      unit: makeUnit(source.slice(start, end), String(start), `第 ${i + 1} 段`),
    }));
  return {
    units: pieces.map((p) => p.unit),
    candidates: [],
    warnings: [],
    render: (results, bilingual) =>
      Buffer.from(
        editSource(
          source,
          pieces.flatMap((p) => {
            const translated = results.get(p.unit.id);
            return translated === undefined
              ? []
              : [
                  {
                    start: p.start,
                    end: p.end,
                    text: bilingual
                      ? `${source.slice(p.start, p.end)}${newline}${newline}${translated}`
                      : translated,
                  },
                ];
          }),
        ),
      ),
  };
}
function srtDocument(source: string): Document {
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const blocks: {
    start: number;
    end: number;
    unit: Unit;
    restore: (text: string) => string;
  }[] = [];
  for (const match of source.matchAll(
    /[^\r\n]+(?:\r?\n(?![ \t]*\r?\n)[^\r\n]+)*/g,
  )) {
    const block = match[0];
    if (!block.trim()) {
      continue;
    }
    const head = block.match(
      /^\s*\d+[ \t]*\r?\n\d{2,}:\d{2}:\d{2},\d{3} --> \d{2,}:\d{2}:\d{2},\d{3}[^\r\n]*\r?\n/,
    );
    if (!head) {
      throw new Error('SRT 格式不正确：每条字幕需要序号、时间轴和正文');
    }
    const body = block.slice(head[0].length);
    if (body.length > 10000) {
      throw new Error('单条字幕过长，请检查字幕格式');
    }
    const intervals: [number, number][] = [
      ...body.matchAll(/<[^>]+>|\{[^}]*\}|\r?\n/g),
    ].map((m) => [m.index!, m.index! + m[0].length]);
    const masked = protect(body, intervals);
    blocks.push({
      start: match.index! + head[0].length,
      end: match.index! + block.length,
      unit: makeUnit(
        masked.text,
        String(match.index),
        `字幕 ${blocks.length + 1}`,
      ),
      restore: masked.restore,
    });
  }
  return {
    units: blocks.map((b) => b.unit),
    candidates: [],
    warnings: [],
    render: (results, bilingual) =>
      Buffer.from(
        editSource(
          source,
          blocks.flatMap((b) => {
            const translated = results.get(b.unit.id);
            if (translated === undefined) {
              return [];
            }
            const restored = b.restore(translated).replace(/\r?\n/g, newline);
            return [
              {
                start: b.start,
                end: b.end,
                text: bilingual
                  ? `${source.slice(b.start, b.end)}${newline}${restored}`
                  : restored,
              },
            ];
          }),
        ),
      ),
  };
}

interface MdNode {
  depth?: number;
  type: string;
  children?: MdNode[];
  position?: {
    start: { offset?: number; line: number };
    end: { offset?: number };
  };
}
function markdownDocument(source: string): Document {
  const tree = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkFrontmatter, ['yaml', 'toml'])
    .parse(source) as MdNode;
  const blocks: {
    start: number;
    end: number;
    unit: Unit;
    restore: (text: string) => string;
    type: string;
    continuation: string;
    quote: string;
  }[] = [];
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  function visit(node: MdNode): void {
    if (
      ['paragraph', 'heading', 'tableCell'].includes(node.type) &&
      node.children?.length
    ) {
      const start = node.children[0].position?.start.offset;
      const end = node.children.at(-1)?.position?.end.offset;
      if (start === undefined || end === undefined) {
        return;
      }
      const blockStart = start;
      const body = source.slice(start, end);
      const intervals: [number, number][] = [];
      function inline(child: MdNode): void {
        const s = child.position?.start.offset;
        const e = child.position?.end.offset;
        if (s === undefined || e === undefined) {
          return;
        }
        if (
          [
            'inlineCode',
            'image',
            'imageReference',
            'html',
            'footnoteReference',
            'break',
          ].includes(child.type)
        ) {
          intervals.push([s - blockStart, e - blockStart]);
        } else if (child.children?.length) {
          const first = child.children[0].position?.start.offset ?? s;
          const last = child.children.at(-1)?.position?.end.offset ?? e;
          intervals.push(
            [s - blockStart, first - blockStart],
            [last - blockStart, e - blockStart],
          );
          child.children.forEach(inline);
        }
      }
      node.children.forEach(inline);
      for (const match of body.matchAll(
        /\r?\n[ \t>]*|\\[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/g,
      )) {
        intervals.push([match.index!, match.index! + match[0].length]);
      }
      const masked = protect(body, intervals);
      if (!/[\p{L}\p{N}]/u.test(masked.text.replace(markerPattern, ''))) {
        return;
      }
      if (body.length > 16000) {
        throw new Error(
          `Markdown 第 ${node.position?.start.line} 行段落过长，请拆分段落`,
        );
      }
      const prefix = source.slice(
        source.lastIndexOf('\n', start - 1) + 1,
        start,
      );
      const continuation = prefix
        .replace(/(?:[-+*]|\d+[.)])\s/g, (m) => ' '.repeat(m.length))
        .replace(/[^\s>]/g, ' ');
      blocks.push({
        start,
        end,
        unit: makeUnit(
          masked.text,
          String(start),
          `第 ${node.position?.start.line} 行`,
          node.type === 'heading' && (node.depth ?? 1) <= 2
            ? 'heading'
            : undefined,
        ),
        restore: masked.restore,
        type: node.type,
        continuation,
        quote: continuation.replace(/[^> ]/g, ''),
      });
      return;
    }
    if (!['code', 'html', 'yaml', 'toml', 'definition'].includes(node.type)) {
      node.children?.forEach(visit);
    }
  }
  visit(tree);
  return {
    units: blocks.map((b) => b.unit),
    candidates: [],
    warnings: [],
    render: (results, bilingual) =>
      Buffer.from(
        editSource(
          source,
          blocks.flatMap((b) => {
            const value = results.get(b.unit.id);
            if (value === undefined) {
              return [];
            }
            let translated = b.restore(value);
            if (b.type === 'tableCell') {
              translated = translated
                .replace(/(?<!\\)\|/g, '\\|')
                .replace(/\r?\n/g, '<br />');
            }
            if (!bilingual) {
              return [{ start: b.start, end: b.end, text: translated }];
            }
            const separator =
              b.type === 'tableCell'
                ? '<br />'
                : b.type === 'heading'
                  ? ' / '
                  : `${newline}${b.quote}${newline}${b.continuation}`;
            return [
              {
                start: b.start,
                end: b.end,
                text: `${source.slice(b.start, b.end)}${separator}${translated}`,
              },
            ];
          }),
        ),
      ),
  };
}

function localElements($: CheerioAPI, name: string) {
  return $('*').filter(
    (_, el) => el.type === 'tag' && el.name.split(':').at(-1) === name,
  );
}
function zipPath(base: string, href: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(href.split('#')[0]);
  } catch {
    throw new Error('EPUB 内部资源路径编码不正确');
  }
  if (
    decoded.includes('\\') ||
    decoded.startsWith('/') ||
    /^[a-z]+:/i.test(decoded)
  ) {
    throw new Error('EPUB 包含不安全的资源路径');
  }
  const result = path.posix.normalize(
    path.posix.join(path.posix.dirname(base), decoded),
  );
  if (result.startsWith('../') || result === '..') {
    throw new Error('EPUB 资源路径超出书籍范围');
  }
  return result;
}
function langCode(language: string): string {
  return (
    (
      {
        简体中文: 'zh-Hans',
        繁體中文: 'zh-Hant',
        繁体中文: 'zh-Hant',
        English: 'en',
        日本語: 'ja',
        한국어: 'ko',
        Français: 'fr',
        Deutsch: 'de',
        Español: 'es',
      } as Record<string, string>
    )[language] ||
    (/^[a-z]{2,3}(?:-[a-zA-Z0-9]+)*$/.test(language) ? language : 'und')
  );
}
function epubDocument(input: Buffer): Document {
  let size = 0,
    entries = 0;
  const files = unzipSync(input, {
    filter: (file) => {
      size += file.originalSize;
      if (++entries > 20000 || size > 256 * 1024 * 1024) {
        throw new Error('EPUB 解压后过大，最多支持 256 MB、20,000 个资源');
      }
      if (
        file.name.includes('\\') ||
        file.name.startsWith('/') ||
        file.name.split('/').includes('..')
      ) {
        throw new Error('EPUB 包含不安全的压缩路径');
      }
      return true;
    },
  });
  if (
    !files['mimetype'] ||
    strFromU8(files['mimetype']).trim() !== 'application/epub+zip' ||
    !files['META-INF/container.xml']
  ) {
    throw new Error('文件不是有效的 EPUB');
  }
  if (
    ['META-INF/rights.xml', 'META-INF/license.lcpl', 'META-INF/sinf.xml'].some(
      (name) => files[name],
    )
  ) {
    throw new Error('此 EPUB 带有 DRM，无法翻译');
  }
  const fontAlgorithms = [
    'http://www.idpf.org/2008/embedding',
    'http://ns.adobe.com/pdf/enc#RC',
  ];
  if (files['META-INF/encryption.xml']) {
    const enc = load(strFromU8(files['META-INF/encryption.xml']), {
      xml: true,
    });
    const methods = localElements(enc, 'EncryptionMethod');
    if (
      !methods.length ||
      methods
        .toArray()
        .some((el) => !fontAlgorithms.includes(enc(el).attr('Algorithm') || ''))
    ) {
      throw new Error('此 EPUB 含有加密内容，无法翻译');
    }
  }
  const container = load(strFromU8(files['META-INF/container.xml']), {
    xml: true,
  });
  const opfPath = localElements(container, 'rootfile')
    .first()
    .attr('full-path');
  if (!opfPath || !files[opfPath]) {
    throw new Error('EPUB 缺少有效的 OPF 包文件');
  }
  const opf = load(strFromU8(files[opfPath]), { xml: true });
  const manifest = new Map(
    localElements(opf, 'item')
      .toArray()
      .map((el) => [opf(el).attr('id'), el]),
  );
  const spine = localElements(opf, 'itemref').toArray();
  if (!spine.length) {
    throw new Error('EPUB 没有阅读顺序');
  }
  const hiddenClasses = new Set<string>();
  const visibleClasses = new Set<string>();
  const css = Object.entries(files)
    .filter(([name]) => name.endsWith('.css'))
    .map(([, content]) => strFromU8(content))
    .join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  // shortcut: uncertain cascades stay translatable; use a full CSS cascade if precise conditional visibility becomes necessary.
  if (!/@(?:media|supports|container|layer|import)\b/.test(css)) {
    for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (
        /\b(?:display|visibility)\s*:\s*(?!none\b|hidden\b|collapse\b)[\w-]+/i.test(
          rule[2],
        )
      ) {
        for (const match of rule[1].matchAll(/\.([\w-]+)/g)) {
          visibleClasses.add(match[1]);
        }
      }
    }
    for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (/\bdisplay\s*:\s*none\b|\bvisibility\s*:\s*hidden\b/i.test(rule[2])) {
        for (const selector of rule[1].split(',')) {
          const m = selector.trim().match(/^\.([\w-]+)$/);
          if (m) {
            hiddenClasses.add(m[1]);
          }
        }
      }
    }
  }
  const docs: { file: string; $: CheerioAPI }[] = [];
  const blocks: {
    $: CheerioAPI;
    node: Element;
    unit: Unit;
    restore: (value: string) => string;
  }[] = [];
  const candidates = new Map<string, Candidate>();
  const seen = new Set<string>();
  const blockTags = new Set([
    'p',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'li',
    'dt',
    'dd',
    'blockquote',
    'figcaption',
    'td',
    'th',
    'div',
    'section',
    'article',
    'aside',
  ]);
  const excluded = new Set([
    'script',
    'style',
    'code',
    'pre',
    'math',
    'svg',
    'nav',
    'noscript',
    'rt',
    'rp',
  ]);
  for (const ref of spine) {
    const item = manifest.get(opf(ref).attr('idref'));
    if (!item) {
      throw new Error('EPUB 阅读顺序引用了不存在的章节');
    }
    if (opf(item).attr('properties')?.split(/\s+/).includes('nav')) {
      continue;
    }
    const href = opf(item).attr('href');
    if (!href) {
      throw new Error('EPUB 章节缺少路径');
    }
    const file = zipPath(opfPath, href);
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    if (opf(item).attr('media-type') !== 'application/xhtml+xml') {
      continue;
    }
    if (!files[file]) {
      throw new Error(`EPUB 缺少章节：${file}`);
    }
    const xml = strFromU8(files[file]);
    if (xml.includes('⟦BBM')) {
      throw new Error('原文包含保留的格式标记 ⟦BBM');
    }
    const $ = load(xml, { xml: true });
    docs.push({ file, $ });
    const hidden = (el: Element): boolean => {
      const classes = ($(el).attr('class') || '').split(/\s+/);
      const style = $(el).attr('style') || '';
      return (
        excluded.has(el.name.split(':').at(-1)!) ||
        $(el).attr('hidden') !== undefined ||
        $(el).attr('aria-hidden') === 'true' ||
        /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style) ||
        (!style &&
          !classes.some((c) => visibleClasses.has(c)) &&
          classes.some((c) => hiddenClasses.has(c)))
      );
    };
    const hasBlock = (node: Element): boolean =>
      $(node)
        .find('*')
        .toArray()
        .some((el) => blockTags.has(el.name.split(':').at(-1)!) && !hidden(el));
    function add(node: Element): void {
      const originals: string[] = [];
      function marker(value: string): string {
        originals.push(value);
        return `⟦BBM${originals.length - 1}⟧`;
      }
      function serialize(child: AnyNode): string {
        if (child.type === 'text') {
          if (child.data.includes('⟦BBM')) {
            throw new Error('原文包含保留的格式标记 ⟦BBM');
          }
          return child.data;
        }
        if (child.type !== 'tag') {
          return marker($.xml(child));
        }
        const el = child as Element;
        const tag = el.name.split(':').at(-1)!;
        if (hidden(el) || ['img', 'br', 'hr', 'sup', 'wbr'].includes(tag)) {
          return marker($.xml(el));
        }
        const shell = $.xml(el);
        if (!el.children.length) {
          return marker(shell);
        }
        const opening = shell.slice(0, shell.indexOf('>') + 1);
        const closing = shell.slice(shell.lastIndexOf('</'));
        return (
          marker(opening) +
          el.children.map(serialize).join('') +
          marker(closing)
        );
      }
      const text = node.children.map(serialize).join('');
      if (!/[\p{L}]/u.test(text.replace(markerPattern, ''))) {
        return;
      }
      if (text.length > 24000) {
        throw new Error(`EPUB 章节 ${file} 的单段过长，请先整理正文结构`);
      }
      const group = `${node.name}.${($(node).attr('class') || '').split(/\s+/).filter(Boolean).sort().join('.')}`;
      const unit = makeUnit(text, `${file}:${blocks.length}`, file, group);
      const candidate = candidates.get(group) || {
        key: group,
        count: 0,
        samples: [],
      };
      candidate.count++;
      if (candidate.samples.length < 3) {
        candidate.samples.push(
          text.replace(markerPattern, '').trim().slice(0, 180),
        );
      }
      candidates.set(group, candidate);
      blocks.push({
        $,
        node,
        unit,
        restore: (value) =>
          value.replace(
            markerPattern,
            (m) => originals[Number(m.slice(4, -1))] ?? m,
          ),
      });
    }
    function walk(node: Element): void {
      if (hidden(node)) {
        return;
      }
      const tag = node.name.split(':').at(-1)!;
      if (blockTags.has(tag) && !hasBlock(node)) {
        add(node);
        return;
      }
      // Bare prose between child blocks also needs an owner, without translating the child block twice.
      let run: AnyNode[] = [];
      const flush = (): void => {
        if (
          run.some(
            (n) =>
              (n.type === 'text' && /\p{L}/u.test(n.data)) ||
              (n.type === 'tag' && /\p{L}/u.test($(n).text())),
          )
        ) {
          const wrapper = $('<span data-bbm-owner="true"/>')[0] as Element;
          $(run[0]).before(wrapper);
          for (const n of run) {
            $(wrapper).append(n);
          }
          add(wrapper);
        }
        run = [];
      };
      for (const child of [...node.children]) {
        if (
          child.type === 'tag' &&
          blockTags.has(child.name.split(':').at(-1)!)
        ) {
          flush();
          walk(child);
        } else if (child.type === 'tag' && hidden(child)) {
          flush();
        } else {
          run.push(child);
        }
      }
      flush();
    }
    localElements($, 'body').each((_, body) => walk(body as Element));
  }
  const warnings: string[] = [];
  if (
    localElements(opf, 'meta')
      .toArray()
      .some(
        (el) =>
          opf(el).attr('property') === 'rendition:layout' &&
          opf(el).text() === 'pre-paginated',
      )
  ) {
    warnings.push('此书使用固定版式；译文可能超出原有文本框，请检查阅读效果。');
  }
  return {
    units: blocks.map((b) => b.unit),
    candidates: [...candidates.values()],
    warnings,
    render: (results, bilingual, language) => {
      // Render from a fresh parse each time so repeated exports never duplicate translations.
      const snapshots = blocks.map((b) => ({
        block: b,
        html: b.$(b.node).html(),
        attrs: { ...b.node.attribs },
      }));
      const inserted: { $: CheerioAPI; node: Element }[] = [];
      try {
        for (const block of blocks) {
          const value = results.get(block.unit.id);
          if (value === undefined) {
            continue;
          }
          const { $, node } = block;
          // Escape translated text before restoring the trusted source markup.
          const escaped = value
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
          const content = block.restore(escaped);
          if (bilingual) {
            const translation = $(node).clone();
            translation
              .find('[id], [name], [xml\\:id]')
              .removeAttr('id')
              .removeAttr('name')
              .removeAttr('xml:id');
            translation
              .removeAttr('id')
              .removeAttr('name')
              .removeAttr('xml:id')
              .attr('lang', langCode(language))
              .attr('xml:lang', langCode(language))
              .attr('data-bbm-translation', 'true');
            translation.html(content);
            translation
              .find('[id], [name], [xml\\:id]')
              .removeAttr('id')
              .removeAttr('name')
              .removeAttr('xml:id');
            if (
              ['td', 'th', 'li', 'dt', 'dd'].includes(
                node.name.split(':').at(-1)!,
              )
            ) {
              $(node).append(
                `<div lang="${langCode(language)}" data-bbm-translation="true">${translation.html()}</div>`,
              );
            } else {
              $(node).after(translation);
              inserted.push({ $, node: translation[0] as Element });
            }
          } else {
            $(node)
              .html(content)
              .attr('lang', langCode(language))
              .attr('xml:lang', langCode(language));
          }
        }
        const output: Zippable = {
          mimetype: [strToU8('application/epub+zip'), { level: 0 }],
        };
        for (const [file, data] of Object.entries(files)) {
          if (file !== 'mimetype' && file !== 'META-INF/signatures.xml') {
            output[file] = data;
          }
        }
        for (const doc of docs) {
          output[doc.file] = strToU8(doc.$.xml());
        }
        const packageCopy = load(opf.xml(), { xml: true });
        const metadata = localElements(packageCopy, 'metadata').first();
        const oldIdRef = localElements(packageCopy, 'package').attr(
          'unique-identifier',
        );
        const oldIdentifier = localElements(packageCopy, 'identifier')
          .toArray()
          .find((el) => packageCopy(el).attr('id') === oldIdRef);
        const oldId = oldIdentifier ? packageCopy(oldIdentifier).text() : '';
        const newId = `urn:uuid:${randomUUID()}`;
        if (oldIdentifier) {
          packageCopy(oldIdentifier).text(newId);
        } else {
          metadata.append(
            `<dc:identifier xmlns:dc="http://purl.org/dc/elements/1.1/" id="bbm-id">${newId}</dc:identifier>`,
          );
          localElements(packageCopy, 'package').attr(
            'unique-identifier',
            'bbm-id',
          );
        }
        const titles = localElements(packageCopy, 'title');
        titles
          .first()
          .text(
            `${titles.first().text()} · ${bilingual ? '双语版' : language}`,
          );
        metadata.append(
          `<dc:language xmlns:dc="http://purl.org/dc/elements/1.1/">${langCode(language)}</dc:language>`,
        );
        if (files['META-INF/encryption.xml']) {
          const encryption = load(strFromU8(files['META-INF/encryption.xml']), {
            xml: true,
          });
          localElements(encryption, 'EncryptedData').each((_, entry) => {
            const algorithm = localElementsWithin(
              encryption,
              entry as Element,
              'EncryptionMethod',
            ).attr('Algorithm');
            const uri = localElementsWithin(
              encryption,
              entry as Element,
              'CipherReference',
            ).attr('URI');
            if (!uri || !algorithm) {
              throw new Error('EPUB 字体混淆声明不完整');
            }
            const file = zipPath('root', uri);
            if (!files[file] || !oldId) {
              throw new Error('EPUB 字体混淆资源或标识符缺失');
            }
            const idpf = algorithm === fontAlgorithms[0];
            const key = (id: string): Buffer => {
              if (idpf) {
                return createHash('sha1')
                  .update(id.replace(/\s/g, ''))
                  .digest();
              }
              const hex = id.replace(/^urn:uuid:/i, '').replace(/-/g, '');
              if (!/^[\da-f]{32}$/i.test(hex)) {
                throw new Error('EPUB Adobe 混淆字体的书籍标识符无效');
              }
              return Buffer.from(hex, 'hex');
            };
            const oldKey = key(oldId),
              newKey = key(newId);
            const font = Buffer.from(files[file]);
            for (
              let i = 0;
              i < Math.min(font.length, idpf ? 1040 : 1024);
              i++
            ) {
              font[i] ^= oldKey[i % oldKey.length] ^ newKey[i % newKey.length];
            }
            output[file] = font;
          });
        }
        output[opfPath] = strToU8(packageCopy.xml());
        return Buffer.from(zipSync(output, { level: 6 }));
      } finally {
        for (const item of inserted) {
          item.$(item.node).remove();
        }
        for (const { block, html, attrs } of snapshots) {
          block.$(block.node).html(html || '');
          block.node.attribs = attrs;
        }
      }
    },
  };
}
function localElementsWithin($: CheerioAPI, node: Element, name: string) {
  return $(node)
    .find('*')
    .filter((_, el) => el.name.split(':').at(-1) === name);
}
