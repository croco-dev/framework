import { MetadataStorage } from "@croco/framework-context";
import { TASK_METADATA_KEY, TaskRegistry } from "@croco/tasks-core";
import type { TaskMetadata } from "@croco/tasks-core";
import { triggerRegistry } from "@croco/triggers-core";
import { generatedDiGraph as workerGraph } from "../.croco/worker-di.generated";

/** Derive the same application-owned Queue task registry at build time and at startup. */
export function createWorkerQueueRegistry() {
  return TaskRegistry.fromMetadata(
    workerGraph.providers.flatMap(({ token }) => {
      if (typeof token !== "function") return [];
      const cronMethods = new Set(
        [token, token.prototype as object].flatMap((target) =>
          [...triggerRegistry.getTriggers(target).values()]
            .filter(({ type }) => type === "cron")
            .map(({ methodName }) => methodName),
        ),
      );
      return MetadataStorage.getAllForTarget<TaskMetadata>(TASK_METADATA_KEY, token)
        .map(({ value }) => value)
        .filter(({ methodName }) => !cronMethods.has(methodName));
    }),
  );
}
