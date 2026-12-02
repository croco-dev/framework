---
editUrl: false
next: false
prev: false
title: "ApiKeyManager"
---

API 키 생성, 검증, 폐기, 회전을 담당하는 관리자입니다.

## Constructors

### Constructor

> **new ApiKeyManager**(`store`, `generator?`, `hasher?`, `eventBus?`, `logger?`, `rotationProtector?`): `ApiKeyManager`

#### Parameters

##### store

[`ApiKeyStore`](/api/auth-core/src/classes/apikeystore/)

##### generator?

[`ApiKeyGenerator`](/api/auth-core/src/classes/apikeygenerator/) = `...`

##### hasher?

[`ApiKeyHasher`](/api/auth-core/src/classes/apikeyhasher/) = `...`

##### eventBus?

[`EventBus`](/api/events-core/src/interfaces/eventbus/)\<[`DomainEvent`](/api/events-core/src/classes/domainevent/)\>

##### logger?

[`Logger`](/api/framework-logger/src/classes/logger/)

##### rotationProtector?

[`ApiKeyRotationProtector`](/api/auth-core/src/interfaces/apikeyrotationprotector/)

#### Returns

`ApiKeyManager`

## Methods

### create()

> **create**(`options`): `Promise`\<[`CreateApiKeyResult`](/api/auth-core/src/type-aliases/createapikeyresult/)\>

#### Parameters

##### options

[`CreateApiKeyOptions`](/api/auth-core/src/type-aliases/createapikeyoptions/)

#### Returns

`Promise`\<[`CreateApiKeyResult`](/api/auth-core/src/type-aliases/createapikeyresult/)\>

---

### list()

> **list**(`tenantId`): `Promise`\<`Omit`\<[`ApiKey`](/api/auth-core/src/type-aliases/apikey/), `"hash"`\>[]\>

#### Parameters

##### tenantId

`string`

#### Returns

`Promise`\<`Omit`\<[`ApiKey`](/api/auth-core/src/type-aliases/apikey/), `"hash"`\>[]\>

---

### revoke()

> **revoke**(`tenantId`, `id`): `Promise`\<`RevokeApiKeyResult`\>

#### Parameters

##### tenantId

`string`

##### id

`string`

#### Returns

`Promise`\<`RevokeApiKeyResult`\>

---

### rotate()

> **rotate**(`tenantId`, `id`, `options`): `Promise`\<[`RotateApiKeyResult`](/api/auth-core/src/type-aliases/rotateapikeyresult/)\>

#### Parameters

##### tenantId

`string`

##### id

`string`

##### options

[`RotateApiKeyOptions`](/api/auth-core/src/type-aliases/rotateapikeyoptions/)

#### Returns

`Promise`\<[`RotateApiKeyResult`](/api/auth-core/src/type-aliases/rotateapikeyresult/)\>

---

### verify()

> **verify**(`rawKey`, `ip?`): `Promise`\<[`ApiKeyPrincipal`](/api/auth-core/src/type-aliases/apikeyprincipal/) \| `null`\>

#### Parameters

##### rawKey

`string`

##### ip?

`string`

#### Returns

`Promise`\<[`ApiKeyPrincipal`](/api/auth-core/src/type-aliases/apikeyprincipal/) \| `null`\>
