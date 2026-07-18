import {
  VpcPeeringConnection,
  VpcPeeringConnectionAdoptionUnsupported,
  VpcPeeringConnectionForeign,
  VpcPeeringConnectionIdentityConflict,
  VpcPeeringConnectionIdentityDrift,
  VpcPeeringConnectionInvalidResponse,
  VpcPeeringConnectionProvider,
  VpcPeeringConnectionProviderWithClients,
  VpcPeeringConnectionRequesterScopeUnavailable,
  VpcPeeringConnectionClientUnavailable,
  type VpcPeeringConnectionEndpoint,
  type VpcPeeringConnectionId,
  type VpcPeeringConnectionAttributes,
  type VpcPeeringConnectionClient,
  type VpcPeeringConnectionClientResolver,
  type VpcPeeringConnectionProps,
} from "@/AWS/EC2/VpcPeeringConnection.ts";
import type { ScopedPlanStatusSession } from "@/Cli/Cli.ts";
import { AWSEnvironment } from "@/AWS/Environment.ts";
import * as Provider from "@/Provider.ts";
import { Stack, type StackSpec } from "@/Stack.ts";
import { Stage } from "@/Stage.ts";
import * as EC2 from "@distilled.cloud/aws/ec2";
import { Credentials } from "@distilled.cloud/aws/Credentials";
import { describe, expect, it } from "alchemy-test";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";

const requester: VpcPeeringConnectionEndpoint = {
  accountId: "111111111111",
  region: "eu-south-1",
  vpcId: "vpc-requester",
};

const accepter: VpcPeeringConnectionEndpoint = {
  accountId: "111111111111",
  region: "eu-west-3",
  vpcId: "vpc-accepter",
};

const props: VpcPeeringConnectionProps = { requester, accepter };

const unusedClients: VpcPeeringConnectionClientResolver = () =>
  Effect.fail(
    new VpcPeeringConnectionClientUnavailable({
      requestedAccountId: "unused",
      ambientAccountId: "unused",
    }),
  );

const stack = {
  name: "test-stack",
  stage: "test",
  resources: {},
  bindings: {},
  actions: {},
} satisfies Omit<StackSpec, "output">;

const session: ScopedPlanStatusSession = {
  emit: () => Effect.void,
  done: () => Effect.void,
  note: () => Effect.void,
};

const internalTags = (id = "MigrationPeer") => [
  { Key: "alchemy::stack", Value: "test-stack" },
  { Key: "alchemy::stage", Value: "test" },
  { Key: "alchemy::id", Value: id },
];

interface TestConnection extends EC2.VpcPeeringConnection {
  VpcPeeringConnectionId: VpcPeeringConnectionId;
  RequesterVpcInfo: EC2.VpcPeeringConnectionVpcInfo;
  AccepterVpcInfo: EC2.VpcPeeringConnectionVpcInfo;
  Status: EC2.VpcPeeringConnectionStateReason;
  Tags: EC2.Tag[];
}

const definedTags = (
  tags: EC2.Tag[] | undefined,
): Array<{ Key: string; Value: string }> =>
  (tags ?? []).filter(
    (tag): tag is { Key: string; Value: string } =>
      tag.Key !== undefined && tag.Value !== undefined,
  );

const outputFor = (
  connection: TestConnection,
): VpcPeeringConnectionAttributes => ({
  vpcPeeringConnectionId: connection.VpcPeeringConnectionId,
  requester,
  accepter,
  status: "pending",
  statusCode: connection.Status?.Code ?? "pending-acceptance",
  statusMessage: connection.Status?.Message,
  expirationTime: connection.ExpirationTime,
  tags: Object.fromEntries(
    definedTags(connection.Tags).map((tag) => [tag.Key, tag.Value]),
  ),
});

interface RecordedCall {
  operation: string;
  accountId: string;
  region: string;
  input: unknown;
}

const makeConnection = (
  overrides: Partial<TestConnection> = {},
): TestConnection => ({
  VpcPeeringConnectionId: "pcx-test",
  RequesterVpcInfo: {
    OwnerId: requester.accountId,
    Region: requester.region,
    VpcId: requester.vpcId,
    CidrBlock: "10.2.0.0/20",
  },
  AccepterVpcInfo: {
    OwnerId: accepter.accountId,
    Region: accepter.region,
    VpcId: accepter.vpcId,
    CidrBlock: "10.0.0.0/16",
  },
  Status: { Code: "pending-acceptance" },
  Tags: [],
  ...overrides,
});

const makeClients = (initial: ReadonlyArray<TestConnection> = []) => {
  const connections = [...initial];
  const calls: RecordedCall[] = [];

  const resolve: VpcPeeringConnectionClientResolver = (identity) =>
    Effect.succeed({
      identity,
      describeVpcPeeringConnections: (input) =>
        Effect.sync(() => {
          calls.push({
            operation: "describe",
            ...identity,
            input,
          });
          const ids = input.VpcPeeringConnectionIds;
          return {
            VpcPeeringConnections: ids
              ? connections.filter((connection) =>
                  ids.includes(connection.VpcPeeringConnectionId),
                )
              : [...connections],
          };
        }),
      createVpcPeeringConnection: (input) =>
        Effect.sync(() => {
          calls.push({ operation: "create", ...identity, input });
          const connection = makeConnection({
            VpcPeeringConnectionId: `pcx-${connections.length + 1}`,
            RequesterVpcInfo: {
              OwnerId: identity.accountId,
              Region: identity.region,
              VpcId: input.VpcId,
              CidrBlock: "10.2.0.0/20",
            },
            AccepterVpcInfo: {
              OwnerId: input.PeerOwnerId,
              Region: input.PeerRegion,
              VpcId: input.PeerVpcId,
              CidrBlock: "10.0.0.0/16",
            },
            Tags: input.TagSpecifications?.[0]?.Tags ?? [],
          });
          connections.push(connection);
          return { VpcPeeringConnection: connection };
        }),
      acceptVpcPeeringConnection: (input) =>
        Effect.sync(() => {
          calls.push({ operation: "accept", ...identity, input });
          const connection = connections.find(
            (item) =>
              item.VpcPeeringConnectionId === input.VpcPeeringConnectionId,
          );
          if (connection) connection.Status = { Code: "active" };
          return { VpcPeeringConnection: connection };
        }),
      modifyVpcPeeringConnectionOptions: (input) =>
        Effect.sync(() => {
          calls.push({ operation: "modifyOptions", ...identity, input });
          const connection = connections.find(
            (item) =>
              item.VpcPeeringConnectionId === input.VpcPeeringConnectionId,
          );
          if (input.RequesterPeeringConnectionOptions) {
            const requesterInfo = connection?.RequesterVpcInfo;
            if (requesterInfo) {
              requesterInfo.PeeringOptions =
                input.RequesterPeeringConnectionOptions;
            }
          }
          if (input.AccepterPeeringConnectionOptions) {
            const accepterInfo = connection?.AccepterVpcInfo;
            if (accepterInfo) {
              accepterInfo.PeeringOptions =
                input.AccepterPeeringConnectionOptions;
            }
          }
          return {};
        }),
      createTags: (input) =>
        Effect.sync(() => {
          calls.push({ operation: "createTags", ...identity, input });
          const connection = connections.find((item) =>
            input.Resources?.includes(item.VpcPeeringConnectionId),
          );
          const tags = new Map(
            definedTags(connection?.Tags).map((tag) => [tag.Key, tag.Value]),
          );
          for (const tag of definedTags(input.Tags)) {
            tags.set(tag.Key, tag.Value);
          }
          if (connection) {
            connection.Tags = Array.from(tags, ([Key, Value]) => ({
              Key,
              Value,
            }));
          }
          return {};
        }),
      deleteTags: (input) =>
        Effect.sync(() => {
          calls.push({ operation: "deleteTags", ...identity, input });
          const connection = connections.find((item) =>
            input.Resources?.includes(item.VpcPeeringConnectionId),
          );
          const removed = new Set((input.Tags ?? []).map((tag) => tag.Key));
          if (connection) {
            connection.Tags = connection.Tags.filter(
              (tag) => !removed.has(tag.Key),
            );
          }
          return {};
        }),
      deleteVpcPeeringConnection: (input) =>
        Effect.sync(() => {
          calls.push({ operation: "delete", ...identity, input });
          const connection = connections.find(
            (item) =>
              item.VpcPeeringConnectionId === input.VpcPeeringConnectionId,
          );
          if (connection) connection.Status = { Code: "deleted" };
          return { Return: true };
        }),
    } satisfies VpcPeeringConnectionClient);

  return { calls, connections, resolve };
};

const useProvider = <A, E>(
  client: VpcPeeringConnectionClientResolver,
  use: (
    provider: Provider.ProviderService<VpcPeeringConnection>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const provider = yield* Provider.findProvider(VpcPeeringConnection);
    return yield* use(provider);
  }).pipe(
    Effect.provide(VpcPeeringConnectionProviderWithClients({ client })),
    Effect.provideService(Stack, stack),
    Effect.provideService(Stage, "test"),
  );

class MissingProviderOperation extends Data.TaggedError(
  "MissingProviderOperation",
)<{ operation: string }> {}

const requireDiff = (
  provider: Provider.ProviderService<VpcPeeringConnection>,
) =>
  provider.diff
    ? Effect.succeed(provider.diff)
    : Effect.fail(new MissingProviderOperation({ operation: "diff" }));

const requireRead = (
  provider: Provider.ProviderService<VpcPeeringConnection>,
) =>
  provider.read
    ? Effect.succeed(provider.read)
    : Effect.fail(new MissingProviderOperation({ operation: "read" }));

describe("AWS.EC2.VpcPeeringConnection", () => {
  it.effect("builds the default provider without resolving credentials", () =>
    Effect.gen(function* () {
      yield* Layer.build(VpcPeeringConnectionProvider());
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(
            AWSEnvironment,
            Effect.succeed({
              accountId: requester.accountId,
              region: requester.region,
              credentials: Effect.never,
            }),
          ),
          Layer.succeed(Credentials, Effect.never),
          FetchHttpClient.layer,
        ),
      ),
      Effect.provideService(Stack, stack),
      Effect.provideService(Stage, "test"),
    ),
  );

  it.effect("keeps the default requester in its listable ambient Region", () =>
    Effect.gen(function* () {
      const provider = yield* Provider.findProvider(VpcPeeringConnection);
      const error = yield* provider
        .reconcile({
          id: "MigrationPeer",
          fqn: "MigrationPeer",
          instanceId: "instance",
          news: {
            requester: { ...requester, region: "eu-west-1" },
            accepter,
          },
          olds: undefined,
          output: undefined,
          session,
          bindings: [],
        })
        .pipe(Effect.flip);
      expect(error).toBeInstanceOf(
        VpcPeeringConnectionRequesterScopeUnavailable,
      );
    }).pipe(
      Effect.provide(VpcPeeringConnectionProvider()),
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(
            AWSEnvironment,
            Effect.succeed({
              accountId: requester.accountId,
              region: requester.region,
              credentials: Effect.never,
            }),
          ),
          Layer.succeed(Credentials, Effect.never),
          FetchHttpClient.layer,
        ),
      ),
      Effect.provideService(Stack, stack),
      Effect.provideService(Stage, "test"),
    ),
  );

  it.effect("replaces when either endpoint identity changes", () =>
    Effect.gen(function* () {
      const provider = yield* Provider.findProvider(VpcPeeringConnection);
      const common = {
        id: "Peer",
        fqn: "Peer",
        instanceId: "instance",
        olds: props,
        oldBindings: [],
        newBindings: [],
        output: undefined,
      };
      const diff = yield* requireDiff(provider);

      const requesterDiff = yield* diff({
        ...common,
        news: {
          ...props,
          requester: { ...requester, vpcId: "vpc-replacement" },
        },
      });
      const accepterDiff = yield* diff({
        ...common,
        news: {
          ...props,
          accepter: { ...accepter, region: "us-east-1" },
        },
      });
      const mutableDiff = yield* diff({
        ...common,
        news: { ...props, autoAccept: true },
      });
      const pendingDiff = yield* diff({
        ...common,
        news: props,
        output: {
          ...outputFor(makeConnection()),
          status: "pending",
          statusCode: "pending-acceptance",
        },
      });
      const optionDriftDiff = yield* diff({
        ...common,
        news: props,
        output: {
          ...outputFor(makeConnection()),
          requesterOptions: { allowDnsResolutionFromRemoteVpc: true },
        },
      });

      expect(requesterDiff).toEqual({ action: "replace" });
      expect(accepterDiff).toEqual({ action: "replace" });
      expect(mutableDiff).toBeUndefined();
      expect(pendingDiff).toEqual({ action: "update" });
      expect(optionDriftDiff).toEqual({ action: "update" });
    }).pipe(
      Effect.provide(
        VpcPeeringConnectionProviderWithClients({ client: unusedClients }),
      ),
      Effect.provideService(Stack, stack),
      Effect.provideService(Stage, "test"),
    ),
  );

  it.effect(
    "creates in the requester Region and auto-accepts in the accepter Region",
    () => {
      const clients = makeClients();
      return useProvider(clients.resolve, (provider) =>
        Effect.gen(function* () {
          const result = yield* provider.reconcile({
            id: "MigrationPeer",
            fqn: "MigrationPeer",
            instanceId: "instance",
            news: {
              ...props,
              autoAccept: true,
              requesterOptions: {
                allowDnsResolutionFromRemoteVpc: true,
              },
              accepterOptions: {
                allowDnsResolutionFromRemoteVpc: true,
              },
              tags: { Purpose: "migration" },
            },
            olds: undefined,
            output: undefined,
            session,
            bindings: [],
          });

          expect(result.status).toBe("active");
          expect(result.requester).toEqual(requester);
          expect(result.accepter).toEqual(accepter);
          expect(result.tags).toMatchObject({
            Purpose: "migration",
            "alchemy::stack": "test-stack",
            "alchemy::stage": "test",
            "alchemy::id": "MigrationPeer",
          });
          expect(
            clients.calls.filter((call) => call.operation === "create"),
          ).toMatchObject([
            { accountId: requester.accountId, region: requester.region },
          ]);
          expect(
            clients.calls.filter((call) => call.operation === "accept"),
          ).toMatchObject([
            { accountId: accepter.accountId, region: accepter.region },
          ]);
          expect(
            clients.calls.filter((call) => call.operation === "modifyOptions"),
          ).toMatchObject([
            { accountId: requester.accountId, region: requester.region },
            { accountId: accepter.accountId, region: accepter.region },
          ]);
        }),
      );
    },
  );

  it.effect("normalizes omitted Region fields for same-Region peers", () => {
    const sameRegionProps: VpcPeeringConnectionProps = {
      requester,
      accepter: { ...accepter, region: requester.region },
    };
    const existing = makeConnection({
      RequesterVpcInfo: {
        OwnerId: requester.accountId,
        VpcId: requester.vpcId,
      },
      AccepterVpcInfo: {
        OwnerId: accepter.accountId,
        VpcId: accepter.vpcId,
      },
      Tags: internalTags(),
    });
    const clients = makeClients([existing]);
    return useProvider(clients.resolve, (provider) =>
      Effect.gen(function* () {
        const readResource = yield* requireRead(provider);
        const read = yield* readResource({
          id: "MigrationPeer",
          fqn: "MigrationPeer",
          instanceId: "instance",
          olds: sameRegionProps,
          output: undefined,
        });
        expect(read?.requester.region).toBe(requester.region);
        expect(read?.accepter.region).toBe(requester.region);
      }),
    );
  });

  it.effect("rejects omitted Region fields for cross-Region peers", () => {
    const malformed = makeConnection({
      RequesterVpcInfo: {
        OwnerId: requester.accountId,
        VpcId: requester.vpcId,
      },
      Tags: internalTags(),
    });
    const clients = makeClients([malformed]);
    return useProvider(clients.resolve, (provider) =>
      Effect.gen(function* () {
        const readResource = yield* requireRead(provider);
        const error = yield* readResource({
          id: "MigrationPeer",
          fqn: "MigrationPeer",
          instanceId: "instance",
          olds: props,
          output: outputFor(malformed),
        }).pipe(Effect.flip);
        expect(error).toBeInstanceOf(VpcPeeringConnectionIdentityDrift);
      }),
    );
  });

  it.effect(
    "auto-accepts cross-account with an explicit accepter client",
    () => {
      const clients = makeClients();
      const crossAccountProps: VpcPeeringConnectionProps = {
        requester,
        accepter: { ...accepter, accountId: "222222222222" },
        autoAccept: true,
      };
      return useProvider(clients.resolve, (provider) =>
        Effect.gen(function* () {
          const result = yield* provider.reconcile({
            id: "MigrationPeer",
            fqn: "MigrationPeer",
            instanceId: "instance",
            news: crossAccountProps,
            olds: undefined,
            output: undefined,
            session,
            bindings: [],
          });

          expect(result.status).toBe("active");
          expect(
            clients.calls.filter((call) => call.operation === "accept"),
          ).toMatchObject([
            {
              accountId: crossAccountProps.accepter.accountId,
              region: crossAccountProps.accepter.region,
            },
          ]);
        }),
      );
    },
  );

  it.effect(
    "creates cross-account requests without implicit acceptance",
    () => {
      const clients = makeClients();
      const crossAccountProps: VpcPeeringConnectionProps = {
        requester,
        accepter: { ...accepter, accountId: "222222222222" },
      };
      return useProvider(clients.resolve, (provider) =>
        Effect.gen(function* () {
          const result = yield* provider.reconcile({
            id: "MigrationPeer",
            fqn: "MigrationPeer",
            instanceId: "instance",
            news: crossAccountProps,
            olds: undefined,
            output: undefined,
            session,
            bindings: [],
          });

          expect(result.status).toBe("pending");
          expect(
            clients.calls.filter((call) => call.operation === "accept"),
          ).toEqual([]);
          expect(
            clients.calls.some(
              (call) => call.accountId === crossAccountProps.accepter.accountId,
            ),
          ).toBe(false);
        }),
      );
    },
  );

  it.effect(
    "recovers an owned request after create state persistence fails",
    () => {
      const existing = makeConnection({ Tags: internalTags() });
      const clients = makeClients([existing]);
      return useProvider(clients.resolve, (provider) =>
        Effect.gen(function* () {
          const result = yield* provider.reconcile({
            id: "MigrationPeer",
            fqn: "MigrationPeer",
            instanceId: "instance",
            news: props,
            olds: undefined,
            output: undefined,
            session,
            bindings: [],
          });

          expect(result.vpcPeeringConnectionId).toBe("pcx-test");
          expect(
            clients.calls.filter((call) => call.operation === "create"),
          ).toEqual([]);
        }),
      );
    },
  );

  it.effect(
    "resumes auto-accept after interruption without creating again",
    () => {
      const existing = makeConnection({ Tags: internalTags() });
      const clients = makeClients([existing]);
      return useProvider(clients.resolve, (provider) =>
        Effect.gen(function* () {
          const result = yield* provider.reconcile({
            id: "MigrationPeer",
            fqn: "MigrationPeer",
            instanceId: "instance",
            news: { ...props, autoAccept: true },
            olds: { ...props, autoAccept: true },
            output: outputFor(existing),
            session,
            bindings: [],
          });

          expect(result.status).toBe("active");
          expect(
            clients.calls.filter((call) => call.operation === "create"),
          ).toEqual([]);
          expect(
            clients.calls.filter((call) => call.operation === "accept"),
          ).toHaveLength(1);
        }),
      );
    },
  );

  it.effect("fails closed when duplicate exact identities are visible", () => {
    const first = makeConnection({ Tags: internalTags() });
    const second = makeConnection({
      VpcPeeringConnectionId: "pcx-second",
      Tags: internalTags(),
    });
    const clients = makeClients([first, second]);
    return useProvider(clients.resolve, (provider) =>
      Effect.gen(function* () {
        const error = yield* provider
          .reconcile({
            id: "MigrationPeer",
            fqn: "MigrationPeer",
            instanceId: "instance",
            news: props,
            olds: undefined,
            output: undefined,
            session,
            bindings: [],
          })
          .pipe(Effect.flip);
        expect(error).toBeInstanceOf(VpcPeeringConnectionIdentityConflict);
        expect(
          clients.calls.filter((call) => call.operation === "create"),
        ).toEqual([]);
      }),
    );
  });

  it.effect("re-observes a create race without taking over the winner", () => {
    const clients = makeClients();
    const raceResolver: VpcPeeringConnectionClientResolver = (identity) =>
      clients.resolve(identity).pipe(
        Effect.map((client) => ({
          ...client,
          createVpcPeeringConnection: () =>
            Effect.sync(() => {
              clients.connections.push(makeConnection());
            }).pipe(
              Effect.andThen(Effect.fail(new EC2.InvalidVpcIDNotFound({}))),
            ),
        })),
      );
    return useProvider(raceResolver, (provider) =>
      Effect.gen(function* () {
        const error = yield* provider
          .reconcile({
            id: "MigrationPeer",
            fqn: "MigrationPeer",
            instanceId: "instance",
            news: props,
            olds: undefined,
            output: undefined,
            session,
            bindings: [],
          })
          .pipe(Effect.flip);
        expect(error).toBeInstanceOf(VpcPeeringConnectionAdoptionUnsupported);
        expect(
          clients.calls.filter((call) => call.operation === "createTags"),
        ).toEqual([]);
      }),
    );
  });

  it.effect("reports an exact foreign collision as non-adoptable", () => {
    const existing = makeConnection();
    const clients = makeClients([existing]);
    return useProvider(clients.resolve, (provider) =>
      Effect.gen(function* () {
        const readResource = yield* requireRead(provider);
        const readError = yield* readResource({
          id: "MigrationPeer",
          fqn: "MigrationPeer",
          instanceId: "instance",
          olds: props,
          output: undefined,
        }).pipe(Effect.flip);
        expect(readError).toBeInstanceOf(
          VpcPeeringConnectionAdoptionUnsupported,
        );
        if (!(readError instanceof VpcPeeringConnectionAdoptionUnsupported)) {
          return;
        }
        expect(readError.message).toContain("cannot be adopted");

        const collision = yield* provider
          .reconcile({
            id: "MigrationPeer",
            fqn: "MigrationPeer",
            instanceId: "instance",
            news: props,
            olds: undefined,
            output: undefined,
            session,
            bindings: [],
          })
          .pipe(Effect.flip);
        expect(collision).toBeInstanceOf(
          VpcPeeringConnectionAdoptionUnsupported,
        );
        expect(
          clients.calls.filter((call) =>
            ["createTags", "deleteTags", "accept", "modifyOptions"].includes(
              call.operation,
            ),
          ),
        ).toEqual([]);
      }),
    );
  });

  for (const [name, tags] of [
    ["missing", []],
    [
      "conflicting",
      [
        { Key: "alchemy::stack", Value: "other-stack" },
        { Key: "alchemy::stage", Value: "prod" },
        { Key: "alchemy::id", Value: "OtherPeer" },
        { Key: "Unexpected", Value: "live" },
      ],
    ],
  ] satisfies ReadonlyArray<readonly [string, EC2.Tag[]]>) {
    it.effect(`fails closed when cached connection has ${name} tags`, () => {
      const persisted = makeConnection({ Tags: internalTags() });
      const live = makeConnection({ Tags: tags });
      const clients = makeClients([live]);
      return useProvider(clients.resolve, (provider) =>
        Effect.gen(function* () {
          const error = yield* provider
            .reconcile({
              id: "MigrationPeer",
              fqn: "MigrationPeer",
              instanceId: "instance",
              news: {
                ...props,
                autoAccept: true,
                requesterOptions: {
                  allowDnsResolutionFromRemoteVpc: true,
                },
                accepterOptions: {
                  allowDnsResolutionFromRemoteVpc: true,
                },
              },
              olds: props,
              output: outputFor(persisted),
              session,
              bindings: [],
            })
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(VpcPeeringConnectionAdoptionUnsupported);
          expect(
            clients.calls.filter((call) =>
              ["createTags", "deleteTags", "accept", "modifyOptions"].includes(
                call.operation,
              ),
            ),
          ).toEqual([]);
        }),
      );
    });
  }

  it.effect("revalidates ownership before peering state mutations", () => {
    const existing = makeConnection({ Tags: internalTags() });
    const clients = makeClients([existing]);
    const drifting: VpcPeeringConnectionClientResolver = (identity) =>
      clients.resolve(identity).pipe(
        Effect.map((client) => ({
          ...client,
          createTags: (input) =>
            Effect.gen(function* () {
              const result = yield* client.createTags(input);
              existing.Tags = [
                { Key: "alchemy::stack", Value: "other-stack" },
                { Key: "alchemy::stage", Value: "production" },
                { Key: "alchemy::id", Value: "OtherPeer" },
              ];
              return result;
            }),
        })),
      );
    return useProvider(drifting, (provider) =>
      Effect.gen(function* () {
        const error = yield* provider
          .reconcile({
            id: "MigrationPeer",
            fqn: "MigrationPeer",
            instanceId: "instance",
            news: {
              ...props,
              autoAccept: true,
              requesterOptions: {
                allowDnsResolutionFromRemoteVpc: true,
              },
            },
            olds: props,
            output: outputFor(existing),
            session,
            bindings: [],
          })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(VpcPeeringConnectionForeign);
        expect(
          clients.calls.filter((call) =>
            ["accept", "modifyOptions"].includes(call.operation),
          ),
        ).toEqual([]);
      }),
    );
  });

  it.effect("reports stale output with different identity as drifted", () => {
    const stale = makeConnection({
      RequesterVpcInfo: {
        OwnerId: requester.accountId,
        Region: requester.region,
        VpcId: "vpc-other",
      },
      Tags: internalTags(),
    });
    const clients = makeClients([stale]);
    return useProvider(clients.resolve, (provider) =>
      Effect.gen(function* () {
        const readResource = yield* requireRead(provider);
        const error = yield* readResource({
          id: "MigrationPeer",
          fqn: "MigrationPeer",
          instanceId: "instance",
          olds: props,
          output: outputFor(stale),
        }).pipe(Effect.flip);
        expect(error).toBeInstanceOf(VpcPeeringConnectionIdentityDrift);
      }),
    );
  });

  it.effect(
    "does not adopt a foreign exact peer after cached id disappears",
    () => {
      const foreign = makeConnection({
        VpcPeeringConnectionId: "pcx-foreign",
        Tags: [],
      });
      const clients = makeClients([foreign]);
      return useProvider(clients.resolve, (provider) =>
        Effect.gen(function* () {
          const error = yield* provider
            .reconcile({
              id: "MigrationPeer",
              fqn: "MigrationPeer",
              instanceId: "instance",
              news: props,
              olds: props,
              output: {
                ...outputFor(foreign),
                vpcPeeringConnectionId: "pcx-missing",
              },
              session,
              bindings: [],
            })
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(VpcPeeringConnectionAdoptionUnsupported);
        }),
      );
    },
  );

  it.effect("normalizes terminal AWS lifecycle states", () => {
    const rejected = makeConnection({
      VpcPeeringConnectionId: "pcx-rejected",
      Status: { Code: "rejected" },
      Tags: internalTags(),
    });
    const expired = makeConnection({
      VpcPeeringConnectionId: "pcx-expired",
      Status: { Code: "expired" },
      Tags: internalTags(),
    });
    const deleted = makeConnection({
      VpcPeeringConnectionId: "pcx-deleted",
      Status: { Code: "deleted" },
      Tags: internalTags(),
    });
    const failed = makeConnection({
      VpcPeeringConnectionId: "pcx-failed",
      Status: { Code: "failed" },
      Tags: internalTags(),
    });
    const clients = makeClients([rejected, expired, deleted, failed]);
    return useProvider(clients.resolve, (provider) =>
      Effect.gen(function* () {
        const readResource = yield* requireRead(provider);
        const statuses = yield* Effect.forEach(
          [rejected, expired, deleted, failed],
          (connection) =>
            readResource({
              id: "MigrationPeer",
              fqn: "MigrationPeer",
              instanceId: "instance",
              olds: props,
              output: outputFor(connection),
            }).pipe(Effect.map((result) => result?.status)),
        );
        expect(statuses).toEqual(["rejected", "expired", "deleted", "failed"]);
      }),
    );
  });

  it.effect(
    "refuses to delete a connection whose ownership tags drifted",
    () => {
      const existing = makeConnection({
        Status: { Code: "active" },
        Tags: [],
      });
      const clients = makeClients([existing]);
      return useProvider(clients.resolve, (provider) =>
        Effect.gen(function* () {
          const error = yield* provider
            .delete({
              id: "MigrationPeer",
              fqn: "MigrationPeer",
              instanceId: "instance",
              olds: props,
              output: outputFor(existing),
              session,
              bindings: [],
            })
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(VpcPeeringConnectionForeign);
          expect(
            clients.calls.filter((call) => call.operation === "delete"),
          ).toEqual([]);
        }),
      );
    },
  );

  it.effect(
    "refuses delete when cached and live tags name another owner",
    () => {
      const foreignTags = [
        { Key: "alchemy::stack", Value: "other-stack" },
        { Key: "alchemy::stage", Value: "prod" },
        { Key: "alchemy::id", Value: "OtherPeer" },
      ];
      const existing = makeConnection({
        Status: { Code: "active" },
        Tags: foreignTags,
      });
      const clients = makeClients([existing]);
      return useProvider(clients.resolve, (provider) =>
        Effect.gen(function* () {
          const error = yield* provider
            .delete({
              id: "MigrationPeer",
              fqn: "MigrationPeer",
              instanceId: "instance",
              olds: props,
              output: outputFor(existing),
              session,
              bindings: [],
            })
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(VpcPeeringConnectionForeign);
          expect(
            clients.calls.some((call) => call.operation === "delete"),
          ).toBe(false);
        }),
      );
    },
  );

  it.effect("deletes only an exact owned active connection", () => {
    const existing = makeConnection({
      Status: { Code: "active" },
      Tags: internalTags(),
    });
    const clients = makeClients([existing]);
    return useProvider(clients.resolve, (provider) =>
      Effect.gen(function* () {
        yield* provider.delete({
          id: "MigrationPeer",
          fqn: "MigrationPeer",
          instanceId: "instance",
          olds: props,
          output: outputFor(existing),
          session,
          bindings: [],
        });
        expect(existing.Status?.Code).toBe("deleted");
        expect(
          clients.calls.filter((call) => call.operation === "delete"),
        ).toHaveLength(1);
        const deleteIndex = clients.calls.findIndex(
          (call) => call.operation === "delete",
        );
        expect(
          clients.calls
            .slice(deleteIndex + 1)
            .filter((call) => call.operation === "describe")
            .map(({ accountId, region }) => ({ accountId, region })),
        ).toEqual([
          { accountId: requester.accountId, region: requester.region },
          { accountId: accepter.accountId, region: accepter.region },
        ]);
      }),
    );
  });

  it.effect("normalizes injected NotFound during delete", () => {
    const existing = makeConnection({
      Status: { Code: "active" },
      Tags: internalTags(),
    });
    const clients = makeClients([existing]);
    const notFoundDelete: VpcPeeringConnectionClientResolver = (identity) =>
      clients.resolve(identity).pipe(
        Effect.map((client) => ({
          ...client,
          deleteVpcPeeringConnection: () =>
            Effect.sync(() => {
              clients.connections.splice(0, clients.connections.length);
            }).pipe(
              Effect.andThen(
                Effect.fail(new EC2.InvalidVpcPeeringConnectionIDNotFound({})),
              ),
            ),
        })),
      );
    return useProvider(notFoundDelete, (provider) =>
      provider.delete({
        id: "MigrationPeer",
        fqn: "MigrationPeer",
        instanceId: "instance",
        olds: props,
        output: outputFor(existing),
        session,
        bindings: [],
      }),
    );
  });

  it.effect("normalizes injected NotFound during cached reads", () => {
    const clients = makeClients();
    const notFoundDescribe: VpcPeeringConnectionClientResolver = (identity) =>
      clients.resolve(identity).pipe(
        Effect.map((client) => ({
          ...client,
          describeVpcPeeringConnections: (input) =>
            input.VpcPeeringConnectionIds
              ? Effect.fail(new EC2.InvalidVpcPeeringConnectionIDNotFound({}))
              : client.describeVpcPeeringConnections(input),
        })),
      );
    return useProvider(notFoundDescribe, (provider) =>
      Effect.gen(function* () {
        const readResource = yield* requireRead(provider);
        const read = yield* readResource({
          id: "MigrationPeer",
          fqn: "MigrationPeer",
          instanceId: "instance",
          olds: props,
          output: outputFor(makeConnection()),
        });
        expect(read).toBeUndefined();
      }),
    );
  });

  it.effect("rejects malformed peering ids returned by AWS", () => {
    const existing = makeConnection({ Tags: internalTags() });
    const clients = makeClients([existing]);
    const malformedDescribe: VpcPeeringConnectionClientResolver = (identity) =>
      clients.resolve(identity).pipe(
        Effect.map((client) => ({
          ...client,
          describeVpcPeeringConnections: () =>
            Effect.succeed({
              VpcPeeringConnections: [
                { ...existing, VpcPeeringConnectionId: "malformed" },
              ],
            }),
        })),
      );
    return useProvider(malformedDescribe, (provider) =>
      Effect.gen(function* () {
        const readResource = yield* requireRead(provider);
        const error = yield* readResource({
          id: "MigrationPeer",
          fqn: "MigrationPeer",
          instanceId: "instance",
          olds: props,
          output: outputFor(existing),
        }).pipe(Effect.flip);
        expect(error).toBeInstanceOf(VpcPeeringConnectionInvalidResponse);
      }),
    );
  });

  it.effect("resumes waiting when interrupted during deletion", () => {
    const existing = makeConnection({
      Status: { Code: "deleting" },
      Tags: internalTags(),
    });
    const clients = makeClients([existing]);
    let idReads = 0;
    const transitioning: VpcPeeringConnectionClientResolver = (identity) =>
      clients.resolve(identity).pipe(
        Effect.map((client) => ({
          ...client,
          describeVpcPeeringConnections: (input) => {
            if (input.VpcPeeringConnectionIds && ++idReads >= 2) {
              existing.Status = { Code: "deleted" };
            }
            return client.describeVpcPeeringConnections(input);
          },
        })),
      );
    return useProvider(transitioning, (provider) =>
      Effect.gen(function* () {
        yield* provider.delete({
          id: "MigrationPeer",
          fqn: "MigrationPeer",
          instanceId: "instance",
          olds: props,
          output: { ...outputFor(existing), status: "deleted" },
          session,
          bindings: [],
        });
        expect(existing.Status?.Code).toBe("deleted");
        expect(
          clients.calls.filter((call) => call.operation === "delete"),
        ).toEqual([]);
      }),
    );
  });

  it.effect(
    "deletes cross-account from requester when accepter is unavailable",
    () => {
      const crossAccepter = { ...accepter, accountId: "222222222222" };
      const existing = makeConnection({
        AccepterVpcInfo: {
          OwnerId: crossAccepter.accountId,
          Region: crossAccepter.region,
          VpcId: crossAccepter.vpcId,
        },
        Status: { Code: "active" },
        Tags: internalTags(),
      });
      const clients = makeClients([existing]);
      const requesterOnly: VpcPeeringConnectionClientResolver = (identity) =>
        identity.accountId === requester.accountId
          ? clients.resolve(identity)
          : Effect.fail(
              new VpcPeeringConnectionClientUnavailable({
                requestedAccountId: identity.accountId,
                ambientAccountId: requester.accountId,
              }),
            );
      return useProvider(requesterOnly, (provider) =>
        Effect.gen(function* () {
          yield* provider.delete({
            id: "MigrationPeer",
            fqn: "MigrationPeer",
            instanceId: "instance",
            olds: { requester, accepter: crossAccepter },
            output: {
              ...outputFor(existing),
              accepter: crossAccepter,
            },
            session,
            bindings: [],
          });
          expect(existing.Status?.Code).toBe("deleted");
        }),
      );
    },
  );

  it.effect(
    "treats repeated delete after a terminal transition as complete",
    () => {
      const existing = makeConnection({
        Status: { Code: "deleted" },
        Tags: internalTags(),
      });
      const clients = makeClients([existing]);
      return useProvider(clients.resolve, (provider) =>
        Effect.gen(function* () {
          yield* provider.delete({
            id: "MigrationPeer",
            fqn: "MigrationPeer",
            instanceId: "instance",
            olds: props,
            output: { ...outputFor(existing), status: "deleted" },
            session,
            bindings: [],
          });
          expect(
            clients.calls.filter((call) => call.operation === "delete"),
          ).toEqual([]);
        }),
      );
    },
  );

  it.effect("does not repeat converged peering-option updates", () => {
    const clients = makeClients();
    const news: VpcPeeringConnectionProps = {
      ...props,
      autoAccept: true,
      requesterOptions: { allowDnsResolutionFromRemoteVpc: true },
      accepterOptions: { allowDnsResolutionFromRemoteVpc: true },
    };
    return useProvider(clients.resolve, (provider) =>
      Effect.gen(function* () {
        const created = yield* provider.reconcile({
          id: "MigrationPeer",
          fqn: "MigrationPeer",
          instanceId: "instance",
          news,
          olds: undefined,
          output: undefined,
          session,
          bindings: [],
        });
        const firstUpdates = clients.calls.filter(
          (call) => call.operation === "modifyOptions",
        ).length;
        yield* provider.reconcile({
          id: "MigrationPeer",
          fqn: "MigrationPeer",
          instanceId: "instance",
          news,
          olds: news,
          output: created,
          session,
          bindings: [],
        });
        expect(firstUpdates).toBe(2);
        expect(
          clients.calls.filter((call) => call.operation === "modifyOptions"),
        ).toHaveLength(2);
      }),
    );
  });

  it.effect(
    "defaults omitted peering options to disabled DNS resolution",
    () => {
      const existing = makeConnection({
        Status: { Code: "active" },
        Tags: internalTags(),
        RequesterVpcInfo: {
          ...makeConnection().RequesterVpcInfo,
          PeeringOptions: { AllowDnsResolutionFromRemoteVpc: true },
        },
        AccepterVpcInfo: {
          ...makeConnection().AccepterVpcInfo,
          PeeringOptions: { AllowDnsResolutionFromRemoteVpc: true },
        },
      });
      const clients = makeClients([existing]);
      return useProvider(clients.resolve, (provider) =>
        Effect.gen(function* () {
          const result = yield* provider.reconcile({
            id: "MigrationPeer",
            fqn: "MigrationPeer",
            instanceId: "instance",
            news: props,
            olds: props,
            output: outputFor(existing),
            session,
            bindings: [],
          });

          expect(result.requesterOptions).toEqual({
            allowDnsResolutionFromRemoteVpc: false,
          });
          expect(result.accepterOptions).toEqual({
            allowDnsResolutionFromRemoteVpc: false,
          });
          expect(
            clients.calls
              .filter((call) => call.operation === "modifyOptions")
              .map((call) => call.input),
          ).toEqual([
            {
              VpcPeeringConnectionId: "pcx-test",
              RequesterPeeringConnectionOptions: {
                AllowDnsResolutionFromRemoteVpc: false,
              },
              DryRun: false,
            },
            {
              VpcPeeringConnectionId: "pcx-test",
              AccepterPeeringConnectionOptions: {
                AllowDnsResolutionFromRemoteVpc: false,
              },
              DryRun: false,
            },
          ]);
        }),
      );
    },
  );

  it.effect("defaults omitted DNS option values to false", () => {
    const existing = makeConnection({
      Status: { Code: "active" },
      Tags: internalTags(),
      RequesterVpcInfo: {
        ...makeConnection().RequesterVpcInfo,
        PeeringOptions: { AllowDnsResolutionFromRemoteVpc: true },
      },
      AccepterVpcInfo: {
        ...makeConnection().AccepterVpcInfo,
        PeeringOptions: { AllowDnsResolutionFromRemoteVpc: true },
      },
    });
    const clients = makeClients([existing]);
    const news = {
      ...props,
      requesterOptions: {},
      accepterOptions: {},
    };
    return useProvider(clients.resolve, (provider) =>
      Effect.gen(function* () {
        yield* provider.reconcile({
          id: "MigrationPeer",
          fqn: "MigrationPeer",
          instanceId: "instance",
          news,
          olds: news,
          output: outputFor(existing),
          session,
          bindings: [],
        });

        expect(
          clients.calls
            .filter((call) => call.operation === "modifyOptions")
            .map((call) => call.input),
        ).toEqual([
          {
            VpcPeeringConnectionId: "pcx-test",
            RequesterPeeringConnectionOptions: {
              AllowDnsResolutionFromRemoteVpc: false,
            },
            DryRun: false,
          },
          {
            VpcPeeringConnectionId: "pcx-test",
            AccepterPeeringConnectionOptions: {
              AllowDnsResolutionFromRemoteVpc: false,
            },
            DryRun: false,
          },
        ]);
      }),
    );
  });

  it.effect(
    "lists only Alchemy-owned nonterminal connections in explicit scopes",
    () => {
      const owned = makeConnection({ Tags: internalTags() });
      const foreign = makeConnection({
        VpcPeeringConnectionId: "pcx-foreign",
        Tags: [],
      });
      const deleted = makeConnection({
        VpcPeeringConnectionId: "pcx-deleted",
        Status: { Code: "deleted" },
        Tags: internalTags(),
      });
      const clients = makeClients([owned, foreign, deleted]);
      return Effect.gen(function* () {
        const provider = yield* Provider.findProvider(VpcPeeringConnection);
        const listed = yield* provider.list();
        expect(listed.map((item) => item.vpcPeeringConnectionId)).toEqual([
          "pcx-test",
        ]);
      }).pipe(
        Effect.provide(
          VpcPeeringConnectionProviderWithClients({
            client: clients.resolve,
            listScopes: [requester],
          }),
        ),
        Effect.provideService(Stack, stack),
        Effect.provideService(Stage, "test"),
      );
    },
  );

  it.effect("nuke validates ownership from listed peering tags", () => {
    const owned = makeConnection({
      Status: { Code: "active" },
      Tags: internalTags("ListedPeer"),
    });
    const clients = makeClients([owned]);
    return Effect.gen(function* () {
      const provider = yield* Provider.findProvider(VpcPeeringConnection);
      const [listed] = yield* provider.list();
      const invalid = yield* provider
        .delete({
          id: listed.vpcPeeringConnectionId,
          fqn: listed.vpcPeeringConnectionId,
          instanceId: "",
          olds: props,
          output: { ...listed, tags: {} },
          session,
          bindings: [],
        })
        .pipe(Effect.flip);
      expect(invalid).toBeInstanceOf(VpcPeeringConnectionForeign);
      expect(clients.calls.some((call) => call.operation === "delete")).toBe(
        false,
      );

      yield* provider.delete({
        id: listed.vpcPeeringConnectionId,
        fqn: listed.vpcPeeringConnectionId,
        instanceId: "",
        olds: props,
        output: listed,
        session,
        bindings: [],
      });
      expect(
        clients.calls.filter((call) => call.operation === "delete"),
      ).toHaveLength(1);
    }).pipe(
      Effect.provide(
        VpcPeeringConnectionProviderWithClients({
          client: clients.resolve,
          listScopes: [requester],
        }),
      ),
      Effect.provideService(Stack, stack),
      Effect.provideService(Stage, "test"),
    );
  });

  it.effect(
    "refuses deletion when cached identity points to another peer",
    () => {
      const stale = makeConnection({
        RequesterVpcInfo: {
          OwnerId: requester.accountId,
          Region: requester.region,
          VpcId: "vpc-other",
        },
        Status: { Code: "active" },
        Tags: internalTags(),
      });
      const clients = makeClients([stale]);
      return useProvider(clients.resolve, (provider) =>
        Effect.gen(function* () {
          const error = yield* provider
            .delete({
              id: "MigrationPeer",
              fqn: "MigrationPeer",
              instanceId: "instance",
              olds: props,
              output: outputFor(stale),
              session,
              bindings: [],
            })
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(VpcPeeringConnectionIdentityDrift);
          expect(
            clients.calls.filter((call) => call.operation === "delete"),
          ).toEqual([]);
        }),
      );
    },
  );
});
