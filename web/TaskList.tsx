import type { RefObject } from 'react';
import { tw } from './twind';
import type { Task } from '../src/types';
import { TaskCard, type TaskAction } from './TaskCard';

export function TaskList({
  tasks,
  offline,
  shuttingDown,
  pending,
  tasksTitleRef,
  onAction,
}: {
  tasks: Task[];
  offline: boolean;
  shuttingDown: boolean;
  pending: Set<string>;
  tasksTitleRef: RefObject<HTMLHeadingElement | null>;
  onAction: (command: TaskAction, task: Task) => void;
}) {
  return (
    <section className={tw('min-w-0')} aria-labelledby="tasks-title">
      <div
        className={tw(
          'flex min-h-[35px] items-center justify-between px-[2px] pb-[15px] sm:min-h-[61px] [&_h2]:text-sm [&_h2_span]:ml-2 [&_h2_span]:inline-block [&_h2_span]:text-[12px] [&_h2_span]:font-normal [&_h2_span]:text-muted [&>span]:text-[12px] [&>span]:text-muted sm:[&>span]:hidden tablet:[&>span]:inline',
        )}
      >
        <h2 id="tasks-title" ref={tasksTitleRef}>
          翻译任务 <span id="task-total">{tasks.length}</span>
        </h2>
        <span id="queue-note" className={tw(offline ? '!text-[#8b402b]' : '')}>
          {offline
            ? '连接已断开，请确认程序正在运行'
            : tasks.some((t) => t.status === 'running')
              ? '翻译进行中，进度自动保存'
              : '一次专注一个任务'}
        </span>
      </div>
      <div id="tasks" aria-live="polite">
        {tasks.map((task) => (
          <TaskCard
            key={task.id}
            task={task}
            disabled={shuttingDown || pending.has(task.id)}
            onAction={onAction}
          />
        ))}
      </div>
      <div
        id="empty-state"
        className={tw(
          'min-h-[300px] rounded-xl border border-dashed border-[#dde2d3] px-[18px] pt-[30px] pb-[34px] text-center sm:min-h-[373px] sm:pt-[60px] sm:pb-[63px] [&_h3]:mt-0 [&_h3]:mb-3 [&_h3]:text-sm [&_h3]:font-medium [&_h3]:text-muted [&_p]:m-0 [&_p]:text-[12px] [&_p]:leading-[1.9] [&_p]:text-muted',
        )}
        hidden={tasks.length > 0}
      >
        <div
          className={tw(
            'relative mx-auto mb-5 h-[130px] w-[130px] sm:mb-[31px]',
          )}
          aria-hidden="true"
        >
          <div
            className={tw(
              'absolute top-[9px] left-[17px] h-[103px] w-[77px] -rotate-[13deg] rounded border border-[#d6ddcc] bg-[#eaf0df]',
            )}
          />
          <div
            className={tw(
              'absolute top-[10px] left-[21px] h-[103px] w-[77px] rotate-[7deg] rounded border border-[#d6ddcc] bg-[#fffef8] px-[15px] py-[18px] shadow-[2px_5px_8px_#394a2210] [&_span]:font-serif [&_span]:text-2xl [&_span]:text-muted [&_i]:mt-[9px] [&_i]:block [&_i]:h-[2px] [&_i]:w-10 [&_i]:bg-[#d6deca] [&_i:last-child]:w-[26px]',
            )}
          >
            <span>Aa</span>
            <i />
            <i />
            <i />
          </div>
          <span
            className={tw(
              'absolute right-1 bottom-1 flex h-11 w-11 -rotate-[8deg] items-center justify-center rounded-[10px] border-4 border-canvas bg-[#dce6cf] font-serif text-[23px] text-muted',
            )}
          >
            译
          </span>
        </div>
        <h3>下一本双语读物，从这里开始</h3>
        <p>
          在左侧选择文件和翻译来源。
          <br />
          进度、译文预览与完成的文件会显示在这里。
        </p>
        <span
          className={tw(
            'mt-[23px] block text-[12px] tracking-[2px] text-muted',
          )}
        >
          留住原文，读得更近。
        </span>
      </div>
      <div
        className={tw(
          'flex items-start gap-[13px] px-2 pt-[14px] pb-5 text-muted sm:pt-5 [&>span]:text-[22px] [&>span]:leading-[1.4] [&_p]:m-0 [&_p]:text-[12px] [&_p]:leading-[1.9] [&_strong]:text-[12px] [&_strong]:font-medium [&_strong]:text-muted',
        )}
      >
        <span aria-hidden="true">↺</span>
        <p>
          <strong>随时停下，接着翻译。</strong>
          <br />
          已完成的片段保存在本机，关闭网页不会中断翻译。
        </p>
      </div>
    </section>
  );
}
