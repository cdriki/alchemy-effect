import { adopt, OwnedBySomeoneElse, Unowned } from "@/AdoptPolicy";
import { Providers } from "@/AWS/Providers";
import * as Region from "@/AWS/Region";
import type { ScopedPlanStatusSession } from "@/Cli/Cli.ts";
import * as Provider from "@/Provider";
import * as RemovalPolicy from "@/RemovalPolicy";
import { isResourceState, type ResourceState, State } from "@/State";
import * as Test from "@/Test/Alchemy";
import {
  Record,
  RecordChangePropagationTimeout,
  RecordOwnershipConflict,
  RecordPaginationError,
  RecordProvider,
  type RecordProps,
} from "@/AWS/Route53";
import * as route53 from "@distilled.cloud/aws/route-53";
import * as Credentials from "@distilled.cloud/aws/Credentials";
import { describe, expect, it } from "alchemy-test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";
import { findCauseFailure } from "./cause.ts";

const hostedZoneId = "Z123456789";
const basicProps: RecordProps = {
  hostedZoneId,
  name: "api.example.com",
  type: "A",
  ttl: 60,
  records: ["192.0.2.10"],
};
const basicOutput: Record["Attributes"] = {
  hostedZoneId,
  name: "api.example.com.",
  type: "A",
  ttl: 60,
  records: ["192.0.2.10"],
  aliasTarget: undefined,
  setIdentifier: undefined,
  weight: undefined,
  region: undefined,
  failover: undefined,
  geoLocation: undefined,
  geoProximityLocation: undefined,
  multiValueAnswer: undefined,
  cidrRoutingConfig: undefined,
  healthCheckId: undefined,
};

const stubSession: ScopedPlanStatusSession = {
  emit: () => Effect.void,
  done: () => Effect.void,
  note: () => Effect.void,
};

const cloneValue = <A>(value: A) => Effect.sync(() => structuredClone(value));

const sameIdentity = (
  left: route53.ResourceRecordSet,
  right: route53.ResourceRecordSet,
) =>
  left.Name === right.Name &&
  left.Type === right.Type &&
  left.SetIdentifier === right.SetIdentifier;

const makeRoute53 = () => {
  const recordSets: route53.ResourceRecordSet[] = [];
  const hostedZones: route53.HostedZone[] = [];
  const changes: route53.ChangeResourceRecordSetsRequest[] = [];
  const listRequests: route53.ListResourceRecordSetsRequest[] = [];
  const hostedZoneRequests: route53.ListHostedZonesRequest[] = [];
  const getChangeRequests: route53.GetChangeRequest[] = [];
  let changeRace: route53.ResourceRecordSet | undefined;
  let postChangeRace: route53.ResourceRecordSet | undefined;
  let dropAfterChange = false;
  let changeStatus: route53.ChangeStatus = "INSYNC";
  let queuedListResponses: route53.ListResourceRecordSetsResponse[] | undefined;
  let queuedHostedZoneResponses: route53.ListHostedZonesResponse[] | undefined;

  const client = {
    getChange: Effect.fn(function* (request: route53.GetChangeRequest) {
      getChangeRequests.push(yield* cloneValue(request));
      return {
        ChangeInfo: {
          Id: "/change/C1",
          Status: changeStatus,
          SubmittedAt: new Date(0),
        },
      } satisfies route53.GetChangeResponse;
    }),
    listResourceRecordSets: Effect.fn(function* (
      request: route53.ListResourceRecordSetsRequest,
    ) {
      listRequests.push(yield* cloneValue(request));
      const queued = queuedListResponses?.shift();
      if (queued) return yield* cloneValue(queued);
      return {
        ResourceRecordSets: yield* Effect.forEach(recordSets, cloneValue),
        IsTruncated: false,
        MaxItems: 300,
      };
    }),
    listHostedZones: Effect.fn(function* (
      request: route53.ListHostedZonesRequest,
    ) {
      hostedZoneRequests.push(yield* cloneValue(request));
      const queued = queuedHostedZoneResponses?.shift();
      if (queued) return yield* cloneValue(queued);
      return {
        HostedZones: yield* Effect.forEach(hostedZones, cloneValue),
        IsTruncated: false,
        MaxItems: 100,
      } satisfies route53.ListHostedZonesResponse;
    }),
    changeResourceRecordSets: Effect.fn(function* (
      request: route53.ChangeResourceRecordSetsRequest,
    ) {
      changes.push(yield* cloneValue(request));
      const raced = changeRace;
      if (raced) {
        const raceIndex = recordSets.findIndex((recordSet) =>
          sameIdentity(recordSet, raced),
        );
        if (raceIndex >= 0) {
          recordSets[raceIndex] = yield* cloneValue(raced);
        } else {
          recordSets.push(yield* cloneValue(raced));
        }
        changeRace = undefined;
      }
      const nextRecordSets = yield* Effect.forEach(recordSets, cloneValue);
      for (const change of request.ChangeBatch.Changes) {
        const index = nextRecordSets.findIndex((recordSet) =>
          sameIdentity(recordSet, change.ResourceRecordSet),
        );
        if (change.Action === "CREATE") {
          if (
            index >= 0 ||
            nextRecordSets.some((recordSet) =>
              sameIdentity(recordSet, change.ResourceRecordSet),
            )
          ) {
            return yield* new route53.InvalidChangeBatch({
              message: "record already exists",
            });
          }
          nextRecordSets.push(yield* cloneValue(change.ResourceRecordSet));
        } else if (change.Action === "UPSERT") {
          if (index >= 0) {
            nextRecordSets[index] = yield* cloneValue(change.ResourceRecordSet);
          } else {
            nextRecordSets.push(yield* cloneValue(change.ResourceRecordSet));
          }
        } else if (change.Action === "DELETE") {
          const sameValue = yield* Effect.sync(
            () =>
              JSON.stringify(nextRecordSets[index]) ===
              JSON.stringify(change.ResourceRecordSet),
          );
          if (index < 0 || !sameValue) {
            return yield* new route53.InvalidChangeBatch({
              message: "record does not exist",
            });
          }
          nextRecordSets.splice(index, 1);
        }
      }
      recordSets.splice(0, recordSets.length, ...nextRecordSets);
      const postRace = postChangeRace;
      if (postRace) {
        const raceIndex = recordSets.findIndex((recordSet) =>
          sameIdentity(recordSet, postRace),
        );
        if (raceIndex >= 0) {
          recordSets[raceIndex] = yield* cloneValue(postRace);
        } else {
          recordSets.push(yield* cloneValue(postRace));
        }
        postChangeRace = undefined;
      }
      if (dropAfterChange) {
        recordSets.splice(0);
        dropAfterChange = false;
      }
      return {
        ChangeInfo: {
          Id: "/change/C1",
          Status: "PENDING",
          SubmittedAt: new Date(0),
        },
      } satisfies route53.ChangeResourceRecordSetsResponse;
    }),
  } satisfies Exclude<Parameters<typeof RecordProvider>[0], undefined>;

  return {
    client,
    recordSets,
    hostedZones,
    changes,
    listRequests,
    hostedZoneRequests,
    getChangeRequests,
    raceCreateWith: (recordSet: route53.ResourceRecordSet) =>
      cloneValue(recordSet).pipe(
        Effect.tap((cloned) =>
          Effect.sync(() => {
            changeRace = cloned;
          }),
        ),
        Effect.asVoid,
      ),
    raceChangeWith: (recordSet: route53.ResourceRecordSet) =>
      cloneValue(recordSet).pipe(
        Effect.tap((cloned) =>
          Effect.sync(() => {
            changeRace = cloned;
          }),
        ),
        Effect.asVoid,
      ),
    raceAfterChangeWith: (recordSet: route53.ResourceRecordSet) =>
      cloneValue(recordSet).pipe(
        Effect.tap((cloned) =>
          Effect.sync(() => {
            postChangeRace = cloned;
          }),
        ),
        Effect.asVoid,
      ),
    dropRecordAfterChange: () => {
      dropAfterChange = true;
    },
    setChangeStatus: (status: route53.ChangeStatus) =>
      Effect.sync(() => {
        changeStatus = status;
      }),
    queueListResponses: (
      ...responses: route53.ListResourceRecordSetsResponse[]
    ) =>
      Effect.forEach(responses, cloneValue).pipe(
        Effect.tap((cloned) =>
          Effect.sync(() => {
            queuedListResponses = cloned;
          }),
        ),
        Effect.asVoid,
      ),
    queueHostedZoneResponses: (
      ...responses: route53.ListHostedZonesResponse[]
    ) =>
      Effect.forEach(responses, cloneValue).pipe(
        Effect.tap((cloned) =>
          Effect.sync(() => {
            queuedHostedZoneResponses = cloned;
          }),
        ),
        Effect.asVoid,
      ),
  };
};

const mockAwsDependencies = Layer.mergeAll(
  Credentials.mock,
  Region.of("us-east-1"),
  FetchHttpClient.layer,
);

type MockRecordProviderOptions = NonNullable<
  Parameters<typeof RecordProvider>[1]
>;

const mockRecordProvider = (
  mock: ReturnType<typeof makeRoute53>,
  options?: MockRecordProviderOptions,
) =>
  RecordProvider(mock.client, options).pipe(Layer.provide(mockAwsDependencies));

const engineMock = makeRoute53();
const engineProviders = Layer.effect(
  Providers,
  Provider.collection([Record]),
).pipe(Layer.provide(mockRecordProvider(engineMock)));
const { test: engineTest, beforeEach } = Test.make({
  providers: engineProviders,
});

beforeEach(
  Effect.sync(() => {
    engineMock.recordSets.splice(0);
    engineMock.changes.splice(0);
    engineMock.listRequests.splice(0);
    engineMock.hostedZoneRequests.splice(0);
    engineMock.getChangeRequests.splice(0);
  }),
);

const findOwnedError = (cause: Parameters<typeof findCauseFailure>[0]) =>
  findCauseFailure(
    cause,
    (value): value is OwnedBySomeoneElse => value instanceof OwnedBySomeoneElse,
  );

const findOwnershipConflict = (cause: Parameters<typeof findCauseFailure>[0]) =>
  findCauseFailure(
    cause,
    (value): value is RecordOwnershipConflict =>
      value instanceof RecordOwnershipConflict,
  );

const findReadIdentityUnavailable = (
  cause: Parameters<typeof findCauseFailure>[0],
) =>
  findCauseFailure(
    cause,
    (value): value is Provider.ReadIdentityUnavailable =>
      value instanceof Provider.ReadIdentityUnavailable,
  );

const reconcile = (
  mock: ReturnType<typeof makeRoute53>,
  input: {
    news: RecordProps;
    olds?: RecordProps;
    output?: Record["Attributes"];
  },
  options?: MockRecordProviderOptions,
) =>
  Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Record);
    return yield* provider.reconcile({
      id: "ApiRecord",
      fqn: "ApiRecord",
      instanceId: "record-instance",
      news: input.news,
      olds: input.olds,
      output: input.output,
      session: stubSession,
      bindings: [],
    });
  }).pipe(Effect.provide(mockRecordProvider(mock, options)));

const readRecord = (
  mock: ReturnType<typeof makeRoute53>,
  olds: RecordProps,
  output?: Record["Attributes"],
  options?: MockRecordProviderOptions,
) =>
  Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Record);
    const read = provider.read;
    if (read === undefined) {
      return yield* Effect.fail(new Error("Route53 provider has no read"));
    }
    return yield* read({
      id: "ApiRecord",
      fqn: "ApiRecord",
      instanceId: "record-instance",
      olds,
      output,
    });
  }).pipe(Effect.provide(mockRecordProvider(mock, options)));

const listRecords = (
  mock: ReturnType<typeof makeRoute53>,
  options?: MockRecordProviderOptions,
) =>
  Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Record);
    return yield* provider.list();
  }).pipe(Effect.provide(mockRecordProvider(mock, options)));

const deleteRecord = (
  mock: ReturnType<typeof makeRoute53>,
  olds: RecordProps,
  output: Record["Attributes"],
) =>
  Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Record);
    return yield* provider.delete({
      id: "ApiRecord",
      fqn: "ApiRecord",
      instanceId: "record-instance",
      olds,
      output,
      session: stubSession,
      bindings: [],
    });
  }).pipe(Effect.provide(mockRecordProvider(mock)));

const forgetRecordAttributes = Effect.fn(function* (
  stackName: string,
  forgetIdentity = false,
  status: "creating" | "deleting" = "creating",
) {
  const state = yield* yield* State;
  const [fqn] = yield* state.list({ stack: stackName, stage: "test" });
  const row = fqn
    ? yield* state.get({ stack: stackName, stage: "test", fqn })
    : undefined;
  if (!fqn || !isResourceState(row)) {
    return yield* Effect.fail(new Error("Route53 record state not found"));
  }
  const props = { ...row.props };
  if (forgetIdentity) {
    delete props.hostedZoneId;
    delete props.name;
  }
  const value: ResourceState =
    status === "creating"
      ? {
          ...row,
          status: "creating",
          attr: undefined,
          props,
        }
      : {
          ...row,
          status: "deleting",
          attr: undefined,
          props,
        };
  yield* state.set({
    stack: stackName,
    stage: "test",
    fqn,
    value,
  });
});

const forgetRecordValues = Effect.fn(function* (stackName: string) {
  const state = yield* yield* State;
  const [fqn] = yield* state.list({ stack: stackName, stage: "test" });
  const row = fqn
    ? yield* state.get({ stack: stackName, stage: "test", fqn })
    : undefined;
  if (!fqn || !isResourceState(row)) {
    return yield* Effect.fail(new Error("Route53 record state not found"));
  }
  const props = { ...row.props };
  delete props.records;
  yield* state.set({
    stack: stackName,
    stage: "test",
    fqn,
    value: {
      ...row,
      status: "creating",
      props,
      attr: undefined,
    } satisfies ResourceState,
  });
});

const markRecordDeleting = Effect.fn(function* (stackName: string) {
  const state = yield* yield* State;
  const [fqn] = yield* state.list({ stack: stackName, stage: "test" });
  const row = fqn
    ? yield* state.get({ stack: stackName, stage: "test", fqn })
    : undefined;
  if (!fqn || !isResourceState(row)) {
    return yield* Effect.fail(new Error("Route53 record state not found"));
  }
  yield* state.set({
    stack: stackName,
    stage: "test",
    fqn,
    value: {
      ...row,
      status: "deleting",
      props: row.props,
      attr: row.attr,
    } satisfies ResourceState,
  });
});

const setDeletingRecordProps = Effect.fn(function* (
  stackName: string,
  props: RecordProps | undefined,
) {
  const state = yield* yield* State;
  const [fqn] = yield* state.list({ stack: stackName, stage: "test" });
  const row = fqn
    ? yield* state.get({ stack: stackName, stage: "test", fqn })
    : undefined;
  if (!fqn || !isResourceState(row)) {
    return yield* Effect.fail(new Error("Route53 record state not found"));
  }
  yield* state.set({
    stack: stackName,
    stage: "test",
    fqn,
    value: {
      ...row,
      status: "deleting",
      props,
      attr: row.attr,
    } satisfies ResourceState,
  });
});

const setLegacyNormalRecordState = Effect.fn(function* (
  stackName: string,
  status: "created" | "updated",
) {
  const state = yield* yield* State;
  const [fqn] = yield* state.list({ stack: stackName, stage: "test" });
  const row = fqn
    ? yield* state.get({ stack: stackName, stage: "test", fqn })
    : undefined;
  if (!fqn || !isResourceState(row) || !row.props || !row.attr) {
    return yield* Effect.fail(new Error("Route53 record state not found"));
  }
  yield* state.set({
    stack: stackName,
    stage: "test",
    fqn,
    value: {
      resourceType: row.resourceType,
      namespace: row.namespace,
      fqn: row.fqn,
      logicalId: row.logicalId,
      instanceId: row.instanceId,
      providerVersion: row.providerVersion,
      status,
      downstream: row.downstream,
      bindings: row.bindings,
      props: row.props,
      attr: row.attr,
    } satisfies ResourceState,
  });
});

const markRecordReplacing = Effect.fn(function* (
  stackName: string,
  props: RecordProps,
) {
  const state = yield* yield* State;
  const [fqn] = yield* state.list({ stack: stackName, stage: "test" });
  const row = fqn
    ? yield* state.get({ stack: stackName, stage: "test", fqn })
    : undefined;
  if (!fqn || !isResourceState(row)) {
    return yield* Effect.fail(new Error("Route53 record state not found"));
  }
  yield* state.set({
    stack: stackName,
    stage: "test",
    fqn,
    value: {
      ...row,
      status: "replacing",
      instanceId: "replacement-instance",
      props,
      attr: undefined,
      old: row,
      deleteFirst: false,
    } satisfies ResourceState,
  });
});

const markRecordUpdating = Effect.fn(function* (
  stackName: string,
  props: RecordProps,
) {
  const state = yield* yield* State;
  const [fqn] = yield* state.list({ stack: stackName, stage: "test" });
  const row = fqn
    ? yield* state.get({ stack: stackName, stage: "test", fqn })
    : undefined;
  if (!fqn || !isResourceState(row) || !row.attr || !row.props) {
    return yield* Effect.fail(
      new Error("Created Route53 record state not found"),
    );
  }
  yield* state.set({
    stack: stackName,
    stage: "test",
    fqn,
    value: {
      ...row,
      status: "updating",
      props,
      old: {
        props: row.props,
        bindings: row.bindings,
        attr: row.attr,
      },
    } satisfies ResourceState,
  });
});

const markReplacementCleanupDeleting = Effect.fn(function* (
  stackName: string,
  props: RecordProps,
  attr: Record["Attributes"],
) {
  const state = yield* yield* State;
  const [fqn] = yield* state.list({ stack: stackName, stage: "test" });
  const row = fqn
    ? yield* state.get({ stack: stackName, stage: "test", fqn })
    : undefined;
  if (!fqn || !isResourceState(row)) {
    return yield* Effect.fail(new Error("Route53 record state not found"));
  }
  yield* state.set({
    stack: stackName,
    stage: "test",
    fqn,
    value: {
      ...row,
      status: "replaced",
      instanceId: "replacement-instance",
      props,
      attr,
      old: {
        ...row,
        status: "deleting",
        props: row.props,
        attr: row.attr,
      },
      deleteFirst: false,
    } satisfies ResourceState,
  });
});

const markNestedReplacementCleanupDeleting = Effect.fn(function* (
  stackName: string,
  middleProps: RecordProps,
  middleAttr: Record["Attributes"],
  currentProps: RecordProps,
  currentAttr: Record["Attributes"],
) {
  const state = yield* yield* State;
  const [fqn] = yield* state.list({ stack: stackName, stage: "test" });
  const row = fqn
    ? yield* state.get({ stack: stackName, stage: "test", fqn })
    : undefined;
  if (!fqn || !isResourceState(row)) {
    return yield* Effect.fail(new Error("Route53 record state not found"));
  }
  yield* state.set({
    stack: stackName,
    stage: "test",
    fqn,
    value: {
      ...row,
      status: "replaced",
      instanceId: "current-instance",
      props: currentProps,
      attr: currentAttr,
      old: {
        ...row,
        status: "deleting",
        instanceId: "middle-instance",
        props: middleProps,
        attr: middleAttr,
        replacementOld: row,
      },
      deleteFirst: false,
    } satisfies ResourceState,
  });
});

describe.sequential("Route53 collision-safe ownership", () => {
  it.effect("Route53 record ownership: fresh create uses CREATE", () => {
    const mock = makeRoute53();

    return reconcile(mock, { news: basicProps }).pipe(
      Effect.map((output) => {
        expect(output).toMatchObject({
          hostedZoneId,
          name: "api.example.com.",
          type: "A",
          ttl: 60,
          records: ["192.0.2.10"],
        });
        expect(mock.changes).toEqual([
          {
            HostedZoneId: hostedZoneId,
            ChangeBatch: {
              Comment: "Alchemy Route53 record create",
              Changes: [
                {
                  Action: "CREATE",
                  ResourceRecordSet: {
                    Name: "api.example.com.",
                    Type: "A",
                    SetIdentifier: undefined,
                    Weight: undefined,
                    Region: undefined,
                    Failover: undefined,
                    GeoLocation: undefined,
                    GeoProximityLocation: undefined,
                    MultiValueAnswer: undefined,
                    CidrRoutingConfig: undefined,
                    HealthCheckId: undefined,
                    TTL: 60,
                    ResourceRecords: [{ Value: "192.0.2.10" }],
                    AliasTarget: undefined,
                  },
                },
              ],
            },
          },
        ]);
        expect(mock.listRequests).toEqual([
          {
            HostedZoneId: hostedZoneId,
            StartRecordName: "api.example.com.",
            StartRecordType: "A",
            MaxItems: 300,
          },
          {
            HostedZoneId: hostedZoneId,
            StartRecordName: "api.example.com.",
            StartRecordType: "A",
            MaxItems: 300,
          },
        ]);
        expect(mock.getChangeRequests).toEqual([{ Id: "C1" }]);
      }),
    );
  });

  it.effect("Route53 record ownership: cold exact match is foreign", () => {
    const mock = makeRoute53();
    mock.recordSets.push({
      Name: "api.example.com.",
      Type: "A",
      TTL: 60,
      ResourceRecords: [{ Value: "192.0.2.10" }],
    });

    return readRecord(mock, basicProps).pipe(
      Effect.map((observed) => {
        expect(observed).toBeDefined();
        expect(Unowned.is(observed)).toBe(true);
        expect(mock.changes).toEqual([]);
      }),
    );
  });

  it.effect("Route53 record ownership: lookup normalizes DNS name case", () => {
    const mock = makeRoute53();
    mock.recordSets.push({
      Name: "api.example.com.",
      Type: "A",
      TTL: 60,
      ResourceRecords: [{ Value: "192.0.2.10" }],
    });

    return readRecord(mock, { ...basicProps, name: "API.Example.COM" }).pipe(
      Effect.map((observed) => {
        expect(observed).toBeDefined();
        expect(Unowned.is(observed)).toBe(true);
      }),
    );
  });

  it.effect("Route53 record ownership: routed lookup follows set cursors", () =>
    Effect.gen(function* () {
      const mock = makeRoute53();
      yield* mock.queueListResponses(
        {
          ResourceRecordSets: [
            {
              Name: "api.example.com.",
              Type: "A",
              SetIdentifier: "first-page",
              Weight: 1,
              TTL: 60,
              ResourceRecords: [{ Value: "192.0.2.1" }],
            },
          ],
          IsTruncated: true,
          NextRecordName: "api.example.com.",
          NextRecordType: "A",
          NextRecordIdentifier: "target",
          MaxItems: 300,
        },
        {
          ResourceRecordSets: [
            {
              Name: "api.example.com.",
              Type: "A",
              SetIdentifier: "target",
              Weight: 75,
              TTL: 60,
              ResourceRecords: [{ Value: "192.0.2.10" }],
            },
          ],
          IsTruncated: false,
          MaxItems: 300,
        },
      );
      const props: RecordProps = {
        ...basicProps,
        setIdentifier: "target",
        weight: 75,
      };

      const observed = yield* readRecord(mock, props);
      expect(Unowned.is(observed)).toBe(true);
      expect(mock.listRequests).toEqual([
        {
          HostedZoneId: hostedZoneId,
          StartRecordName: "api.example.com.",
          StartRecordType: "A",
          MaxItems: 300,
        },
        {
          HostedZoneId: hostedZoneId,
          StartRecordName: "api.example.com.",
          StartRecordType: "A",
          StartRecordIdentifier: "target",
          MaxItems: 300,
        },
      ]);
    }),
  );

  it.effect(
    "Route53 record ownership: repeated lookup cursor fails typed",
    () =>
      Effect.gen(function* () {
        const mock = makeRoute53();
        yield* mock.queueListResponses({
          ResourceRecordSets: [],
          IsTruncated: true,
          NextRecordName: "api.example.com.",
          NextRecordType: "A",
          MaxItems: 300,
        });

        const error = yield* readRecord(mock, basicProps).pipe(Effect.flip);
        expect(error).toBeInstanceOf(RecordPaginationError);
        expect(error.reason).toBe("repeated-cursor");
        expect(mock.listRequests).toHaveLength(1);
      }),
  );

  it.effect(
    "Route53 record ownership: record listing has a bounded page count",
    () =>
      Effect.gen(function* () {
        const mock = makeRoute53();
        mock.hostedZones.push({
          Id: hostedZoneId,
          Name: "example.com.",
          CallerReference: "test",
        });
        yield* mock.queueListResponses({
          ResourceRecordSets: [],
          IsTruncated: true,
          NextRecordName: "next.example.com.",
          NextRecordType: "A",
          MaxItems: 300,
        });

        const error = yield* listRecords(mock, {
          maxRecordSetPages: 1,
        }).pipe(Effect.flip);
        expect(error).toBeInstanceOf(RecordPaginationError);
        expect(error.reason).toBe("page-limit");
        expect(mock.listRequests).toHaveLength(1);
      }),
  );

  it.effect(
    "Route53 record ownership: repeated hosted-zone marker fails typed",
    () =>
      Effect.gen(function* () {
        const mock = makeRoute53();
        const page: route53.ListHostedZonesResponse = {
          HostedZones: [],
          IsTruncated: true,
          NextMarker: "repeat",
          MaxItems: 100,
        };
        yield* mock.queueHostedZoneResponses(page, page);

        const error = yield* listRecords(mock).pipe(Effect.flip);
        expect(error).toBeInstanceOf(RecordPaginationError);
        expect(error.operation).toBe("hosted-zones");
        expect(error.reason).toBe("repeated-cursor");
        expect(mock.hostedZoneRequests).toHaveLength(2);
      }),
  );

  it.effect(
    "Route53 record ownership: hosted-zone listing has a bounded page count",
    () =>
      Effect.gen(function* () {
        const mock = makeRoute53();
        yield* mock.queueHostedZoneResponses({
          HostedZones: [],
          IsTruncated: true,
          NextMarker: "next",
          MaxItems: 100,
        });

        const error = yield* listRecords(mock, {
          maxHostedZonePages: 1,
        }).pipe(Effect.flip);
        expect(error).toBeInstanceOf(RecordPaginationError);
        expect(error.operation).toBe("hosted-zones");
        expect(error.reason).toBe("page-limit");
        expect(mock.hostedZoneRequests).toHaveLength(1);
      }),
  );

  it.effect(
    "Route53 record ownership: DNS record values normalize safely",
    () => {
      const cases: ReadonlyArray<
        readonly [RecordProps["type"], string, string]
      > = [
        ["CNAME", "Target.Example.com", "target.example.com."],
        ["NS", "Ns1.Example.com", "ns1.example.com."],
        ["PTR", "Host.Example.com", "host.example.com."],
        ["MX", "10 Mail.Example.com", "10 mail.example.com."],
        ["SRV", "1 2 443 Service.Example.com", "1 2 443 service.example.com."],
      ];
      return Effect.forEach(
        cases,
        ([type, desired, observed]) => {
          const mock = makeRoute53();
          mock.recordSets.push({
            Name: "\\052.example.com.",
            Type: type,
            TTL: 60,
            ResourceRecords: [{ Value: observed }],
          });
          return readRecord(mock, {
            hostedZoneId,
            name: "*.Example.com",
            type,
            ttl: 60,
            records: [desired],
          }).pipe(
            Effect.map((record) => expect(Unowned.is(record), type).toBe(true)),
          );
        },
        { discard: true },
      );
    },
  );

  it.effect(
    "Route53 record ownership: owned read reports observed drift",
    () => {
      const mock = makeRoute53();
      mock.recordSets.push({
        Name: "api.example.com.",
        Type: "A",
        TTL: 300,
        ResourceRecords: [{ Value: "192.0.2.99" }],
      });

      return readRecord(mock, basicProps, basicOutput).pipe(
        Effect.map((observed) => {
          expect(Unowned.is(observed)).toBe(false);
          expect(observed).toMatchObject({
            ttl: 300,
            records: ["192.0.2.99"],
          });
          expect(mock.changes).toEqual([]);
        }),
      );
    },
  );

  engineTest.provider(
    "Route53 record ownership: exact record requires explicit adoption",
    (stack) =>
      Effect.gen(function* () {
        yield* stack.destroy();
        engineMock.recordSets.push({
          Name: "api.example.com.",
          Type: "A",
          TTL: 60,
          ResourceRecords: [{ Value: "192.0.2.10" }],
        });

        const collision = yield* stack
          .deploy(Record("ApiRecord", basicProps))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
          );
        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);

        const adopted = yield* stack.deploy(
          Record("ApiRecord", basicProps).pipe(adopt(true)),
        );
        expect(adopted).toMatchObject({
          hostedZoneId,
          name: "api.example.com.",
          type: "A",
          ttl: 60,
          records: ["192.0.2.10"],
        });
        expect(engineMock.changes).toEqual([]);

        yield* stack.destroy();
      }),
  );

  it.effect("Route53 record ownership: owned exact record is a no-op", () => {
    const mock = makeRoute53();
    mock.recordSets.push({
      Name: "api.example.com.",
      Type: "A",
      TTL: 60,
      ResourceRecords: [{ Value: "192.0.2.10" }],
    });

    return reconcile(mock, {
      news: basicProps,
      olds: basicProps,
      output: basicOutput,
    }).pipe(
      Effect.map((output) => {
        expect(output).toEqual(basicOutput);
        expect(mock.changes).toEqual([]);
      }),
    );
  });

  it.effect("Route53 record ownership: owned update swaps atomically", () => {
    const mock = makeRoute53();
    mock.recordSets.push({
      Name: "api.example.com.",
      Type: "A",
      TTL: 60,
      ResourceRecords: [{ Value: "192.0.2.10" }],
    });
    const news: RecordProps = {
      ...basicProps,
      ttl: 120,
      records: ["192.0.2.20"],
    };

    return reconcile(mock, {
      news,
      olds: basicProps,
      output: basicOutput,
    }).pipe(
      Effect.map((output) => {
        expect(output).toMatchObject({ ttl: 120, records: ["192.0.2.20"] });
        expect(mock.changes).toEqual([
          {
            HostedZoneId: hostedZoneId,
            ChangeBatch: {
              Comment: "Alchemy Route53 record update",
              Changes: [
                {
                  Action: "DELETE",
                  ResourceRecordSet: {
                    Name: "api.example.com.",
                    Type: "A",
                    TTL: 60,
                    ResourceRecords: [{ Value: "192.0.2.10" }],
                  },
                },
                {
                  Action: "CREATE",
                  ResourceRecordSet: {
                    Name: "api.example.com.",
                    Type: "A",
                    SetIdentifier: undefined,
                    Weight: undefined,
                    Region: undefined,
                    Failover: undefined,
                    GeoLocation: undefined,
                    GeoProximityLocation: undefined,
                    MultiValueAnswer: undefined,
                    CidrRoutingConfig: undefined,
                    HealthCheckId: undefined,
                    TTL: 120,
                    ResourceRecords: [{ Value: "192.0.2.20" }],
                    AliasTarget: undefined,
                  },
                },
              ],
            },
          },
        ]);
      }),
    );
  });

  it.effect("Route53 record ownership: type change swaps atomically", () => {
    const mock = makeRoute53();
    mock.recordSets.push({
      Name: "api.example.com.",
      Type: "A",
      TTL: 60,
      ResourceRecords: [{ Value: "192.0.2.10" }],
    });
    const news: RecordProps = {
      ...basicProps,
      type: "CNAME",
      records: ["target.example.com"],
    };

    return reconcile(mock, {
      news,
      olds: basicProps,
      output: basicOutput,
    }).pipe(
      Effect.map((output) => {
        expect(output).toMatchObject({
          type: "CNAME",
          records: ["target.example.com"],
        });
        expect(
          mock.changes[0]?.ChangeBatch.Changes.map(
            ({ Action, ResourceRecordSet }) => [Action, ResourceRecordSet.Type],
          ),
        ).toEqual([
          ["DELETE", "A"],
          ["CREATE", "CNAME"],
        ]);
      }),
    );
  });

  it.effect(
    "Route53 record ownership: routing identity swaps atomically",
    () => {
      const mock = makeRoute53();
      mock.recordSets.push({
        Name: "api.example.com.",
        Type: "A",
        TTL: 60,
        ResourceRecords: [{ Value: "192.0.2.10" }],
      });
      const news: RecordProps = {
        ...basicProps,
        setIdentifier: "blue",
        weight: 100,
      };

      return reconcile(mock, {
        news,
        olds: basicProps,
        output: basicOutput,
      }).pipe(
        Effect.map((output) => {
          expect(output).toMatchObject({
            setIdentifier: "blue",
            weight: 100,
          });
          expect(
            mock.changes[0]?.ChangeBatch.Changes.map(
              ({ Action, ResourceRecordSet }) => [
                Action,
                ResourceRecordSet.SetIdentifier,
              ],
            ),
          ).toEqual([
            ["DELETE", undefined],
            ["CREATE", "blue"],
          ]);
        }),
      );
    },
  );

  it.effect(
    "Route53 record ownership: identity recovery cannot claim desired value",
    () => {
      const mock = makeRoute53();
      mock.recordSets.push({
        Name: "api.example.com.",
        Type: "CNAME",
        TTL: 60,
        ResourceRecords: [{ Value: "target.example.com." }],
      });
      const news: RecordProps = {
        ...basicProps,
        type: "CNAME",
        records: ["target.example.com"],
      };

      return reconcile(mock, {
        news,
        olds: basicProps,
        output: basicOutput,
      }).pipe(
        Effect.flip,
        Effect.map((error) => {
          expect(error).toBeInstanceOf(RecordOwnershipConflict);
          expect(mock.changes[0]?.ChangeBatch.Changes[0]?.Action).toBe(
            "CREATE",
          );
          expect(mock.recordSets).toEqual([
            {
              Name: "api.example.com.",
              Type: "CNAME",
              TTL: 60,
              ResourceRecords: [{ Value: "target.example.com." }],
            },
          ]);
        }),
      );
    },
  );

  it.effect(
    "Route53 record ownership: provider cannot infer interrupted update ownership",
    () => {
      const mock = makeRoute53();
      mock.recordSets.push({
        Name: "api.example.com.",
        Type: "A",
        TTL: 120,
        ResourceRecords: [{ Value: "192.0.2.20" }],
      });
      const news: RecordProps = {
        ...basicProps,
        ttl: 120,
        records: ["192.0.2.20"],
      };

      return reconcile(mock, {
        news,
        olds: basicProps,
        output: basicOutput,
      }).pipe(
        Effect.flip,
        Effect.map((error) => {
          expect(error).toBeInstanceOf(RecordOwnershipConflict);
          expect(mock.changes).toEqual([]);
        }),
      );
    },
  );

  it.effect("Route53 record ownership: observed drift blocks mutation", () => {
    const mock = makeRoute53();
    mock.recordSets.push({
      Name: "api.example.com.",
      Type: "A",
      TTL: 60,
      ResourceRecords: [{ Value: "192.0.2.99" }],
    });

    return reconcile(mock, {
      news: { ...basicProps, records: ["192.0.2.20"] },
      olds: basicProps,
      output: basicOutput,
    }).pipe(
      Effect.flip,
      Effect.map((error) => {
        expect(error).toBeInstanceOf(RecordOwnershipConflict);
        expect(mock.changes).toEqual([]);
        expect(mock.recordSets[0]?.ResourceRecords).toEqual([
          { Value: "192.0.2.99" },
        ]);
      }),
    );
  });

  it.effect(
    "Route53 record ownership: persisted identity must match desired",
    () => {
      const mock = makeRoute53();
      mock.recordSets.push({
        Name: "api.example.com.",
        Type: "A",
        TTL: 60,
        ResourceRecords: [{ Value: "192.0.2.10" }],
      });

      return reconcile(mock, {
        news: { ...basicProps, hostedZoneId: "ZOTHER" },
        olds: basicProps,
        output: basicOutput,
      }).pipe(
        Effect.flip,
        Effect.map((error) => {
          expect(error).toBeInstanceOf(RecordOwnershipConflict);
          expect(mock.changes).toEqual([]);
        }),
      );
    },
  );

  it.effect(
    "Route53 record ownership: create race never falls back to UPSERT",
    () =>
      Effect.gen(function* () {
        const mock = makeRoute53();
        yield* mock.raceCreateWith({
          Name: "api.example.com.",
          Type: "A",
          TTL: 300,
          ResourceRecords: [{ Value: "192.0.2.99" }],
        });

        yield* reconcile(mock, { news: basicProps }).pipe(
          Effect.flip,
          Effect.map((error) => {
            expect(error).toBeInstanceOf(RecordOwnershipConflict);
            expect(mock.changes).toHaveLength(1);
            expect(mock.changes[0]?.ChangeBatch.Changes[0]?.Action).toBe(
              "CREATE",
            );
            expect(mock.recordSets).toEqual([
              {
                Name: "api.example.com.",
                Type: "A",
                TTL: 300,
                ResourceRecords: [{ Value: "192.0.2.99" }],
              },
            ]);
          }),
        );
      }),
  );

  it.effect(
    "Route53 record ownership: change propagation timeout is typed",
    () =>
      Effect.gen(function* () {
        const mock = makeRoute53();
        yield* mock.setChangeStatus("PENDING");

        const error = yield* reconcile(
          mock,
          { news: basicProps },
          {
            changePollInterval: "0 millis",
            changePollAttempts: 1,
          },
        ).pipe(Effect.flip);
        expect(error).toBeInstanceOf(RecordChangePropagationTimeout);
        expect(error.changeId).toBe("C1");
        expect(error.lastStatus).toBe("PENDING");
      }),
  );

  it.effect(
    "Route53 record ownership: update race is transactionally safe",
    () =>
      Effect.gen(function* () {
        const mock = makeRoute53();
        mock.recordSets.push({
          Name: "api.example.com.",
          Type: "A",
          TTL: 60,
          ResourceRecords: [{ Value: "192.0.2.10" }],
        });
        yield* mock.raceChangeWith({
          Name: "api.example.com.",
          Type: "A",
          TTL: 300,
          ResourceRecords: [{ Value: "192.0.2.99" }],
        });

        yield* reconcile(mock, {
          news: { ...basicProps, records: ["192.0.2.20"] },
          olds: basicProps,
          output: basicOutput,
        }).pipe(
          Effect.flip,
          Effect.map((error) => {
            expect(error).toBeInstanceOf(RecordOwnershipConflict);
            expect(mock.changes).toHaveLength(1);
            expect(
              mock.changes[0]?.ChangeBatch.Changes.map(({ Action }) => Action),
            ).toEqual(["DELETE", "CREATE"]);
            expect(mock.recordSets).toEqual([
              {
                Name: "api.example.com.",
                Type: "A",
                TTL: 300,
                ResourceRecords: [{ Value: "192.0.2.99" }],
              },
            ]);
          }),
        );
      }),
  );

  it.effect(
    "Route53 record ownership: update race cannot claim desired value",
    () =>
      Effect.gen(function* () {
        const mock = makeRoute53();
        mock.recordSets.push({
          Name: "api.example.com.",
          Type: "A",
          TTL: 60,
          ResourceRecords: [{ Value: "192.0.2.10" }],
        });
        yield* mock.raceChangeWith({
          Name: "api.example.com.",
          Type: "A",
          TTL: 60,
          ResourceRecords: [{ Value: "192.0.2.20" }],
        });

        yield* reconcile(mock, {
          news: { ...basicProps, records: ["192.0.2.20"] },
          olds: basicProps,
          output: basicOutput,
        }).pipe(
          Effect.flip,
          Effect.map((error) => {
            expect(error).toBeInstanceOf(RecordOwnershipConflict);
            expect(mock.recordSets[0]?.ResourceRecords).toEqual([
              { Value: "192.0.2.20" },
            ]);
          }),
        );
      }),
  );

  it.effect(
    "Route53 record ownership: post-change drift is never persisted",
    () =>
      Effect.gen(function* () {
        const mock = makeRoute53();
        yield* mock.raceAfterChangeWith({
          Name: "api.example.com.",
          Type: "A",
          TTL: 300,
          ResourceRecords: [{ Value: "192.0.2.99" }],
        });

        yield* reconcile(mock, { news: basicProps }).pipe(
          Effect.flip,
          Effect.map((error) => {
            expect(error).toBeInstanceOf(RecordOwnershipConflict);
            expect(mock.changes).toHaveLength(1);
            expect(mock.changes[0]?.ChangeBatch.Changes[0]?.Action).toBe(
              "CREATE",
            );
            expect(mock.recordSets[0]?.ResourceRecords).toEqual([
              { Value: "192.0.2.99" },
            ]);
          }),
        );
      }),
  );

  it.effect(
    "Route53 record ownership: missing record after change is typed failure",
    () => {
      const mock = makeRoute53();
      mock.dropRecordAfterChange();

      return reconcile(mock, { news: basicProps }).pipe(
        Effect.flip,
        Effect.map((error) => {
          expect(error).toMatchObject({
            _tag: "RecordNotFoundAfterChange",
            hostedZoneId,
            name: "api.example.com.",
            type: "A",
          });
        }),
      );
    },
  );

  it.effect("Route53 record ownership: routed record identity is exact", () => {
    const mock = makeRoute53();
    const props: RecordProps = {
      ...basicProps,
      setIdentifier: "blue",
      weight: 75,
      healthCheckId: "health-check-1",
    };
    const output: Record["Attributes"] = {
      ...basicOutput,
      setIdentifier: "blue",
      weight: 75,
      healthCheckId: "health-check-1",
    };
    mock.recordSets.push({
      Name: "api.example.com.",
      Type: "A",
      SetIdentifier: "blue",
      Weight: 75,
      HealthCheckId: "health-check-1",
      TTL: 60,
      ResourceRecords: [{ Value: "192.0.2.10" }],
    });

    return reconcile(mock, { news: props, olds: props, output }).pipe(
      Effect.map((record) => {
        expect(record).toMatchObject({
          setIdentifier: "blue",
          weight: 75,
          healthCheckId: "health-check-1",
        });
        expect(mock.changes).toEqual([]);
      }),
    );
  });

  it.effect(
    "Route53 record ownership: alias identity normalizes DNS fields",
    () => {
      const mock = makeRoute53();
      const props: RecordProps = {
        hostedZoneId: "/hostedzone/Z123456789",
        name: "alias.example.com",
        type: "A",
        aliasTarget: {
          hostedZoneId: "ZALIAS",
          dnsName: "dualstack.example.elb.amazonaws.com",
          evaluateTargetHealth: true,
        },
      };
      const output: Record["Attributes"] = {
        hostedZoneId,
        name: "alias.example.com.",
        type: "A",
        ttl: undefined,
        records: undefined,
        aliasTarget: {
          hostedZoneId: "/hostedzone/ZALIAS",
          dnsName: "dualstack.example.elb.amazonaws.com.",
          evaluateTargetHealth: true,
        },
        setIdentifier: undefined,
        weight: undefined,
        region: undefined,
        failover: undefined,
        geoLocation: undefined,
        geoProximityLocation: undefined,
        multiValueAnswer: undefined,
        cidrRoutingConfig: undefined,
        healthCheckId: undefined,
      };
      mock.recordSets.push({
        Name: "alias.example.com.",
        Type: "A",
        AliasTarget: {
          HostedZoneId: "/hostedzone/ZALIAS",
          DNSName: "dualstack.example.elb.amazonaws.com.",
          EvaluateTargetHealth: true,
        },
      });

      return reconcile(mock, { news: props, olds: props, output }).pipe(
        Effect.map((record) => {
          expect(record.aliasTarget).toEqual({
            hostedZoneId: "/hostedzone/ZALIAS",
            dnsName: "dualstack.example.elb.amazonaws.com.",
            evaluateTargetHealth: true,
          });
          expect(mock.changes).toEqual([]);
        }),
      );
    },
  );

  it.effect(
    "Route53 record ownership: deletion is exact and idempotent",
    () => {
      const mock = makeRoute53();
      const props: RecordProps = {
        hostedZoneId,
        name: "alias.example.com",
        type: "A",
        aliasTarget: {
          hostedZoneId: "ZALIAS",
          dnsName: "dualstack.example.elb.amazonaws.com",
          evaluateTargetHealth: true,
        },
      };
      const output: Record["Attributes"] = {
        ...basicOutput,
        name: "alias.example.com.",
        ttl: undefined,
        records: undefined,
        aliasTarget: {
          hostedZoneId: "/hostedzone/ZALIAS",
          dnsName: "dualstack.example.elb.amazonaws.com.",
          evaluateTargetHealth: true,
        },
      };
      const observed: route53.ResourceRecordSet = {
        Name: "alias.example.com.",
        Type: "A",
        AliasTarget: {
          HostedZoneId: "/hostedzone/ZALIAS",
          DNSName: "dualstack.example.elb.amazonaws.com.",
          EvaluateTargetHealth: true,
        },
      };
      return Effect.gen(function* () {
        mock.recordSets.push(yield* cloneValue(observed));
        yield* deleteRecord(mock, props, output);
        yield* deleteRecord(mock, props, output);

        expect(mock.recordSets).toEqual([]);
        expect(mock.changes).toEqual([
          {
            HostedZoneId: hostedZoneId,
            ChangeBatch: {
              Comment: "Alchemy Route53 record delete",
              Changes: [{ Action: "DELETE", ResourceRecordSet: observed }],
            },
          },
        ]);
      });
    },
  );

  it.effect("Route53 record ownership: deletion refuses drifted record", () => {
    const mock = makeRoute53();
    mock.recordSets.push({
      Name: "api.example.com.",
      Type: "A",
      TTL: 300,
      ResourceRecords: [{ Value: "192.0.2.99" }],
    });

    return deleteRecord(mock, basicProps, basicOutput).pipe(
      Effect.flip,
      Effect.map((error) => {
        expect(error).toBeInstanceOf(RecordOwnershipConflict);
        expect(mock.changes).toEqual([]);
        expect(mock.recordSets).toHaveLength(1);
      }),
    );
  });

  it.effect(
    "Route53 record ownership: adoption compares every supported routing field",
    () => {
      const routed = (overrides: Partial<RecordProps>): RecordProps => ({
        ...basicProps,
        setIdentifier: "route",
        ...overrides,
      });
      const cases: ReadonlyArray<{
        name: string;
        props: RecordProps;
        observed: route53.ResourceRecordSet;
      }> = [
        {
          name: "weight",
          props: routed({ weight: 75 }),
          observed: {
            Name: "api.example.com.",
            Type: "A",
            SetIdentifier: "route",
            Weight: 25,
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        },
        {
          name: "region",
          props: routed({ region: "eu-south-1" }),
          observed: {
            Name: "api.example.com.",
            Type: "A",
            SetIdentifier: "route",
            Region: "eu-west-1",
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        },
        {
          name: "failover",
          props: routed({ failover: "PRIMARY" }),
          observed: {
            Name: "api.example.com.",
            Type: "A",
            SetIdentifier: "route",
            Failover: "SECONDARY",
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        },
        {
          name: "geolocation",
          props: routed({ geoLocation: { countryCode: "IT" } }),
          observed: {
            Name: "api.example.com.",
            Type: "A",
            SetIdentifier: "route",
            GeoLocation: { CountryCode: "FR" },
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        },
        {
          name: "geoproximity",
          props: routed({
            geoProximityLocation: { awsRegion: "eu-south-1", bias: 10 },
          }),
          observed: {
            Name: "api.example.com.",
            Type: "A",
            SetIdentifier: "route",
            GeoProximityLocation: { AWSRegion: "eu-south-1", Bias: -10 },
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        },
        {
          name: "multivalue",
          props: routed({ multiValueAnswer: true }),
          observed: {
            Name: "api.example.com.",
            Type: "A",
            SetIdentifier: "route",
            MultiValueAnswer: false,
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        },
        {
          name: "cidr",
          props: routed({
            cidrRoutingConfig: {
              collectionId: "collection-1",
              locationName: "milan",
            },
          }),
          observed: {
            Name: "api.example.com.",
            Type: "A",
            SetIdentifier: "route",
            CidrRoutingConfig: {
              CollectionId: "collection-1",
              LocationName: "rome",
            },
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        },
        {
          name: "health check",
          props: routed({ healthCheckId: "health-1" }),
          observed: {
            Name: "api.example.com.",
            Type: "A",
            SetIdentifier: "route",
            HealthCheckId: "health-2",
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        },
        {
          name: "traffic policy",
          props: basicProps,
          observed: {
            Name: "api.example.com.",
            Type: "A",
            TrafficPolicyInstanceId: "traffic-policy-1",
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        },
        {
          name: "alias health evaluation",
          props: {
            hostedZoneId,
            name: "api.example.com",
            type: "A",
            aliasTarget: {
              hostedZoneId: "ZALIAS",
              dnsName: "target.example.com",
              evaluateTargetHealth: true,
            },
          },
          observed: {
            Name: "api.example.com.",
            Type: "A",
            AliasTarget: {
              HostedZoneId: "ZALIAS",
              DNSName: "target.example.com.",
              EvaluateTargetHealth: false,
            },
          },
        },
      ];

      return Effect.forEach(
        cases,
        ({ name, props, observed }) => {
          const mock = makeRoute53();
          mock.recordSets.push(observed);
          return readRecord(mock, props).pipe(
            Effect.flip,
            Effect.map((error) => {
              expect(error, name).toBeInstanceOf(RecordOwnershipConflict);
              expect(mock.changes, name).toEqual([]);
            }),
          );
        },
        { discard: true },
      );
    },
  );

  engineTest.provider(
    "Route53 record ownership: adoption rejects semantic mismatch",
    (stack) =>
      Effect.gen(function* () {
        yield* stack.destroy();
        engineMock.recordSets.push({
          Name: "api.example.com.",
          Type: "A",
          TTL: 300,
          ResourceRecords: [{ Value: "192.0.2.99" }],
        });

        const conflict = yield* stack
          .deploy(Record("ApiRecord", basicProps).pipe(adopt(true)))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) =>
              Effect.succeed(findOwnershipConflict(cause)),
            ),
          );

        expect(conflict).toBeInstanceOf(RecordOwnershipConflict);
        expect(engineMock.changes).toEqual([]);
        expect(engineMock.recordSets).toEqual([
          {
            Name: "api.example.com.",
            Type: "A",
            TTL: 300,
            ResourceRecords: [{ Value: "192.0.2.99" }],
          },
        ]);
        yield* stack.destroy();
        expect(engineMock.changes).toEqual([]);
        expect(engineMock.recordSets).toHaveLength(1);
      }),
  );

  engineTest.provider(
    "Route53 record ownership: interrupted create still requires adoption",
    (stack) =>
      Effect.gen(function* () {
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.changes.splice(0);

        yield* forgetRecordAttributes(stack.name, true);

        const collision = yield* stack
          .deploy(Record("ApiRecord", basicProps))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
          );
        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);

        const recovered = yield* stack.deploy(
          Record("ApiRecord", basicProps).pipe(adopt(true)),
        );
        expect(recovered).toMatchObject(basicOutput);
        expect(engineMock.changes).toEqual([]);

        yield* stack.destroy();
      }),
  );

  engineTest.provider(
    "Route53 record ownership: interrupted create recovers lost values",
    (stack) =>
      Effect.gen(function* () {
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.changes.splice(0);
        yield* forgetRecordValues(stack.name);

        const collision = yield* stack
          .deploy(Record("ApiRecord", basicProps))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
          );
        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);

        yield* stack.deploy(Record("ApiRecord", basicProps).pipe(adopt(true)));
        expect(engineMock.changes).toEqual([]);
        yield* stack.destroy();
      }),
  );

  engineTest.provider(
    "Route53 record ownership: lost create identity cannot switch targets",
    (stack) =>
      Effect.gen(function* () {
        const changedProps: RecordProps = {
          ...basicProps,
          name: "www.example.com",
        };
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.changes.splice(0);
        yield* forgetRecordAttributes(stack.name, true);

        const identityError = yield* stack
          .deploy(Record("ApiRecord", changedProps))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) =>
              Effect.succeed(findReadIdentityUnavailable(cause)),
            ),
          );

        expect(identityError).toBeInstanceOf(Provider.ReadIdentityUnavailable);
        expect(engineMock.changes).toEqual([]);
        expect(engineMock.recordSets).toEqual([
          {
            Name: "api.example.com.",
            Type: "A",
            SetIdentifier: undefined,
            Weight: undefined,
            Region: undefined,
            Failover: undefined,
            GeoLocation: undefined,
            GeoProximityLocation: undefined,
            MultiValueAnswer: undefined,
            CidrRoutingConfig: undefined,
            HealthCheckId: undefined,
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
            AliasTarget: undefined,
          },
        ]);

        yield* stack.deploy(Record("ApiRecord", basicProps).pipe(adopt(true)));
        yield* stack.destroy();
      }),
  );

  engineTest.provider(
    "Route53 record ownership: interrupted identity update requires adoption",
    (stack) =>
      Effect.gen(function* () {
        const changedProps: RecordProps = {
          ...basicProps,
          type: "CNAME",
          records: ["target.example.com"],
        };
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.recordSets.splice(0, 1, {
          Name: "api.example.com.",
          Type: "CNAME",
          TTL: 60,
          ResourceRecords: [{ Value: "target.example.com." }],
        });
        engineMock.changes.splice(0);
        yield* markRecordUpdating(stack.name, changedProps);

        const collision = yield* stack
          .deploy(Record("ApiRecord", changedProps))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
          );
        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);

        yield* stack.deploy(
          Record("ApiRecord", changedProps).pipe(adopt(true)),
        );
        expect(engineMock.changes).toEqual([]);
        yield* stack.destroy();
      }),
  );

  engineTest.provider(
    "Route53 record ownership: coexisting update target fails closed",
    (stack) =>
      Effect.gen(function* () {
        const oldProps: RecordProps = {
          ...basicProps,
          setIdentifier: "blue",
          weight: 50,
        };
        const targetProps: RecordProps = {
          ...basicProps,
          setIdentifier: "green",
          weight: 50,
        };
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", oldProps));
        engineMock.recordSets.push({
          Name: "api.example.com.",
          Type: "A",
          SetIdentifier: "green",
          Weight: 50,
          TTL: 60,
          ResourceRecords: [{ Value: "192.0.2.10" }],
        });
        engineMock.changes.splice(0);
        yield* markRecordUpdating(stack.name, targetProps);

        const collision = yield* stack
          .deploy(Record("ApiRecord", targetProps))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
          );

        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);
        expect(engineMock.recordSets).toHaveLength(2);

        const conflict = yield* stack
          .deploy(Record("ApiRecord", targetProps).pipe(adopt(true)))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) =>
              Effect.succeed(findOwnershipConflict(cause)),
            ),
          );
        expect(conflict).toBeInstanceOf(RecordOwnershipConflict);
        expect(engineMock.recordSets).toHaveLength(2);

        yield* stack.destroy();
        expect(engineMock.recordSets).toEqual([
          {
            Name: "api.example.com.",
            Type: "A",
            SetIdentifier: "green",
            Weight: 50,
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        ]);
      }),
  );

  engineTest.provider(
    "Route53 record ownership: interrupted update recovers attempted baseline",
    (stack) =>
      Effect.gen(function* () {
        const attemptedProps: RecordProps = { ...basicProps, ttl: 120 };
        const finalProps: RecordProps = { ...basicProps, ttl: 180 };
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.recordSets.splice(0, 1, {
          Name: "api.example.com.",
          Type: "A",
          TTL: 120,
          ResourceRecords: [{ Value: "192.0.2.10" }],
        });
        engineMock.changes.splice(0);
        yield* markRecordUpdating(stack.name, attemptedProps);

        const collision = yield* stack
          .deploy(Record("ApiRecord", attemptedProps))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
          );
        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);

        yield* stack.deploy(
          Record("ApiRecord", attemptedProps).pipe(adopt(true)),
        );
        expect(engineMock.changes).toEqual([]);

        yield* stack.deploy(Record("ApiRecord", finalProps));
        expect(
          engineMock.changes[0]?.ChangeBatch.Changes.map(
            ({ Action }) => Action,
          ),
        ).toEqual(["DELETE", "CREATE"]);
        expect(engineMock.recordSets[0]?.TTL).toBe(180);
        yield* stack.destroy();
      }),
  );

  engineTest.provider(
    "Route53 record ownership: failed update keeps previous baseline",
    (stack) =>
      Effect.gen(function* () {
        const attemptedProps: RecordProps = { ...basicProps, ttl: 120 };
        const finalProps: RecordProps = { ...basicProps, ttl: 180 };
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.changes.splice(0);
        yield* markRecordUpdating(stack.name, attemptedProps);

        yield* stack.deploy(Record("ApiRecord", finalProps));
        expect(
          engineMock.changes[0]?.ChangeBatch.Changes.map(
            ({ Action }) => Action,
          ),
        ).toEqual(["DELETE", "CREATE"]);
        expect(
          engineMock.changes[0]?.ChangeBatch.Changes[0]?.ResourceRecordSet.TTL,
        ).toBe(60);
        expect(engineMock.recordSets[0]?.TTL).toBe(180);
        yield* stack.destroy();
      }),
  );

  engineTest.provider(
    "Route53 record ownership: interrupted update recovers in-flight target",
    (stack) =>
      Effect.gen(function* () {
        const inFlightProps: RecordProps = {
          ...basicProps,
          type: "CNAME",
          records: ["target.example.com"],
        };
        const finalProps: RecordProps = {
          ...basicProps,
          name: "www.example.com",
        };
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.recordSets.splice(0, 1, {
          Name: "api.example.com.",
          Type: "CNAME",
          TTL: 60,
          ResourceRecords: [{ Value: "target.example.com." }],
        });
        engineMock.changes.splice(0);
        yield* markRecordUpdating(stack.name, inFlightProps);

        const collision = yield* stack
          .deploy(Record("ApiRecord", finalProps))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
          );
        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);

        yield* stack.deploy(Record("ApiRecord", finalProps).pipe(adopt(true)));
        expect(engineMock.recordSets).toEqual([
          {
            Name: "www.example.com.",
            Type: "A",
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        ]);
        yield* stack.destroy();
      }),
  );

  engineTest.provider(
    "Route53 record ownership: interrupted deletion requires adoption",
    (stack) =>
      Effect.gen(function* () {
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.changes.splice(0);
        yield* markRecordDeleting(stack.name);

        const collision = yield* stack.destroy().pipe(
          Effect.as(undefined),
          Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
        );
        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);

        yield* stack.destroy().pipe(adopt(true));
        expect(engineMock.recordSets).toEqual([]);
        expect(engineMock.changes).toHaveLength(1);
        expect(engineMock.changes[0]?.ChangeBatch.Changes[0]?.Action).toBe(
          "DELETE",
        );
      }),
  );

  engineTest.provider(
    "Route53 record ownership: apply-time deletion recovery fails closed",
    (stack) =>
      Effect.gen(function* () {
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.changes.splice(0);
        yield* markRecordDeleting(stack.name);
        yield* engineMock.queueListResponses({
          ResourceRecordSets: [],
          IsTruncated: false,
          MaxItems: 300,
        });

        const collision = yield* stack.destroy().pipe(
          Effect.as(undefined),
          Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
        );

        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);
        expect(engineMock.recordSets).toHaveLength(1);

        yield* stack.destroy().pipe(adopt(true));
        expect(engineMock.recordSets).toEqual([]);
      }),
  );

  engineTest.provider(
    "Route53 record ownership: interrupted deletion redeploy requires adoption",
    (stack) =>
      Effect.gen(function* () {
        const changedProps: RecordProps = {
          ...basicProps,
          type: "CNAME",
          records: ["target.example.com"],
        };
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.changes.splice(0);
        yield* markRecordDeleting(stack.name);

        const collision = yield* stack
          .deploy(Record("ApiRecord", changedProps))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
          );
        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);

        yield* stack.deploy(
          Record("ApiRecord", changedProps).pipe(adopt(true)),
        );
        expect(
          engineMock.changes[0]?.ChangeBatch.Changes.map(
            ({ Action }) => Action,
          ),
        ).toEqual(["DELETE", "CREATE"]);
        expect(engineMock.recordSets[0]).toMatchObject({
          Type: "CNAME",
          ResourceRecords: [{ Value: "target.example.com" }],
        });
        yield* stack.destroy();
      }),
  );

  engineTest.provider(
    "Route53 record ownership: interrupted deletion preserves old identity",
    (stack) =>
      Effect.gen(function* () {
        const replacementProps: RecordProps = {
          ...basicProps,
          name: "www.example.com",
        };
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.changes.splice(0);
        yield* markRecordDeleting(stack.name);

        const collision = yield* stack
          .deploy(Record("ApiRecord", replacementProps))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
          );
        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);

        yield* stack.deploy(
          Record("ApiRecord", replacementProps).pipe(adopt(true)),
        );
        expect(engineMock.recordSets).toEqual([
          {
            Name: "www.example.com.",
            Type: "A",
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        ]);
        yield* stack.destroy();
      }),
  );

  engineTest.provider(
    "Route53 record ownership: replacement destination requires adoption",
    (stack) =>
      Effect.gen(function* () {
        const replacementProps: RecordProps = {
          ...basicProps,
          name: "www.example.com",
        };
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.recordSets.push({
          Name: "www.example.com.",
          Type: "A",
          TTL: 60,
          ResourceRecords: [{ Value: "192.0.2.10" }],
        });
        engineMock.changes.splice(0);

        const collision = yield* stack
          .deploy(Record("ApiRecord", replacementProps))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
          );
        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);

        yield* stack.deploy(
          Record("ApiRecord", replacementProps).pipe(adopt(true)),
        );
        expect(engineMock.recordSets).toEqual([
          {
            Name: "www.example.com.",
            Type: "A",
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        ]);
        yield* stack.destroy();
      }),
  );

  engineTest.provider(
    "Route53 record ownership: interrupted replacement requires adoption",
    (stack) =>
      Effect.gen(function* () {
        const replacementProps: RecordProps = {
          ...basicProps,
          name: "www.example.com",
        };
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.recordSets.push({
          Name: "www.example.com.",
          Type: "A",
          TTL: 60,
          ResourceRecords: [{ Value: "192.0.2.10" }],
        });
        engineMock.changes.splice(0);
        yield* markRecordReplacing(stack.name, replacementProps);

        const collision = yield* stack
          .deploy(Record("ApiRecord", replacementProps))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
          );
        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);

        yield* stack.deploy(
          Record("ApiRecord", replacementProps).pipe(adopt(true)),
        );
        expect(engineMock.recordSets).toEqual([
          {
            Name: "www.example.com.",
            Type: "A",
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        ]);
        yield* stack.destroy();
      }),
  );

  engineTest.provider(
    "Route53 record ownership: recovered replacement updates atomically",
    (stack) =>
      Effect.gen(function* () {
        const replacementProps: RecordProps = {
          ...basicProps,
          name: "www.example.com",
        };
        const finalProps: RecordProps = {
          ...replacementProps,
          type: "CNAME",
          records: ["target.example.com"],
        };
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.recordSets.push({
          Name: "www.example.com.",
          Type: "A",
          TTL: 60,
          ResourceRecords: [{ Value: "192.0.2.10" }],
        });
        engineMock.changes.splice(0);
        yield* markRecordReplacing(stack.name, replacementProps);

        const collision = yield* stack
          .deploy(Record("ApiRecord", finalProps))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
          );
        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);

        yield* stack.deploy(Record("ApiRecord", finalProps).pipe(adopt(true)));
        expect(engineMock.recordSets).toEqual([
          {
            Name: "www.example.com.",
            Type: "CNAME",
            SetIdentifier: undefined,
            Weight: undefined,
            Region: undefined,
            Failover: undefined,
            GeoLocation: undefined,
            GeoProximityLocation: undefined,
            MultiValueAnswer: undefined,
            CidrRoutingConfig: undefined,
            HealthCheckId: undefined,
            TTL: 60,
            ResourceRecords: [{ Value: "target.example.com" }],
            AliasTarget: undefined,
          },
        ]);
        yield* stack.destroy();
      }),
  );

  engineTest.provider(
    "Route53 record ownership: replacement cleanup retry requires adoption",
    (stack) =>
      Effect.gen(function* () {
        const replacementProps: RecordProps = {
          ...basicProps,
          name: "www.example.com",
        };
        const replacementOutput: Record["Attributes"] = {
          ...basicOutput,
          name: "www.example.com.",
        };
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.recordSets.push({
          Name: "www.example.com.",
          Type: "A",
          TTL: 60,
          ResourceRecords: [{ Value: "192.0.2.10" }],
        });
        engineMock.changes.splice(0);
        yield* markReplacementCleanupDeleting(
          stack.name,
          replacementProps,
          replacementOutput,
        );

        const collision = yield* stack
          .deploy(Record("ApiRecord", replacementProps))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
          );
        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);

        yield* stack.deploy(
          Record("ApiRecord", replacementProps).pipe(adopt(true)),
        );
        expect(engineMock.recordSets).toEqual([
          {
            Name: "www.example.com.",
            Type: "A",
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        ]);
        yield* stack.destroy();
      }),
  );

  engineTest.provider(
    "Route53 record ownership: nested replacement cleanup preserves chain",
    (stack) =>
      Effect.gen(function* () {
        const middleProps: RecordProps = {
          ...basicProps,
          name: "middle.example.com",
        };
        const currentProps: RecordProps = {
          ...basicProps,
          name: "current.example.com",
        };
        const middleAttr: Record["Attributes"] = {
          ...basicOutput,
          name: "middle.example.com.",
        };
        const currentAttr: Record["Attributes"] = {
          ...basicOutput,
          name: "current.example.com.",
        };
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.recordSets.push(
          {
            Name: "middle.example.com.",
            Type: "A",
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
          {
            Name: "current.example.com.",
            Type: "A",
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        );
        engineMock.changes.splice(0);
        yield* markNestedReplacementCleanupDeleting(
          stack.name,
          middleProps,
          middleAttr,
          currentProps,
          currentAttr,
        );

        const collision = yield* stack
          .deploy(Record("ApiRecord", currentProps))
          .pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
          );
        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);

        yield* stack.deploy(
          Record("ApiRecord", currentProps).pipe(adopt(true)),
        );
        expect(engineMock.recordSets).toEqual([
          {
            Name: "current.example.com.",
            Type: "A",
            TTL: 60,
            ResourceRecords: [{ Value: "192.0.2.10" }],
          },
        ]);
        yield* stack.destroy();
      }),
  );

  engineTest.provider(
    "Route53 record ownership: destroy drains replacement cleanup safely",
    (stack) =>
      Effect.gen(function* () {
        const replacementProps: RecordProps = {
          ...basicProps,
          name: "www.example.com",
        };
        const replacementOutput: Record["Attributes"] = {
          ...basicOutput,
          name: "www.example.com.",
        };
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.recordSets.push({
          Name: "www.example.com.",
          Type: "A",
          TTL: 60,
          ResourceRecords: [{ Value: "192.0.2.10" }],
        });
        engineMock.changes.splice(0);
        yield* markReplacementCleanupDeleting(
          stack.name,
          replacementProps,
          replacementOutput,
        );

        const collision = yield* stack.destroy().pipe(
          Effect.as(undefined),
          Effect.catchCause((cause) => Effect.succeed(findOwnedError(cause))),
        );
        expect(collision).toBeInstanceOf(OwnedBySomeoneElse);
        expect(engineMock.changes).toEqual([]);

        yield* stack.destroy().pipe(adopt(true));
        expect(engineMock.recordSets).toEqual([]);
      }),
  );

  engineTest.provider(
    "Route53 record ownership: deletion with lost identity fails closed",
    (stack) =>
      Effect.gen(function* () {
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.changes.splice(0);
        yield* forgetRecordAttributes(stack.name, true, "deleting");

        const identityError = yield* stack.destroy().pipe(
          Effect.as(undefined),
          Effect.catchCause((cause) =>
            Effect.succeed(findReadIdentityUnavailable(cause)),
          ),
        );
        expect(identityError).toBeInstanceOf(Provider.ReadIdentityUnavailable);
        expect(engineMock.changes).toEqual([]);
        expect(engineMock.recordSets).toHaveLength(1);

        yield* stack.deploy(Record("ApiRecord", basicProps).pipe(adopt(true)));
        yield* stack.destroy();
        expect(engineMock.recordSets).toEqual([]);
      }),
  );

  (["created", "updated"] as const).forEach((status) =>
    engineTest.provider(
      `Route53 record ownership: legacy ${status} state remains compatible`,
      (stack) =>
        Effect.gen(function* () {
          yield* stack.destroy();
          yield* stack.deploy(Record("ApiRecord", basicProps));
          yield* setLegacyNormalRecordState(stack.name, status);

          engineMock.changes.splice(0);
          yield* stack.deploy(Record("ApiRecord", basicProps));
          expect(engineMock.changes).toEqual([]);

          yield* stack.deploy(
            Record("ApiRecord", {
              ...basicProps,
              records: ["192.0.2.20"],
            }),
          );
          expect(
            engineMock.changes
              .at(-1)
              ?.ChangeBatch.Changes.map(({ Action }) => Action),
          ).toEqual(["DELETE", "CREATE"]);

          engineMock.changes.splice(0);
          yield* stack.destroy();
          expect(
            engineMock.changes[0]?.ChangeBatch.Changes.map(
              ({ Action }) => Action,
            ),
          ).toEqual(["DELETE"]);
          expect(engineMock.recordSets).toEqual([]);
        }),
    ),
  );

  engineTest.provider(
    "Route53 record ownership: legacy deleting state without props fails closed",
    (stack) =>
      Effect.gen(function* () {
        yield* stack.destroy();
        yield* stack.deploy(Record("ApiRecord", basicProps));
        engineMock.changes.splice(0);
        yield* setDeletingRecordProps(stack.name, undefined);

        const identityError = yield* stack.destroy().pipe(
          Effect.as(undefined),
          Effect.catchCause((cause) =>
            Effect.succeed(findReadIdentityUnavailable(cause)),
          ),
        );
        expect(identityError).toBeInstanceOf(Provider.ReadIdentityUnavailable);
        expect(engineMock.changes).toEqual([]);

        yield* setDeletingRecordProps(stack.name, basicProps);
        yield* stack.destroy().pipe(adopt(true));
        expect(engineMock.recordSets).toEqual([]);
      }),
  );

  engineTest.provider(
    "Route53 record ownership: retained deletion skips ownership recovery",
    (stack) =>
      Effect.gen(function* () {
        yield* stack.destroy();
        yield* stack.deploy(
          Record("ApiRecord", basicProps).pipe(RemovalPolicy.retain(true)),
        );
        engineMock.changes.splice(0);
        engineMock.listRequests.splice(0);
        yield* setDeletingRecordProps(stack.name, undefined);

        yield* stack.destroy();
        expect(engineMock.changes).toEqual([]);
        expect(engineMock.listRequests).toEqual([]);
        expect(engineMock.recordSets).toHaveLength(1);
      }),
  );
});
