import { useEffect, useRef } from 'react';
import { tw, buttons } from './twind';
import type { ReportResponse } from './types';

export function ReportModal({
  report,
  onClose,
}: {
  report: ReportResponse | null;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) {
      return;
    }
    if (report) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [report]);

  if (!report) {
    return <dialog ref={ref} id="report-dialog" />;
  }

  const cov = report.coverage;
  const cs = report.callSummary;
  const reportedTokens = cs.reportedInputTokens + cs.reportedOutputTokens;
  const estimatedTokens = cs.estimatedInputTokens + cs.estimatedOutputTokens;
  const unknownCalls = cs.unknownUsageCalls ?? 0;
  const isLocalCli = ['codex', 'agy'].includes(report.task.provider.kind);

  return (
    <dialog
      id="report-dialog"
      data-testid="report-dialog"
      aria-labelledby="report-title"
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className={tw('w-[min(700px,94vw)] max-h-[88vh] overflow-y-auto')}
    >
      <div className={tw('flex items-start justify-between gap-3')}>
        <div>
          <h2 id="report-title">翻译质量与用量报告</h2>
          <p className={tw('!my-1 text-[12px] text-muted')}>
            {report.task.name} · {report.task.language}
          </p>
        </div>
        <button
          type="button"
          className={tw(
            `${buttons.base} ${buttons.secondary} ${buttons.small}`,
          )}
          onClick={onClose}
        >
          关闭
        </button>
      </div>

      <div className={tw('mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4')}>
        <div className={tw('rounded-lg border border-line bg-[#f8f9f2] p-3')}>
          <div className={tw('text-[12px] text-muted')}>实际覆盖率</div>
          <div className={tw('mt-1 text-base font-semibold')}>
            {(cov.actualCoverage * 100).toFixed(1)}%
          </div>
        </div>
        <div className={tw('rounded-lg border border-line bg-[#f8f9f2] p-3')}>
          <div className={tw('text-[12px] text-muted')}>原文保留 / 拒答</div>
          <div className={tw('mt-1 text-base font-semibold')}>
            {cov.sourcePreservedCount} / {cov.skippedRefusalCount}
          </div>
        </div>
        <div className={tw('rounded-lg border border-line bg-[#f8f9f2] p-3')}>
          <div className={tw('text-[12px] text-muted')}>单次修复触发</div>
          <div className={tw('mt-1 text-base font-semibold')}>
            {cov.repairedUnitsCount}
          </div>
        </div>
        <div className={tw('rounded-lg border border-line bg-[#f8f9f2] p-3')}>
          <div className={tw('text-[12px] text-muted')}>模型调用次数</div>
          <div className={tw('mt-1 text-base font-semibold')}>
            {cs.totalCalls}
          </div>
        </div>
      </div>

      <div
        className={tw(
          'mt-4 rounded-lg border border-line bg-[#fafbf6] p-3 text-[12px]',
        )}
      >
        <div>
          正文字符：{cov.translatedChars.toLocaleString()} /{' '}
          {cov.totalChars.toLocaleString()}
          {cov.excludedChars > 0
            ? `（已跳过非正文 ${cov.excludedChars.toLocaleString()} 字符）`
            : ''}
        </div>
        <div className={tw('mt-1')}>
          Token 用量：
          {reportedTokens > 0 && (
            <span>实测 {reportedTokens.toLocaleString()} </span>
          )}
          {estimatedTokens > 0 && (
            <span data-testid="estimated-usage-badge">
              估算用量 {estimatedTokens.toLocaleString()}（非账单精确值）
            </span>
          )}
          {reportedTokens === 0 && estimatedTokens === 0 && (
            <span data-testid="unknown-usage-badge">
              {unknownCalls > 0
                ? `用量未知（${unknownCalls} 次调用未返回用量）`
                : isLocalCli && cs.totalCalls > 0
                  ? '用量未知（本地 CLI 未返回用量）'
                  : '暂无记录'}
            </span>
          )}
          {(reportedTokens > 0 || estimatedTokens > 0) && unknownCalls > 0 && (
            <span data-testid="unknown-usage-badge">
              {' '}
              · 另有 {unknownCalls} 次调用用量未知
            </span>
          )}
        </div>
        <div className={tw('mt-1 text-muted')}>
          分阶段调用：
          {Object.entries(cs.byPurpose)
            .map(([k, v]) => `${k}: ${v}`)
            .join(' · ') || '—'}
        </div>
      </div>

      {report.preservedUnits.length > 0 && (
        <div className={tw('mt-4')}>
          <h3 className={tw('m-0 mb-2 text-sm font-semibold text-[#7c5b1f]')}>
            原文保留与拒答复核清单（{report.preservedUnits.length}）
          </h3>
          <div className={tw('space-y-2')}>
            {report.preservedUnits.map((u) => (
              <div
                key={u.unit}
                data-testid="preserved-unit-item"
                className={tw(
                  'rounded-lg border border-[#e6d5a8] bg-[#fbf6e6] p-3 text-[12px]',
                )}
              >
                <div className={tw('font-semibold text-[#7c5b1f]')}>
                  片段 {u.unit} ·{' '}
                  {u.disposition === 'skipped_refusal'
                    ? '内容安全拒答（SKIPPED_REFUSAL）'
                    : '质检未通过，已保留原文'}
                </div>
                {u.reason && <div className={tw('mt-1')}>{u.reason}</div>}
              </div>
            ))}
          </div>
        </div>
      )}

      {report.warningUnits && report.warningUnits.length > 0 && (
        <div className={tw('mt-4')}>
          <h3 className={tw('m-0 mb-2 text-sm font-semibold text-muted')}>
            非阻断质量告警（{report.warningUnits.length}）
          </h3>
          <div className={tw('space-y-1 text-[12px] text-muted')}>
            {report.warningUnits.map((u) => (
              <div key={u.unit}>
                片段 {u.unit}：{u.warnings.join('；')}
              </div>
            ))}
          </div>
        </div>
      )}

      {report.chapterReviews && report.chapterReviews.length > 0 && (
        <div className={tw('mt-4')}>
          <h3 className={tw('m-0 mb-2 text-sm font-semibold')}>
            章末 LLM 审校
            {report.chapterReviewSummary
              ? `（已审校 ${report.chapterReviewSummary.reviewedChapters} 章${(report.chapterReviewSummary.partialChapters ?? 0) > 0 ? `，进行中 ${report.chapterReviewSummary.partialChapters} 章` : ''}${report.chapterReviewSummary.skippedChapters > 0 ? `，跳过 ${report.chapterReviewSummary.skippedChapters} 章` : ''}${report.chapterReviewSummary.failedChapters > 0 ? `，失败 ${report.chapterReviewSummary.failedChapters} 章` : ''}，采纳修订 ${report.chapterReviewSummary.fixesApplied} 处${report.chapterReviewSummary.fixesRejected > 0 ? `，拦截 ${report.chapterReviewSummary.fixesRejected} 处` : ''}${report.chapterReviewSummary.newTermsCount > 0 ? `，新沉淀术语 ${report.chapterReviewSummary.newTermsCount} 条` : ''}）`
              : ''}
          </h3>
          <div className={tw('space-y-2')}>
            {report.chapterReviews.map((ch) => {
              const fixDetail = `采纳 ${ch.fixesApplied}${ch.fixesRejected > 0 ? `，拦截 ${ch.fixesRejected}` : ''}`;
              const hasFixes = ch.fixesApplied > 0 || ch.fixesRejected > 0;
              return (
                <div
                  key={ch.chapterKey}
                  data-testid="chapter-review-item"
                  className={tw(
                    'rounded-lg border border-line bg-[#fafbf6] p-3 text-[12px]',
                  )}
                >
                  <div className={tw('font-semibold')}>
                    {ch.chapterLabel || ch.chapterKey} ·{' '}
                    {ch.status === 'ok'
                      ? `已审校（${fixDetail}）`
                      : ch.status === 'partial'
                        ? `部分已审校（待继续，${fixDetail}）`
                        : ch.status === 'skipped'
                          ? '已跳过（字数过短或无可审校片段）'
                          : `审校失败（已降级跳过${hasFixes ? `，${fixDetail}` : ''}）`}
                  </div>
                  {ch.summary && (
                    <div className={tw('mt-1 text-muted')}>{ch.summary}</div>
                  )}
                  {ch.newTerms.length > 0 && (
                    <div className={tw('mt-1 text-muted')}>
                      新沉淀术语：
                      {ch.newTerms
                        .map(
                          (t) => `${t.source} = ${t.translations.join(' / ')}`,
                        )
                        .join('；')}
                    </div>
                  )}
                  {ch.issues.length > 0 && (
                    <div className={tw('mt-1 space-y-1')}>
                      {ch.issues.map((issue, idx) => (
                        <div key={`${issue.unitId}-${idx}`}>
                          片段 {issue.unitId}：{issue.reason}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className={tw('mt-5 flex justify-end')}>
        <button
          type="button"
          className={tw(`${buttons.base} ${buttons.primary}`)}
          onClick={onClose}
        >
          关闭
        </button>
      </div>
    </dialog>
  );
}
