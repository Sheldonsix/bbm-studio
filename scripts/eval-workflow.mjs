import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { zipSync, strToU8, unzipSync, strFromU8 } from 'fflate';
import { load } from 'cheerio';
import { Store } from '../dist/store.js';
import { runTask } from '../dist/engine.js';
import { approveWorkflowPlan } from '../dist/workflow.js';
import { parseDocument } from '../dist/formats.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const EVAL_DIR = path.join(ROOT, 'eval');
const SAMPLES_DIR = path.join(EVAL_DIR, 'samples');
const RESULTS_DIR = path.join(EVAL_DIR, 'results');
const MANIFEST_PATH = path.join(EVAL_DIR, 'manifest.json');

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function buildSampleEpub() {
  const ch1 = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter 1</title></head><body>
<h1>Chapter 1: The Aether Core</h1>
<p class="body">Dr. Lin Wei entered the <em>Obsidian Tower</em> before dawn to inspect the Aether Core.</p>
<p class="body">The <a href="#note1">Aether Core</a> hummed softly while Dr. Lin Wei checked every gauge.</p>
<aside id="note1"><p class="body">Note: The Aether Core regulates harbor power.</p></aside>
<p class="copyright">Copyright 2026 Synthetic Eval Press. All rights reserved.</p>
</body></html>`;
  const ch2 = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter 2</title></head><body>
<h1>Chapter 2: Echoes in Obsidian Tower</h1>
<p class="body">Inside Obsidian Tower, Dr. Lin Wei warned the council that the Aether Core was drifting.</p>
<p class="body">Without the Aether Core, the harbor beacon would fail before winter.</p>
<p class="copyright">Copyright 2026 Synthetic Eval Press. All rights reserved.</p>
</body></html>`;
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:eval-chronicle-001</dc:identifier>
    <dc:title>Chronicle of Aether Core</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="ch1"/><itemref idref="ch2"/></spine>
</package>`;
  const container = `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`;
  return Buffer.from(
    zipSync(
      {
        mimetype: [strToU8('application/epub+zip'), { level: 0 }],
        'META-INF/container.xml': strToU8(container),
        'OEBPS/content.opf': strToU8(opf),
        'OEBPS/ch1.xhtml': strToU8(ch1),
        'OEBPS/ch2.xhtml': strToU8(ch2),
      },
      { mtime: new Date('2026-01-01T00:00:00Z') },
    ),
  );
}

async function initFixtures() {
  await mkdir(SAMPLES_DIR, { recursive: true });
  await mkdir(RESULTS_DIR, { recursive: true });
  const files = [
    {
      id: 'chronicle-epub',
      file: 'chronicle.epub',
      ext: '.epub',
      content: buildSampleEpub(),
      targetLanguage: 'Simplified Chinese',
      holdoutUnitIndexes: [5],
      goldExcludedGroups: ['p.copyright'],
      goldGlossary: {
        'Dr. Lin Wei': ['林薇博士'],
        'Aether Core': ['以太核心'],
        'Obsidian Tower': ['黑曜塔'],
      },
    },
    {
      id: 'guide-md',
      file: 'guide.md',
      ext: '.md',
      content: Buffer.from(
        `---
title: Cache Engine Guide
---

# Cache Engine Overview

The **Aether Core** scheduler writes checkpoints to \`studio.sqlite\`.

See [Architecture](https://example.com/arch) for details about **Obsidian Tower**.

\`\`\`ts
export const keepUntouched = 'Aether Core';
\`\`\`
`,
        'utf8',
      ),
      targetLanguage: 'Simplified Chinese',
      holdoutUnitIndexes: [2],
      goldExcludedGroups: [],
      goldGlossary: {
        'Aether Core': ['以太核心'],
        'Obsidian Tower': ['黑曜塔'],
      },
    },
    {
      id: 'dialogue-srt',
      file: 'dialogue.srt',
      ext: '.srt',
      content: Buffer.from(
        `1
00:00:01,000 --> 00:00:03,500
Dr. Lin Wei, check the Aether Core.

2
00:00:04,000 --> 00:00:07,000
<i>Obsidian Tower</i> is losing power!
`,
        'utf8',
      ),
      targetLanguage: 'Simplified Chinese',
      holdoutUnitIndexes: [1],
      goldExcludedGroups: [],
      goldGlossary: {
        'Dr. Lin Wei': ['林薇博士'],
        'Aether Core': ['以太核心'],
        'Obsidian Tower': ['黑曜塔'],
      },
    },
    {
      id: 'notes-txt',
      file: 'notes.txt',
      ext: '.txt',
      content: Buffer.from(
        `Dr. Lin Wei logged three anomalies at Obsidian Tower.

Each anomaly correlated with Aether Core output spikes.

Final inspection confirmed Obsidian Tower remains stable.
`,
        'utf8',
      ),
      targetLanguage: 'Simplified Chinese',
      holdoutUnitIndexes: [2],
      goldExcludedGroups: [],
      goldGlossary: {
        'Dr. Lin Wei': ['林薇博士'],
        'Aether Core': ['以太核心'],
        'Obsidian Tower': ['黑曜塔'],
      },
    },
  ];

  const manifest = {
    version: 2,
    createdAt: '2026-12-12',
    samples: [],
  };
  for (const item of files) {
    const fullPath = path.join(SAMPLES_DIR, item.file);
    await writeFile(fullPath, item.content);
    manifest.samples.push({
      id: item.id,
      path: `eval/samples/${item.file}`,
      ext: item.ext,
      sha256: sha256(item.content),
      targetLanguage: item.targetLanguage,
      holdoutUnitIndexes: item.holdoutUnitIndexes,
      goldExcludedGroups: item.goldExcludedGroups,
      goldGlossary: item.goldGlossary,
    });
  }
  await writeFile(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

async function loadAndVerifyManifest(forceInit) {
  await mkdir(RESULTS_DIR, { recursive: true });
  if (forceInit || !existsSync(MANIFEST_PATH)) {
    return initFixtures();
  }
  const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8'));
  for (const sample of manifest.samples) {
    const buf = await readFile(path.join(ROOT, sample.path));
    const actual = sha256(buf);
    if (actual !== sample.sha256) {
      throw new Error(
        `Manifest hash mismatch for ${sample.path}: expected ${sample.sha256}, got ${actual}. Run with --init-fixtures to regenerate intentionally.`,
      );
    }
  }
  return manifest;
}

function startDeterministicMock(group) {
  let driftToggle = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const prompt = String(body.messages.at(-1).content);
    let content;
    if (prompt.includes('EXCERPTS:')) {
      content = JSON.stringify({
        styleGuide: {
          genre: 'Speculative Technical Chronicle',
          tone: 'Clear and literary',
          register: 'Standard Simplified Chinese',
          notes: [
            'Preserve inline markers and domain terminology consistently',
          ],
        },
        glossary: [
          {
            source: 'Dr. Lin Wei',
            translations: ['林薇博士'],
            strict: group === 'C',
          },
          {
            source: 'Aether Core',
            translations: ['以太核心'],
            strict: group === 'C',
          },
          {
            source: 'Obsidian Tower',
            translations: ['黑曜塔'],
            strict: group === 'C',
          },
          {
            source: 'Sentinel Array',
            translations: ['哨兵阵列'],
            strict: group === 'C',
          },
        ],
      });
    } else if (prompt.includes('CANDIDATES:')) {
      const candidates = JSON.parse(prompt.split('CANDIDATES:\n').at(-1));
      content = JSON.stringify({
        decisions: candidates.map((c) => ({
          key: c.key,
          action: c.key.includes('copyright') ? 'skip' : 'translate',
        })),
      });
    } else if (group === 'C' && prompt.includes('Detected issues to fix:')) {
      const seg = JSON.parse(prompt.split('INPUT_SEGMENT:\n').at(-1));
      const t = seg.text
        .replaceAll('Dr. Lin Wei', '林薇博士')
        .replaceAll('Aether Core', '以太核心')
        .replaceAll('Obsidian Tower', '黑曜塔')
        .replaceAll('Sentinel Array', '哨兵阵列');
      content = JSON.stringify({
        translations: [{ id: seg.id, text: `【译】${t}` }],
      });
    } else if (prompt.includes('INPUT_SEGMENTS:')) {
      const segments = JSON.parse(prompt.split('INPUT_SEGMENTS:\n').at(-1));
      const hasGlossary =
        prompt.includes('林薇博士') || prompt.includes('以太核心');
      content = JSON.stringify({
        translations: segments.map((s) => {
          let t = s.text;
          driftToggle++;
          const dr = hasGlossary
            ? '林薇博士'
            : driftToggle % 2 === 0
              ? '林薇医生'
              : '林薇博士';
          const forceDrift =
            (group === 'B' || group === 'C') && s.text.includes('drifting');
          const core = forceDrift
            ? '乙太内核'
            : hasGlossary
              ? '以太核心'
              : driftToggle % 2 === 0
                ? '乙太内核'
                : '以太核心';
          const tower = hasGlossary
            ? '黑曜塔'
            : driftToggle % 2 === 0
              ? '黑曜石之塔'
              : '黑曜塔';
          t = t
            .replaceAll('Dr. Lin Wei', dr)
            .replaceAll('Aether Core', core)
            .replaceAll('Obsidian Tower', tower)
            .replaceAll(
              'Sentinel Array',
              hasGlossary
                ? '哨兵阵列'
                : driftToggle % 2 === 0
                  ? '哨兵数组'
                  : '哨兵阵列',
            );
          return { id: s.id, text: `【译】${t}` };
        }),
      });
    } else {
      content = 'OK';
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        model: 'eval-mock-v1',
        choices: [{ finish_reason: 'stop', message: { content } }],
        usage: {
          prompt_tokens: Math.ceil(prompt.length / 3),
          completion_tokens: Math.ceil(content.length / 2),
        },
      }),
    );
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function countOccurrences(haystack, needle) {
  if (!needle) {
    return 0;
  }
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

function checkStructure(ext, outputBuf, sourceBuf) {
  if (ext === '.epub') {
    const files = unzipSync(outputBuf);
    const xhtmlEntries = Object.entries(files).filter(([name]) =>
      name.endsWith('.xhtml'),
    );
    if (!xhtmlEntries.length) {
      return false;
    }
    for (const [, data] of xhtmlEntries) {
      const $ = load(strFromU8(data), { xmlMode: true });
      const ids = new Set();
      let dup = false;
      $('[id]').each((_, el) => {
        const v = $(el).attr('id');
        if (ids.has(v)) {
          dup = true;
        }
        if (v) {
          ids.add(v);
        }
      });
      if (dup) {
        console.error('EPUB structure dup id:', [...ids]);
        return false;
      }
      let dangling = false;
      $('a[href^="#"]').each((_, el) => {
        const target = ($(el).attr('href') || '').slice(1);
        if (target && !ids.has(target)) {
          console.error('EPUB dangling href:', target, 'available:', [...ids]);
          dangling = true;
        }
      });
      if (dangling) {
        return false;
      }
    }
    return true;
  }
  const text = outputBuf.toString('utf8');
  if (ext === '.srt') {
    const blocks = text
      .replace(/\r\n/g, '\n')
      .trim()
      .split(/\n{2,}/)
      .filter(Boolean);
    if (!blocks.length) {
      return false;
    }
    const tsRe = /^\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}$/;
    for (let i = 0; i < blocks.length; i++) {
      const lines = blocks[i].split('\n');
      if (lines.length < 3) {
        return false;
      }
      if (Number(lines[0].trim()) !== i + 1) {
        return false;
      }
      if (!tsRe.test(lines[1].trim())) {
        return false;
      }
      const cueText = lines.slice(2).join('\n');
      if (!cueText.trim()) {
        return false;
      }
      if (
        countOccurrences(cueText, '<i>') !== countOccurrences(cueText, '</i>')
      ) {
        return false;
      }
    }
    return true;
  }
  if (ext === '.md') {
    const src = sourceBuf ? sourceBuf.toString('utf8') : '';
    const srcFences = src.match(/```[\s\S]*?```/g) || [];
    for (const fence of srcFences) {
      if (!text.includes(fence)) {
        return false;
      }
    }
    const srcFront = src.match(/^---\n[\s\S]*?\n---/);
    if (srcFront && !text.startsWith(srcFront[0])) {
      return false;
    }
    return (
      text.includes('https://example.com/arch') &&
      text.includes('`studio.sqlite`')
    );
  }
  return text.trim().length > 0;
}

function evaluateGlossary(goldUnits, results, goldGlossary) {
  let applicable = 0;
  let matched = 0;
  for (const unit of goldUnits) {
    const tr = results.get(unit.id) || '';
    for (const [term, acceptable] of Object.entries(goldGlossary)) {
      const srcCount = countOccurrences(unit.text, term);
      if (srcCount === 0) {
        continue;
      }
      applicable += srcCount;
      if (!tr) {
        continue;
      }
      const trCount = acceptable.reduce(
        (sum, cand) => sum + countOccurrences(tr, cand),
        0,
      );
      matched += Math.min(srcCount, trCount);
    }
  }
  return { applicable, matched, rate: applicable ? matched / applicable : 1 };
}

function gitMetadata() {
  let commit = 'unknown';
  let dirty = false;
  try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: ROOT,
    })
      .toString('utf8')
      .trim();
    dirty =
      execFileSync('git', ['status', '--porcelain'], { cwd: ROOT })
        .toString('utf8')
        .trim().length > 0;
  } catch {}
  return { commit, dirty };
}

async function main() {
  const args = process.argv.slice(2);
  const group = args.includes('--group')
    ? args[args.indexOf('--group') + 1]
    : 'A';
  const forceInit = args.includes('--init-fixtures');
  const updateBaseline = args.includes('--update-baseline');
  const manifest = await loadAndVerifyManifest(forceInit);
  const liveUrl = process.env.EVAL_API_URL || '';
  const liveKey = process.env.EVAL_API_KEY || '';
  const liveModel = process.env.EVAL_MODEL || 'eval-mock-v1';
  const mock = liveUrl ? null : await startDeterministicMock(group);
  const apiUrl = liveUrl || mock.url;
  const workDir = await mkdtemp(path.join(tmpdir(), 'bbm-eval-'));
  const store = new Store(workDir);
  const git = gitMetadata();

  const sampleReports = [];
  try {
    for (const sample of manifest.samples) {
      const sourceBuf = await readFile(path.join(ROOT, sample.path));
      const doc = parseDocument(sourceBuf, sample.ext);
      const id = randomUUID();
      await mkdir(store.taskDir(id), { recursive: true });
      await writeFile(store.sourcePath(id), sourceBuf);
      const runConfig = {
        provider: {
          kind: process.env.EVAL_PROVIDER_KIND || 'openai',
          baseUrl: apiUrl,
          model: liveModel,
          binary: '',
        },
        language: sample.targetLanguage,
        bilingual: true,
        trial: false,
        classify: true,
        context: true,
        prompt: '',
        glossary: '',
        workflow: group === 'B' || group === 'C',
      };
      store.create(id, path.basename(sample.path), sample.ext, runConfig);
      const t0 = Date.now();
      await runTask(store, id, liveKey, new AbortController().signal);
      if (group === 'B' || group === 'C') {
        const wf = store.getWorkflowState(id);
        if (wf?.candidatePlan) {
          approveWorkflowPlan(
            store,
            id,
            {
              planVersion: wf.planVersion,
              styleGuide: wf.candidatePlan.styleGuide,
              glossary: wf.candidatePlan.glossary.map((g) => ({
                ...g,
                strict: group === 'C',
              })),
            },
            sourceBuf,
          );
          await runTask(store, id, liveKey, new AbortController().signal);
        }
      }
      const elapsedMs = Date.now() - t0;
      const task = store.get(id);
      const decisions = store.decisions(id);
      const goldExcluded = new Set(sample.goldExcludedGroups || []);
      const goldUnits = doc.units.filter(
        (u) => !u.group || !goldExcluded.has(u.group),
      );
      const excludedUnits = doc.units.filter(
        (u) => u.group && decisions.get(u.group) === 'skip',
      );
      const results = store.results(id);
      const unitStates = store.unitStates(id);
      const stripM = (s) => s.replace(/⟦BBM\d+⟧/g, '');
      const goldTotalChars = goldUnits.reduce(
        (n, u) => n + stripM(u.text).length,
        0,
      );
      const excludedChars = excludedUnits.reduce(
        (n, u) => n + stripM(u.text).length,
        0,
      );
      const translatedChars = goldUnits
        .filter(
          (u) =>
            results.has(u.id) &&
            unitStates.get(u.id)?.disposition !== 'source_preserved' &&
            unitStates.get(u.id)?.disposition !== 'skipped_refusal',
        )
        .reduce((n, u) => n + stripM(u.text).length, 0);
      const glossary = evaluateGlossary(
        goldUnits,
        results,
        sample.goldGlossary,
      );
      const outputBuf = task?.hasOutput
        ? await readFile(store.outputPath(id))
        : Buffer.alloc(0);
      const summary = store.summarizeModelCalls(id);
      const totalTokens =
        summary.reportedInputTokens +
        summary.reportedOutputTokens +
        summary.estimatedInputTokens +
        summary.estimatedOutputTokens;
      sampleReports.push({
        id: sample.id,
        ext: sample.ext,
        sha256: sample.sha256,
        status: task?.status,
        goldUnits: goldUnits.length,
        translatedChars,
        goldTotalChars,
        excludedChars,
        actualCoverage: goldTotalChars ? translatedChars / goldTotalChars : 0,
        sourcePreservedCount: task?.sourcePreservedCount ?? 0,
        glossary,
        structurePass: task?.hasOutput
          ? checkStructure(sample.ext, outputBuf, sourceBuf)
          : false,
        calls: summary,
        tokensPer10kChars: goldTotalChars
          ? Math.round((totalTokens / goldTotalChars) * 10000)
          : 0,
        elapsedMs,
      });
    }
  } finally {
    store.close();
    await mock?.close();
    await rm(workDir, { recursive: true, force: true });
  }

  const runDate = new Date().toISOString();
  const stamp = runDate.replace(/[:.]/g, '-');
  const report = {
    group,
    mode: liveUrl ? 'live' : 'mock',
    model: liveModel,
    nodeVersion: process.version,
    gitCommit: git.commit,
    gitDirty: git.dirty,
    manifestVersion: manifest.version,
    runDate,
    samples: sampleReports,
    aggregate: {
      sampleCount: sampleReports.length,
      allStructurePass: sampleReports.every((s) => s.structurePass),
      avgCoverage:
        sampleReports.reduce((n, s) => n + s.actualCoverage, 0) /
        sampleReports.length,
      avgGlossaryConsistency:
        sampleReports.reduce((n, s) => n + s.glossary.rate, 0) /
        sampleReports.length,
      totalCalls: sampleReports.reduce((n, s) => n + s.calls.totalCalls, 0),
    },
  };
  const archiveFile = path.join(RESULTS_DIR, `run-${group}-${stamp}.json`);
  await writeFile(archiveFile, JSON.stringify(report, null, 2) + '\n');
  const baselineFile = path.join(RESULTS_DIR, `baseline-${group}.json`);
  if (updateBaseline || !existsSync(baselineFile)) {
    await writeFile(baselineFile, JSON.stringify(report, null, 2) + '\n');
  }
  console.log(JSON.stringify(report.aggregate, null, 2));
}

await main();
