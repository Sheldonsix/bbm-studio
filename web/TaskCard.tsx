import type { Task } from '../src/types';

export type TaskAction = 'stop' | 'resume' | 'full' | 'download' | 'delete';
const states = { queued: '等待中', running: '翻译中', paused: '已停止', failed: '遇到问题', completed: '已完成' };
const providers = { codex: 'Codex', agy: 'agy', openai: 'API', anthropic: 'Anthropic' };
const clean = (text: string) => text.replace(/⟦BBM\d+⟧/g, '');

export function TaskCard({ task, disabled, onAction }: { task: Task; disabled: boolean; onAction: (command: TaskAction, task: Task) => void }) {
  function action(label: string, command: TaskAction, style = 'secondary') {
    return <button type="button" className={`button small ${style}${command === 'delete' ? ' delete-task' : ''}`} data-action={command} data-id={task.id} aria-label={`${label}：${task.name}`} disabled={disabled} onClick={() => onAction(command, task)}>{label}</button>;
  }
  return <article className="task-card" data-id={task.id}>
    <div className="task-card-top">
      <span className="task-type">{task.ext.slice(1).toUpperCase()}</span>
      <div className="task-info">
        <h3 className="task-name">{task.name}</h3>
        <div className="task-meta">{providers[task.config.provider.kind]} · {task.config.language} · {task.config.bilingual ? '双语' : '仅译文'}{task.config.trial ? ' · 试译' : ''}</div>
      </div>
      <span className={`status ${task.status}`}>{states[task.status]}</span>
    </div>
    <div className="task-stage"><span>{task.stage}</span><span>{task.done} / {task.total || '—'}</span></div>
    <progress className="progress" max={Math.max(task.total, 1)} value={task.done} aria-label={`${task.name} 翻译进度`} />
    {task.error && <p className="task-error">{task.error}</p>}
    {task.warnings.map((warning, i) => <p className="task-warning" key={i}>{warning}</p>)}
    <div className="task-actions">
      {['running', 'queued'].includes(task.status) && action('停止', 'stop')}
      {['paused', 'failed'].includes(task.status) && action('继续翻译', 'resume', 'primary')}
      {task.hasOutput && action('下载译本 ↓', 'download', 'primary')}
      {task.config.trial && task.status === 'completed' && action('继续翻译全书', 'full')}
      {!['running', 'queued'].includes(task.status) && action('删除', 'delete')}
    </div>
    {task.preview.length > 0 && <details className="preview" data-id={task.id}>
      <summary>查看译文预览</summary>
      {task.preview.slice(0, 2).map((pair, i) => <div key={i}>
        <div className="preview-label">原文</div><div className="preview-text">{clean(pair.source)}</div>
        <div className="preview-label">译文</div><div className="preview-text translation">{clean(pair.translation)}</div>
      </div>)}
    </details>}
  </article>;
}
