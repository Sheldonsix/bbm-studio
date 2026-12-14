import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, chmod, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createTranslator, ESTIMATOR_VERSION } from '../src/providers.js';
import type { CallFinishEvent } from '../src/types.js';
import { baseConfig, mockApi, tempDir } from './helpers.js';

test('Anthropic transport uses its own headers, handles thinking blocks and parses text', async () => {
  const api = await mockApi({ anthropic: true });
  const config = {
    ...baseConfig(api.url).provider,
    kind: 'anthropic' as const,
    baseUrl: api.url.replace('/v1', ''),
  };
  const translator = await createTranslator(
    config,
    'anthropic-secret',
    new AbortController().signal,
  );
  try {
    assert.equal(await translator.ask('Test', 'System'), 'OK');
    assert.equal(api.calls[0].headers['x-api-key'], 'anthropic-secret');
    assert.equal(api.calls[0].headers.authorization, undefined);
    assert.equal(api.calls[0].body.system, 'System');
  } finally {
    await translator.close();
    await api.close();
  }
});

async function mockBinary(kind: 'codex' | 'agy') {
  const temp = await tempDir();
  const file = path.join(temp.dir, kind),
    log = path.join(temp.dir, 'args.json');
  const source = `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({args:process.argv.slice(2),cwd:process.cwd()}));
const kind=${JSON.stringify(kind)};
{
 const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');
 readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line); if(m.id===undefined) return;
 let result={};
 if(m.method==='initialize') result=kind==='agy'?{protocolVersion:1}:{};
 if(m.method==='config/read') {const flags=process.argv.slice(2); const features={}; for(let i=0;i<flags.length;i++)if(flags[i]==='--disable')features[flags[i+1]]=false; result={config:{features,mcp_servers:{}}};}
 if(m.method==='mcpServerStatus/list')result={data:[]};
 if(m.method==='account/read')result={account:{type:'chatgpt'}};
 if(m.method==='thread/start')result={thread:{id:'t1'}};
 if(m.method==='turn/start') {send({method:'turn/completed',params:{threadId:'t1',turn:{id:'turn1',status:'completed',items:[{type:'agentMessage',text:'mock translation'}]}}}); result={turn:{id:'turn1'}};}
 if(m.method==='session/new')result={sessionId:'s1',configOptions:[]};
 if(m.method==='session/prompt'){send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'mock translation'}}}}); result={stopReason:'end_turn'};}
 send({jsonrpc:'2.0',id:m.id,result});
 });
}
`;
  await writeFile(file, source);
  await chmod(file, 0o755);
  return { ...temp, file, log };
}
for (const kind of ['codex', 'agy'] as const) {
  test(
    `${kind} subprocess adapter handles protocol and restricts tool access`,
    { skip: process.platform === 'win32' },
    async () => {
      const binary = await mockBinary(kind);
      const finished: CallFinishEvent[] = [];
      const translator = await createTranslator(
        { kind, binary: binary.file, baseUrl: '', model: '' },
        '',
        new AbortController().signal,
        () => {},
        {
          onStart: () => 1,
          onFinish: (_id, event) => finished.push(event),
        },
      );
      try {
        assert.equal(
          await translator.ask('Translate this', 'No tools'),
          'mock translation',
        );
        assert.equal(finished.length, 1);
        assert.equal(finished[0].usageSource, 'estimated');
        assert.equal(finished[0].estimatorVersion, ESTIMATOR_VERSION);
        assert.equal(finished[0].model, kind);
        const { args, cwd } = JSON.parse(await readFile(binary.log, 'utf8'));
        assert(cwd.includes('bbm-studio-'));
        assert.notEqual(cwd, process.cwd());
        if (kind === 'codex') {
          assert(args.includes('--disable'));
          assert(args.includes('shell_tool'));
          assert(args.includes('hooks'));
        }
        if (kind === 'agy') {
          assert(args.includes('--sandbox'));
          assert(args.includes('--include-default-customizations=false'));
        }
      } finally {
        await translator.close();
        await binary.cleanup();
      }
    },
  );
}

test('missing local executable fails promptly and does not leave a pending handshake', async () => {
  await assert.rejects(
    createTranslator(
      { kind: 'agy', binary: '/no/such/program', baseUrl: '', model: '' },
      '',
      new AbortController().signal,
    ),
    /无法启动|退出/,
  );
});
