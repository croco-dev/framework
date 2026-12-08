// Types

/**
 * 운영 capacity 계산에 사용하는 설정 타입들입니다.
 */
export type {
  RevenueCCConfig,
  SimulationConfig,
  UserCCConfig,
} from "./libs/CarryingCapacityCalculator";

/**
 * 사용자/매출 기준 운영 capacity를 계산하는 계산기입니다.
 */
export { CarryingCapacityCalculator } from "./libs/CarryingCapacityCalculator";

/**
 * Quick Ratio와 성장 지표를 계산하는 계산기입니다.
 */
export { GrowthCalculator } from "./libs/GrowthCalculator";

/**
 * 활성 사용자 수 조회를 위한 데이터 소스 계약입니다.
 */
export type { ActiveUserProvider } from "./libs/interfaces/ActiveUserProvider";
export type { PlanProvider } from "./libs/interfaces/PlanProvider";
// Interfaces

/**
 * 메트릭 스토어 구현이 따라야 하는 저장/조회 계약입니다.
 */
export { MetricsRepository } from "./libs/interfaces/MetricsRepository";

/**
 * LTV 계산에 사용하는 입력 설정 타입입니다.
 */
export type { LtvConfig } from "./libs/LtvCalculator";

/**
 * 고객 생애 가치(LTV)와 ARPA를 계산하는 계산기입니다.
 */
export { LtvCalculator } from "./libs/LtvCalculator";
// Services

/**
 * 메트릭 계산 기능을 단일 API로 제공하는 파사드 서비스입니다.
 */
export { MetricsEngine } from "./libs/MetricsEngine";
export {
  and,
  average,
  compileMetric,
  count,
  dateBucket,
  defineMetric,
  eq,
  evaluateMetric,
  exactDistinct,
  max,
  MetricExpressionError,
  min,
  project,
  ratio,
  sum,
} from "./libs/metric/MetricExpression";
export type {
  AggregateExpression,
  MetricColumn,
  MetricColumnRef,
  MetricDefinition,
  MetricDefinitionIdentity,
  MetricEvaluation,
  MetricExpression,
  MetricFact,
  MetricFilter,
  MetricWindow,
} from "./libs/metric/MetricExpression";
// Calculators

/**
 * 구독 집합으로부터 MRR을 계산하는 계산기입니다.
 */
export { MrrCalculator } from "./libs/MrrCalculator";

/**
 * metrics 계산 과정에서 발생하는 Problem 하위 타입들입니다.
 */
export {
  CarryingCapacitySimulationProblem,
  CarryingCapacityTenantRequiredProblem,
  GrossMarginRequiredProblem,
  InvalidCarryingCapacityConfigProblem,
  InvalidRevenueCarryingCapacityMetricProblem,
  InvalidUserCarryingCapacityMetricProblem,
  InvalidRetentionMovementProblem,
  MixedCurrencyMRRProblem,
  MRRTotalOverflowProblem,
  RetentionMetricsUnavailableProblem,
  SubscriptionPricingUnavailableProblem,
} from "./libs/problems/MetricsProblems";
/**
 * Logo Churn 계산을 위한 고객 수 기반 입력 타입입니다.
 */
export type { LogoChurnInput } from "./libs/RetentionCalculator";
/**
 * churn, GRR, NRR, Logo Churn 등 리텐션 지표를 계산하는 계산기입니다.
 */
export { RetentionCalculator } from "./libs/RetentionCalculator";

/**
 * 메트릭 스냅샷 캡처에 사용하는 입력/설정 타입입니다.
 */
export type { SnapshotInput, SnapshotSchedulerConfig } from "./libs/SnapshotScheduler";
/**
 * 주기적 메트릭 스냅샷 캡처를 담당하는 스케줄러입니다.
 */
export { SnapshotScheduler, SnapshotTenantRequiredProblem } from "./libs/SnapshotScheduler";

/**
 * 실험 배정 품질 진단을 위한 순수 계산 계약입니다.
 */
export {
  checkSampleRatioMismatch,
  chiSquarePValue,
  ExperimentInputProblem,
  ExperimentPlanProblem,
  standardizedMeanDifference,
  summarizeExperiment,
} from "./libs/experiment/ExperimentReview";
export type {
  ExperimentAnalysisPlan,
  ExperimentAssignment,
  ExperimentConditionalAggregate,
  ExperimentDatasetInput,
  ExperimentExposure,
  ExperimentFunnelCounts,
  ExperimentMetricResult,
  ExperimentOutcome,
  ExperimentOutcomeKind,
  ExperimentProviderInterval,
  ExperimentProviderResultInput,
  ExperimentProviderSnapshot,
  ExperimentRandomizationUnit,
  ExperimentReview,
  ExperimentReviewInput,
  ExperimentSliceCell,
  ExperimentSliceResult,
  ExperimentSrm,
  ExperimentSrmDetail,
  ExperimentTreatmentReceipt,
  ExperimentVariantAggregate,
  ExperimentVariantInput,
  ExperimentMetricRole,
  QualityCheck,
  QualityResult,
  StandardizedMeanDifference,
} from "./libs/experiment/ExperimentReview";

/**
 * metrics-core에서 공통으로 사용하는 핵심 메트릭 타입들입니다.
 */
export type {
  CCComparisonResult,
  CCResult,
  CohortAnalysisOptions,
  CohortAnalysisResult,
  CohortData,
  CohortPeriodData,
  CustomerMetrics,
  GrowthMetrics,
  MetricsSnapshot,
  Money,
  MRRMovement,
  MRRMovementType,
  MultiCurrencyMoney,
  Percentage,
  Period,
  PlanSnapshot,
  RetentionMetrics,
  SubscriptionSnapshot,
} from "./types";

export { OutcomeLedgerNormalizer } from "./libs/outcome/OutcomeLedgerNormalizer";
export { OutcomeProblem } from "./libs/outcome/OutcomeProblem";
export {
  ASSIGNED_OUTCOME_DEFINITION,
  compareAssignedOutcomes,
  hashAssignedOutcomeDefinition,
  hashAssignedOutcomeInput,
} from "./libs/outcome/compareAssignedOutcomes";
export type {
  OutcomeScope,
  OutcomeCutoff,
  OutcomeReference,
  OutcomeKind,
  MoneyEvent,
  AssignmentSnapshot,
  OutcomeCostCompleteness,
  OutcomeRational,
  OutcomeDiagnostic,
  AssignedOutcomeInput,
  AssignedOutcomeArm,
  AssignedOutcomeReport,
} from "./libs/outcome/types";

export {
  calculateActivationCandidates,
  hashActivationInputs,
  ActivationValidationProblem,
} from "./libs/activation/ActivationCandidates";
export type {
  ActivationWindow,
  ActivationOutcomeWindow,
  ActivationCandidate,
  ActivationDefinition,
  ActivationRow,
  ActivationRatio,
  ActivationCandidateResult,
  ActivationReport,
} from "./libs/activation/ActivationCandidates";

export {
  PolicyReplayProblem,
  validatePolicyReplayInput,
  replayPolicy,
  createPolicyReplayReport,
  serializePolicyReplayReport,
  importPolicyReplayReport,
} from "./libs/replay/PolicyReplay";
export type {
  ReplayPredicate,
  ReplayScope,
  ReplayScenario,
  ReplayRow,
  PolicyReplayInput,
  PolicyDiffResult,
  PolicyReplayReport,
} from "./libs/replay/PolicyReplay";

export {
  computePeriodicRetention,
  computeCohortRetention,
  computeFrequencyDistribution,
  InvalidBehaviorMetricProblem,
  ConflictingBehaviorEventProblem,
} from "./libs/BehaviorMetrics";
export type {
  BehaviorScope,
  BehaviorDefinition,
  BehaviorObservation,
  BehaviorDataset,
  BehaviorWindow,
  BehaviorResolvedWindow,
  BehaviorSourceRef,
  BehaviorAvailability,
  BehaviorReason,
  BehaviorSubjectReason,
  BehaviorSubjectMembership,
  BehaviorMetricResult,
  BehaviorRetentionOptions,
  BehaviorRetentionResult,
  BehaviorFrequencyOptions,
  BehaviorFrequencyResult,
} from "./libs/BehaviorMetrics";

export {
  GrowthModelProblem,
  DEFAULT_GROWTH_LIMITS,
  validateGrowthScope,
  validateStatePartition,
  validateGrowthMatrix,
  validateGrowthDataset,
  estimateTransitionMatrix,
  projectGrowthModel,
  backtestGrowthModel,
} from "./libs/growth/GrowthModel";
export {
  collectGrowthHistory,
  importGrowthHistory,
  importGrowthCounts,
} from "./libs/growth/GrowthSources";
export type {
  GrowthScope,
  GrowthStateDefinition,
  GrowthModel,
  GrowthLimits,
  GrowthPopulation,
  GrowthTransition,
  GrowthDataset,
  GrowthScenario,
  GrowthEstimate,
  GrowthProjection,
  GrowthBacktest,
} from "./libs/growth/GrowthModel";
export type { GrowthHistoryMetadata, GrowthHistoryBinding } from "./libs/growth/GrowthSources";

export {
  PageExperienceProblem,
  validatePageExperienceDefinition,
  validatePageExperienceRow,
  calculatePageExperience,
  hashPageExperience,
  importGa4Engagement,
} from "./libs/PageExperience";
export type {
  PageExperienceScope,
  PageExperienceDefinition,
  PageExperienceRow,
  PageExperienceInput,
  PageExperienceRatio,
  PageExperienceReport,
  Ga4EngagementSnapshot,
} from "./libs/PageExperience";

export {
  compareSeo,
  validateSeoDefinition,
  hashSeoInput,
  seoScopeKey,
  SeoComparisonProblem,
} from "./libs/seo/SeoComparison";
export type {
  SeoScope,
  SeoWindow,
  SeoMetadata,
  SeoSearchRow,
  SeoLandingRow,
  SeoSearchDataset,
  SeoLandingDataset,
  SeoPageMapping,
  SeoDefinition,
  SeoComparisonInput,
  SeoPeriodValue,
  SeoComparisonRow,
  SeoComparisonReport,
} from "./libs/seo/SeoComparison";

export {
  PAGE_PERFORMANCE_DIMENSIONS,
  PAGE_PERFORMANCE_METRICS,
  PAGE_PERFORMANCE_MAX_DROPPED,
  PAGE_PERFORMANCE_MAX_DERIVED_VISITS,
  WEB_VITAL_NAMES,
  WEB_VITAL_NAVIGATIONS,
  PAGE_PERFORMANCE_P75_METHOD,
  PagePerformanceProblem,
  isPagePerformanceDocumentId,
  isPagePerformanceToken,
  pagePerformanceMetricId,
  pagePerformanceVisitId,
  pagePerformanceSoftVisitId,
  parsePagePerformanceBrowserCoverage,
  parsePagePerformanceGroupBy,
  parsePagePerformanceObservation,
  summarizePagePerformance,
} from "./libs/PagePerformance";
export type {
  PagePerformanceBrowserCoverage,
  PagePerformanceCoverage,
  PagePerformanceDimension,
  PagePerformanceMetric,
  PagePerformanceDistribution,
  PagePerformanceSample,
  WebVitalName,
  WebVitalNavigation,
  PagePerformanceObservation,
  PagePerformanceReport,
} from "./libs/PagePerformance";
