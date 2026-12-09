import { metrics, ProxyTracerProvider, trace } from "@opentelemetry/api";
import { logs } from "@opentelemetry/api-logs";
import type { Instrumentation } from "@opentelemetry/instrumentation";
import type { NodeSDK } from "@opentelemetry/sdk-node";
import type { BatchSpanProcessor, Sampler } from "@opentelemetry/sdk-trace-base";
import type { TracerProvider } from "@opentelemetry/api";
import {
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  SEMRESATTRS_SERVICE_NAME,
  SEMRESATTRS_SERVICE_VERSION,
} from "@opentelemetry/semantic-conventions";
import type { TelemetryConfig } from "./config";
import {
  createAutoInstrumentationConfigPlan,
  mergeCustomInstrumentations,
  resolveAutoInstrumentation,
} from "./libs/instrumentation/AutoInstrumentation";
import {
  clearTelemetryInitializationFailure,
  recordTelemetryInitializationFailure,
} from "./libs/diagnostics/TelemetryInitializationState";
import { TelemetryAutoInstrumentationProblem } from "./libs/problems/TelemetryAutoInstrumentationProblem";
import {
  LegacyTelemetrySignalConfigProblem,
  MAX_TELEMETRY_LIFECYCLE_TIMEOUT_MS,
  OtlpEndpointRequiredProblem,
  TelemetryBatchConfigurationProblem,
  TelemetryForceFlushTimeoutInvalidProblem,
  TelemetryInitializationConflictProblem,
  TelemetryRuntimeProblem,
  TelemetryShutdownTimeoutInvalidProblem,
  TelemetryShutdownTimeoutProblem,
} from "./libs/problems/TelemetryProblems";
import { resolveDeploymentEnvironment } from "./libs/resources/DeploymentEnvironment";
import { startSdkWithGlobalRollback } from "./libs/runtime/startSdkWithGlobalRollback";
import type {
  TelemetryBatchConfigurationConstraint,
  TelemetryBatchConfigurationField,
} from "./libs/problems/TelemetryProblems";

class TelemetryRuntime {
  private static instance: TelemetryRuntime | null = null;
  private sdk: NodeSDK | null = null;
  private processor: BatchSpanProcessor | null = null;
  private initializationCleanup: Array<() => void | Promise<void>> = [];
  private readonly rolledBackInstrumentations = new WeakSet<Instrumentation>();
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private shutdownPromise: Promise<ShutdownResult> | null = null;
  private sdkShutdownPromise: Promise<void> | null = null;
  private shutdownFailure: TelemetryRuntimeProblem | TelemetryShutdownTimeoutProblem | null = null;
  private config: TelemetryConfig | null = null;
  private configFingerprint: string | null = null;
  private enabledAutoInstrumentationModules: string[] = [];
  private activeInstrumentations: Instrumentation[] = [];
  private ownsTracerProvider = false;
  private ownsMeterProvider = false;
  private ownsLoggerProvider = false;
  private lifecycleSkipReason: TelemetryLifecycleSkipReason | null = null;
  private readonly fingerprintIdentities = new WeakMap<object, number>();
  private nextFingerprintIdentity = 1;

  private constructor() {}

  private async createSampler(config: TelemetryConfig): Promise<Sampler | undefined> {
    const traceConfig = config.trace ?? {};

    if (traceConfig.sampler) {
      return traceConfig.sampler;
    }

    if (traceConfig.probability === undefined) {
      return undefined;
    }

    const { ProbabilitySampler } = await import("./libs/samplers/ProbabilitySampler");
    return new ProbabilitySampler({ probability: traceConfig.probability });
  }

  private createRuntimeProblem(
    phase: "init" | "forceFlush" | "shutdown",
    error: unknown,
  ): TelemetryRuntimeProblem {
    return error instanceof TelemetryRuntimeProblem
      ? error
      : new TelemetryRuntimeProblem(phase, error);
  }

  static getInstance(): TelemetryRuntime {
    if (!TelemetryRuntime.instance) {
      TelemetryRuntime.instance = new TelemetryRuntime();
    }
    return TelemetryRuntime.instance;
  }

  async init(config: TelemetryConfig): Promise<void> {
    if (this.shutdownPromise || this.shutdownFailure) {
      throw new TelemetryInitializationConflictProblem(this.getInitializationState());
    }

    const requestedConfig = snapshotTelemetryConfig(config);
    clearTelemetryInitializationFailure(this);
    let requestedFingerprint: string;

    try {
      const legacySignals = getLegacyTelemetrySignals(requestedConfig);
      if (legacySignals) {
        throw new LegacyTelemetrySignalConfigProblem(legacySignals);
      }

      validateBatchSpanProcessorConfig(requestedConfig);
      requestedFingerprint = this.createConfigFingerprint(requestedConfig);
    } catch (error) {
      recordTelemetryInitializationFailure(this, requestedConfig, error);
      throw error;
    }

    if (this.configFingerprint !== null) {
      if (this.configFingerprint !== requestedFingerprint) {
        throw new TelemetryInitializationConflictProblem(this.getInitializationState());
      }
      if (this.initialized) {
        return;
      }
      if (this.initPromise) {
        return this.initPromise;
      }
      return;
    }

    config = requestedConfig;
    this.config = config;
    this.configFingerprint = requestedFingerprint;

    if (config.enabled === false || config.trace?.enabled === false || isOtelSdkDisabled()) {
      this.lifecycleSkipReason =
        config.enabled === false
          ? "telemetry-disabled"
          : config.trace?.enabled === false
            ? "tracing-disabled"
            : "sdk-disabled";
      // A disabled runtime still owns this configuration until shutdown clears the contract.
      return;
    }

    this.initPromise = (async () => {
      const [
        { defaultResource, resourceFromAttributes },
        { NodeSDK },
        traceBaseModule,
        { OTLPTraceExporter },
        { registerInstrumentations },
      ] = await Promise.all([
        import("@opentelemetry/resources"),
        import("@opentelemetry/sdk-node"),
        import("@opentelemetry/sdk-trace-base"),
        import("@opentelemetry/exporter-trace-otlp-http"),
        import("@opentelemetry/instrumentation"),
      ]);

      const BatchSpanProcessor = traceBaseModule.BatchSpanProcessor;

      const traceConfig = config.trace ?? {};
      const sampler = await this.createSampler(config);

      try {
        const instrumentationEnvironment = resolveInstrumentationEnvironment(config);
        const resolvedInstrumentation = await resolveAutoInstrumentation(
          traceConfig.autoInstrumentation,
          instrumentationEnvironment,
          traceConfig.instrumentations ?? [],
        );

        this.activeInstrumentations = resolvedInstrumentation.instrumentations;
        this.initializationCleanup = this.activeInstrumentations.map((instrumentation) => () => {
          instrumentation.disable();
          this.rolledBackInstrumentations.add(instrumentation);
        });
        // Bind callbacks before observing SDK-owned globals. A callback may start an independent SDK.
        registerInstrumentations({ instrumentations: this.activeInstrumentations });
        for (const instrumentation of this.activeInstrumentations) {
          if (this.rolledBackInstrumentations.has(instrumentation)) {
            if (instrumentation.getConfig().enabled) instrumentation.enable();
            this.rolledBackInstrumentations.delete(instrumentation);
          }
        }

        const resource = defaultResource().merge(
          resourceFromAttributes({
            [SEMRESATTRS_SERVICE_NAME]: config.serviceName,
            [SEMRESATTRS_SERVICE_VERSION]: config.serviceVersion ?? "0.0.0",
            ...config.resourceAttributes,
            [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: resolveDeploymentEnvironment(config),
          }),
        );

        if (traceConfig.enabled !== false) {
          const endpoint = resolveTraceExporterUrl(traceConfig.exporterUrl);

          if (!endpoint) {
            throw new OtlpEndpointRequiredProblem();
          }

          const exporter = new OTLPTraceExporter({
            url: endpoint,
            ...(traceConfig.exporterHeaders !== undefined && {
              headers: traceConfig.exporterHeaders,
            }),
          });

          this.initializationCleanup.push(retainShutdownResult(exporter));
          this.processor = new BatchSpanProcessor(exporter, {
            scheduledDelayMillis: traceConfig.batchTimeout ?? 5000,
            maxQueueSize: traceConfig.batchCount ?? 2048,
            maxExportBatchSize: traceConfig.batchSize ?? 512,
          });
          this.initializationCleanup.push(retainShutdownResult(this.processor));
        }

        const tracerProviderBefore = getTracerProviderIdentity();
        const meterProviderBefore = metrics.getMeterProvider();
        const loggerProviderBefore = logs.getLoggerProvider();
        const sdk = new NodeSDK({
          resource,
          ...(this.processor !== null && { spanProcessor: this.processor }),
          ...(sampler !== undefined && { sampler }),
          instrumentations: [],
          // This runtime owns traces only, including when SDK construction fails.
          logRecordProcessors: [],
          metricReaders: [],
        });
        this.sdk = sdk;

        try {
          startSdkWithGlobalRollback(() => sdk.start(), this.initializationCleanup);
        } finally {
          // Stop SDK-owned providers before releasing the context they use while flushing.
          this.initializationCleanup.push(() => sdk.shutdown());
          // start() can install globals before throwing. Capture only this attempt's replacements.
          const tracerProvider = getTracerProviderIdentity();
          const meterProvider = metrics.getMeterProvider();
          const loggerProvider = logs.getLoggerProvider();
          this.ownsTracerProvider = tracerProvider !== tracerProviderBefore;
          this.ownsMeterProvider = meterProvider !== meterProviderBefore;
          this.ownsLoggerProvider = loggerProvider !== loggerProviderBefore;
          this.initializationCleanup.push(
            () => {
              if (this.ownsTracerProvider && getTracerProviderIdentity() === tracerProvider)
                trace.disable();
            },
            () => {
              if (this.ownsMeterProvider && metrics.getMeterProvider() === meterProvider)
                metrics.disable();
            },
            () => {
              if (this.ownsLoggerProvider && logs.getLoggerProvider() === loggerProvider)
                logs.disable();
            },
          );
        }
        if (!this.ownsTracerProvider) {
          this.lifecycleSkipReason = "external-tracer-provider";
        }
        this.enabledAutoInstrumentationModules = resolvedInstrumentation.enabledModules;
        this.initialized = true;
        this.initializationCleanup = [];
      } catch (error) {
        this.initialized = false;
        const cleanupFailures = await this.rollbackInitialization();
        if (cleanupFailures.length > 0) {
          cleanupFailures.unshift(error);
          const cause = new AggregateError(
            cleanupFailures,
            "Telemetry startup and rollback failed",
            { cause: error },
          );
          // Timed-out teardown may still reject later; both retained Problems expose those failures.
          cause.errors = cleanupFailures;
          this.shutdownFailure = this.createRuntimeProblem("shutdown", cause);
          throw this.createRuntimeProblem("init", cause);
        }
        this.sdk = null;
        this.processor = null;
        this.activeInstrumentations = [];
        this.ownsTracerProvider = false;
        this.ownsMeterProvider = false;
        this.ownsLoggerProvider = false;
        this.enabledAutoInstrumentationModules = [];
        if (
          error instanceof OtlpEndpointRequiredProblem ||
          error instanceof TelemetryAutoInstrumentationProblem
        ) {
          throw error;
        }
        throw this.createRuntimeProblem("init", error);
      }
    })();

    try {
      await this.initPromise;
    } catch (error) {
      if (!this.shutdownFailure) {
        this.clearInitializationContract();
      } else {
        this.initPromise = null;
      }
      recordTelemetryInitializationFailure(this, requestedConfig, error);
      throw error;
    } finally {
      if (this.initialized) {
        this.initPromise = null;
      }
    }
  }

  /** Unwinds one attempt in dependency order; its failure list remains live after a timeout. */
  private async rollbackInitialization(): Promise<unknown[]> {
    const failures: unknown[] = [];
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const rollback = async () => {
      for (const cleanup of [...this.initializationCleanup].reverse()) {
        try {
          await cleanup();
        } catch (error) {
          if (!failures.includes(error)) failures.push(error);
        }
      }
    };
    try {
      await Promise.race([
        rollback(),
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(
            () =>
              reject(
                new TelemetryRuntimeProblem(
                  "shutdown",
                  "startup rollback timed out after 30000ms; restart the process before reinitializing.",
                ),
              ),
            30000,
          );
        }),
      ]);
      if (failures.length === 0) this.initializationCleanup = [];
    } catch (error) {
      failures.push(error);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
    return failures;
  }

  async forceFlush(timeoutMillis = 30_000): Promise<ForceFlushResult> {
    if (!isValidLifecycleTimeout(timeoutMillis)) {
      throw new TelemetryForceFlushTimeoutInvalidProblem(timeoutMillis);
    }

    const pendingShutdown = this.shutdownPromise;
    if (pendingShutdown) {
      await pendingShutdown;
    }
    if (this.shutdownFailure) {
      throw this.shutdownFailure;
    }

    const pendingInit = this.initPromise;
    if (pendingInit) {
      try {
        await pendingInit;
      } catch (error) {
        this.initialized = false;
        this.initPromise = null;
        throw error;
      }
    }

    const reason = this.getLifecycleSkipReason();
    if (reason) {
      return { outcome: "skipped", reason, flushedSpans: 0 };
    }

    if (!this.processor) {
      return { outcome: "unsupported", reason: "not-initialized", flushedSpans: 0 };
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    try {
      const flushPromise = this.processor.forceFlush();
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () =>
            reject(new TelemetryRuntimeProblem("forceFlush", `timed out after ${timeoutMillis}ms`)),
          timeoutMillis,
        );
      });

      await Promise.race([flushPromise, timeoutPromise]);

      return {
        outcome: "completed",
        flushedSpans: -1,
      };
    } catch (error) {
      return {
        outcome: "failed",
        flushedSpans: -1,
        error: this.createRuntimeProblem("forceFlush", error),
      };
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  }

  async shutdown(timeoutMillis?: number): Promise<ShutdownResult> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    if (this.shutdownFailure instanceof TelemetryRuntimeProblem) {
      throw this.shutdownFailure;
    }

    const effectiveTimeout = timeoutMillis === undefined ? 30000 : timeoutMillis;
    if (!isValidLifecycleTimeout(effectiveTimeout)) {
      throw new TelemetryShutdownTimeoutInvalidProblem(effectiveTimeout);
    }

    this.initialized = false;
    const shutdownPromise = Promise.resolve().then(() => this.performShutdown(effectiveTimeout));
    this.shutdownPromise = shutdownPromise;

    try {
      return await shutdownPromise;
    } finally {
      if (this.shutdownPromise === shutdownPromise) {
        this.shutdownPromise = null;
      }
    }
  }

  private async performShutdown(timeoutMillis: number): Promise<ShutdownResult> {
    const pendingInit = this.initPromise;
    if (pendingInit) {
      try {
        await pendingInit;
      } catch (error) {
        this.initialized = false;
        this.initPromise = null;
        throw error;
      }
    }

    this.initialized = false;

    if (!this.sdk) {
      const reason = this.getLifecycleSkipReason();
      this.initPromise = null;
      this.shutdownFailure = null;
      this.clearInitializationContract();
      return reason
        ? { outcome: "skipped", reason }
        : { outcome: "unsupported", reason: "not-initialized" };
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    try {
      const sdkShutdownPromise = this.sdkShutdownPromise ?? this.sdk.shutdown();
      this.sdkShutdownPromise = sdkShutdownPromise;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new TelemetryShutdownTimeoutProblem(timeoutMillis)),
          timeoutMillis,
        );
      });

      await Promise.race([sdkShutdownPromise, timeoutPromise]);
      this.cleanupOpenTelemetryState();
      this.sdk = null;
      this.processor = null;
      this.sdkShutdownPromise = null;
      this.activeInstrumentations = [];
      this.ownsTracerProvider = false;
      this.ownsMeterProvider = false;
      this.ownsLoggerProvider = false;
      this.enabledAutoInstrumentationModules = [];
      this.initPromise = null;
      this.shutdownFailure = null;
      this.clearInitializationContract();
      return { outcome: "completed" };
    } catch (error) {
      const problem =
        error instanceof TelemetryShutdownTimeoutProblem
          ? error
          : this.createRuntimeProblem("shutdown", error);
      this.shutdownFailure = problem;
      throw problem;
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  }

  private cleanupOpenTelemetryState(): void {
    const failures: unknown[] = [];
    const cleanupOperations: Array<() => void> = [
      ...this.activeInstrumentations.map((instrumentation) => () => instrumentation.disable()),
      ...(this.ownsTracerProvider ? [() => trace.disable()] : []),
      ...(this.ownsMeterProvider ? [() => metrics.disable()] : []),
      ...(this.ownsLoggerProvider ? [() => logs.disable()] : []),
    ];

    for (const cleanup of cleanupOperations) {
      try {
        cleanup();
      } catch (error) {
        failures.push(error);
      }
    }

    if (failures.length > 0) {
      const cause =
        failures.length === 1
          ? failures[0]
          : Object.assign(new Error("Telemetry cleanup failed"), { failures: [...failures] });
      throw new TelemetryRuntimeProblem("shutdown", cause);
    }
  }

  static async reset(): Promise<void> {
    const instance = TelemetryRuntime.instance;
    if (instance) {
      await instance.shutdown();
      TelemetryRuntime.instance = null;
    }
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  isEnabled(): boolean {
    return this.isInitialized();
  }

  getConfig(): TelemetryConfig | null {
    if (!this.config) {
      return null;
    }
    return snapshotTelemetryConfig(this.config);
  }

  getEnabledAutoInstrumentationModules(): string[] {
    return [...this.enabledAutoInstrumentationModules];
  }

  getLifecycleSkipReason(): TelemetryLifecycleSkipReason | null {
    return this.lifecycleSkipReason;
  }

  private getInitializationState():
    | "disabled"
    | "initialized"
    | "initializing"
    | "shutting-down"
    | "shutdown-timed-out"
    | "shutdown-failed" {
    if (this.shutdownPromise) {
      return "shutting-down";
    }
    if (this.shutdownFailure) {
      return this.shutdownFailure instanceof TelemetryShutdownTimeoutProblem
        ? "shutdown-timed-out"
        : "shutdown-failed";
    }
    if (this.initPromise) {
      return "initializing";
    }
    return this.initialized ? "initialized" : "disabled";
  }

  private clearInitializationContract(): void {
    this.config = null;
    this.configFingerprint = null;
    this.initPromise = null;
    this.lifecycleSkipReason = null;
    clearTelemetryInitializationFailure(this);
  }

  private createConfigFingerprint(config: TelemetryConfig): string {
    const trace = config.trace ?? {};
    const instrumentationEnvironment = resolveInstrumentationEnvironment(config);
    const autoInstrumentationPlan = createAutoInstrumentationConfigPlan(
      trace.autoInstrumentation,
      instrumentationEnvironment,
    );
    const customInstrumentations = mergeCustomInstrumentations(
      trace.instrumentations ?? [],
      autoInstrumentationPlan.normalized.enabled
        ? (autoInstrumentationPlan.normalized.customInstrumentations ?? [])
        : [],
    );
    const customInstrumentationNames = new Set(
      customInstrumentations
        .map((instrumentation) => instrumentation.instrumentationName ?? "")
        .filter((name) => name.length > 0),
    );
    const automaticModules = autoInstrumentationPlan.selectedNames.filter(
      (module) => !customInstrumentationNames.has(module),
    );
    const autoInstrumentation = {
      enabled: autoInstrumentationPlan.normalized.enabled,
      modules: automaticModules,
      moduleOptions: Object.fromEntries(
        automaticModules.flatMap((module) => {
          const options = autoInstrumentationPlan.optionsByName.get(module);
          return options ? [[module, options]] : [];
        }),
      ),
    };
    const semanticConfig = {
      serviceName: config.serviceName,
      serviceVersion: config.serviceVersion ?? "0.0.0",
      environment: resolveDeploymentEnvironment(config),
      enabled: config.enabled !== false,
      resourceAttributes: {
        ...config.resourceAttributes,
        [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: resolveDeploymentEnvironment(config),
      },
      trace: {
        enabled: trace.enabled !== false,
        exporterUrl: resolveTraceExporterUrl(trace.exporterUrl),
        exporterHeaders: trace.exporterHeaders ?? {},
        sampler: trace.sampler ?? null,
        probability: trace.sampler ? undefined : trace.probability,
        batchTimeout: trace.batchTimeout ?? 5000,
        batchCount: trace.batchCount ?? 2048,
        batchSize: trace.batchSize ?? 512,
        instrumentations: customInstrumentations,
        autoInstrumentation,
      },
    };
    return canonicalizeFingerprintValue(semanticConfig, (value) =>
      this.getFingerprintIdentity(value),
    );
  }

  private getFingerprintIdentity(value: object): number {
    const existing = this.fingerprintIdentities.get(value);
    if (existing !== undefined) {
      return existing;
    }
    const identity = this.nextFingerprintIdentity;
    this.nextFingerprintIdentity += 1;
    this.fingerprintIdentities.set(value, identity);
    return identity;
  }
}

// The SDK may take ownership only partway through start(). Every owner joins the same teardown.
/** Shares a dependency teardown result between SDK ownership and fallback cleanup. */
function retainShutdownResult(resource: { shutdown(): Promise<void> }): () => Promise<void> {
  const shutdown = resource.shutdown.bind(resource);
  let result: Promise<void> | undefined;
  resource.shutdown = () => (result ??= Promise.resolve().then(shutdown));
  return resource.shutdown;
}

function getTracerProviderIdentity(): TracerProvider {
  const provider = trace.getTracerProvider();
  return provider instanceof ProxyTracerProvider ? provider.getDelegate() : provider;
}

function isOtelSdkDisabled(): boolean {
  return process.env["OTEL_SDK_DISABLED"]?.trim().toLowerCase() === "true";
}

function isValidLifecycleTimeout(timeoutMillis: number): boolean {
  return (
    Number.isSafeInteger(timeoutMillis) &&
    timeoutMillis >= 1 &&
    timeoutMillis <= MAX_TELEMETRY_LIFECYCLE_TIMEOUT_MS
  );
}

const MAX_BATCH_PROCESSOR_INTEGER = 2_147_483_647;
const DEFAULT_BATCH_COUNT = 2048;
const DEFAULT_BATCH_SIZE = 512;

function validateBatchSpanProcessorConfig(config: TelemetryConfig): void {
  const traceConfig = config.trace;
  if (!traceConfig) {
    return;
  }

  validateBatchInteger(traceConfig.batchTimeout, "batchTimeout", 0, "non-negative-int32");
  validateBatchInteger(traceConfig.batchCount, "batchCount", 1, "positive-int32");
  validateBatchInteger(traceConfig.batchSize, "batchSize", 1, "positive-int32");

  const batchCount = traceConfig.batchCount ?? DEFAULT_BATCH_COUNT;
  const batchSize = traceConfig.batchSize ?? DEFAULT_BATCH_SIZE;
  if (batchSize > batchCount) {
    throw new TelemetryBatchConfigurationProblem(
      "batchSize",
      "less-than-or-equal-to-batchCount",
      batchSize,
    );
  }
}

function validateBatchInteger(
  value: unknown,
  field: TelemetryBatchConfigurationField,
  minimum: 0 | 1,
  constraint: Exclude<TelemetryBatchConfigurationConstraint, "less-than-or-equal-to-batchCount">,
): void {
  if (
    value !== undefined &&
    (typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < minimum ||
      value > MAX_BATCH_PROCESSOR_INTEGER)
  ) {
    throw new TelemetryBatchConfigurationProblem(field, constraint, value);
  }
}

function getLegacyTelemetrySignals(
  config: TelemetryConfig,
): readonly ["logs" | "metrics", ...("logs" | "metrics")[]] | undefined {
  const signals: ("logs" | "metrics")[] = [];
  for (const signal of ["metrics", "logs"] as const) {
    if (Object.prototype.hasOwnProperty.call(config, signal)) {
      signals.push(signal);
    }
  }
  const firstSignal = signals[0];
  return firstSignal ? [firstSignal, ...signals.slice(1)] : undefined;
}

function snapshotTelemetryConfig(config: TelemetryConfig): TelemetryConfig {
  return {
    ...config,
    ...(config.resourceAttributes && { resourceAttributes: { ...config.resourceAttributes } }),
    ...(config.trace && {
      trace: {
        ...config.trace,
        ...(config.trace.exporterHeaders && {
          exporterHeaders: { ...config.trace.exporterHeaders },
        }),
        ...(config.trace.instrumentations && {
          instrumentations: [...config.trace.instrumentations],
        }),
        ...(config.trace.autoInstrumentation && {
          autoInstrumentation: {
            ...config.trace.autoInstrumentation,
            ...(config.trace.autoInstrumentation.modules && {
              modules: [...config.trace.autoInstrumentation.modules],
            }),
            ...(config.trace.autoInstrumentation.excludeModules && {
              excludeModules: [...config.trace.autoInstrumentation.excludeModules],
            }),
            ...(config.trace.autoInstrumentation.customInstrumentations && {
              customInstrumentations: [...config.trace.autoInstrumentation.customInstrumentations],
            }),
            ...(config.trace.autoInstrumentation.moduleOptions && {
              moduleOptions: Object.fromEntries(
                Object.entries(config.trace.autoInstrumentation.moduleOptions).map(
                  ([module, options]) => [module, { ...options }],
                ),
              ),
            }),
            ...(config.trace.autoInstrumentation.exclude && {
              exclude: [...config.trace.autoInstrumentation.exclude],
            }),
            ...(config.trace.autoInstrumentation.include && {
              include: [...config.trace.autoInstrumentation.include],
            }),
          },
        }),
      },
    }),
  };
}

function resolveInstrumentationEnvironment(config: TelemetryConfig): "lambda" | "node" {
  return config.resourceAttributes?.["cloud.platform"] === "aws_lambda" ||
    process.env["AWS_LAMBDA_FUNCTION_NAME"] !== undefined ||
    process.env["AWS_EXECUTION_ENV"]?.includes("AWS_Lambda") === true
    ? "lambda"
    : "node";
}

function resolveTraceExporterUrl(exporterUrl: string | undefined): string | undefined {
  if (exporterUrl !== undefined) {
    return exporterUrl;
  }

  const tracesEndpoint = process.env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"]?.trim();
  if (tracesEndpoint) {
    return tracesEndpoint;
  }

  const baseEndpoint = process.env["OTEL_EXPORTER_OTLP_ENDPOINT"]?.trim();
  if (!baseEndpoint) {
    return baseEndpoint;
  }
  const baseUrl = baseEndpoint.endsWith("/") ? baseEndpoint : `${baseEndpoint}/`;
  return `${baseUrl}v1/traces`;
}

function canonicalizeFingerprintValue(
  value: unknown,
  getIdentity: (value: object) => number,
  ancestors = new WeakSet<object>(),
): string {
  if (value === undefined) {
    return "undefined";
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isNaN(value) ? "number:NaN" : `number:${String(value)}`;
  }
  if (typeof value === "function") {
    return `identity:${getIdentity(value)}`;
  }
  if (typeof value !== "object") {
    return `${typeof value}:${String(value)}`;
  }

  if (ancestors.has(value)) {
    return `identity:${getIdentity(value)}`;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null) {
    return `identity:${getIdentity(value)}`;
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((entry) => canonicalizeFingerprintValue(entry, getIdentity, ancestors)).join(",")}]`;
    }
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalizeFingerprintValue(record[key], getIdentity, ancestors)}`,
      )
      .join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

type TelemetryLifecycleSkipReason =
  | "telemetry-disabled"
  | "tracing-disabled"
  | "sdk-disabled"
  | "external-tracer-provider";

type ForceFlushResult =
  | { outcome: "completed"; flushedSpans: -1 }
  | { outcome: "skipped"; reason: TelemetryLifecycleSkipReason; flushedSpans: 0 }
  | { outcome: "unsupported"; reason: "not-initialized"; flushedSpans: 0 }
  | { outcome: "failed"; flushedSpans: -1; error: TelemetryRuntimeProblem };

type ShutdownResult =
  | { outcome: "completed" }
  | { outcome: "skipped"; reason: TelemetryLifecycleSkipReason }
  | { outcome: "unsupported"; reason: "not-initialized" };

export { TelemetryRuntime };
export type { ForceFlushResult, ShutdownResult, TelemetryLifecycleSkipReason };
