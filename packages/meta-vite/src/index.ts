// @croco/meta-vite — Croco-native Vite SSR/RSC meta-framework
export { generateSitemap } from "./libs/sitemap/generateSitemap";
export { FileSitemapPublisher } from "./libs/sitemap/FileSitemapPublisher";
export { createSitemapHandler } from "./libs/sitemap/createSitemapHandler";
export { SitemapProblem } from "./libs/sitemap/SitemapProblem";
export type { SitemapAccess, SitemapHandlerOptions } from "./libs/sitemap/createSitemapHandler";
export type {
  SitemapEntry,
  SitemapSource,
  SitemapPolicy,
  SitemapReport,
  SitemapGeneration,
  SitemapExclusionReason,
  SitemapPublication,
  SitemapPublisher,
} from "./libs/sitemap/types";
//
// v1 public API:
// - defineRoute: flat code-based route registration
// - createMetaFetchHandler: Fetch-based render handler factory
// - crocoMetaVitePlugin: Vite 6 Environment API plugin shell
// - RuntimeContext: provider-neutral context type
// - CrocoFetchHandler: core fetch handler type
// - createCloudflareHandler, createCloudflareComposedHandler, createLambdaHandler, createLambdaComposedHandler,
//   createNodeHandler,
//   createNodeComposedHandler: provider adapters
// - ISR types: CacheStore integration for TTL-only ISR
// - head(): minimal metadata API helper

export type {
  ServerActionConfig,
  ServerActionFailureResult,
  ServerActionHandlerResult,
  ServerActionContractIR,
  ServerActionOutputContract,
  ServerActionProblemContract,
  ServerActionProblemKind,
  ServerActionResult,
  ServerActionSuccessResult,
  ServerActionValidationFields,
} from "./libs/actions/serverActions";
// Server actions
export {
  createServerActionRegistry,
  createServerAction,
  createServerActionHandler,
  createServerActionSuccess,
  createServerActionSuccessResponse,
  dispatchServerAction,
  resetServerActions,
  ServerActionInvalidContentTypeProblem,
  ServerActionDuplicateRegistrationProblem,
  ServerActionInvalidPathProblem,
  ServerActionForbiddenOriginProblem,
  ServerActionMalformedBodyProblem,
  ServerActionNotFoundProblem,
  ServerActionRegistry,
  ServerActionValidationProblem,
  unregisterServerAction,
} from "./libs/actions/serverActions";
export type { SsgRenderedArtifact, SsgRenderFunction } from "./libs/build/ssgPrerender";
// Build helpers
export { prerenderSsgRoutes, renderRouteToString } from "./libs/build/ssgPrerender";
export {
  createMetaViteRouteManifest,
  createMetaViteRouteManifestFromRegistry,
  META_VITE_ROUTE_MANIFEST_COMPONENT_REF_REQUIRED,
  META_VITE_ROUTE_MANIFEST_SCHEMA_VERSION,
  MetaViteRouteManifestError,
  MetaViteUnsupportedCapabilityProblem,
  serializeMetaViteRouteManifest,
  writeMetaViteRouteManifest,
} from "./libs/build/routeManifest";
export type {
  MetaViteApiRouteManifestEntry,
  MetaVitePageRouteManifestEntry,
  MetaViteRouteManifest,
  MetaViteRouteManifestRegistryOptions,
  MetaViteRouteManifestSource,
  MetaViteRouteRegistryManifestSource,
  MetaViteRuntimeCapability,
  MetaViteRuntimeRequirement,
  MetaViteRuntimeRequirementCode,
  MetaViteServerActionManifestEntry,
  MetaViteServerActionRegistryManifestSource,
} from "./libs/build/routeManifest";
export {
  checkMetaViteFrontendActionManifestFile,
  createMetaViteFrontendActionManifest,
  createMetaViteFrontendActionManifestFromRegistry,
  serializeMetaViteFrontendActionManifest,
  writeMetaViteFrontendActionManifest,
} from "./libs/build/frontendActionManifest";
export type {
  MetaViteFrontendActionManifestRegistryOptions,
  MetaViteFrontendActionManifestSource,
  MetaViteServerActionRegistryFrontendActionManifestSource,
} from "./libs/build/frontendActionManifest";
export { createIsrHandler } from "./libs/isr/createIsrHandler";
export { createIsrMiddleware } from "./libs/isr/isrMiddleware";
export {
  createPrivateInput,
  formatPersonalizedInspectEvent,
  hashPersonalizedCacheKey,
  loadPersonalizedFragments,
  PersonalizedFragmentProblem,
  renderPersonalizedResponse,
} from "./libs/isr/personalizedFragments";
export type {
  PersonalizedFragmentCacheOptions,
  PersonalizedFragmentInspectEvent,
  PersonalizedFragmentLoader,
  PersonalizedFragmentResult,
  PersonalizedFragmentStore,
  PersonalizedPrivateInput,
  PersonalizedPrivateLoader,
  PersonalizedPublicInput,
  PersonalizedRenderInput,
} from "./libs/isr/personalizedFragments";
export {
  createDurableIsrCacheProfile,
  createLocalIsrCacheProfile,
  evaluateIsrRuntimeSupport,
} from "./libs/isr/runtimeSupport";
// ISR
export type {
  DurableIsrCacheStoreProfileOptions,
  IsrCacheDurability,
  IsrCacheStoreProfile,
  IsrRuntime,
  IsrRuntimeDiagnostic,
  IsrRuntimeDiagnosticCode,
  IsrRuntimeDiagnosticSeverity,
  IsrRuntimeSupportOptions,
  IsrRuntimeSupportReport,
} from "./libs/isr/runtimeSupport";
export type {
  IsrCacheAdapter,
  IsrCacheStore,
  IsrMiddleware,
  IsrMiddlewareOptions,
} from "./libs/isr/types";
// Output contract
export type { MetaDeployTarget, MetaOutputContractOptions } from "./libs/output/outputContract";
export { createMetaOutputContract } from "./libs/output/outputContract";
// Provider adapters
export {
  createCloudflareComposedHandler,
  createCloudflareHandler,
} from "./libs/providers/cloudflare";
export { createLambdaComposedHandler, createLambdaHandler } from "./libs/providers/lambda";
export {
  createNodeComposedHandler,
  createNodeHandler,
  NodeRequestOriginProblem,
} from "./libs/providers/node";
export type { NodeHandlerOptions } from "./libs/providers/node";
export type { MetaFetchHandlerOptions } from "./libs/render/composeHandler";
// Render core
export { createMetaFetchHandler } from "./libs/render/composeHandler";
export {
  createDeferredRegionStore,
  DeferredRegionCancelledError,
  DeferredRegionTimeoutError,
  DeferredRegionUnknownError,
} from "./libs/render/deferredRegions";
export type { DeferredRegionReader } from "./libs/render/deferredRegions";
export { defineDeferredRegion } from "./libs/render/defineDeferredRegion";
export type {
  DeferredRegionOutletProps,
  PlacedDeferredRegion,
} from "./libs/render/defineDeferredRegion";
export { RenderServer } from "./libs/render/renderServer";
export {
  applyShellStreamHeaders,
  resolveShellStreamPolicy,
  SHELL_STREAM_DEFAULT_DEADLINE_MS,
  SHELL_STREAM_DEFAULT_MAX_BUFFERED_BYTES,
  SHELL_STREAM_DEFAULT_REGION_TIMEOUT_MS,
  SHELL_STREAM_DELIVERY_HEADER,
  SHELL_STREAM_MAX_BUFFERED_BYTES_CODE,
  SHELL_STREAM_RENDER_ABORTED_CODE,
  SHELL_STREAM_SERVER_TIMING,
  ShellStreamAbortedError,
  ShellStreamMaxBufferedBytesError,
} from "./libs/render/shellStream";
export type {
  ShellStreamDelivery,
  ShellStreamPolicy,
  ShellStreamRequest,
} from "./libs/render/shellStream";
export type { CrocoApiHandlerResult, CrocoFetchHandler, RuntimeContext } from "./libs/render/types";
export type {
  DeferredRegionDefinition,
  DeferredRegionLoader,
  DeferredRegionLoaderInput,
  PageRouteStreamDefinition,
  ShellDecision,
  ShellDecisionInput,
  ShellRenderOptions,
  ShellRuntimeContext,
  ShellRuntimePlatform,
  ShellSettleSummary,
} from "./libs/routes/shell";
export { defineApiRoute } from "./libs/routes/defineApiRoute";
export { defineRoute } from "./libs/routes/defineRoute";
// Head metadata
export type { HeadMetadata } from "./libs/routes/head";
export { head } from "./libs/routes/head";
export {
  RouteConflictError,
  RouteRegistry,
  ShellRouteDefinitionError,
} from "./libs/routes/routeRegistry";
// Route definitions
export type {
  ApiMethod,
  ApiRouteDefinition,
  ApiRouteHandler,
  ApiRouteIR,
  PageRouteDefinition,
  PageRouteIR,
  RenderMode,
  RenderRouteComponentProps,
  RenderRouteIR,
} from "./libs/routes/types";
// RSC Flight path (official `@vitejs/plugin-rsc` + `react-server-dom-webpack`).
// NOTE: `RscFlightEncodeFailedProblem` (isolated child-process encoder) and
// `RscEncoderEntryInputProblem` (encoder entry) intentionally stay out of the
// main entrypoint: they import `react-server-dom-webpack/server.node`, which
// requires the `react-server` condition and would break plain-Node consumers
// of `dist/index.mjs`. They remain reachable through the `./rsc/encoder`
// subpath (`dist/libs/rsc/flightEncode.entry.*`), which runs isolated.
// The version handshake a browser performs is reachable through the
// `./rsc/browser` subpath: this entrypoint pulls in the render and build
// modules, so a client bundle must not import it from the package root.
export {
  assertRscClientManifestVersion,
  assertRscServerReferenceUnsupported,
  composeRscClientManifestVersion,
  createRscBrowserFlightHeaders,
  createRscComponentProps,
  createRscFlightHeaders,
  createRscHtmlShell,
  isRscRoute,
  parseRscFlightRequest,
  readRscClientManifestVersion,
  resolveRscClientManifestVersion,
  RSC_CLIENT_BUILD_FILE,
  RSC_CLIENT_MANIFEST_VERSION,
  RSC_FLIGHT_CONTENT_TYPE,
  RSC_FLIGHT_VERSION,
  RSC_MANIFEST_ELEMENT_ID,
  RscClientBuildIdProblem,
  RscClientManifestMismatchProblem,
  RscClientReferenceMissingProblem,
  RscFlightNotAcceptableProblem,
  RscServerReferenceNotSupportedProblem,
} from "./libs/rsc/flight";
// Production Node path: load a `@vitejs/plugin-rsc` build and pass it to
// `RenderServer`. The build's own entries use `./rsc/server` and `./rsc/ssr`.
export { readRscInitialFlight, RscInitialFlightIncompleteProblem } from "./libs/rsc/flight";
export { RscRouteNotInBuildProblem } from "./libs/rsc/buildEntry";
export { loadRscBuild, RscBuildInvalidProblem } from "./libs/rsc/loadRscBuild";
export { RscBuildValueUnsupportedProblem } from "./libs/rsc/plainData";
export {
  RscBuildActionNotFoundProblem,
  RscBuildWorkerFailedProblem,
  RscBuildWorkerUnavailableProblem,
} from "./libs/rsc/rscBuildWorkerClient";
export type { LoadRscBuildOptions } from "./libs/rsc/loadRscBuild";
export { createRscAssetHandler } from "./libs/rsc/rscAssets";
export type { RscAssetHandler } from "./libs/rsc/rscAssets";
export type {
  RscBuild,
  RscBuildRoute,
  RscDocumentRender,
  RscFlightRenderInput,
  RscHtmlRenderInput,
  RscRenderRequest,
  RscServerAction,
  RscServerActionOptions,
  RscServerEntry,
  RscSsrEntry,
} from "./libs/rsc/buildEntry";
export type {
  RscFlightEncoder,
  RscFlightRequest,
  RscHtmlShellOptions,
  RscManifestDocument,
  RscManifestElement,
  RscBuildRenderOptions,
  RscEncoderRenderOptions,
  RscRenderOptions,
} from "./libs/rsc/flight";
export type {
  RscClientManifestLike,
  RscSsrCodec,
  RscSsrDecodeOptions,
  RscSsrDecodeResult,
} from "./libs/rsc/ssrDecode";
export { decodeFlightToHtmlStream } from "./libs/rsc/ssrDecode";
// Vite plugin
export type { CrocoMetaVitePluginOptions, EnvironmentName } from "./libs/vite/crocoMetaVitePlugin";
export { crocoMetaVitePlugin, MissingRscPeerProblem } from "./libs/vite/crocoMetaVitePlugin";

export { createPublicPageHandler } from "./libs/seo/publicPageHandler";

export type { LambdaProxyResponse } from "@croco/transports-http/lambda-response";
