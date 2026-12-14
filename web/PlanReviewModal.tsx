import { useEffect, useRef, useState } from 'react';
import { tw, buttons } from './twind';
import type { GlossaryRule, PlanResponse, StyleGuide } from './types';

const clean = (text: string) => text.replace(/⟦BBM\d+⟧/g, '');

interface EditableRow {
  source: string;
  translations: string[];
  strict: boolean;
  note: string;
}

export function PlanReviewModal({
  plan,
  initialApiKey,
  onClose,
  onSubmitApprove,
  onSubmitLimitResume,
}: {
  plan: PlanResponse | null;
  initialApiKey: string;
  onClose: () => void;
  onSubmitApprove: (payload: {
    taskId: string;
    planVersion: number;
    styleGuide: StyleGuide;
    glossary: GlossaryRule[];
    callLimit: number | null;
    softTokenLimit: number | null;
    apiKey: string;
  }) => Promise<void>;
  onSubmitLimitResume: (payload: {
    taskId: string;
    callLimit: number | null;
    softTokenLimit: number | null;
    apiKey: string;
  }) => Promise<void>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [genre, setGenre] = useState('');
  const [tone, setTone] = useState('');
  const [register, setRegister] = useState('');
  const [notes, setNotes] = useState('');
  const [rows, setRows] = useState<EditableRow[]>([]);
  const [callLimit, setCallLimit] = useState('');
  const [softTokenLimit, setSoftTokenLimit] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) {
      return;
    }
    if (plan) {
      const src =
        plan.workflowState.candidatePlan ?? plan.workflowState.approvedPlan;
      setGenre(src?.styleGuide.genre ?? '');
      setTone(src?.styleGuide.tone ?? '');
      setRegister(src?.styleGuide.register ?? '');
      setNotes((src?.styleGuide.notes ?? []).join('\n'));
      setRows(
        (src?.glossary ?? []).map((g) => ({
          source: g.source,
          translations: g.translations.length > 0 ? [...g.translations] : [''],
          strict: Boolean(g.strict),
          note: g.note ?? '',
        })),
      );
      setCallLimit(
        plan.workflowState.callLimit != null
          ? String(plan.workflowState.callLimit)
          : '',
      );
      setSoftTokenLimit(
        plan.workflowState.softTokenLimit != null
          ? String(plan.workflowState.softTokenLimit)
          : '',
      );
      setApiKey(initialApiKey);
      setError('');
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [plan, initialApiKey]);

  if (!plan) {
    return <dialog ref={ref} id="plan-review-dialog" />;
  }

  const isLimit = plan.workflowState.waitReason === 'limit_reached';
  const needsApiKey = ['openai', 'anthropic'].includes(plan.task.provider.kind);
  const samples =
    plan.workflowState.candidatePlan?.samplePreview ??
    plan.workflowState.approvedPlan?.samplePreview ??
    [];

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!plan) {
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      const parsedCallLimit = callLimit.trim()
        ? Number(callLimit.trim())
        : null;
      const parsedSoftTokenLimit = softTokenLimit.trim()
        ? Number(softTokenLimit.trim())
        : null;
      if (isLimit) {
        await onSubmitLimitResume({
          taskId: plan.task.id,
          callLimit: parsedCallLimit,
          softTokenLimit: parsedSoftTokenLimit,
          apiKey,
        });
      } else {
        const glossary: GlossaryRule[] = rows
          .map((r) => ({
            source: r.source.trim(),
            translations: r.translations.map((s) => s.trim()).filter(Boolean),
            strict: r.strict,
            ...(r.note.trim() ? { note: r.note.trim() } : {}),
          }))
          .filter((g) => g.source && g.translations.length > 0);
        await onSubmitApprove({
          taskId: plan.task.id,
          planVersion: plan.workflowState.planVersion,
          styleGuide: {
            genre: genre.trim(),
            tone: tone.trim(),
            register: register.trim(),
            notes: notes
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean),
          },
          glossary,
          callLimit: parsedCallLimit,
          softTokenLimit: parsedSoftTokenLimit,
          apiKey,
        });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交失败，请重试');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <dialog
      id="plan-review-dialog"
      data-testid="plan-review-dialog"
      aria-labelledby="plan-review-title"
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        if (!submitting) {
          onClose();
        }
      }}
      className={tw('w-[min(760px,94vw)] max-h-[88vh] overflow-y-auto')}
    >
      <form onSubmit={(e) => void handleSubmit(e)}>
        <div className={tw('flex items-start justify-between gap-3')}>
          <div>
            <h2 id="plan-review-title">
              {isLimit
                ? '已达调用或用量上限 — 调整后继续'
                : '审阅翻译策略与术语表'}
            </h2>
            <p className={tw('!my-1 text-[12px] text-muted')}>
              {plan.task.name} · 策略版本 v{plan.workflowState.planVersion} ·
              模型 {plan.task.provider.model || '默认模型'}
              {needsApiKey ? ` · ${plan.task.provider.baseUrl}` : ''}
            </p>
          </div>
          <button
            type="button"
            className={tw(
              `${buttons.base} ${buttons.secondary} ${buttons.small}`,
            )}
            disabled={submitting}
            onClick={onClose}
          >
            关闭
          </button>
        </div>

        {!isLimit && (
          <>
            <div className={tw('mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3')}>
              <div>
                <label htmlFor="plan-genre" className={tw('!mt-0')}>
                  体裁
                </label>
                <input
                  id="plan-genre"
                  value={genre}
                  onChange={(e) => setGenre(e.target.value)}
                />
              </div>
              <div>
                <label htmlFor="plan-tone" className={tw('!mt-0')}>
                  语气
                </label>
                <input
                  id="plan-tone"
                  value={tone}
                  onChange={(e) => setTone(e.target.value)}
                />
              </div>
              <div>
                <label htmlFor="plan-register" className={tw('!mt-0')}>
                  语域
                </label>
                <input
                  id="plan-register"
                  value={register}
                  onChange={(e) => setRegister(e.target.value)}
                />
              </div>
            </div>
            <label htmlFor="plan-notes">风格备注（每行一条）</label>
            <textarea
              id="plan-notes"
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />

            <div className={tw('mt-4 flex items-center justify-between')}>
              <span className={tw('text-sm font-semibold')}>
                术语表（勾选「锁定」将在中/日/韩译文中严格校验）
              </span>
              <button
                type="button"
                className={tw(
                  `${buttons.base} ${buttons.secondary} ${buttons.small}`,
                )}
                onClick={() =>
                  setRows((old) => [
                    ...old,
                    { source: '', translations: [''], strict: true, note: '' },
                  ])
                }
              >
                + 添加术语
              </button>
            </div>
            <div className={tw('mt-2 space-y-2')}>
              {rows.length === 0 && (
                <p className={tw('!my-2 text-[12px] text-muted')}>
                  暂无术语词条。
                </p>
              )}
              {rows.map((row, idx) => (
                <div
                  key={idx}
                  data-testid="glossary-row"
                  className={tw(
                    'grid grid-cols-1 gap-2 rounded-lg border border-line bg-[#f8f9f2] p-2 sm:grid-cols-[1fr_1.4fr_auto_auto] sm:items-start',
                  )}
                >
                  <input
                    aria-label={`原文术语 ${idx + 1}`}
                    placeholder="原文术语"
                    value={row.source}
                    onChange={(e) =>
                      setRows((old) =>
                        old.map((r, i) =>
                          i === idx ? { ...r, source: e.target.value } : r,
                        ),
                      )
                    }
                  />
                  <div className={tw('space-y-1.5')}>
                    {row.translations.map((tr, tIdx) => (
                      <div key={tIdx} className={tw('flex items-center gap-1')}>
                        <input
                          aria-label={`译文术语 ${idx + 1}-${tIdx + 1}`}
                          placeholder="译名"
                          value={tr}
                          onChange={(e) =>
                            setRows((old) =>
                              old.map((r, i) =>
                                i === idx
                                  ? {
                                      ...r,
                                      translations: r.translations.map(
                                        (item, j) =>
                                          j === tIdx ? e.target.value : item,
                                      ),
                                    }
                                  : r,
                              ),
                            )
                          }
                        />
                        {row.translations.length > 1 && (
                          <button
                            type="button"
                            aria-label={`删除译法 ${idx + 1}-${tIdx + 1}`}
                            className={tw(
                              `${buttons.base} ${buttons.secondary} ${buttons.small} !px-2`,
                            )}
                            onClick={() =>
                              setRows((old) =>
                                old.map((r, i) =>
                                  i === idx
                                    ? {
                                        ...r,
                                        translations: r.translations.filter(
                                          (_, j) => j !== tIdx,
                                        ),
                                      }
                                    : r,
                                ),
                              )
                            }
                          >
                            ×
                          </button>
                        )}
                      </div>
                    ))}
                    <button
                      type="button"
                      className={tw(
                        'border-0 bg-transparent p-0 text-[12px] text-muted underline',
                      )}
                      onClick={() =>
                        setRows((old) =>
                          old.map((r, i) =>
                            i === idx
                              ? {
                                  ...r,
                                  translations: [...r.translations, ''],
                                }
                              : r,
                          ),
                        )
                      }
                    >
                      + 添加候选译法
                    </button>
                  </div>
                  <label
                    className={tw(
                      '!m-0 flex cursor-pointer items-center gap-1 whitespace-nowrap pt-2 text-[12px] font-normal [&_input]:h-4 [&_input]:min-h-0 [&_input]:w-4 [&_input]:p-0 [&_input]:accent-green',
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={row.strict}
                      onChange={(e) =>
                        setRows((old) =>
                          old.map((r, i) =>
                            i === idx ? { ...r, strict: e.target.checked } : r,
                          ),
                        )
                      }
                    />
                    锁定
                  </label>
                  <button
                    type="button"
                    className={tw(
                      `${buttons.base} ${buttons.secondary} ${buttons.small}`,
                    )}
                    onClick={() =>
                      setRows((old) => old.filter((_, i) => i !== idx))
                    }
                  >
                    移除
                  </button>
                </div>
              ))}
            </div>

            {samples.length > 0 && (
              <div className={tw('mt-4 border-t border-line pt-3')}>
                <div className={tw('mb-2 text-sm font-semibold')}>
                  样章预览（修改策略后将在全量翻译时按新策略重译样章）
                </div>
                <div className={tw('space-y-2')}>
                  {samples.map((s) => (
                    <div
                      key={s.id}
                      className={tw(
                        'rounded-lg border border-line bg-[#fafbf6] p-3 text-[12px]',
                      )}
                    >
                      <div className={tw('text-muted')}>{clean(s.source)}</div>
                      {s.refused && (
                        <div className={tw('mt-1 text-[#7c5b1f]')}>
                          （样章触发内容安全拒答，将保留原文）
                        </div>
                      )}
                      <div className={tw('mt-1 text-[#405d43]')}>
                        {clean(s.translation)}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}

        <div className={tw('mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2')}>
          <div>
            <label htmlFor="plan-call-limit" className={tw('!mt-0')}>
              模型调用上限（留空不限制）
            </label>
            <input
              id="plan-call-limit"
              type="number"
              min={1}
              step={1}
              placeholder="留空不限制"
              value={callLimit}
              onChange={(e) => setCallLimit(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor="plan-soft-token-limit" className={tw('!mt-0')}>
              软用量阈值（Token，留空不限制）
            </label>
            <input
              id="plan-soft-token-limit"
              type="number"
              min={1}
              step={1}
              placeholder="留空不限制"
              value={softTokenLimit}
              onChange={(e) => setSoftTokenLimit(e.target.value)}
            />
          </div>
        </div>

        {needsApiKey && (
          <div className={tw('mt-3')}>
            <label htmlFor="plan-api-key" className={tw('!mt-0')}>
              API 密钥（将发送至 {plan.task.provider.baseUrl} ·{' '}
              {plan.task.provider.model}）
            </label>
            <input
              id="plan-api-key"
              type="password"
              autoComplete="off"
              placeholder="sk-…（免密服务可留空）"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </div>
        )}

        {error && (
          <p
            role="alert"
            className={tw(
              '!my-3 rounded-lg border border-[#a35c43] bg-[#fbefe7] p-3 text-sm text-[#8b402b]',
            )}
          >
            {error}
          </p>
        )}

        <div className={tw('mt-5 flex justify-end gap-2')}>
          <button
            type="button"
            className={tw(`${buttons.base} ${buttons.secondary}`)}
            disabled={submitting}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="submit"
            data-testid="approve-plan-submit"
            className={tw(`${buttons.base} ${buttons.primary}`)}
            disabled={submitting}
          >
            {submitting
              ? '正在提交…'
              : isLimit
                ? '更新上限并继续'
                : '确认策略并开始全量翻译'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
