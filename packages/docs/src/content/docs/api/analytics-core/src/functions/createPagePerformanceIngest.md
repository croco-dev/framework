---
editUrl: false
next: false
prev: false
title: "createPagePerformanceIngest"
---

> **createPagePerformanceIngest**(`options`): (`request`) => `Promise`\<`Response`\>

## Parameters

### options

#### admit

(`authority`) => `Promise`\<`boolean`\>

Reserve one request against the application's bounded ingest quota.

#### allowedOrigins

readonly `string`[]

#### append

(`authority`, `rows`, `coverage`) => `Promise`\<`"accepted"` \| `"denied"` \| `"conflict"`\>

Commit only while the visit is currently eligible. The application must fence this write
against concurrent consent withdrawal or visit deletion using its durable authorization state.
Preserve identical replay and reject conflicting revisions. Record browser loss as reported evidence.
Coverage-only batches have no observation rows and must not create an empty warehouse publication.

#### authorize

(`request`) => `Promise`\<`Readonly`\<\{ `allowedPageTemplates?`: readonly `string`[]; `consent`: `boolean`; `deployRef`: `string`; `device`: `string`; `documentId`: `string`; `libraryVersion`: `string`; `pageTemplate`: `string`; `samplingPolicy`: `string`; `scope`: \{ `application`: `string`; `environment`: `string`; `tenant`: `string`; \}; `subjectRef`: `string`; \}\> \| `null`\>

#### clock?

() => `number`

#### diagnosticProblemCodes?

readonly `string`[]

Stable application and adapter Problem codes that may be included in diagnostics.

#### maxAgeMs

`number`

#### maxClockSkewMs

`number`

#### onFailure?

(`failure`) => `void` \| `Promise`\<`void`\>

Observe operational failures without receiving request data or exception messages.

## Returns

(`request`) => `Promise`\<`Response`\>
