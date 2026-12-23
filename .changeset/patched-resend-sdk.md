---
"@croco/notifications-resend": patch
---

Require the Resend SDK 6.50.1 or later. Since Resend 5 the React Email renderer is an optional peer dependency, so installing the provider no longer pulls `@react-email/render`, `html-to-text`, `htmlparser2` and the vulnerable `domutils` 3.x chain (GHSA-42h4-gpjh-8xhf, GHSA-67qx-9g9r-35qr, GHSA-qx47-vpjg-465w, GHSA-f3vc-4w2g-4762, GHSA-5pwf-qwq7-cwxj, GHSA-pvqx-4ghw-x6gp). The provider sends HTML and plain-text bodies directly and never passes a `react` element, so sending behavior and the published types are unchanged.
