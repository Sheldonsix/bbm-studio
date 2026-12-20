import type { ProviderConfig, RunConfig } from './types.js';

export const PRESETS = [
  {
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai',
    baseUrl: 'https://api.openai.com/v1',
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    kind: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    kind: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    kind: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
  },
  {
    id: 'gemini',
    name: 'Gemini（兼容接口）',
    kind: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  },
  {
    id: 'qwen',
    name: '通义千问（兼容接口）',
    kind: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  },
  {
    id: 'ollama',
    name: 'Ollama',
    kind: 'openai',
    baseUrl: 'http://localhost:11434/v1',
  },
  { id: 'custom', name: '自定义 API', kind: 'openai', baseUrl: '' },
] as const;

function text(
  value: unknown,
  name: string,
  max: number,
  fallback = '',
): string {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) {
    throw new Error(`${name}格式不正确或过长`);
  }
  return value.trim();
}
function flag(value: unknown, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'boolean') {
    throw new Error('开关参数必须为布尔值');
  }
  return value;
}
export function optionalPositiveInt(
  value: unknown,
  name: string,
  max: number,
): number | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num) || num < 1 || num > max) {
    throw new Error(`${name}必须是 1 到 ${max} 之间的整数`);
  }
  return num;
}
export function providerConfig(input: unknown): ProviderConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('请配置翻译来源');
  }
  const p = input as Record<string, unknown>;
  if (!['openai', 'anthropic', 'codex', 'agy'].includes(String(p.kind))) {
    throw new Error('不支持的翻译来源');
  }
  const kind = p.kind as ProviderConfig['kind'];
  let baseUrl = text(p.baseUrl, 'API 地址', 2000);
  const model = text(p.model, '模型', 200);
  const binary = text(p.binary, '程序路径', 4000) || kind;
  if (kind === 'openai' || kind === 'anthropic') {
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      throw new Error('请填写完整的 API 地址');
    }
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error('API 地址只能使用 HTTP/HTTPS，不能包含凭据、查询或片段');
    }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol === 'http:' && !local) {
      throw new Error('远程 API 请使用 HTTPS 地址');
    }
    baseUrl = baseUrl
      .replace(/\/+$/, '')
      .replace(/\/(chat\/completions|messages)$/, '');
    if (kind === 'anthropic') {
      baseUrl = baseUrl.replace(/\/v1$/, '');
    }
    if (!model) {
      throw new Error('请填写提供商支持的模型 ID');
    }
  }
  return { kind, baseUrl, model, binary };
}
export function runConfig(input: unknown): RunConfig {
  if (!input || typeof input !== 'object') {
    throw new Error('翻译配置无效');
  }
  const p = input as Record<string, unknown>;
  const language = text(p.language, '目标语言', 100);
  if (!language) {
    throw new Error('请选择目标语言');
  }
  const callLimit = optionalPositiveInt(p.callLimit, '调用上限', 100000);
  const softTokenLimit = optionalPositiveInt(
    p.softTokenLimit,
    '软用量阈值',
    1000000000,
  );
  const workflow = flag(p.workflow, false);
  return {
    provider: providerConfig(p.provider),
    language,
    bilingual: flag(p.bilingual, true),
    trial: flag(p.trial, false),
    classify: flag(p.classify, true),
    context: flag(p.context, true),
    prompt: text(p.prompt, '风格要求', 8000),
    glossary: text(p.glossary, '术语表', 16000),
    workflow,
    chapterReview: workflow && flag(p.chapterReview, false),
    ...(callLimit !== undefined ? { callLimit } : {}),
    ...(softTokenLimit !== undefined ? { softTokenLimit } : {}),
  };
}
export function apiKey(input: unknown): string {
  return text(input, 'API 密钥', 8000);
}
