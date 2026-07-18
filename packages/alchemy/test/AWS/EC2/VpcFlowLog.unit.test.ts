import { AWSEnvironment } from "@/AWS/Environment.ts";
import {
  VpcFlowLog,
  type VpcFlowLogClient,
  type VpcFlowLogProps,
  VpcFlowLogProvider,
} from "@/AWS/EC2/VpcFlowLog.ts";
import type { ScopedPlanStatusSession } from "@/Cli/Cli.ts";
import { Unowned } from "@/AdoptPolicy.ts";
import * as Provider from "@/Provider.ts";
import { Stack } from "@/Stack.ts";
import { Stage } from "@/Stage.ts";
import * as EC2 from "@distilled.cloud/aws/ec2";
import { expect, it } from "alchemy-test";
import * as Effect from "effect/Effect";

interface Operation {
  name:
    | "createFlowLogs"
    | "createTags"
    | "deleteFlowLogs"
    | "deleteTags"
    | "describeFlowLogs";
  input: unknown;
}

const makeClient = (
  initialFlowLogs: EC2.FlowLog[] = [],
  options: {
    pageSize?: number;
    tagVisibilityDelay?: number;
    createUnsuccessful?: EC2.UnsuccessfulItem[];
    createdOnConflict?: EC2.FlowLog;
    deleteUnsuccessful?: EC2.UnsuccessfulItem[];
  } = {},
) => {
  const flowLogs = new Map(
    initialFlowLogs.map((flowLog) => [flowLog.FlowLogId!, flowLog]),
  );
  const operations: Operation[] = [];
  let nextId = 1;
  let pendingTagMutation:
    | { remainingReads: number; apply: () => void }
    | undefined;

  const client: VpcFlowLogClient = {
    describeFlowLogs: (input) =>
      Effect.sync(() => {
        operations.push({ name: "describeFlowLogs", input });
        if (pendingTagMutation?.remainingReads === 0) {
          pendingTagMutation.apply();
          pendingTagMutation = undefined;
        } else if (pendingTagMutation) {
          pendingTagMutation.remainingReads -= 1;
        }
        let items = [...flowLogs.values()];
        if (input.FlowLogIds) {
          items = items.filter((item) =>
            input.FlowLogIds!.includes(item.FlowLogId!),
          );
        }
        for (const filter of input.Filter ?? []) {
          if (filter.Name === "resource-id") {
            items = items.filter((item) =>
              filter.Values?.includes(item.ResourceId!),
            );
          }
        }
        const offset = Number(input.NextToken ?? 0);
        const pageSize = options.pageSize ?? (items.length || 1);
        const page = items.slice(offset, offset + pageSize);
        const nextOffset = offset + page.length;
        return {
          FlowLogs: page,
          NextToken: nextOffset < items.length ? String(nextOffset) : undefined,
        };
      }),
    createFlowLogs: (input) =>
      Effect.sync(() => {
        operations.push({ name: "createFlowLogs", input });
        if (options.createdOnConflict?.FlowLogId) {
          flowLogs.set(
            options.createdOnConflict.FlowLogId,
            options.createdOnConflict,
          );
        }
        if (options.createUnsuccessful) {
          return { Unsuccessful: options.createUnsuccessful };
        }
        const flowLogId = `fl-${nextId++}`;
        const tags = input.TagSpecifications?.find(
          (specification) => specification.ResourceType === "vpc-flow-log",
        )?.Tags;
        flowLogs.set(flowLogId, {
          FlowLogId: flowLogId,
          FlowLogStatus: "ACTIVE",
          DeliverLogsStatus: "SUCCESS",
          ResourceId: input.ResourceIds?.[0],
          TrafficType: input.TrafficType,
          LogDestinationType: input.LogDestinationType,
          LogDestination: input.LogDestination,
          LogFormat: input.LogFormat,
          DeliverLogsPermissionArn: input.DeliverLogsPermissionArn,
          DeliverCrossAccountRole: input.DeliverCrossAccountRole,
          MaxAggregationInterval: input.MaxAggregationInterval,
          DestinationOptions: input.DestinationOptions,
          TagFieldSpecifications: input.TagFieldSpecifications,
          Tags: tags,
        });
        return { FlowLogIds: [flowLogId] };
      }),
    createTags: (input) =>
      Effect.sync(() => {
        operations.push({ name: "createTags", input });
        const apply = () => {
          for (const flowLogId of input.Resources ?? []) {
            const flowLog = flowLogs.get(flowLogId);
            if (flowLog) {
              const tags = new Map(
                (flowLog.Tags ?? []).map((tag) => [tag.Key!, tag.Value!]),
              );
              for (const tag of input.Tags ?? []) {
                if (tag.Key !== undefined && tag.Value !== undefined) {
                  tags.set(tag.Key, tag.Value);
                }
              }
              flowLog.Tags = [...tags].map(([Key, Value]) => ({ Key, Value }));
            }
          }
        };
        if (options.tagVisibilityDelay) {
          pendingTagMutation = {
            remainingReads: options.tagVisibilityDelay,
            apply,
          };
        } else {
          apply();
        }
        return {};
      }),
    deleteTags: (input) =>
      Effect.sync(() => {
        operations.push({ name: "deleteTags", input });
        for (const flowLogId of input.Resources ?? []) {
          const flowLog = flowLogs.get(flowLogId);
          if (flowLog) {
            const removed = new Set((input.Tags ?? []).map((tag) => tag.Key));
            flowLog.Tags = (flowLog.Tags ?? []).filter(
              (tag) => !removed.has(tag.Key),
            );
          }
        }
        return {};
      }),
    deleteFlowLogs: (input) =>
      Effect.sync(() => {
        operations.push({ name: "deleteFlowLogs", input });
        if (options.deleteUnsuccessful) {
          return { Unsuccessful: options.deleteUnsuccessful };
        }
        for (const flowLogId of input.FlowLogIds ?? []) {
          flowLogs.delete(flowLogId);
        }
        return { Unsuccessful: [] };
      }),
  };

  return { client, flowLogs, operations };
};

const session = {
  note: () => Effect.void,
} as unknown as ScopedPlanStatusSession;

const props: VpcFlowLogProps = {
  resourceId: "vpc-123",
  resourceType: "VPC",
  trafficType: "ALL",
  logDestinationType: "cloud-watch-logs",
  logDestinationArn:
    "arn:aws:logs:eu-south-1:123456789012:log-group:/aws/vpc-flow-log/test",
  deliverLogsPermissionArn:
    "arn:aws:iam::123456789012:role/vpc-flow-log-delivery",
  maxAggregationInterval: 60,
  tags: { Name: "test-flow-log" },
};

const matchingFlowLog = (
  overrides: Partial<EC2.FlowLog> = {},
): EC2.FlowLog => ({
  FlowLogId: "fl-existing",
  FlowLogStatus: "ACTIVE",
  DeliverLogsStatus: "SUCCESS",
  ResourceId: props.resourceId,
  TrafficType: props.trafficType,
  LogDestinationType: props.logDestinationType,
  LogDestination: props.logDestinationArn,
  DeliverLogsPermissionArn: props.deliverLogsPermissionArn,
  MaxAggregationInterval: props.maxAggregationInterval,
  ...overrides,
});

const withProvider = <A>(
  client: VpcFlowLogClient,
  use: (
    provider: Provider.ProviderService<VpcFlowLog>,
  ) => Effect.Effect<A, unknown>,
) =>
  Effect.gen(function* () {
    const provider = yield* Provider.findProvider(VpcFlowLog);
    return yield* use(provider);
  }).pipe(
    Effect.provide(VpcFlowLogProvider(client, { consistencyDelay: 0 })),
    Effect.provideService(Stack, {
      name: "test-stack",
      stage: "test",
      resources: {},
      bindings: {},
      actions: {},
    }),
    Effect.provideService(Stage, "test"),
    Effect.provideService(
      AWSEnvironment,
      Effect.succeed({
        accountId: "123456789012",
        region: "eu-south-1",
        credentials: Effect.die("credentials must not be used by mock client"),
      }),
    ),
  );

it.effect("creates and returns an observed VPC flow log", () => {
  const { client, operations } = makeClient();
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      const output = yield* provider.reconcile({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        news: props,
        olds: undefined,
        output: undefined,
        session,
        bindings: [],
      });

      expect(output).toMatchObject({
        flowLogId: "fl-1",
        flowLogArn: "arn:aws:ec2:eu-south-1:123456789012:vpc-flow-log/fl-1",
        resourceId: "vpc-123",
        resourceType: "VPC",
        trafficType: "ALL",
        logDestinationType: "cloud-watch-logs",
        logDestinationArn: props.logDestinationArn,
        deliverLogsPermissionArn: props.deliverLogsPermissionArn,
        maxAggregationInterval: 60,
        tags: {
          "alchemy::stack": "test-stack",
          "alchemy::stage": "test",
          "alchemy::id": "FlowLog",
          "alchemy::instance-id": "instance-1",
          Name: "test-flow-log",
        },
      });
      expect(operations).toEqual([
        {
          name: "describeFlowLogs",
          input: {
            Filter: [{ Name: "resource-id", Values: ["vpc-123"] }],
            MaxResults: 1000,
            NextToken: undefined,
          },
        },
        {
          name: "describeFlowLogs",
          input: {
            Filter: [{ Name: "resource-id", Values: ["vpc-123"] }],
            MaxResults: 1000,
            NextToken: undefined,
          },
        },
        {
          name: "createFlowLogs",
          input: {
            ClientToken: "instance-1",
            DeliverCrossAccountRole: undefined,
            DeliverLogsPermissionArn: props.deliverLogsPermissionArn,
            DestinationOptions: undefined,
            DryRun: false,
            LogDestination: props.logDestinationArn,
            LogDestinationType: "cloud-watch-logs",
            LogFormat: undefined,
            MaxAggregationInterval: 60,
            ResourceIds: ["vpc-123"],
            ResourceType: "VPC",
            TagFieldSpecifications: undefined,
            TagSpecifications: [
              {
                ResourceType: "vpc-flow-log",
                Tags: [
                  { Key: "Name", Value: "test-flow-log" },
                  { Key: "alchemy::stack", Value: "test-stack" },
                  { Key: "alchemy::stage", Value: "test" },
                  { Key: "alchemy::id", Value: "FlowLog" },
                  { Key: "alchemy::instance-id", Value: "instance-1" },
                ],
              },
            ],
            TrafficType: "ALL",
          },
        },
        {
          name: "describeFlowLogs",
          input: { FlowLogIds: ["fl-1"] },
        },
      ]);
    }),
  );
});

it.effect("marks a matching foreign flow log unowned", () => {
  const { client } = makeClient([matchingFlowLog()]);
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      const output = yield* provider.read!({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        olds: props,
        output: undefined,
      });

      expect(output).toMatchObject({ flowLogId: "fl-existing" });
      expect(Unowned.is(output)).toBe(true);
    }),
  );
});

it.effect(
  "adopts an approved foreign flow log by applying ownership tags",
  () => {
    const { client, operations } = makeClient([matchingFlowLog()]);
    return withProvider(client, (provider) =>
      Effect.gen(function* () {
        const read = yield* provider.read!({
          id: "FlowLog",
          fqn: "FlowLog",
          instanceId: "instance-1",
          olds: props,
          output: undefined,
        });
        const output = yield* provider.reconcile({
          id: "FlowLog",
          fqn: "FlowLog",
          instanceId: "instance-1",
          news: props,
          olds: props,
          output: read,
          operation: "adopt",
          session,
          bindings: [],
        });

        expect(output.tags).toEqual({
          "alchemy::stack": "test-stack",
          "alchemy::stage": "test",
          "alchemy::id": "FlowLog",
          "alchemy::instance-id": "instance-1",
          Name: "test-flow-log",
        });
        expect(operations.map(({ name }) => name)).toEqual([
          "describeFlowLogs",
          "describeFlowLogs",
          "createTags",
          "describeFlowLogs",
        ]);
        expect(operations).not.toContainEqual(
          expect.objectContaining({ name: "createFlowLogs" }),
        );
      }),
    );
  },
);

it.effect("refuses an unapproved foreign collision", () => {
  const { client, operations } = makeClient([matchingFlowLog()]);
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      const error = yield* provider
        .reconcile({
          id: "FlowLog",
          fqn: "FlowLog",
          instanceId: "instance-1",
          news: props,
          olds: undefined,
          output: undefined,
          session,
          bindings: [],
        })
        .pipe(Effect.flip);

      expect(error._tag).toBe("VpcFlowLogConflict");
      expect(operations.map(({ name }) => name)).toEqual([
        "describeFlowLogs",
        "describeFlowLogs",
      ]);
    }),
  );
});

it.effect(
  "recovers an owned create after state persistence interruption",
  () => {
    const { client, operations } = makeClient();
    return withProvider(client, (provider) =>
      Effect.gen(function* () {
        yield* provider.reconcile({
          id: "FlowLog",
          fqn: "FlowLog",
          instanceId: "instance-1",
          news: props,
          olds: undefined,
          output: undefined,
          session,
          bindings: [],
        });
        operations.length = 0;

        const recovered = yield* provider.reconcile({
          id: "FlowLog",
          fqn: "FlowLog",
          instanceId: "instance-1",
          news: props,
          olds: undefined,
          output: undefined,
          session,
          bindings: [],
        });

        expect(recovered.flowLogId).toBe("fl-1");
        expect(operations.map(({ name }) => name)).toEqual([
          "describeFlowLogs",
        ]);
      }),
    );
  },
);

it.effect("searches every flow-log page before recovering ownership", () => {
  const ownedTags = [
    { Key: "alchemy::stack", Value: "test-stack" },
    { Key: "alchemy::stage", Value: "test" },
    { Key: "alchemy::id", Value: "FlowLog" },
    { Key: "Name", Value: "test-flow-log" },
  ];
  const { client, operations } = makeClient(
    [
      matchingFlowLog({
        FlowLogId: "fl-a-foreign",
        LogDestination: "arn:aws:logs:eu-south-1:123456789012:log-group:other",
      }),
      matchingFlowLog({ FlowLogId: "fl-z-owned", Tags: ownedTags }),
    ],
    { pageSize: 1 },
  );
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      const output = yield* provider.read!({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        olds: props,
        output: undefined,
      });

      expect(output).toMatchObject({ flowLogId: "fl-z-owned" });
      expect(Unowned.is(output)).toBe(false);
      expect(operations).toEqual([
        {
          name: "describeFlowLogs",
          input: {
            Filter: [{ Name: "resource-id", Values: ["vpc-123"] }],
            MaxResults: 1000,
            NextToken: undefined,
          },
        },
        {
          name: "describeFlowLogs",
          input: {
            Filter: [{ Name: "resource-id", Values: ["vpc-123"] }],
            MaxResults: 1000,
            NextToken: "1",
          },
        },
      ]);
    }),
  );
});

it.effect("does no mutation when observed state already matches", () => {
  const { client, operations } = makeClient([
    matchingFlowLog({
      Tags: [
        { Key: "alchemy::stack", Value: "test-stack" },
        { Key: "alchemy::stage", Value: "test" },
        { Key: "alchemy::id", Value: "FlowLog" },
        { Key: "Name", Value: "test-flow-log" },
      ],
    }),
  ]);
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      const read = yield* provider.read!({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        olds: props,
        output: undefined,
      });
      operations.length = 0;

      yield* provider.reconcile({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        news: props,
        olds: props,
        output: read,
        session,
        bindings: [],
      });

      expect(operations.map(({ name }) => name)).toEqual(["describeFlowLogs"]);
    }),
  );
});

it.effect("converges tags from observed drift", () => {
  const { client, operations } = makeClient([
    matchingFlowLog({
      Tags: [
        { Key: "alchemy::stack", Value: "test-stack" },
        { Key: "alchemy::stage", Value: "test" },
        { Key: "alchemy::id", Value: "FlowLog" },
        { Key: "Name", Value: "stale-name" },
        { Key: "Legacy", Value: "remove-me" },
      ],
    }),
  ]);
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      const read = yield* provider.read!({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        olds: props,
        output: undefined,
      });
      operations.length = 0;

      const output = yield* provider.reconcile({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        news: props,
        olds: props,
        output: read,
        session,
        bindings: [],
      });

      expect(output.tags).toEqual({
        "alchemy::stack": "test-stack",
        "alchemy::stage": "test",
        "alchemy::id": "FlowLog",
        Name: "test-flow-log",
      });
      expect(operations).toEqual([
        {
          name: "describeFlowLogs",
          input: { FlowLogIds: ["fl-existing"] },
        },
        {
          name: "deleteTags",
          input: {
            Resources: ["fl-existing"],
            Tags: [{ Key: "Legacy" }],
            DryRun: false,
          },
        },
        {
          name: "createTags",
          input: {
            Resources: ["fl-existing"],
            Tags: [{ Key: "Name", Value: "test-flow-log" }],
            DryRun: false,
          },
        },
        {
          name: "describeFlowLogs",
          input: { FlowLogIds: ["fl-existing"] },
        },
      ]);
    }),
  );
});

it.effect("classifies tags as mutable and configuration as replacement", () => {
  const { client } = makeClient();
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      const tagDiff = yield* provider.diff!({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        olds: props,
        news: { ...props, tags: { Name: "renamed" } },
        oldBindings: [],
        newBindings: [],
        output: undefined,
      });
      const destinationDiff = yield* provider.diff!({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        olds: props,
        news: {
          ...props,
          logDestinationArn:
            "arn:aws:logs:eu-south-1:123456789012:log-group:replacement",
        },
        oldBindings: [],
        newBindings: [],
        output: undefined,
      });
      const observedDriftDiff = yield* provider.diff!({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        olds: props,
        news: props,
        oldBindings: [],
        newBindings: [],
        output: {
          flowLogId: "fl-existing",
          flowLogArn:
            "arn:aws:ec2:eu-south-1:123456789012:vpc-flow-log/fl-existing",
          resourceId: props.resourceId,
          resourceType: props.resourceType,
          trafficType: props.trafficType,
          logDestinationType: props.logDestinationType,
          logDestinationArn:
            "arn:aws:logs:eu-south-1:123456789012:log-group:drifted",
          deliverLogsPermissionArn: props.deliverLogsPermissionArn,
          maxAggregationInterval: 60,
          tags: {},
        },
      });

      expect(tagDiff).toBeUndefined();
      expect(destinationDiff).toEqual({ action: "replace" });
      expect(observedDriftDiff).toEqual({ action: "replace" });
    }),
  );
});

it.effect("treats a missing flow log as deleted", () => {
  const { client, operations } = makeClient();
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      yield* provider.delete({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        olds: props,
        output: {
          flowLogId: "fl-missing",
          flowLogArn:
            "arn:aws:ec2:eu-south-1:123456789012:vpc-flow-log/fl-missing",
          resourceId: props.resourceId,
          resourceType: props.resourceType,
          trafficType: props.trafficType,
          logDestinationType: props.logDestinationType,
          logDestinationArn: props.logDestinationArn,
          deliverLogsPermissionArn: props.deliverLogsPermissionArn,
          maxAggregationInterval: 60,
          tags: {},
        },
        session,
        bindings: [],
      });

      expect(operations).toEqual([
        {
          name: "describeFlowLogs",
          input: { FlowLogIds: ["fl-missing"] },
        },
      ]);
    }),
  );
});

it.effect("normalizes typed flow-log not-found during read and delete", () => {
  const { client } = makeClient();
  const notFoundClient: VpcFlowLogClient = {
    ...client,
    describeFlowLogs: (input) =>
      input.FlowLogIds
        ? Effect.fail(new EC2.InvalidFlowLogIdNotFound({}))
        : client.describeFlowLogs(input),
  };
  const output = {
    flowLogId: "fl-missing" as const,
    flowLogArn:
      "arn:aws:ec2:eu-south-1:123456789012:vpc-flow-log/fl-missing" as const,
    resourceId: props.resourceId,
    resourceType: props.resourceType,
    trafficType: props.trafficType,
    logDestinationType: props.logDestinationType,
    logDestinationArn: props.logDestinationArn,
    deliverLogsPermissionArn: props.deliverLogsPermissionArn,
    maxAggregationInterval: 60,
    tags: {},
  };
  return withProvider(notFoundClient, (provider) =>
    Effect.gen(function* () {
      const read = yield* provider.read!({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        olds: props,
        output,
      });
      expect(read).toBeUndefined();

      yield* provider.delete({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        olds: props,
        output,
        session,
        bindings: [],
      });
    }),
  );
});

it.effect(
  "deletes only the recorded owned flow log and remains idempotent",
  () => {
    const { client, operations } = makeClient([
      matchingFlowLog({
        Tags: [
          { Key: "alchemy::stack", Value: "test-stack" },
          { Key: "alchemy::stage", Value: "test" },
          { Key: "alchemy::id", Value: "FlowLog" },
          { Key: "Name", Value: "test-flow-log" },
        ],
      }),
    ]);
    return withProvider(client, (provider) =>
      Effect.gen(function* () {
        const output = yield* provider.read!({
          id: "FlowLog",
          fqn: "FlowLog",
          instanceId: "instance-1",
          olds: props,
          output: undefined,
        });
        operations.length = 0;

        const deleteInput = {
          id: "FlowLog",
          fqn: "FlowLog",
          instanceId: "instance-1",
          olds: props,
          output: output!,
          session,
          bindings: [],
        };
        yield* provider.delete(deleteInput);
        yield* provider.delete(deleteInput);

        expect(operations).toEqual([
          {
            name: "describeFlowLogs",
            input: { FlowLogIds: ["fl-existing"] },
          },
          {
            name: "deleteFlowLogs",
            input: { FlowLogIds: ["fl-existing"], DryRun: false },
          },
          {
            name: "describeFlowLogs",
            input: { FlowLogIds: ["fl-existing"] },
          },
          {
            name: "describeFlowLogs",
            input: { FlowLogIds: ["fl-existing"] },
          },
        ]);
      }),
    );
  },
);

it.effect(
  "refuses to delete a recorded flow log without ownership tags",
  () => {
    const { client, operations } = makeClient([matchingFlowLog()]);
    return withProvider(client, (provider) =>
      Effect.gen(function* () {
        const read = yield* provider.read!({
          id: "FlowLog",
          fqn: "FlowLog",
          instanceId: "instance-1",
          olds: props,
          output: undefined,
        });
        operations.length = 0;

        const error = yield* provider
          .delete({
            id: "FlowLog",
            fqn: "FlowLog",
            instanceId: "instance-1",
            olds: props,
            output: read!,
            session,
            bindings: [],
          })
          .pipe(Effect.flip);

        expect(error._tag).toBe("VpcFlowLogOwnershipMismatch");
        expect(operations.map(({ name }) => name)).toEqual([
          "describeFlowLogs",
        ]);
      }),
    );
  },
);

it.effect("validates destination requirements before AWS calls", () => {
  const { client, operations } = makeClient();
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      const error = yield* provider
        .reconcile({
          id: "FlowLog",
          fqn: "FlowLog",
          instanceId: "instance-1",
          news: { ...props, deliverLogsPermissionArn: undefined },
          olds: undefined,
          output: undefined,
          session,
          bindings: [],
        })
        .pipe(Effect.flip);

      expect(error._tag).toBe("VpcFlowLogValidationError");
      expect(operations).toEqual([]);
    }),
  );
});

it.effect("lists every flow log across every page", () => {
  const { client, operations } = makeClient(
    [
      matchingFlowLog({ FlowLogId: "fl-a-foreign" }),
      matchingFlowLog({
        FlowLogId: "fl-z-owned",
        Tags: [
          { Key: "alchemy::stack", Value: "another-stack" },
          { Key: "alchemy::stage", Value: "production" },
          { Key: "alchemy::id", Value: "AnotherFlowLog" },
        ],
      }),
    ],
    { pageSize: 1 },
  );
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      const listed = yield* provider.list();

      expect(listed.map(({ flowLogId }) => flowLogId)).toEqual(["fl-z-owned"]);
      expect(operations.map(({ name }) => name)).toEqual([
        "describeFlowLogs",
        "describeFlowLogs",
      ]);
    }),
  );
});

it.effect("normalizes AWS default format and S3 destination options", () => {
  const s3Props: VpcFlowLogProps = {
    resourceId: "vpc-123",
    resourceType: "VPC",
    trafficType: "ALL",
    logDestinationType: "s3",
    logDestinationArn: "arn:aws:s3:::test-flow-logs",
  };
  const { client, operations } = makeClient([
    matchingFlowLog({
      LogDestinationType: "s3",
      LogDestination: s3Props.logDestinationArn,
      DeliverLogsPermissionArn: undefined,
      LogFormat:
        "${version} ${account-id} ${interface-id} ${srcaddr} ${dstaddr} ${srcport} ${dstport} ${protocol} ${packets} ${bytes} ${start} ${end} ${action} ${log-status}",
      MaxAggregationInterval: 600,
      DestinationOptions: {
        FileFormat: "plain-text",
        HiveCompatiblePartitions: false,
        PerHourPartition: false,
      },
      Tags: [
        { Key: "alchemy::stack", Value: "test-stack" },
        { Key: "alchemy::stage", Value: "test" },
        { Key: "alchemy::id", Value: "FlowLog" },
      ],
    }),
  ]);
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      const read = yield* provider.read!({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        olds: s3Props,
        output: undefined,
      });
      operations.length = 0;

      const output = yield* provider.reconcile({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        news: s3Props,
        olds: s3Props,
        output: read,
        session,
        bindings: [],
      });

      expect(output.flowLogId).toBe("fl-existing");
      expect(operations.map(({ name }) => name)).toEqual(["describeFlowLogs"]);
    }),
  );
});

it.effect(
  "creates a new generation while the replaced flow log still exists",
  () => {
    const oldProps: VpcFlowLogProps = {
      ...props,
      logDestinationArn:
        "arn:aws:logs:eu-south-1:123456789012:log-group:old-flow-log",
    };
    const { client, flowLogs, operations } = makeClient([
      matchingFlowLog({
        LogDestination: oldProps.logDestinationArn,
        Tags: [
          { Key: "alchemy::stack", Value: "test-stack" },
          { Key: "alchemy::stage", Value: "test" },
          { Key: "alchemy::id", Value: "FlowLog" },
        ],
      }),
    ]);
    return withProvider(client, (provider) =>
      Effect.gen(function* () {
        const replacement = yield* provider.reconcile({
          id: "FlowLog",
          fqn: "FlowLog",
          instanceId: "replacement-instance",
          news: props,
          olds: undefined,
          output: undefined,
          session,
          bindings: [],
        });

        expect(replacement.flowLogId).toBe("fl-1");
        expect(replacement.tags["alchemy::instance-id"]).toBe(
          "replacement-instance",
        );
        expect([...flowLogs.keys()].sort()).toEqual(["fl-1", "fl-existing"]);
        expect(operations.map(({ name }) => name)).toEqual([
          "describeFlowLogs",
          "describeFlowLogs",
          "createFlowLogs",
          "describeFlowLogs",
        ]);
      }),
    );
  },
);

it.effect(
  "fails closed when replacement recovery has no generation tag",
  () => {
    const { client } = makeClient([
      matchingFlowLog({
        Tags: [
          { Key: "alchemy::stack", Value: "test-stack" },
          { Key: "alchemy::stage", Value: "test" },
          { Key: "alchemy::id", Value: "FlowLog" },
        ],
      }),
    ]);
    return withProvider(client, (provider) =>
      Effect.gen(function* () {
        const error = yield* provider.read!({
          id: "FlowLog",
          fqn: "FlowLog",
          instanceId: "replacement-instance",
          olds: props,
          output: undefined,
          recovery: true,
        }).pipe(Effect.flip);
        expect(error._tag).toBe("ReadIdentityUnavailable");
      }),
    );
  },
);

it.effect("marks a changed recorded generation unowned during recovery", () => {
  const { client } = makeClient([
    matchingFlowLog({
      Tags: [
        { Key: "alchemy::stack", Value: "test-stack" },
        { Key: "alchemy::stage", Value: "test" },
        { Key: "alchemy::id", Value: "FlowLog" },
        { Key: "alchemy::instance-id", Value: "other-instance" },
      ],
    }),
  ]);
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      const output = yield* provider.read!({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        olds: props,
        output: {
          flowLogId: "fl-existing",
          flowLogArn:
            "arn:aws:ec2:eu-south-1:123456789012:vpc-flow-log/fl-existing",
          resourceId: props.resourceId,
          resourceType: props.resourceType,
          trafficType: props.trafficType,
          logDestinationType: props.logDestinationType,
          logDestinationArn: props.logDestinationArn,
          deliverLogsPermissionArn: props.deliverLogsPermissionArn,
          maxAggregationInterval: 60,
          tags: {
            "alchemy::stack": "test-stack",
            "alchemy::stage": "test",
            "alchemy::id": "FlowLog",
            "alchemy::instance-id": "instance-1",
          },
        },
        recovery: true,
      });
      expect(Unowned.is(output)).toBe(true);
    }),
  );
});

it.effect("prevents user tags from overriding ownership tags", () => {
  const { client } = makeClient();
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      const output = yield* provider.reconcile({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        news: {
          ...props,
          tags: {
            "alchemy::stack": "foreign-stack",
            "alchemy::stage": "foreign-stage",
            "alchemy::id": "ForeignFlowLog",
          },
        },
        olds: undefined,
        output: undefined,
        session,
        bindings: [],
      });

      expect(output.tags).toEqual({
        "alchemy::stack": "test-stack",
        "alchemy::stage": "test",
        "alchemy::id": "FlowLog",
        "alchemy::instance-id": "instance-1",
      });
    }),
  );
});

it.effect("waits for tag updates to become observable", () => {
  const { client, operations } = makeClient(
    [
      matchingFlowLog({
        Tags: [
          { Key: "alchemy::stack", Value: "test-stack" },
          { Key: "alchemy::stage", Value: "test" },
          { Key: "alchemy::id", Value: "FlowLog" },
          { Key: "Name", Value: "stale-name" },
        ],
      }),
    ],
    { tagVisibilityDelay: 1 },
  );
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      const read = yield* provider.read!({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        olds: props,
        output: undefined,
      });
      operations.length = 0;

      const output = yield* provider.reconcile({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        news: props,
        olds: props,
        output: read,
        session,
        bindings: [],
      });

      expect(output.tags.Name).toBe("test-flow-log");
      expect(operations.map(({ name }) => name)).toEqual([
        "describeFlowLogs",
        "createTags",
        "describeFlowLogs",
        "describeFlowLogs",
      ]);
    }),
  );
});

it.effect("treats a retained DELETED record as absent", () => {
  const { client, operations } = makeClient([
    matchingFlowLog({ FlowLogStatus: "DELETED" }),
  ]);
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      yield* provider.delete({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        olds: props,
        output: {
          flowLogId: "fl-existing",
          flowLogArn:
            "arn:aws:ec2:eu-south-1:123456789012:vpc-flow-log/fl-existing",
          resourceId: props.resourceId,
          resourceType: props.resourceType,
          trafficType: props.trafficType,
          logDestinationType: props.logDestinationType,
          logDestinationArn: props.logDestinationArn,
          deliverLogsPermissionArn: props.deliverLogsPermissionArn,
          maxAggregationInterval: 60,
          tags: {},
        },
        session,
        bindings: [],
      });

      expect(operations.map(({ name }) => name)).toEqual(["describeFlowLogs"]);
    }),
  );
});

it.effect("normalizes the transit gateway default log format", () => {
  const transitProps: VpcFlowLogProps = {
    resourceId: "tgw-123",
    resourceType: "TransitGateway",
    logDestinationType: "s3",
    logDestinationArn: "arn:aws:s3:::transit-flow-logs",
  };
  const { client, operations } = makeClient([
    matchingFlowLog({
      ResourceId: transitProps.resourceId,
      TrafficType: undefined,
      LogDestinationType: "s3",
      LogDestination: transitProps.logDestinationArn,
      DeliverLogsPermissionArn: undefined,
      LogFormat:
        "${version} ${resource-type} ${account-id} ${tgw-id} ${tgw-attachment-id} ${tgw-src-vpc-account-id} ${tgw-dst-vpc-account-id} ${tgw-src-vpc-id} ${tgw-dst-vpc-id} ${tgw-src-subnet-id} ${tgw-dst-subnet-id} ${tgw-src-eni} ${tgw-dst-eni} ${tgw-src-az-id} ${tgw-dst-az-id} ${tgw-pair-attachment-id} ${srcaddr} ${dstaddr} ${srcport} ${dstport} ${protocol} ${packets} ${bytes} ${start} ${end} ${log-status} ${type} ${packets-lost-no-route} ${packets-lost-blackhole} ${packets-lost-mtu-exceeded} ${packets-lost-ttl-expired} ${tcp-flags} ${region} ${flow-direction} ${pkt-src-aws-service} ${pkt-dst-aws-service}",
      MaxAggregationInterval: 60,
      DestinationOptions: {
        FileFormat: "plain-text",
        HiveCompatiblePartitions: false,
        PerHourPartition: false,
      },
      Tags: [
        { Key: "alchemy::stack", Value: "test-stack" },
        { Key: "alchemy::stage", Value: "test" },
        { Key: "alchemy::id", Value: "FlowLog" },
      ],
    }),
  ]);
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      const read = yield* provider.read!({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        olds: transitProps,
        output: undefined,
      });
      operations.length = 0;

      const output = yield* provider.reconcile({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        news: transitProps,
        olds: transitProps,
        output: read,
        session,
        bindings: [],
      });

      expect(output.flowLogId).toBe("fl-existing");
      expect(operations.map(({ name }) => name)).toEqual(["describeFlowLogs"]);
    }),
  );
});

it.effect(
  "prefers an owned drifted flow log over a matching foreign one",
  () => {
    const { client } = makeClient([
      matchingFlowLog({ FlowLogId: "fl-a-foreign" }),
      matchingFlowLog({
        FlowLogId: "fl-z-owned-drift",
        LogDestination:
          "arn:aws:logs:eu-south-1:123456789012:log-group:drifted",
        Tags: [
          { Key: "alchemy::stack", Value: "test-stack" },
          { Key: "alchemy::stage", Value: "test" },
          { Key: "alchemy::id", Value: "FlowLog" },
        ],
      }),
    ]);
    return withProvider(client, (provider) =>
      Effect.gen(function* () {
        const output = yield* provider.read!({
          id: "FlowLog",
          fqn: "FlowLog",
          instanceId: "instance-1",
          olds: props,
          output: undefined,
        });

        expect(output?.flowLogId).toBe("fl-z-owned-drift");
        expect(Unowned.is(output)).toBe(false);
      }),
    );
  },
);

it.effect("refuses cached flow-log mutation after ownership drift", () => {
  const { client, operations } = makeClient([
    matchingFlowLog({
      Tags: [
        { Key: "alchemy::stack", Value: "other-stack" },
        { Key: "alchemy::stage", Value: "production" },
        { Key: "alchemy::id", Value: "OtherFlowLog" },
      ],
    }),
  ]);
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      const error = yield* provider
        .reconcile({
          id: "FlowLog",
          fqn: "FlowLog",
          instanceId: "instance-1",
          news: props,
          olds: props,
          output: {
            flowLogId: "fl-existing",
            flowLogArn:
              "arn:aws:ec2:eu-south-1:123456789012:vpc-flow-log/fl-existing",
            resourceId: props.resourceId,
            resourceType: props.resourceType,
            trafficType: props.trafficType,
            logDestinationType: props.logDestinationType,
            logDestinationArn: props.logDestinationArn,
            deliverLogsPermissionArn: props.deliverLogsPermissionArn,
            maxAggregationInterval: 60,
            tags: {
              "alchemy::stack": "test-stack",
              "alchemy::stage": "test",
              "alchemy::id": "FlowLog",
            },
          },
          session,
          bindings: [],
        })
        .pipe(Effect.flip);

      expect(error._tag).toBe("VpcFlowLogOwnershipMismatch");
      expect(
        operations.some(({ name }) =>
          ["createTags", "deleteTags", "deleteFlowLogs"].includes(name),
        ),
      ).toBe(false);
    }),
  );
});

it.effect("recovers an owned FlowLogAlreadyExists create race", () => {
  const racedFlowLog = matchingFlowLog({
    FlowLogId: "fl-raced",
    Tags: [
      { Key: "Name", Value: "test-flow-log" },
      { Key: "alchemy::stack", Value: "test-stack" },
      { Key: "alchemy::stage", Value: "test" },
      { Key: "alchemy::id", Value: "FlowLog" },
      { Key: "alchemy::instance-id", Value: "instance-1" },
    ],
  });
  const { client, operations } = makeClient([], {
    createdOnConflict: racedFlowLog,
    createUnsuccessful: [
      {
        ResourceId: props.resourceId,
        Error: {
          Code: "FlowLogAlreadyExists",
          Message: "an equivalent flow log was created concurrently",
        },
      },
    ],
  });
  return withProvider(client, (provider) =>
    Effect.gen(function* () {
      const output = yield* provider.reconcile({
        id: "FlowLog",
        fqn: "FlowLog",
        instanceId: "instance-1",
        news: props,
        olds: undefined,
        output: undefined,
        session,
        bindings: [],
      });

      expect(output.flowLogId).toBe("fl-raced");
      expect(operations.map(({ name }) => name)).toEqual([
        "describeFlowLogs",
        "describeFlowLogs",
        "createFlowLogs",
        "describeFlowLogs",
      ]);
    }),
  );
});

it.effect("surfaces unsuccessful create and delete items", () => {
  const createHarness = makeClient([], {
    createUnsuccessful: [
      {
        ResourceId: props.resourceId,
        Error: {
          Code: "LogDestinationPermissionIssue",
          Message: "delivery role cannot write to the destination",
        },
      },
    ],
  });
  const owned = matchingFlowLog({
    Tags: [
      { Key: "alchemy::stack", Value: "test-stack" },
      { Key: "alchemy::stage", Value: "test" },
      { Key: "alchemy::id", Value: "FlowLog" },
      { Key: "Name", Value: "test-flow-log" },
    ],
  });
  const deleteHarness = makeClient([owned], {
    deleteUnsuccessful: [
      {
        ResourceId: "fl-existing",
        Error: { Code: "InternalError", Message: "delete failed" },
      },
    ],
  });

  return Effect.gen(function* () {
    const createError = yield* withProvider(createHarness.client, (provider) =>
      provider
        .reconcile({
          id: "FlowLog",
          fqn: "FlowLog",
          instanceId: "instance-1",
          news: props,
          olds: undefined,
          output: undefined,
          session,
          bindings: [],
        })
        .pipe(Effect.flip),
    );
    const deleteError = yield* withProvider(deleteHarness.client, (provider) =>
      provider
        .delete({
          id: "FlowLog",
          fqn: "FlowLog",
          instanceId: "instance-1",
          olds: props,
          output: {
            flowLogId: "fl-existing",
            flowLogArn:
              "arn:aws:ec2:eu-south-1:123456789012:vpc-flow-log/fl-existing",
            resourceId: props.resourceId,
            resourceType: props.resourceType,
            trafficType: props.trafficType,
            logDestinationType: props.logDestinationType,
            logDestinationArn: props.logDestinationArn,
            deliverLogsPermissionArn: props.deliverLogsPermissionArn,
            maxAggregationInterval: 60,
            tags: Object.fromEntries(
              owned.Tags!.map((tag) => [tag.Key!, tag.Value!]),
            ),
          },
          session,
          bindings: [],
        })
        .pipe(Effect.flip),
    );

    expect(createError).toMatchObject({
      _tag: "VpcFlowLogOperationFailed",
      operation: "create",
    });
    expect(deleteError).toMatchObject({
      _tag: "VpcFlowLogOperationFailed",
      operation: "delete",
    });
  });
});

it.effect(
  "nuke mode deletes only listed resources with recorded ownership",
  () => {
    const { client, operations } = makeClient([
      matchingFlowLog({ FlowLogId: "fl-foreign" }),
      matchingFlowLog({
        FlowLogId: "fl-owned",
        Tags: [
          { Key: "alchemy::stack", Value: "another-stack" },
          { Key: "alchemy::stage", Value: "production" },
          { Key: "alchemy::id", Value: "AnotherFlowLog" },
        ],
      }),
    ]);
    return withProvider(client, (provider) =>
      Effect.gen(function* () {
        const listed = yield* provider.list();
        const owned = listed.find(({ flowLogId }) => flowLogId === "fl-owned")!;
        expect(listed.map(({ flowLogId }) => flowLogId)).toEqual(["fl-owned"]);
        operations.length = 0;

        yield* provider.delete({
          id: owned.flowLogId,
          fqn: owned.flowLogId,
          instanceId: "",
          olds: props,
          output: owned,
          session,
          bindings: [],
        });
        expect(operations).toContainEqual({
          name: "deleteFlowLogs",
          input: { FlowLogIds: ["fl-owned"], DryRun: false },
        });
      }),
    );
  },
);
