---
"@croco/storage-cloudflare": minor
"@croco/problems-core": patch
---

**Breaking:** `CloudflareImagesProvider.getSignedUrl()` no longer returns a URL. It now rejects with `CloudflareImagesUnsupportedProblem` (`storage-cloudflare/unsupported`, 501) after validating the key and `expiresIn`. Previously it appended `exp` and `sig` query parameters to the same delivery URL that `getPublicUrl()` returns. This provider uploads every image under the caller key as a Cloudflare custom ID, and Cloudflare cannot require signed URL tokens for custom-ID images, so removing the query left a URL that anyone could open and the requested expiry was never enforced.

To migrate:

- For images that may be public, call `getPublicUrl(key)` and treat the URL as permanent.
- For access that must expire, store those objects with a provider that enforces signed URL expiry, such as `@croco/storage-s3`.
- Images already stored in Cloudflare Images stay reachable at their public delivery URL, and URLs that `getSignedUrl()` returned before this release never expire. Copying an image to another provider does not change that: once the copy is in place, call `delete(key)` on this provider for every image that must stop being reachable. Caches in front of the delivery URL may keep serving a deleted image until they expire or are purged.

The `signingKey` option is deprecated and ignored; it can be removed from configuration. The Problem registry documents how to recover from `storage-cloudflare/unsupported`.
