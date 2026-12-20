import type {
  CallSummary,
  ChapterReviewRecord,
  GlossaryRule,
  RunConfig,
  StyleGuide,
  Task,
  UnitDisposition,
  WaitReason,
  WorkflowPhase,
  WorkflowPlan,
} from '../src/types';

export interface Preset {
  id: string;
  name: string;
  kind: 'openai' | 'anthropic';
  baseUrl: string;
}

export interface Bootstrap {
  token: string;
  presets: Preset[];
  settings: RunConfig | null;
  version: string;
}

export interface FormState {
  source: 'codex' | 'agy' | 'api';
  preset: string;
  protocol: 'openai' | 'anthropic';
  binary: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  language: string;
  customLanguage: string;
  bilingual: boolean;
  classify: boolean;
  context: boolean;
  workflow: boolean;
  chapterReview: boolean;
  callLimit: string;
  glossary: string;
  prompt: string;
}

export interface PlanResponse {
  task: {
    id: string;
    name: string;
    status: Task['status'];
    stage: string;
    provider: RunConfig['provider'];
    language: string;
    workflow?: boolean;
    chapterReview?: boolean;
  };
  workflowState: {
    phase: WorkflowPhase;
    waitReason: WaitReason;
    resumeStage: WorkflowPhase;
    planVersion: number;
    candidatePlan: WorkflowPlan | null;
    approvedPlan: WorkflowPlan | null;
    callLimit: number | null;
    softTokenLimit: number | null;
    updatedAt: string;
  };
}

export interface ReportResponse {
  task: {
    id: string;
    name: string;
    ext: string;
    status: Task['status'];
    stage: string;
    total: number;
    done: number;
    provider: RunConfig['provider'];
    language: string;
    workflow: boolean;
    chapterReview?: boolean;
  };
  coverage: {
    translatedChars: number;
    totalChars: number;
    excludedChars: number;
    actualCoverage: number;
    sourcePreservedCount: number;
    skippedRefusalCount: number;
    repairedUnitsCount: number;
    warningsCount?: number;
  };
  preservedUnits: {
    unit: string;
    disposition: UnitDisposition;
    repairUsed: number;
    reason: string;
    warnings: string[];
  }[];
  warningUnits?: {
    unit: string;
    disposition: UnitDisposition;
    warnings: string[];
  }[];
  callSummary: CallSummary;
  chapterReviews?: ChapterReviewRecord[];
  chapterReviewSummary?: {
    reviewedChapters: number;
    partialChapters?: number;
    skippedChapters: number;
    failedChapters: number;
    fixesApplied: number;
    fixesRejected: number;
    newTermsCount: number;
  };
  workflowState: {
    phase: WorkflowPhase;
    waitReason: WaitReason;
    planVersion: number;
    callLimit: number | null;
    softTokenLimit: number | null;
    reuseFingerprint: string;
    hasApprovedPlan: boolean;
  } | null;
}

export type { GlossaryRule, StyleGuide, WorkflowPlan };

export const languages = [
  '简体中文',
  '繁體中文',
  'English',
  '日本語',
  '한국어',
  'Français',
  'Deutsch',
  'Español',
];

export const defaults: FormState = {
  source: 'codex',
  preset: 'openai',
  protocol: 'openai',
  binary: 'codex',
  baseUrl: '',
  model: '',
  apiKey: '',
  language: '简体中文',
  customLanguage: '',
  bilingual: true,
  classify: true,
  context: true,
  workflow: false,
  chapterReview: false,
  callLimit: '',
  glossary: '',
  prompt: '',
};
