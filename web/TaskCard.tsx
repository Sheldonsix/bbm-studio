import { tw, buttons } from './twind';
import type { Task } from '../src/types';

export type TaskAction =
  | 'stop'
  | 'resume'
  | 'full'
  | 'download'
  | 'delete'
  | 'configure'
  | 'review'
  | 'report';

const states = {
  queued: '等待中',
  running: '翻译中',
  paused: '已停止',
  waiting_for_user: '待确认',
  failed: '遇到问题',
  completed: '已完成',
};
const providers = {
  codex: 'Codex',
  agy: 'agy',
  openai: 'API',
  anthropic: 'Anthropic',
};
const clean = (text: string) => text.replace(/⟦BBM\d+⟧/g, '');

export function TaskCard({
  task,
  disabled,
  onAction,
}: {
  task: Task;
  disabled: boolean;
  onAction: (command: TaskAction, task: Task) => void;
}) {
  function action(
    label: string,
    command: TaskAction,
    style: 'primary' | 'secondary' = 'secondary',
  ) {
    return (
      <button
        type="button"
        className={tw(
          `${buttons.base} ${buttons.small} ${buttons[style]} ${command === 'delete' ? 'ml-auto' : ''}`,
        )}
        aria-label={`${label}：${task.name}`}
        disabled={disabled}
        onClick={() => onAction(command, task)}
      >
        {label}
      </button>
    );
  }

  const summary = task.callSummary;
  const reportedTokens =
    (summary?.reportedInputTokens ?? 0) + (summary?.reportedOutputTokens ?? 0);
  const estimatedTokens =
    (summary?.estimatedInputTokens ?? 0) +
    (summary?.estimatedOutputTokens ?? 0);
  const totalTokens = reportedTokens + estimatedTokens;
  const isLocalCli = ['codex', 'agy'].includes(task.config.provider.kind);
  const hasEstimated = estimatedTokens > 0 || (isLocalCli && totalTokens > 0);

  const badgeStyle =
    task.status === 'completed'
      ? 'bg-[#e2efe3] text-[#3d7950]'
      : task.status === 'running'
        ? 'bg-[#e6eedc] text-muted'
        : task.status === 'waiting_for_user'
          ? 'bg-[#f6eedc] text-[#7c5b1f]'
          : task.status === 'failed'
            ? 'bg-[#faede6] text-[#8b402b]'
            : 'bg-[#f0f2e9] text-muted';

  return (
    <article
      data-testid="task-card"
      className={tw(
        'mb-4 overflow-hidden rounded-[10px] border border-line bg-paper px-4 py-[17px] tablet:px-[21px] tablet:py-5',
      )}
    >
      <div className={tw('flex items-start gap-[9px] tablet:gap-3')}>
        <span
          className={tw(
            'min-w-[31px] rounded-[5px] border border-[#dfe6d4] bg-[#edf1e5] px-[5px] py-[10px] text-center text-[12px] tracking-[.5px] text-muted tablet:min-w-[39px] tablet:text-[12px]',
          )}
        >
          {task.ext.slice(1).toUpperCase()}
        </span>
        <div className={tw('min-w-0 flex-1')}>
          <h3
            className={tw(
              'm-0 break-words text-[12px] font-semibold tablet:text-xs',
            )}
          >
            {task.name}
          </h3>
          <div className={tw('mt-1 text-[12px] text-muted')}>
            {providers[task.config.provider.kind]} · {task.config.language} ·{' '}
            {task.config.bilingual ? '双语' : '仅译文'}
            {task.config.trial ? ' · 试译' : ''}
            {task.config.workflow ? ' · 策略工作流' : ''}
            {task.config.workflow &&
            task.config.chapterReview &&
            !task.config.trial
              ? ' · 章末审校'
              : ''}
            <div className={tw('mt-1 [overflow-wrap:anywhere]')}>
              模型：{task.config.provider.model || '程序默认模型'}
              {['openai', 'anthropic'].includes(task.config.provider.kind) && (
                <> · {task.config.provider.baseUrl}</>
              )}
            </div>
            {summary && summary.totalCalls > 0 && (
              <div
                data-testid="task-usage"
                className={tw('mt-1 text-[12px] text-muted')}
              >
                调用 {summary.totalCalls} 次
                {totalTokens > 0
                  ? ` · 约 ${totalTokens.toLocaleString()} tokens${hasEstimated ? '（估算用量）' : ''}${(summary.unknownUsageCalls ?? 0) > 0 ? `（另有 ${summary.unknownUsageCalls} 次未知）` : ''}`
                  : (summary.unknownUsageCalls ?? 0) > 0
                    ? ` · 用量未知（${summary.unknownUsageCalls} 次）`
                    : ''}
              </div>
            )}
          </div>
        </div>
        <span
          data-testid="task-status"
          data-status={task.status}
          className={tw(
            `whitespace-nowrap rounded-full px-2 py-[3px] text-[12px] ${badgeStyle}`,
          )}
        >
          {states[task.status]}
        </span>
      </div>
      <div
        className={tw(
          'mt-[17px] flex justify-between gap-[10px] text-[12px] text-muted [&>span:first-child]:min-w-0 [&>span:first-child]:break-words [&>span:last-child]:whitespace-nowrap',
        )}
      >
        <span>{task.stage}</span>
        <span>
          {task.done} / {task.total || '—'}
        </span>
      </div>
      <progress
        className={tw(
          'mt-[9px] mb-4 h-1 w-full appearance-none overflow-hidden rounded-[3px] border-0 bg-[#edf0e4] accent-[#749563] [&::-webkit-progress-bar]:bg-[#edf0e4] [&::-webkit-progress-value]:rounded-[3px] [&::-webkit-progress-value]:bg-[#789b65] [&::-moz-progress-bar]:bg-[#789b65]',
        )}
        max={Math.max(task.total, 1)}
        value={task.done}
        aria-label={`${task.name} 翻译进度`}
      />
      {(task.sourcePreservedCount ?? 0) > 0 && (
        <p
          data-testid="source-preserved-warning"
          className={tw(
            'mt-0 mb-[14px] break-words rounded-[5px] border border-[#e6d5a8] bg-[#fbf6e6] px-[11px] py-[9px] text-[12px] leading-[1.7] text-[#7c5b1f]',
          )}
        >
          含原文保留，需复核（共 {task.sourcePreservedCount}{' '}
          个片段保留原文，请点击「查看报告」检查详情）
        </p>
      )}
      {task.error && (
        <p
          className={tw(
            'mt-0 mb-[14px] break-words rounded-[5px] bg-[#fcf3ec] px-[11px] py-[9px] text-[12px] leading-[1.7] text-[#8b402b]',
          )}
        >
          {task.error}
        </p>
      )}
      {task.warnings.map((warning, i) => (
        <p
          className={tw(
            'mt-0 mb-[14px] break-words rounded-[5px] bg-[#f8f5e9] px-[11px] py-[9px] text-[12px] leading-[1.7] text-[#6e5c24]',
          )}
          key={i}
        >
          {warning}
        </p>
      ))}
      {['openai', 'anthropic'].includes(task.config.provider.kind) &&
        (['paused', 'failed'].includes(task.status) ||
          (task.config.trial && task.status === 'completed')) && (
          <div className={tw('mb-3 text-[12px] text-muted')}>
            <p className={tw('m-0 mb-2')}>
              续译使用当前页面的 API 密钥；刷新后需重新填写，免密服务可留空。
            </p>
            {action('配置此任务的 API', 'configure')}
          </div>
        )}
      <div className={tw('flex flex-wrap items-center gap-2')}>
        {task.status === 'waiting_for_user' &&
          action(
            task.waitReason === 'limit_reached'
              ? '调整上限并继续'
              : '审阅策略并继续',
            'review',
            'primary',
          )}
        {['running', 'queued'].includes(task.status) && action('停止', 'stop')}
        {['paused', 'failed'].includes(task.status) &&
          action('继续翻译', 'resume', 'primary')}
        {task.hasOutput && action('下载译本 ↓', 'download', 'primary')}
        {((summary && summary.totalCalls > 0) || task.status === 'completed') &&
          action('查看报告', 'report')}
        {task.config.trial &&
          task.status === 'completed' &&
          action('继续翻译全书', 'full')}
        {!['running', 'queued'].includes(task.status) &&
          action('删除', 'delete')}
      </div>
      {task.preview.length > 0 && (
        <details
          data-testid="preview"
          className={tw(
            'mt-[17px] border-t border-[#e8ebdf] pt-[11px] [&_summary]:cursor-pointer [&_summary]:text-[12px] [&_summary]:text-muted',
          )}
        >
          <summary>查看译文预览</summary>
          {task.config.trial && (
            <p className={tw('text-[12px] text-muted')}>
              已展示 {task.preview.length}{' '}
              个试译片段。原文和译文可分别滚动阅读。
            </p>
          )}
          {task.preview.map((pair, i) => (
            <div key={i}>
              <div
                className={tw(
                  'mt-3 mb-1 text-[12px] tracking-[1px] text-muted',
                )}
              >
                原文
              </div>
              <div
                tabIndex={0}
                className={tw(
                  'max-h-[150px] overflow-auto whitespace-pre-wrap break-words text-sm leading-[1.9] text-muted',
                )}
              >
                {clean(pair.source)}
              </div>
              <div
                className={tw(
                  'mt-3 mb-1 text-[12px] tracking-[1px] text-muted',
                )}
              >
                译文
              </div>
              <div
                tabIndex={0}
                data-testid="translation"
                className={tw(
                  'max-h-[150px] overflow-auto whitespace-pre-wrap break-words text-sm leading-[1.9] text-[#405d43]',
                )}
              >
                {clean(pair.translation)}
              </div>
            </div>
          ))}
        </details>
      )}
    </article>
  );
}
