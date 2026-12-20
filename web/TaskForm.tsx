import type { FormEvent, RefObject } from 'react';
import { tw, buttons } from './twind';
import { languages, type FormState, type Preset } from './types';

export function TaskForm({
  form,
  presets,
  file,
  fileSize,
  disabled,
  submitting,
  checking,
  revealed,
  dragging,
  connection,
  submitError,
  fileInput,
  submitErrorRef,
  onUpdate,
  onChangeSource,
  onChangePreset,
  onChooseFile,
  onClearFile,
  onToggleReveal,
  onSetDragging,
  onTestConnection,
  onSubmit,
}: {
  form: FormState;
  presets: Preset[];
  file?: File;
  fileSize: string;
  disabled: boolean;
  submitting: boolean;
  checking: boolean;
  revealed: boolean;
  dragging: boolean;
  connection: { message: string; status: string };
  submitError: string;
  fileInput: RefObject<HTMLInputElement | null>;
  submitErrorRef: RefObject<HTMLParagraphElement | null>;
  onUpdate: <K extends keyof FormState>(key: K, value: FormState[K]) => void;
  onChangeSource: (source: FormState['source']) => void;
  onChangePreset: (id: string) => void;
  onChooseFile: (next?: File) => void;
  onClearFile: () => void;
  onToggleReveal: () => void;
  onSetDragging: (v: boolean) => void;
  onTestConnection: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const local = form.source !== 'api';
  return (
    <section
      className={tw(
        'rounded-xl border border-line bg-paper shadow-[0_3px_7px_#283a2001]',
      )}
      aria-labelledby="new-title"
    >
      <div
        className={tw(
          'flex items-center justify-between border-b border-line px-5 py-[18px] desktop:px-[25px] desktop:pt-5 desktop:pb-[17px]',
        )}
      >
        <h2 id="new-title">新建翻译</h2>
        <span className={tw('text-[12px] text-muted')}>从这里开始</span>
      </div>
      <form id="translation-form" onSubmit={onSubmit}>
        <fieldset disabled={disabled}>
          <legend>
            <span
              className={tw(
                'inline-flex h-[25px] w-[25px] items-center justify-center rounded-full border border-[#dce4d8] font-serif text-[13px] text-muted',
              )}
            >
              01
            </span>{' '}
            选择文件
          </legend>
          <label
            className={tw(
              `relative m-0 flex min-h-[155px] cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed p-[18px] text-center sm:min-h-[164px] hover:bg-[#edf3e5] hover:border-[#65855c] focus-within:outline focus-within:outline-[3px] focus-within:outline-[#90b6a2] focus-within:outline-offset-[3px] [&_input]:absolute [&_input]:inset-0 [&_input]:h-full [&_input]:w-full [&_input]:cursor-pointer [&_input]:opacity-0 [&_strong]:max-w-full [&_strong]:break-words [&_strong]:text-xs [&_strong]:font-medium [&>span:not(:first-of-type)]:mt-[2px] [&>span:not(:first-of-type)]:text-[12px] [&>span:not(:first-of-type)]:text-muted [&_small]:mt-3 [&_small]:text-[12px] [&_small]:font-normal [&_small]:text-muted ${dragging ? 'bg-[#edf3e5] border-[#65855c]' : 'bg-[#f7f9f0] border-[#bdcbb5]'}`,
            )}
            id="dropzone"
            onDragOver={(event) => {
              event.preventDefault();
              onSetDragging(true);
            }}
            onDragLeave={() => onSetDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              onSetDragging(false);
              if (!disabled) {
                onChooseFile(event.dataTransfer.files[0]);
              }
            }}
          >
            <input
              id="file"
              ref={fileInput}
              type="file"
              accept=".epub,.txt,.md,.markdown,.srt"
              aria-label="选择要翻译的文件"
              aria-describedby={
                submitError && !file ? 'submit-error' : undefined
              }
              onChange={(event) => onChooseFile(event.target.files?.[0])}
            />
            <span
              className={tw(
                'mb-[11px] rounded-[7px] border border-[#dce4d0] bg-[#e9eee0] px-3 py-[7px] text-[23px] leading-none text-muted',
              )}
              aria-hidden="true"
            >
              ↥
            </span>
            <strong id="file-title">{file?.name || '把文件拖到这里'}</strong>
            <span id="file-description">
              {file ? `${fileSize} · 点击更换文件` : '或点击选择文件'}
            </span>
            <small>EPUB、TXT、Markdown、SRT · 最大 80 MB</small>
          </label>
          {file && (
            <button
              type="button"
              className={tw(
                `${buttons.base} ${buttons.secondary} ${buttons.small} mt-2`,
              )}
              onClick={onClearFile}
            >
              清除文件
            </button>
          )}
        </fieldset>
        <fieldset disabled={disabled}>
          <legend>
            <span
              className={tw(
                'inline-flex h-[25px] w-[25px] items-center justify-center rounded-full border border-[#dce4d8] font-serif text-[13px] text-muted',
              )}
            >
              02
            </span>{' '}
            翻译来源
          </legend>
          <label htmlFor="source">使用哪种方式</label>
          <select
            id="source"
            value={form.source}
            onChange={(event) =>
              onChangeSource(event.target.value as FormState['source'])
            }
          >
            <option value="codex">本地 Codex</option>
            <option value="agy">本地 agy / Antigravity</option>
            <option value="api">API 提供商</option>
          </select>
          <div id="local-fields" hidden={!local}>
            <label htmlFor="binary">程序路径</label>
            <input
              id="binary"
              type="text"
              value={form.binary}
              onChange={(event) => onUpdate('binary', event.target.value)}
              placeholder={
                form.source === 'agy'
                  ? 'agy 或 /home/用户名/.../agy'
                  : 'codex 或 /home/用户名/.../codex'
              }
              spellCheck={false}
            />
            <p
              className={tw(
                'mt-[7px] mb-0 text-[12px] leading-[1.6] text-muted',
              )}
            >
              后端运行在 WSL 时，请填写 WSL 内的 codex / agy 命令或 Linux
              路径，勿填 Windows 路径。程序需已登录，填写后可检测连接。
            </p>
          </div>
          <div id="api-fields" hidden={local}>
            <label htmlFor="preset">提供商</label>
            <select
              id="preset"
              value={form.preset}
              onChange={(event) => onChangePreset(event.target.value)}
            >
              {presets.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.name}
                </option>
              ))}
            </select>
            <div className={tw('grid grid-cols-2 gap-[13px] [&>div]:min-w-0')}>
              <div>
                <label htmlFor="protocol">API 协议</label>
                <select
                  id="protocol"
                  value={form.protocol}
                  onChange={(event) =>
                    onUpdate(
                      'protocol',
                      event.target.value as FormState['protocol'],
                    )
                  }
                >
                  <option value="openai">OpenAI 兼容</option>
                  <option value="anthropic">Anthropic</option>
                </select>
              </div>
              <div>
                <label htmlFor="key">API 密钥</label>
                <div
                  className={tw(
                    'relative [&_input]:pr-[45px] [&_button]:absolute [&_button]:right-[7px] [&_button]:top-[10px] [&_button]:border-0 [&_button]:bg-transparent [&_button]:p-[3px] [&_button]:text-[12px] [&_button]:text-muted',
                  )}
                >
                  <input
                    id="key"
                    type={revealed ? 'text' : 'password'}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="sk-…"
                    value={form.apiKey}
                    onChange={(event) => onUpdate('apiKey', event.target.value)}
                  />
                  <button
                    id="show-key"
                    type="button"
                    aria-label={`${revealed ? '隐藏' : '显示'} API 密钥`}
                    onClick={onToggleReveal}
                  >
                    {revealed ? '隐藏' : '显示'}
                  </button>
                </div>
              </div>
            </div>
            <label htmlFor="base-url">API 地址</label>
            <input
              id="base-url"
              type="url"
              spellCheck={false}
              placeholder="https://api.example.com/v1"
              required={!local}
              value={form.baseUrl}
              onChange={(event) => onUpdate('baseUrl', event.target.value)}
            />
            <p
              className={tw(
                'mt-[7px] mb-0 text-[12px] leading-[1.6] text-muted',
              )}
            >
              密钥仅本次使用，退出程序后清除。
            </p>
          </div>
          <label htmlFor="model">
            模型{' '}
            <span
              id="model-hint"
              className={tw('ml-1 text-[12px] font-normal text-muted')}
            >
              {local ? '可选，留空使用程序默认值' : '填写提供商支持的模型 ID'}
            </span>
          </label>
          <input
            id="model"
            type="text"
            spellCheck={false}
            placeholder={
              local ? '可选，留空使用默认模型' : '从提供商控制台复制模型 ID'
            }
            required={!local}
            aria-describedby={local ? 'model-hint' : 'model-help'}
            value={form.model}
            onChange={(event) => onUpdate('model', event.target.value)}
          />
          {!local && (
            <p className={tw('mt-2 text-[12px] text-muted')} id="model-help">
              模型 ID
              可在提供商控制台或模型列表中找到。切换提供商后请重新填写；自定义接口请向服务提供者确认。
            </p>
          )}
          <div className={tw('mt-[13px] flex items-center gap-[10px]')}>
            <button
              id="test-connection"
              type="button"
              className={tw(
                `${buttons.base} ${buttons.secondary} ${buttons.small}`,
              )}
              disabled={checking}
              onClick={onTestConnection}
            >
              检测连接
            </button>
            <span
              id="connection-status"
              role="status"
              className={tw(
                `text-[12px] leading-[1.5] ${connection.status === 'success' ? 'text-[#3e7b4d]' : connection.status === 'error' ? 'text-[#8b402b]' : 'text-muted'}`,
              )}
            >
              {connection.message}
            </span>
          </div>
        </fieldset>
        <fieldset disabled={disabled}>
          <legend>
            <span
              className={tw(
                'inline-flex h-[25px] w-[25px] items-center justify-center rounded-full border border-[#dce4d8] font-serif text-[13px] text-muted',
              )}
            >
              03
            </span>{' '}
            翻译偏好
          </legend>
          <div className={tw('grid grid-cols-2 gap-[13px] [&>div]:min-w-0')}>
            <div>
              <label htmlFor="language">目标语言</label>
              <select
                id="language"
                value={form.language}
                onChange={(event) => onUpdate('language', event.target.value)}
              >
                {languages.map((language) => (
                  <option key={language}>{language}</option>
                ))}
                <option value="custom">其他语言…</option>
              </select>
            </div>
            <div>
              <label htmlFor="output-mode">输出方式</label>
              <select
                id="output-mode"
                value={form.bilingual ? 'bilingual' : 'translation'}
                onChange={(event) =>
                  onUpdate('bilingual', event.target.value === 'bilingual')
                }
              >
                <option value="bilingual">原文 + 译文</option>
                <option value="translation">仅译文</option>
              </select>
            </div>
          </div>
          <input
            id="custom-language"
            type="text"
            placeholder="输入目标语言名称或语言代码"
            aria-label="自定义目标语言"
            hidden={form.language !== 'custom'}
            value={form.customLanguage}
            onChange={(event) => onUpdate('customLanguage', event.target.value)}
          />
          <details
            data-testid="advanced"
            className={tw(
              'mt-[18px] border-t border-[#eceee4] pt-[14px] [&_summary]:flex [&_summary]:cursor-pointer [&_summary]:list-none [&_summary]:items-center [&_summary]:gap-[10px] [&_summary]:text-[12px] [&_summary]:text-muted [&_summary]:before:text-[17px] [&_summary]:before:content-["+"] [&[open]_summary]:before:content-["−"] [&_summary_span]:ml-auto [&_summary_span]:text-[12px] [&_summary_span]:text-muted',
            )}
          >
            <summary>
              高级设置 <span>策略工作流、上下文与术语</span>
            </summary>
            <div className={tw('pt-[5px]')}>
              <label
                className={tw(
                  'my-4 flex cursor-pointer items-start gap-[9px] text-[12px] font-normal [&_input]:mt-[3px] [&_input]:h-[14px] [&_input]:min-h-0 [&_input]:w-[14px] [&_input]:shrink-0 [&_input]:p-0 [&_input]:accent-green [&_small]:mt-[2px] [&_small]:block [&_small]:text-[12px] [&_small]:text-muted',
                )}
              >
                <input
                  id="workflow"
                  type="checkbox"
                  checked={form.workflow}
                  onChange={(event) =>
                    onUpdate('workflow', event.target.checked)
                  }
                />
                <span>
                  开启预读策略确认工作流（HITL）
                  <small>
                    先提取风格指南与术语表并生成样章，经你审阅确认后再全量翻译与规则质检。
                  </small>
                </span>
              </label>
              {form.workflow && (
                <div className={tw('mb-3')}>
                  <label
                    className={tw(
                      'my-3 flex cursor-pointer items-start gap-[9px] text-[12px] font-normal [&_input]:mt-[3px] [&_input]:h-[14px] [&_input]:min-h-0 [&_input]:w-[14px] [&_input]:shrink-0 [&_input]:p-0 [&_input]:accent-green [&_small]:mt-[2px] [&_small]:block [&_small]:text-[12px] [&_small]:text-muted',
                    )}
                  >
                    <input
                      id="chapter-review"
                      type="checkbox"
                      checked={form.chapterReview}
                      onChange={(event) =>
                        onUpdate('chapterReview', event.target.checked)
                      }
                    />
                    <span>
                      章末 LLM 审校（全自动修订）
                      <small>
                        每章译完后检查漏译、误译与跨章术语，通过本地校验后自动修订并沉淀摘要给下一章（试译模式自动跳过）。
                      </small>
                    </span>
                  </label>
                  <label htmlFor="call-limit">
                    模型调用上限{' '}
                    <span
                      className={tw('ml-1 text-[12px] font-normal text-muted')}
                    >
                      可选，留空不限制
                    </span>
                  </label>
                  <input
                    id="call-limit"
                    type="number"
                    min={1}
                    step={1}
                    placeholder="例如：100"
                    value={form.callLimit}
                    onChange={(event) =>
                      onUpdate('callLimit', event.target.value)
                    }
                  />
                </div>
              )}
              <label
                className={tw(
                  'my-4 flex cursor-pointer items-start gap-[9px] text-[12px] font-normal [&_input]:mt-[3px] [&_input]:h-[14px] [&_input]:min-h-0 [&_input]:w-[14px] [&_input]:shrink-0 [&_input]:p-0 [&_input]:accent-green [&_small]:mt-[2px] [&_small]:block [&_small]:text-[12px] [&_small]:text-muted',
                )}
              >
                <input
                  id="classify"
                  type="checkbox"
                  checked={form.classify}
                  onChange={(event) =>
                    onUpdate('classify', event.target.checked)
                  }
                />
                <span>
                  自动识别 EPUB 正文
                  <small>识别出版信息与机械性内容，分类会使用模型额度。</small>
                </span>
              </label>
              <label
                className={tw(
                  'my-4 flex cursor-pointer items-start gap-[9px] text-[12px] font-normal [&_input]:mt-[3px] [&_input]:h-[14px] [&_input]:min-h-0 [&_input]:w-[14px] [&_input]:shrink-0 [&_input]:p-0 [&_input]:accent-green [&_small]:mt-[2px] [&_small]:block [&_small]:text-[12px] [&_small]:text-muted',
                )}
              >
                <input
                  id="context"
                  type="checkbox"
                  checked={form.context}
                  onChange={(event) =>
                    onUpdate('context', event.target.checked)
                  }
                />
                <span>
                  在请求中附带前文
                  <small>帮助统一用词；本地程序也会保留自身会话。</small>
                </span>
              </label>
              <label htmlFor="glossary">
                术语表{' '}
                <span className={tw('ml-1 text-[12px] font-normal text-muted')}>
                  可选
                </span>
              </label>
              <textarea
                id="glossary"
                rows={3}
                placeholder={'每行一条，例如：\nmachine learning = 机器学习'}
                value={form.glossary}
                onChange={(event) => onUpdate('glossary', event.target.value)}
              />
              <label htmlFor="prompt">
                翻译风格{' '}
                <span className={tw('ml-1 text-[12px] font-normal text-muted')}>
                  可选
                </span>
              </label>
              <textarea
                id="prompt"
                rows={3}
                placeholder="例如：语言自然流畅，保留作者的幽默感。"
                value={form.prompt}
                onChange={(event) => onUpdate('prompt', event.target.value)}
              />
            </div>
          </details>
        </fieldset>
        <p
          id="submit-error"
          ref={submitErrorRef}
          role="alert"
          tabIndex={-1}
          hidden={!submitError}
          className={tw(
            'mx-5 mt-4 mb-0 rounded-lg border border-[#a35c43] bg-[#fbefe7] p-3 text-sm text-[#8b402b] focus:outline focus:outline-2 focus:outline-offset-2 focus:outline-[#517b62]',
          )}
        >
          {submitError}
        </p>
        <div
          className={tw(
            'grid grid-cols-2 gap-2 px-5 pt-[21px] desktop:gap-3 desktop:px-[25px]',
          )}
        >
          <button
            className={tw(`${buttons.base} ${buttons.secondary}`)}
            id="trial"
            type="submit"
            value="trial"
            disabled={disabled || submitting}
          >
            先试译 5 个片段
          </button>
          <button
            className={tw(`${buttons.base} ${buttons.primary}`)}
            id="translate"
            type="submit"
            value="full"
            disabled={disabled || submitting}
          >
            {submitting ? '正在提交…' : '开始翻译'}{' '}
            <span aria-hidden="true">↗</span>
          </button>
        </div>
        <p
          className={tw(
            'mx-[25px] mt-3 mb-[21px] text-center text-[12px] text-muted',
          )}
        >
          书籍由本机处理；待译正文会发送给你选择的模型服务。
        </p>
      </form>
    </section>
  );
}
