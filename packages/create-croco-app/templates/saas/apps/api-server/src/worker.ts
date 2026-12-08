import type { CloudflareFetchEnv, CloudflareHostFetchHandler } from "@croco/preset-cloudflare";
import type {
  CloudflareScheduledController,
  CloudflareScheduledContext,
} from "@croco/preset-cloudflare/scheduled";
import type { CloudflareTaskQueueHandler } from "@croco/preset-cloudflare/queue";
import { ProblemFactory } from "@croco/problems-core";
import { createWorkerApplication, workerProblemResponse } from "./workerBootstrap";

const applications = new WeakMap<
  CloudflareFetchEnv,
  Promise<Awaited<ReturnType<typeof createWorkerApplication>>>
>();

function getApplication(env: CloudflareFetchEnv) {
  let ready = applications.get(env);
  if (ready === undefined) {
    ready = createWorkerApplication(env).catch((failure: unknown) => {
      applications.delete(env);
      throw failure;
    });
    applications.set(env, ready);
  }
  return ready;
}

const fetch: CloudflareHostFetchHandler = async (request, env, context) => {
  try {
    const app = await getApplication(env);
    return await app.fetch(request, env, context);
  } catch {
    // Native binding values, credentials and provider causes never enter public Problems.
    return workerProblemResponse("CROCO_SAAS_PROFILE_BOOTSTRAP_FAILED");
  }
};

const scheduled = async (
  event: CloudflareScheduledController,
  env: CloudflareFetchEnv,
  context: CloudflareScheduledContext,
) => {
  const app = await getApplication(env);
  await app.scheduled(event, env, context);
};

const queue: CloudflareTaskQueueHandler = async (batch, env, context) => {
  const app = await getApplication(env).catch(() => {
    throw ProblemFactory.internalServerError(
      "CROCO_SAAS_PROFILE_BOOTSTRAP_FAILED",
      "Unable to initialize the Worker application for task delivery.",
    );
  });
  if (!app.queue) {
    throw ProblemFactory.internalServerError(
      "CLOUDFLARE_TASK_QUEUE_DISABLED",
      "Enable an explicitly configured task queue before accepting deliveries.",
    );
  }
  await app.queue(batch, env, context);
};

export default { fetch, scheduled, queue };
