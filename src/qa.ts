import { assertMarkers } from './formats.js';
import type { GlossaryRule, RunConfig, Unit } from './types.js';

const MARKER_RE = /⟦BBM\d+⟧/g;

export function stripMarkers(text: string): string {
  return text.replace(MARKER_RE, '');
}

export function isCjkNonInflectedLanguage(language: string): boolean {
  return /chinese|japanese|korean|中文|日文|韩文|日本語|한국어|\bzh\b|zh[-_]|\bja\b|\bjp\b|\bko\b|\bkr\b/i.test(
    language,
  );
}

export function detectRefusal(
  finishReason: string | undefined,
  text: string,
): string | null {
  if (finishReason === 'content_filter' || finishReason === 'refusal') {
    return 'SKIPPED_REFUSAL: 模型内容安全策略拒答';
  }
  const trimmed = text.trim();
  if (
    trimmed.length > 0 &&
    trimmed.length < 350 &&
    /^(?:I(?:'m| am) sorry,?\s+(?:but\s+)?I (?:cannot|can't|am unable to)|I (?:cannot|can't|am unable to) (?:assist|help|translate|fulfill|comply)|As an AI(?: language model)?,?\s+I (?:cannot|can't)|抱歉[，,]?\s*我(?:无法|不能)|对不起[，,]?\s*我(?:无法|不能)|出于安全|违反.*安全准则)/i.test(
      trimmed,
    )
  ) {
    return 'SKIPPED_REFUSAL: 检测到模型拒答模板';
  }
  return null;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsTerm(haystack: string, term: string): boolean {
  const t = term.trim();
  if (!t) {
    return false;
  }
  if (
    /^[A-Za-z0-9][A-Za-z0-9 ._-]*[A-Za-z0-9]$/.test(t) ||
    /^[A-Za-z0-9]+$/.test(t)
  ) {
    return new RegExp('\\b' + escapeRegExp(t) + '\\b', 'i').test(haystack);
  }
  return haystack.toLowerCase().includes(t.toLowerCase());
}

export function validateUnitTranslation(params: {
  source: string;
  translation: string;
  targetLanguage: string;
  ext: string;
  glossary: GlossaryRule[];
}): { hardErrors: string[]; warnings: string[] } {
  const { source, translation, targetLanguage, ext, glossary } = params;
  const hardErrors: string[] = [];
  const warnings: string[] = [];
  const trimmed = translation.trim();

  if (!trimmed) {
    hardErrors.push('译文为空');
    return { hardErrors, warnings };
  }

  try {
    assertMarkers(source, trimmed);
  } catch {
    hardErrors.push('格式标记 ⟦BBM…⟧ 缺失、重复或顺序变化');
  }

  if (['.srt', '.md', '.markdown'].includes(ext) && /[\r\n]/.test(trimmed)) {
    hardErrors.push('译文包含原文没有的换行符');
  }

  if (trimmed.length > Math.max(20000, source.length * 10)) {
    hardErrors.push('译文长度异常过长');
  }

  const cjkTarget = isCjkNonInflectedLanguage(targetLanguage);
  for (const entry of glossary) {
    if (!entry.strict) {
      continue;
    }
    const validTargets = entry.translations
      .map((t) => t.trim())
      .filter(Boolean);
    if (!validTargets.length) {
      continue;
    }
    if (!containsTerm(source, entry.source)) {
      continue;
    }
    const matched = validTargets.some((t) => containsTerm(trimmed, t));
    if (!matched) {
      const msg = `锁定术语「${entry.source}」未使用指定译名（${validTargets.join(' / ')}）`;
      if (cjkTarget) {
        hardErrors.push(msg);
      } else {
        warnings.push(`${msg}（非中/日/韩语言仅告警）`);
      }
    }
  }

  const srcClean = source.replace(MARKER_RE, '').trim();
  const dstClean = trimmed.replace(MARKER_RE, '').trim();
  if (srcClean.length >= 25 && dstClean.length > 0) {
    const ratio = dstClean.length / srcClean.length;
    const srcLatin = (srcClean.match(/[A-Za-z]/g) || []).length;
    const srcCjk = (srcClean.match(/[一-鿿぀-ヿ가-힯]/g) || []).length;
    if (cjkTarget && srcLatin > srcCjk) {
      if (ratio < 0.12 || ratio > 1.8) {
        warnings.push(`译文长度比异常（${ratio.toFixed(2)}）`);
      }
    } else if (!cjkTarget && srcCjk > srcLatin) {
      if (ratio < 0.6 || ratio > 5.5) {
        warnings.push(`译文长度比异常（${ratio.toFixed(2)}）`);
      }
    } else if (ratio < 0.3 || ratio > 3.0) {
      warnings.push(`译文长度比异常（${ratio.toFixed(2)}）`);
    }

    if (cjkTarget && srcLatin >= 20) {
      let stripped = dstClean;
      for (const entry of glossary) {
        stripped = stripped.replaceAll(entry.source, ' ');
        for (const t of entry.translations) {
          if (t.trim()) {
            stripped = stripped.replaceAll(t, ' ');
          }
        }
      }
      if (/[A-Za-z]{2,}(?:\s+[A-Za-z]{2,}){3,}/.test(stripped)) {
        warnings.push('译文可能存在较多源语言残留');
      }
    }
  }

  return { hardErrors, warnings };
}

export function repairUnitPrompt(
  unit: Unit,
  badTranslation: string,
  hardErrors: string[],
  config: RunConfig,
): string {
  return [
    `Fix the translation for this single segment into ${config.language}. Do not change the segment ID. Preserve all ⟦BBM…⟧ inline markers in exact order, preserve line-break rules, and strictly follow any locked terminology.`,
    `Detected issues to fix:\n- ${hardErrors.join('\n- ')}`,
    config.prompt ? `Style instructions: ${config.prompt}` : '',
    config.glossary
      ? `Terminology (source = translation):\n${config.glossary}`
      : '',
    `Previous candidate translation:\n${badTranslation}`,
    `Return exactly {"translations":[{"id":"${unit.id}","text":"repaired translation"}]}.`,
    'INPUT_SEGMENT:',
    JSON.stringify({ id: unit.id, text: unit.text }),
  ]
    .filter(Boolean)
    .join('\n');
}
