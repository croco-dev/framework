import { sql } from "drizzle-orm";
import { TxManager } from "@croco/tx-core";
import { createDrizzleTxAdapter } from "@croco/tx-drizzle";
import {
  HyperdriveTransactionProblem,
  withHyperdriveTransaction,
} from "@croco/tx-drizzle/hyperdrive";
import { PostgresCohortStore } from "../../../../cohort-drizzle/src/index";
import { asOf, input } from "../../../../cohort-drizzle/src/tests/fixtures/cohortMaterialization";
import { DrizzleEngagementStore } from "../../../../engagement-drizzle/src/index";
import { DrizzleExecutionStore } from "../../../../execution-drizzle/src/index";
import {
  DrizzlePolicyReleaseStore,
  PolicyRevisionConflictProblem,
  policyCommandFingerprint,
} from "../../../../features-drizzle/src/index";
import type { HyperdriveBinding, HyperdriveTransactionClient } from "@croco/tx-drizzle/hyperdrive";
import type { DrizzleEngagementClient } from "../../../../engagement-drizzle/src/index";
import type { PolicyRevision } from "../../../../features-drizzle/src/index";

const timestamp = "2026-09-20T00:00:00.000Z";
const reviewed: PolicyRevision<string> = {
  id: "banner-reviewed",
  policyId: "banner",
  scope: { app: "app", environment: "test", tenantId: "tenant-a" },
  schemaVersion: "1",
  codeRegistrationId: "banner-v1",
  registrationFingerprint: "registration-v1",
  revision: 1,
  version: 1,
  value: "old banner",
  hash: "reviewed-hash",
  state: "reviewed",
  history: [],
};

async function executeAdapter(tx: HyperdriveTransactionClient, action: string, contender: string) {
  switch (action) {
    case "execution": {
      const client = tx as ConstructorParameters<typeof DrizzleExecutionStore>[0];
      const store = new DrizzleExecutionStore(client);
      const execution = await store.create({
        type: "fixture-execution",
        idempotencyKey: "shared-execution",
        payload: { contender },
      });
      return { id: execution.id, payload: execution.payload };
    }
    case "cohort-seed": {
      const store = new PostgresCohortStore(tx);
      await store.saveDefinition(input.definition, input.registration, input.context);
      await store.start(input, {
        id: "cohort-run",
        definitionVersion: 1,
        asOf,
        sourceSnapshotRefs: [input.snapshotId],
        sourceWatermarks: { source: "v1" },
        status: "running",
      });
      return { ready: true };
    }
    case "cohort":
      return new PostgresCohortStore(tx).materializePage(input, "cohort-run", 0, 1);
    case "features-seed":
      await new DrizzlePolicyReleaseStore(tx).create(reviewed);
      return { ready: true };
    case "features": {
      const command = {
        policyId: reviewed.policyId,
        scope: reviewed.scope,
        expectedRevision: 1,
        reviewHash: reviewed.hash,
        actor: { id: "operator" },
        reason: "Publish banner",
        idempotencyKey: `publish-${contender}`,
      };
      const revision: PolicyRevision<string> = {
        ...reviewed,
        id: `banner-${contender}`,
        revision: 2,
        version: 2,
        state: "published",
        value: `banner from ${contender}`,
        hash: `hash-${contender}`,
      };
      return new DrizzlePolicyReleaseStore<string>(tx, {
        now: () => new Date(timestamp),
      }).recordPublication({
        revision,
        command,
        receipt: {
          id: `receipt-${contender}`,
          policyId: command.policyId,
          scope: command.scope,
          revision: 2,
          version: 2,
          hash: revision.hash,
          status: "published",
          idempotencyKey: command.idempotencyKey,
          commandFingerprint: policyCommandFingerprint(command),
          effectiveAt: timestamp,
          recordedAt: timestamp,
        },
      });
    }
    case "engagement": {
      // The store accepts a schema-bearing client; this fixture uses only its explicit table queries.
      const client = tx as unknown as DrizzleEngagementClient;
      const store = new DrizzleEngagementStore(
        client,
        new TxManager(createDrizzleTxAdapter(client)),
        () => new Date(timestamp),
      );
      return store.recordDispatch({
        tenantId: "tenant-a",
        messageId: "welcome",
        recipientId: "reader",
        channel: "email",
        semanticKey: "shared-dispatch",
        topic: "greeting",
        targets: [
          {
            endpointId: `endpoint-${contender}`,
            endpointVersion: 3,
            executionId: `send-${contender}`,
          },
        ],
        outcome: { kind: "queued", executionIds: [`send-${contender}`] },
        recordedAt: new Date(timestamp),
      });
    }
  }
  throw new Error("Unknown adapter fixture action");
}

export default {
  async fetch(request: Request, env: { HYPERDRIVE: HyperdriveBinding }): Promise<Response> {
    const url = new URL(request.url);
    const action = url.pathname.slice(1);
    const contender = url.searchParams.get("contender") ?? "first";
    const abort = new AbortController();
    let revisionConflict = false;
    try {
      const result = await withHyperdriveTransaction(
        env.HYPERDRIVE,
        async (tx) => {
          await tx.execute(
            sql`select set_config('application_name', ${`adapter-${contender}`}, true)`,
          );
          try {
            const result = await executeAdapter(tx, action, contender);
            if (url.searchParams.has("hold")) {
              await tx.execute(sql`select pg_advisory_xact_lock(3542, 1)`);
            }
            if (url.searchParams.has("rollback")) abort.abort("private-adapter-abort");
            return result;
          } catch (error) {
            revisionConflict =
              error instanceof PolicyRevisionConflictProblem ||
              (error instanceof Error &&
                "code" in error &&
                error.code === "cohort/invalid" &&
                error.message === "Run checkpoint conflict or terminal run");
            throw error;
          }
        },
        { signal: abort.signal },
      );
      return Response.json(result);
    } catch (error) {
      if (error instanceof HyperdriveTransactionProblem) {
        if (revisionConflict) return Response.json({ revisionConflict }, { status: 409 });
        return Response.json(error, { status: 503 });
      }
      throw error;
    }
  },
};
