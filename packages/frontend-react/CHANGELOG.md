# @croco/frontend-react

## 1.0.0

### Major Changes

- a4ae5fc: Preserve every meta-vite page route field through `createCrocoPageConfig`, expose all render modes and canonical head metadata, and make ISR revalidation seconds explicit without double conversion at route registration.

  Migrate `ssr: false` to `mode: "ssg"` and millisecond `revalidate: 60_000` to `revalidateSeconds: 60`. The deprecated inputs remain available only as a separate compatibility branch and cannot be mixed with canonical options.

### Minor Changes

- 7d6ec6b: Applications can publish scoped in-app experiences at registered placements, render the same server decision during hydration, and durably confirm visible displays and dismissals.
- f305867: Add code-registered promotion offers with controlled eligibility, stacking, and budget. Policies pin benefit snapshots into quotes and claims so later revisions never rewrite confirmed terms. Trial credits fulfill through the existing credit ledger adapter (server-only `@croco/promotions-core/credit-grant` subpath); discount quotes stay pure minor-unit math and never claim an unimplemented provider feature. The browser-safe root barrel depends only on problems-core so generated console-web Vite builds no longer pull node-only modules.
- eb80ac6: Add explicit referral attribution from a shared link through qualification to dual-side benefits. Programs pin benefit snapshots, conversion windows, and qualifying actions; the first valid claim for a recipient inside a program family wins, and later claims are held as duplicates. Qualification and novelty come from authoritative app-owned server sources, never from client assertions or IP/device similarity. Benefits fulfill per side with deterministic idempotency keys, so one side may succeed while the other stays pending without re-paying the completed side on retry. Trial credits fulfill through the existing credit ledger adapter (server-only `@croco/referral-core/credit-grant` subpath) with an explicit account-mapping resolver; link tokens are issued via `@croco/referral-core/link-token` with hash-only persistence. The browser-safe root barrel depends only on problems-core so generated console-web Vite builds no longer pull node-only modules.
- 3b99ee8: Customers can cancel directly or choose a supported registered retention action against an
  authorized subscription and authoritative refund quote. PostgreSQL preserves sessions, policy
  audits and existing billing lifecycle commands across retries and restarts. Customer and operator
  views distinguish cancellation scheduling, confirmed termination and independently confirmed refunds.
- 014e7dd: Consenting tenant members can join cooperative challenges, contribute verified activity within participation intervals and per-member caps, and leave under an explicit retention policy. PostgreSQL transactions preserve one final settlement and completion intent across concurrent contributions and retries. Participant controls and the operator console share the challenge service and expose aggregate progress without private activity.

  Generated app package-role metadata includes the cooperative challenge packages.

- 5d620c2: Server-verified achievements can grant separate non-transferable points and unique badges through immutable reward policies, durable selection receipts, scoped deduplication, and bounded depletion fallbacks. Operators can publish audited policies and customers can view earned rewards and receipts.
- 2724540: Keep server experiment decisions consistent through private SSR/Node Flight delivery and hydration, with authenticated receipt admission and visible-display exposure reporting.
- 76be188: Expose optional, required, and parser-validated page data hooks so missing or unvalidated hydration data is explicit at each call site.
- 6a60235: Applications can publish versioned onboarding goals, count confirmed domain actions in durable episodes, and show progress and next actions in the admin and user interfaces. Existing checklist completion remains available.
- bdf13e1: Offer optional versioned micro surveys after completed product events, with scoped PostgreSQL invitations and response revisions, isolated previews, and authorized results and raw-response operations.
- 71ea304: Measure ordered page engagement and value-action funnels with explicit session coverage, server-verified receipts, separate GA4 definitions, bounded browser collection and an aggregate Page Experience Panel.
- 4c2a077: Preserve scoped acquisition observations and explicit login links, compare first and last observed attribution with separate customer declarations, and inspect the same authorized results through a standalone first-party browser flow.
- e01478b: Collect consented browser performance observations and read the latest per-visit metric distributions from authorized PostgreSQL snapshots.
- 63ee9fc: Provide recurring missions for verified value actions with scoped, versioned progress, local-calendar activity counting, durable correction and completion receipts, and shared personal progress and operator components. PostgreSQL deployments apply the explicit mission migration before constructing the store; existing one-time onboarding behavior is unchanged.
- a34879e: Customers can save and resume private resources through current permission checks,
  with revisioned completion, pinning, and removal that suppresses automatic recent
  updates. PostgreSQL preserves scoped state and audited retention policies; React
  saved items and the operator console use the same policy service.

  The public Problem registry includes saved-intent input, access, administration,
  and revision conflict codes with their existing category recovery policies.

- 95be142: Users can explicitly create, change, snooze and cancel timezone-aware weekly reminders. PostgreSQL occurrence admission preserves cancellation, version and unknown-acceptance boundaries across workers and restarts. Owner and operator controls display canonical scheduling and delivery outcomes through the existing engagement path. The Problem registry includes stable reminder diagnostics.
- f9869f1: Provide opt-in native Apollo sessions with request-owned caches, trusted credential destinations, client-owned native hydration and identity-transition disposal.

### Patch Changes

- c9de124: Implement real React Flight RSC path (#2835): official `@vitejs/plugin-rsc`
  encoder in an isolated `react-server` child process, official
  `react-server-dom-webpack/client` decode plus `react-dom/server` HTML render in
  `RenderServer`, negotiated HTML vs Flight on one path with manifest-version
  diagnostics, explicit server-reference failure, per-call Server Action origin
  checks, and the Node production-build proof in `examples/rsc-node-example`.

  The client manifest version is now per client build: `crocoMetaVitePlugin`
  records the client build id in `dist/client/croco-rsc-client-build.json`,
  `resolveRscClientManifestVersion` composes it into the negotiated version, and
  `createRscBrowserFlightHeaders` lets a browser echo the version its document
  was rendered with. A Flight request carrying a different version is refused.

  The browser half of that handshake is exported from a new `@croco/meta-vite`
  subpath, `./rsc/browser`: the package root is a server entry (it pulls in Node
  builtins through the render and build modules), so a client bundle cannot
  import it. `createRscBrowserFlightHeaders`, `readRscClientManifestVersion`, and
  the manifest constants are reachable from `./rsc/browser`; the implementation
  stays owned by the root module, so both paths share one contract.

  Problem codes `meta-vite/rsc-client-manifest-mismatch`,
  `meta-vite/rsc-client-reference-missing`, `meta-vite/rsc-flight-not-acceptable`,
  `meta-vite/rsc-server-reference-unsupported`, `meta-vite/rsc-flight-encode-failed`,
  `meta-vite/rsc-flight-encode-timeout`, `meta-vite/rsc-flight-encode-aborted`,
  `meta-vite/rsc-encoder-entry-invalid-input`, `meta-vite/rsc-client-build-id-invalid`,
  `meta-vite/server-action-duplicate-registration` and
  `meta-vite/server-action-forbidden-origin` get recovery metadata in the problem
  registry, replacing the per-category defaults for these RSC and Server Action
  codes. `meta-vite/rsc-flight-context-unsupported` is new: the isolated encoder
  renders in a child process over a JSON pipe, so a route that would need host
  context values cannot be served and is refused instead of rendering them as
  `undefined`. It carries recovery metadata that states this and marks it
  `not-retryable`.

  A 5xx Problem answered from the render server now returns its code and a fixed
  title instead of its message: the encoder's messages carry route, platform, and
  timeout detail that the registry holds `operator-only`, so that detail goes to
  the log while the response stays redacted.

  `@croco/frontend-react` takes a patch: its development `react` and `react-dom`
  versions move to the pinned 19.2.6 so the workspace hoists a single React
  resolution against the new peers. `@croco/meta-vite` also records
  `"./package.json"` in its workspace exports map, which keeps the isolated
  encoder's package-manifest fallback resolvable now that the map exists.

  Three corrections to the Flight response path that this review round surfaced:
  - The Flight response no longer commits `200` before the encoder proved it can
    render. A server component that fails to import errors on the stream after
    it was handed back, so previously a client received a success status carrying
    a broken body. The first row is read while the status can still change, then
    relayed with the rest; an encoder that closes without writing a row is
    refused too.
  - The HTML wrapper is read on consumer demand instead of being drained into the
    internal queue by a `start()` loop, so a slow client no longer holds a whole
    document in memory per in-flight request.
  - The meta-tag fallback returns the attribute value the HTML parser already
    decoded, instead of decoding it a second time and mangling a version whose
    own text contains an entity-looking sequence.

  A later round on the same path:
  - Flight responses declare `Vary: Accept, x-croco-rsc-client-manifest`, so a
    shared cache cannot serve a Flight body to a document request or reuse one
    build's payload for another.
  - The browser entry checks the response status before decoding, so a stale
    document answered with a Problem body reports the mismatch instead of
    failing inside the Flight decoder and leaving the page silently stale.
  - A late Flight stream failure — an encoder timeout or an output cap reached
    after the shell row — now releases the reader and is reported to the operator
    instead of silently ending the response.
  - `RscManifestElement` is exported so the document handshake's `getAttribute`
    member is named and documented as a method rather than flattened into a
    property.

- 9f3f67a: Preserve server Problem Details when a client error reaches ProblemBoundary.
- d2834b4: Keep mounted focus regression checks bounded independently from Chromium shutdown, with stage diagnostics and subprocess cleanup on failure or interruption.
- b278729: - fix: block critical test tooling advisories
- 7cdfcae: Declare audited package side effects so bundlers remove pure imports while preserving required initialization and CSS.
- 5cf37c8: Show the discount cap in currency minor units consistently in OfferCard and MyBenefits.
- c1651c6: Keep direct cancellation, offer decline and state refresh available when optional retention display recording fails or remains pending. Preserve quote, capability and command reconciliation guards. Cancellation session writes tolerate a single display-only revision conflict without replaying provider commands or losing display and receipt evidence.
- 7d248c5: Expose host, transport, and build-target composition as separate runtime metadata, bind host callbacks
  to their owning application scope, preserve the legacy Cloudflare handler context, and teach generated
  apps and presentation adapters to use explicit host and build-target entry points. Generated Lambda and
  Cloudflare SaaS apps now advertise commands that validate their actual deployment targets, including a
  Wrangler configuration with explicit Node.js compatibility for the generated Worker composition. Raw
  Hono callbacks must explicitly select raw-Hono dispatch when using the canonical Cloudflare host.

  Generated SaaS hosts await provider initialization and leave telemetry shutdown to the application
  runtime. Lambda and Workers host artifacts do not enable their documentation-only SaaS provider
  composition; invoking those profiles still reports `CROCO_SAAS_PROFILE_RUNTIME_UNAVAILABLE`.

- 2ee02cb: Mark intentionally unawaited promises in transaction abort tracking and page experience flushing, and name the
  discarded bindings in generated DI manifests. Runtime behavior is unchanged.
- 7aea802: Published manifests no longer carry a stale semver range for the internal `@croco/meta-vite` peer; internal Croco source manifest references are checked against the workspace range policy before release.
- 2c2a0a0: - fix(frontend-react): keep session-only gates independent from optional tenant provider failures
- 17c8730: Resolve ESM and CommonJS consumers to declaration files matching each published implementation format.
- 67e0cbe: fix: resolve published package types before runtime conditions
- ad45352: Give each page experience observation its own retry limit so earlier failures cannot exhaust retries for new events. `status().attempts` reports failed sends for the first queued observation, or zero when the queue is empty.
- e302a17: Use a patched React Server Components stack for the Node Flight path and require patched optional RSC peers in published installs. Update the Vite RSC plugin as well as the standalone React Flight codec to address GHSA-xqc2-xf4c-x3h3. RSC consumers should update React and React DOM together with their Flight codec.
- dbd8b0d: Build and test tooling moves to patched releases: Vitest 4.1.12 (GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8) and esbuild 0.28.2 (GHSA-67mh-4wv8-2f99, GHSA-g7r4-m6w7-qqqr) for packages that bundle with esbuild in tests, plus wrangler 4.176.0 where the Workers tests run it. Only development dependencies change; published runtime code and dependency ranges stay the same.
- 5d54fb4: declare Apache-2.0 license across all publishable package manifests and ship LICENSE in published packages
- 9263f69: Keep modal keyboard focus cycling through visible, enabled controls when renderers include hidden inputs or other controls outside the tab order.
- ff7f0b9: Auth bridge recovery actions accept accessible labels and disabled controls. AuthState preserves these fields through session mapping and shares the presentation contract with ProblemView while retaining existing callback signatures.
- 04ef71b: Keep modal input focus and the original opener when the same experience decision is passed as a new object.
- e0a28dd: Only render recovery actions whose problemCodes include the active Problem code, while preserving unrestricted actions and applying the same restriction to custom renderers.
- 6b7b620: Infer ISR mode when revalidateSeconds or legacy revalidate is provided without an explicit mode. Explicit modes remain authoritative, and legacy ssr defaults apply only without a revalidation interval.
- Updated dependencies [5503326]
- Updated dependencies [029130d]
- Updated dependencies [839c7d0]
- Updated dependencies [87471c8]
- Updated dependencies [8bc3ca5]
- Updated dependencies [a661a90]
- Updated dependencies [d9affdf]
- Updated dependencies [edd8297]
- Updated dependencies [a6e5d99]
- Updated dependencies [d595f1a]
- Updated dependencies [0df6df9]
- Updated dependencies [7665cbd]
- Updated dependencies [7d6ec6b]
- Updated dependencies [f305867]
- Updated dependencies [eb80ac6]
- Updated dependencies [9684c00]
- Updated dependencies [c9de124]
- Updated dependencies [92bf624]
- Updated dependencies [66ebeeb]
- Updated dependencies [31a6ed5]
- Updated dependencies [efe301f]
- Updated dependencies [93e89b7]
- Updated dependencies [ec0a465]
- Updated dependencies [66c18a7]
- Updated dependencies [0facb00]
- Updated dependencies [85634b8]
- Updated dependencies [ffebb2d]
- Updated dependencies [78f08f7]
- Updated dependencies [0645e1b]
- Updated dependencies [02eeb40]
- Updated dependencies [a6d9468]
- Updated dependencies [dcf28f8]
- Updated dependencies [4b6e723]
- Updated dependencies [aae0037]
- Updated dependencies [3783f28]
- Updated dependencies [6eb402f]
- Updated dependencies [ce7de56]
- Updated dependencies [34892a3]
- Updated dependencies [47dbd57]
- Updated dependencies [a4d7e85]
- Updated dependencies [38cba9c]
- Updated dependencies [b278729]
- Updated dependencies [6795b4d]
- Updated dependencies [696c76b]
- Updated dependencies [7390b1b]
- Updated dependencies [28bd12e]
- Updated dependencies [fe51253]
- Updated dependencies [9b69e98]
- Updated dependencies [a3d4ad6]
- Updated dependencies [100c22e]
- Updated dependencies [6983e47]
- Updated dependencies [c3de6cc]
- Updated dependencies [868ea09]
- Updated dependencies [84a05bd]
- Updated dependencies [c1d0ed0]
- Updated dependencies [d7b2bde]
- Updated dependencies [319d43e]
- Updated dependencies [269d9df]
- Updated dependencies [1380ce5]
- Updated dependencies [0c5f501]
- Updated dependencies [7de73a5]
- Updated dependencies [64af41f]
- Updated dependencies [7cdfcae]
- Updated dependencies [f8806d7]
- Updated dependencies [c91a72b]
- Updated dependencies [30bad55]
- Updated dependencies [121b830]
- Updated dependencies [0e658fc]
- Updated dependencies [34b6c3d]
- Updated dependencies [d29c25b]
- Updated dependencies [3b99ee8]
- Updated dependencies [98b1a17]
- Updated dependencies [f4e0a69]
- Updated dependencies [cb61f2e]
- Updated dependencies [13cfab4]
- Updated dependencies [f05e38e]
- Updated dependencies [ade3461]
- Updated dependencies [e9e2d49]
- Updated dependencies [d0ed66c]
- Updated dependencies [9404839]
- Updated dependencies [2d74ff8]
- Updated dependencies [b07ae3a]
- Updated dependencies [5d08b1b]
- Updated dependencies [99ace13]
- Updated dependencies [08cfa9b]
- Updated dependencies [f406d82]
- Updated dependencies [1084825]
- Updated dependencies [24f2385]
- Updated dependencies [9ff49fa]
- Updated dependencies [3434d4b]
- Updated dependencies [b68be1d]
- Updated dependencies [fb1faf9]
- Updated dependencies [26f4b9e]
- Updated dependencies [88c6ce1]
- Updated dependencies [7c632bb]
- Updated dependencies [772a244]
- Updated dependencies [2bbb09f]
- Updated dependencies [1d12013]
- Updated dependencies [50c8c7d]
- Updated dependencies [939af32]
- Updated dependencies [7dc3a10]
- Updated dependencies [3853d82]
- Updated dependencies [935d29f]
- Updated dependencies [583588d]
- Updated dependencies [8062e80]
- Updated dependencies [da978b0]
- Updated dependencies [718ee7d]
- Updated dependencies [f3c2ffd]
- Updated dependencies [f615229]
- Updated dependencies [f438532]
- Updated dependencies [527475f]
- Updated dependencies [2cc5438]
- Updated dependencies [fd05e42]
- Updated dependencies [0b5a8fa]
- Updated dependencies [c008825]
- Updated dependencies [98fcaed]
- Updated dependencies [5fcaf90]
- Updated dependencies [f647df2]
- Updated dependencies [d1a03e6]
- Updated dependencies [3342494]
- Updated dependencies [77794c4]
- Updated dependencies [1ddca3b]
- Updated dependencies [d99ede2]
- Updated dependencies [34114fd]
- Updated dependencies [50db523]
- Updated dependencies [5fc43c0]
- Updated dependencies [7df16bb]
- Updated dependencies [014e7dd]
- Updated dependencies [ea742a4]
- Updated dependencies [eb8003d]
- Updated dependencies [7e46a3d]
- Updated dependencies [9ed442c]
- Updated dependencies [ba8b08c]
- Updated dependencies [2f157b4]
- Updated dependencies [0fa2546]
- Updated dependencies [077bb26]
- Updated dependencies [91e7bb6]
- Updated dependencies [0584573]
- Updated dependencies [500c048]
- Updated dependencies [c9c1c1d]
- Updated dependencies [543eda3]
- Updated dependencies [09c48b3]
- Updated dependencies [c1651c6]
- Updated dependencies [fd16580]
- Updated dependencies [6aeb0b0]
- Updated dependencies [3ad6904]
- Updated dependencies [2973efe]
- Updated dependencies [daef820]
- Updated dependencies [1f6522c]
- Updated dependencies [9b997bb]
- Updated dependencies [6d81e46]
- Updated dependencies [5d620c2]
- Updated dependencies [ec75eb4]
- Updated dependencies [101a7f1]
- Updated dependencies [b7f9b68]
- Updated dependencies [7aabe26]
- Updated dependencies [c74e71d]
- Updated dependencies [2fc3841]
- Updated dependencies [dda0a50]
- Updated dependencies [15e39cc]
- Updated dependencies [f0d4db7]
- Updated dependencies [2fa5b54]
- Updated dependencies [03ea9aa]
- Updated dependencies [7d248c5]
- Updated dependencies [00ac668]
- Updated dependencies [9b379dd]
- Updated dependencies [ba1974d]
- Updated dependencies [bef753f]
- Updated dependencies [04ea69c]
- Updated dependencies [558c255]
- Updated dependencies [b3b7284]
- Updated dependencies [96b6b80]
- Updated dependencies [523ed8a]
- Updated dependencies [ad3f0e8]
- Updated dependencies [dd330ef]
- Updated dependencies [ccae0da]
- Updated dependencies [825f4c3]
- Updated dependencies [8522b0c]
- Updated dependencies [969d87e]
- Updated dependencies [1e2edd5]
- Updated dependencies [6fa6843]
- Updated dependencies [6069742]
- Updated dependencies [7d9c92b]
- Updated dependencies [148a35f]
- Updated dependencies [210015b]
- Updated dependencies [de9912a]
- Updated dependencies [1255323]
- Updated dependencies [9334792]
- Updated dependencies [bc338cc]
- Updated dependencies [734c41b]
- Updated dependencies [4d3b429]
- Updated dependencies [f445c2d]
- Updated dependencies [2724540]
- Updated dependencies [1216b88]
- Updated dependencies [0d662c6]
- Updated dependencies [b91d384]
- Updated dependencies [ba6ba75]
- Updated dependencies [616f69e]
- Updated dependencies [1581edc]
- Updated dependencies [da23725]
- Updated dependencies [db1f8ba]
- Updated dependencies [05c9c45]
- Updated dependencies [6de4134]
- Updated dependencies [39801cc]
- Updated dependencies [76be188]
- Updated dependencies [fd6ba57]
- Updated dependencies [2bcfa27]
- Updated dependencies [1989ed4]
- Updated dependencies [d52f81f]
- Updated dependencies [849f645]
- Updated dependencies [b228e78]
- Updated dependencies [eed5e70]
- Updated dependencies [10f3601]
- Updated dependencies [bf62995]
- Updated dependencies [5dac3cc]
- Updated dependencies [3bb5093]
- Updated dependencies [6f8080b]
- Updated dependencies [e039e2d]
- Updated dependencies [c30879a]
- Updated dependencies [8558048]
- Updated dependencies [26bcc38]
- Updated dependencies [d2b437e]
- Updated dependencies [158a6f4]
- Updated dependencies [0b5e89b]
- Updated dependencies [c80252f]
- Updated dependencies [8ab3c0e]
- Updated dependencies [98f7987]
- Updated dependencies [3d9e585]
- Updated dependencies [37dab98]
- Updated dependencies [00ec1c5]
- Updated dependencies [7aa41e2]
- Updated dependencies [b337301]
- Updated dependencies [02b2e26]
- Updated dependencies [f2cf3a7]
- Updated dependencies [7ab43e0]
- Updated dependencies [225e48a]
- Updated dependencies [1ad1829]
- Updated dependencies [538ab3d]
- Updated dependencies [5ea4425]
- Updated dependencies [a4a5a49]
- Updated dependencies [17c8730]
- Updated dependencies [9541bd0]
- Updated dependencies [8442e7c]
- Updated dependencies [c35afc4]
- Updated dependencies [8bd8253]
- Updated dependencies [96bd1aa]
- Updated dependencies [9a03a84]
- Updated dependencies [67e0cbe]
- Updated dependencies [163b65c]
- Updated dependencies [2b9bc8a]
- Updated dependencies [6a60235]
- Updated dependencies [fb10b5f]
- Updated dependencies [bdf13e1]
- Updated dependencies [4a15ff9]
- Updated dependencies [a7df589]
- Updated dependencies [47a4fd9]
- Updated dependencies [71ea304]
- Updated dependencies [12c94dc]
- Updated dependencies [e302a17]
- Updated dependencies [dbd8b0d]
- Updated dependencies [b37b8d5]
- Updated dependencies [b34459c]
- Updated dependencies [8c2b316]
- Updated dependencies [d975ce5]
- Updated dependencies [986ce2d]
- Updated dependencies [8630cf3]
- Updated dependencies [b175b28]
- Updated dependencies [31636bb]
- Updated dependencies [7721747]
- Updated dependencies [f92404b]
- Updated dependencies [44fb02d]
- Updated dependencies [b4e8ae4]
- Updated dependencies [1c843a5]
- Updated dependencies [a8d733b]
- Updated dependencies [2a6e12c]
- Updated dependencies [7c006af]
- Updated dependencies [796290f]
- Updated dependencies [eb2a238]
- Updated dependencies [efb33f9]
- Updated dependencies [4b1f8e0]
- Updated dependencies [157089a]
- Updated dependencies [47b942b]
- Updated dependencies [a458c5c]
- Updated dependencies [3ae15ed]
- Updated dependencies [e90e7bc]
- Updated dependencies [4b63c55]
- Updated dependencies [c8e39b5]
- Updated dependencies [5d54fb4]
- Updated dependencies [c0a92bf]
- Updated dependencies [78e8e81]
- Updated dependencies [19bdcd1]
- Updated dependencies [913a115]
- Updated dependencies [9118d39]
- Updated dependencies [16ff048]
- Updated dependencies [4c2a077]
- Updated dependencies [8147656]
- Updated dependencies [0729c1d]
- Updated dependencies [8030154]
- Updated dependencies [185a67d]
- Updated dependencies [c37617d]
- Updated dependencies [fa3d91d]
- Updated dependencies [657d8fc]
- Updated dependencies [3f99747]
- Updated dependencies [1aa8b0e]
- Updated dependencies [e3fb4b5]
- Updated dependencies [5e1c956]
- Updated dependencies [6aaafc8]
- Updated dependencies [0e786bf]
- Updated dependencies [8da7f5e]
- Updated dependencies [ee76507]
- Updated dependencies [e01478b]
- Updated dependencies [d1e374a]
- Updated dependencies [b2edc40]
- Updated dependencies [badfb5c]
- Updated dependencies [4fdae06]
- Updated dependencies [b8ce34d]
- Updated dependencies [95bdfb0]
- Updated dependencies [40803ae]
- Updated dependencies [500535f]
- Updated dependencies [aa14cc5]
- Updated dependencies [a2353be]
- Updated dependencies [97ebbe0]
- Updated dependencies [affa795]
- Updated dependencies [6230b8a]
- Updated dependencies [c18f79a]
- Updated dependencies [bd3bf6f]
- Updated dependencies [5584cd6]
- Updated dependencies [c4bea72]
- Updated dependencies [94d461c]
- Updated dependencies [223bbb3]
- Updated dependencies [72fbcd0]
- Updated dependencies [d731f37]
- Updated dependencies [fb810a9]
- Updated dependencies [c7299d2]
- Updated dependencies [0530556]
- Updated dependencies [350833d]
- Updated dependencies [63ee9fc]
- Updated dependencies [e192d88]
- Updated dependencies [64230e2]
- Updated dependencies [02a7373]
- Updated dependencies [dcb5b91]
- Updated dependencies [5170230]
- Updated dependencies [d4d0624]
- Updated dependencies [cfb1810]
- Updated dependencies [288b093]
- Updated dependencies [049b25e]
- Updated dependencies [1884ceb]
- Updated dependencies [7328ec4]
- Updated dependencies [d77aedc]
- Updated dependencies [92f606b]
- Updated dependencies [b07fb90]
- Updated dependencies [56f440b]
- Updated dependencies [f5503fd]
- Updated dependencies [c57ba6e]
- Updated dependencies [e9db5a8]
- Updated dependencies [4505d13]
- Updated dependencies [f24f196]
- Updated dependencies [cc8106d]
- Updated dependencies [4643f60]
- Updated dependencies [f766166]
- Updated dependencies [094e57b]
- Updated dependencies [ce1a95b]
- Updated dependencies [afd50b0]
- Updated dependencies [10fc7b4]
- Updated dependencies [753b3cd]
- Updated dependencies [f17460a]
- Updated dependencies [d1d35ee]
- Updated dependencies [becf14f]
- Updated dependencies [ab51ace]
- Updated dependencies [dc652ab]
- Updated dependencies [a846f7e]
- Updated dependencies [1e313a1]
- Updated dependencies [26fb699]
- Updated dependencies [e2ecc29]
- Updated dependencies [c11a9b4]
- Updated dependencies [13940c4]
- Updated dependencies [c47b35f]
- Updated dependencies [2678364]
- Updated dependencies [037c3c4]
- Updated dependencies [5e64d94]
- Updated dependencies [344995f]
- Updated dependencies [c0c9679]
- Updated dependencies [286a5ad]
- Updated dependencies [918a960]
- Updated dependencies [44c16c9]
- Updated dependencies [e87ff1a]
- Updated dependencies [85b2665]
- Updated dependencies [7f7ccee]
- Updated dependencies [25bfb06]
- Updated dependencies [5fd5589]
- Updated dependencies [5feb5b8]
- Updated dependencies [f0f20c2]
- Updated dependencies [605d41d]
- Updated dependencies [9dc5cf8]
- Updated dependencies [a34879e]
- Updated dependencies [6234fdf]
- Updated dependencies [115ed96]
- Updated dependencies [952f2f0]
- Updated dependencies [e07a323]
- Updated dependencies [d1198c2]
- Updated dependencies [2742cbc]
- Updated dependencies [555d5fe]
- Updated dependencies [95cedd9]
- Updated dependencies [7163109]
- Updated dependencies [c8e512f]
- Updated dependencies [3468857]
- Updated dependencies [9402946]
- Updated dependencies [847ecbf]
- Updated dependencies [d1f7857]
- Updated dependencies [80d86ff]
- Updated dependencies [bd95a2c]
- Updated dependencies [422326b]
- Updated dependencies [6f3c5b4]
- Updated dependencies [9163f70]
- Updated dependencies [37b79ce]
- Updated dependencies [09aeaac]
- Updated dependencies [4c5f2b6]
- Updated dependencies [8d0e278]
- Updated dependencies [aa1924d]
- Updated dependencies [fd018ed]
- Updated dependencies [01ed4e5]
- Updated dependencies [60f0a3e]
- Updated dependencies [fa8eea4]
- Updated dependencies [be64cc8]
- Updated dependencies [44011a6]
- Updated dependencies [86f354b]
- Updated dependencies [ae4a089]
- Updated dependencies [ac94fc6]
- Updated dependencies [3a9e51d]
- Updated dependencies [0026f76]
- Updated dependencies [9f98c5d]
- Updated dependencies [e038469]
- Updated dependencies [c5fb714]
- Updated dependencies [2c68e9c]
- Updated dependencies [86eb935]
- Updated dependencies [fccf65b]
- Updated dependencies [79a3835]
- Updated dependencies [65f3fdc]
- Updated dependencies [da7d9e0]
- Updated dependencies [d06b90a]
- Updated dependencies [dda0a50]
- Updated dependencies [0a8650a]
- Updated dependencies [84fa44f]
- Updated dependencies [a8d5455]
- Updated dependencies [5f2e538]
- Updated dependencies [3cca753]
- Updated dependencies [3bea8bb]
- Updated dependencies [51f4775]
- Updated dependencies [28c3ab5]
- Updated dependencies [5140811]
- Updated dependencies [df1124c]
- Updated dependencies [30ec6d6]
- Updated dependencies [da4175c]
- Updated dependencies [b2eef05]
- Updated dependencies [80f4ce9]
- Updated dependencies [0197196]
- Updated dependencies [95be142]
- Updated dependencies [2f21a14]
- Updated dependencies [e36d9f3]
- Updated dependencies [e1566db]
- Updated dependencies [60270d5]
- Updated dependencies [c1ffad6]
- Updated dependencies [97ba64a]
- Updated dependencies [6542499]
- Updated dependencies [c37fe7c]
- Updated dependencies [d808f9d]
- Updated dependencies [ff35df4]
- Updated dependencies [3e2e6f7]
- Updated dependencies [51d2d51]
- Updated dependencies [7b1505b]
- Updated dependencies [b0eb7c7]
- Updated dependencies [8c1acbd]
- Updated dependencies [683bd47]
- Updated dependencies [99da854]
- Updated dependencies [25f2035]
- Updated dependencies [f9869f1]
- Updated dependencies [c80ce21]
- Updated dependencies [589087a]
- Updated dependencies [3aec14e]
- Updated dependencies [b8fdd47]
- Updated dependencies [9b96858]
- Updated dependencies [ae125e4]
- Updated dependencies [5f9bddc]
- Updated dependencies [b242060]
- Updated dependencies [9af61fc]
- Updated dependencies [1b201e5]
- Updated dependencies [713cf3b]
- Updated dependencies [8a1dad8]
- Updated dependencies [3bd0a5a]
- Updated dependencies [abb5e10]
- Updated dependencies [facdc89]
- Updated dependencies [87e0994]
- Updated dependencies [87a375e]
- Updated dependencies [1c9ac74]
- Updated dependencies [4afb5cf]
- Updated dependencies [62885fe]
- Updated dependencies [525847a]
- Updated dependencies [335a5c4]
- Updated dependencies [739926e]
- Updated dependencies [b65ed66]
- Updated dependencies [76e734f]
- Updated dependencies [7e88b45]
- Updated dependencies [5d93fd4]
- Updated dependencies [7653376]
- Updated dependencies [70fd27f]
- Updated dependencies [8e19e13]
- Updated dependencies [6d10475]
- Updated dependencies [f090217]
- Updated dependencies [0e0a46c]
- Updated dependencies [a144d94]
- Updated dependencies [973b270]
- Updated dependencies [f486287]
- Updated dependencies [913c441]
- Updated dependencies [678cb4a]
- Updated dependencies [2c5dbab]
- Updated dependencies [47c98a4]
- Updated dependencies [6bf9519]
- Updated dependencies [377c684]
- Updated dependencies [370ee55]
- Updated dependencies [370ee55]
  - @croco/problems-core@1.0.0
  - @croco/meta-vite@0.1.0
  - @croco/metrics-core@1.0.0
  - @croco/experience-core@0.2.0
  - @croco/promotions-core@1.0.0
  - @croco/referral-core@1.0.0
  - @croco/billing-core@1.0.0
  - @croco/onboarding-core@1.0.0
  - @croco/gamification-core@0.2.0
  - @croco/research-core@0.1.0

## 0.1.0

### Minor Changes

- 96a8bd8: Expose provider-neutral React session, tenant, permission, and entitlement bridge states with explicit auth gate primitives.
- 40d0aec: Expose React Problem UI primitives that preserve Croco Problem Details and typed recovery actions.

### Patch Changes

- 3d92b2e: Wire SSR template routes to generated page component values and expose the page data function type used by the SSR fixture.
- e71cb05: Promote the React presentation integration to beta evidence with package-level page data tests and generated Meta Vite fullstack hydration smoke.
- 6d3f54a: Presentation package docs now describe `@croco/meta-vite` as the Croco-native SSR/RSC runtime, while retained Vike preset naming is marked as legacy compatibility for generated meta-vite profiles.
- ea92d63: Presentation and Cloudflare Worker packages now have generated-app smoke and API reference evidence for their beta runtime claims.
- d707a0c: Published package manifests now declare the Croco framework GitHub repository metadata required for npm provenance verification.
- Updated dependencies [dc6723d]
- Updated dependencies [1cd17aa]
- Updated dependencies [1e60ada]
- Updated dependencies [ac40099]
- Updated dependencies [b257dc8]
- Updated dependencies [9f0f082]
- Updated dependencies [81eb35b]
- Updated dependencies [0fdb088]
- Updated dependencies [72eed06]
- Updated dependencies [7bf4452]
- Updated dependencies [40b024d]
- Updated dependencies [1dc1607]
- Updated dependencies [8c5b00c]
- Updated dependencies [48ce207]
- Updated dependencies [6c26eb4]
- Updated dependencies [f8842d3]
- Updated dependencies [d707a0c]
  - @croco/meta-vite@0.0.4
  - @croco/problems-core@0.0.4

## 0.0.3

### Patch Changes

- 99f2a6b: fix: align CommonJS package export maps with emitted dist files
- Updated dependencies [99f2a6b]
  - @croco/meta-vite@0.0.3
