import { Credentials } from "@distilled.cloud/aws/Credentials";
import * as EC2 from "@distilled.cloud/aws/ec2";
import { Region } from "@distilled.cloud/aws/Region";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as HttpClient from "effect/unstable/http/HttpClient";
import { Unowned } from "../../AdoptPolicy.ts";
import { isResolved, type Diff } from "../../Diff.ts";
import * as Provider from "../../Provider.ts";
import { Resource } from "../../Resource.ts";
import {
  createInternalTags,
  createTagsList,
  diffTags,
  hasTags,
} from "../../Tags.ts";
import {
  AWSEnvironment,
  type AccountID,
  type RegionID,
} from "../Environment.ts";
import type { Providers } from "../Providers.ts";
import type { VpcId } from "./Vpc.ts";

export type VpcPeeringConnectionId = `pcx-${string}`;

export interface VpcPeeringConnectionEndpoint {
  /** AWS account that owns the VPC. */
  accountId: AccountID;
  /** AWS Region containing the VPC. */
  region: RegionID;
  /** VPC identifier in that account and Region. */
  vpcId: VpcId;
}

export interface VpcPeeringConnectionOptions {
  /** Resolve peer public DNS hostnames to private addresses from this VPC. */
  allowDnsResolutionFromRemoteVpc?: boolean;
}

export interface VpcPeeringConnectionProps {
  /** Identity that creates and owns the peering request. */
  requester: VpcPeeringConnectionEndpoint;
  /** Identity that receives the peering request. */
  accepter: VpcPeeringConnectionEndpoint;
  /**
   * Accept the request automatically from the accepter account and Region.
   * Cross-account acceptance requires an explicitly injected accepter client.
   * @default false
   */
  autoAccept?: boolean;
  /** Options managed from the requester VPC's account and Region. */
  requesterOptions?: VpcPeeringConnectionOptions;
  /** Options managed from the accepter VPC's account and Region. */
  accepterOptions?: VpcPeeringConnectionOptions;
  /** Tags attached in the requester account and Region. */
  tags?: Record<string, string>;
}

export type VpcPeeringConnectionStatus =
  | "pending"
  | "active"
  | "rejected"
  | "deleted"
  | "expired"
  | "failed"
  | "drifted"
  | "foreign";

export interface VpcPeeringConnectionAttributes {
  /** AWS peering connection identifier. */
  vpcPeeringConnectionId: VpcPeeringConnectionId;
  /** Exact requester identity observed from AWS. */
  requester: VpcPeeringConnectionEndpoint;
  /** Exact accepter identity observed from AWS. */
  accepter: VpcPeeringConnectionEndpoint;
  /** Stable Alchemy lifecycle classification. */
  status: VpcPeeringConnectionStatus;
  /** Raw AWS lifecycle code. */
  statusCode: EC2.VpcPeeringConnectionStateReasonCode;
  /** AWS lifecycle detail. */
  statusMessage?: string;
  /** Expiration time for an unaccepted request. */
  expirationTime?: Date;
  /** Requester-side peering options observed from AWS. */
  requesterOptions?: VpcPeeringConnectionOptions;
  /** Accepter-side peering options observed from AWS. */
  accepterOptions?: VpcPeeringConnectionOptions;
  /** Requester-side tags observed from AWS. */
  tags: Record<string, string>;
}

export interface VpcPeeringConnection extends Resource<
  "AWS.EC2.VpcPeeringConnection",
  VpcPeeringConnectionProps,
  VpcPeeringConnectionAttributes,
  never,
  Providers
> {}

/**
 * A VPC peering connection with explicit requester and accepter account,
 * Region, and VPC identities. Alchemy creates the request from the requester
 * Region, accepts it from the accepter Region when explicitly enabled, and
 * manages each side's options through that side's client.
 *
 * Identity is immutable. Recovery searches for the exact endpoint pair and
 * requires this stack's Alchemy tags. Foreign peering connections are
 * deliberately non-adoptable because AWS offers no atomic ownership transfer;
 * import or recreate them under Alchemy ownership before using this resource.
 *
 * @resource
 * @section Creating a Peering Connection
 * @example Same-account same-Region peering
 * ```typescript
 * const peering = yield* AWS.EC2.VpcPeeringConnection("ServicePeer", {
 *   requester: {
 *     accountId,
 *     region: "eu-south-1",
 *     vpcId: serviceVpc.vpcId,
 *   },
 *   accepter: {
 *     accountId,
 *     region: "eu-south-1",
 *     vpcId: dataVpc.vpcId,
 *   },
 *   autoAccept: true,
 * });
 * ```
 *
 * Same-account requests can be accepted by Alchemy when `autoAccept` is
 * explicitly set. Routes and security-group rules remain separate resources.
 *
 * @example Same-account cross-Region peering
 * ```typescript
 * const peering = yield* AWS.EC2.VpcPeeringConnection("MigrationPeer", {
 *   requester: {
 *     accountId: targetAccountId,
 *     region: "eu-south-1",
 *     vpcId: targetVpc.vpcId,
 *   },
 *   accepter: {
 *     accountId: targetAccountId,
 *     region: "eu-west-3",
 *     vpcId: sourceVpcId,
 *   },
 *   autoAccept: true,
 *   tags: { "datapizza:lifecycle": "migration-temporary" },
 * });
 * ```
 *
 * Creation runs in `eu-south-1`; acceptance runs in `eu-west-3`. The default
 * provider can target multiple Regions in its ambient AWS account without
 * loading another profile.
 *
 * @example Cross-account request with manual acceptance
 * ```typescript
 * const peering = yield* AWS.EC2.VpcPeeringConnection("PartnerPeer", {
 *   requester: {
 *     accountId: requesterAccountId,
 *     region: "eu-south-1",
 *     vpcId: requesterVpc.vpcId,
 *   },
 *   accepter: {
 *     accountId: accepterAccountId,
 *     region: "eu-west-1",
 *     vpcId: accepterVpcId,
 *   },
 *   autoAccept: false,
 * });
 * ```
 *
 * Keep `autoAccept` false when acceptance is handled outside Alchemy, then run
 * the stack again to observe `status: "active"`. To let Alchemy accept or
 * manage options across accounts, configure a dedicated
 * `AWS.EC2.VpcPeeringConnectionProviderWithClients({ client, listScopes })`
 * provider layer.
 *
 * @section DNS Resolution
 * @example Enable private DNS resolution on both sides
 * ```typescript
 * const peering = yield* AWS.EC2.VpcPeeringConnection("ServicePeer", {
 *   requester,
 *   accepter,
 *   autoAccept: true,
 *   requesterOptions: { allowDnsResolutionFromRemoteVpc: true },
 *   accepterOptions: { allowDnsResolutionFromRemoteVpc: true },
 * });
 * ```
 *
 * Options are applied only after AWS reports the connection active. Each side
 * is updated from its owning account and Region.
 *
 * @section Protected Migration Composition
 * Cross-Region routes and rules must run through the AWS provider for their own
 * Region/account. Use two separately protected stacks, not one ambient provider
 * and never the ordinary application stack.
 *
 * @example Requester stack: peer and outbound route
 * ```typescript
 * const peering = yield* AWS.EC2.VpcPeeringConnection("MigrationPeer", {
 *   requester,
 *   accepter,
 *   autoAccept: true,
 *   tags: { "datapizza:lifecycle": "migration-temporary" },
 * });
 *
 * const outbound = yield* AWS.EC2.Route("MigrationOutbound", {
 *   routeTableId: migrationRouteTableId,
 *   destinationCidrBlock: sourceDatabaseCidr,
 *   vpcPeeringConnectionId: peering.vpcPeeringConnectionId,
 * });
 * ```
 *
 * Deploy this stack with the requester account/Region provider. Export the
 * peering ID as protected orchestration evidence, not a source-controlled
 * physical identifier.
 *
 * @example Accepter stack: return route and narrow source rule
 * ```typescript
 * const inbound = yield* AWS.EC2.Route("MigrationReturn", {
 *   routeTableId: sourceRouteTableId,
 *   destinationCidrBlock: migrationSubnetCidr,
 *   vpcPeeringConnectionId: protectedPeeringId,
 * });
 *
 * const databaseIngress = yield* AWS.EC2.SecurityGroupRule(
 *   "MigrationDatabaseIngress",
 *   {
 *     groupId: existingSourceDatabaseGroupId,
 *     type: "ingress",
 *     ipProtocol: "tcp",
 *     fromPort: 5432,
 *     toPort: 5432,
 *     cidrIpv4: migrationSubnetCidr,
 *     description: Output.interpolate`Temporary path via ${protectedPeeringId}; route ${inbound.destinationCidrBlock}`,
 *     tags: { "datapizza:lifecycle": "migration-temporary" },
 *   },
 * );
 * ```
 *
 * Deploy this stack with the accepter account/Region provider after the
 * requester stack reports the peer active. It owns only the exact route entry
 * and standalone rule, not the existing route table, security group, or other
 * rules. Verify each destination/rule is absent first; never adopt an existing
 * application route or rule. Verify both directions and prove ordinary
 * application/database route tables still lack peer routes. Retire the accepter
 * stack first, then the requester route and peer. Re-run absence checks in both
 * Regions and retain identities/checksums as protected evidence outside source
 * control.
 */
export const VpcPeeringConnection = Resource<VpcPeeringConnection>(
  "AWS.EC2.VpcPeeringConnection",
);

export interface VpcPeeringConnectionClient {
  readonly identity: Omit<VpcPeeringConnectionEndpoint, "vpcId">;
  describeVpcPeeringConnections(
    input: EC2.DescribeVpcPeeringConnectionsRequest,
  ): Effect.Effect<
    EC2.DescribeVpcPeeringConnectionsResult,
    EC2.DescribeVpcPeeringConnectionsError
  >;
  createVpcPeeringConnection(
    input: EC2.CreateVpcPeeringConnectionRequest,
  ): Effect.Effect<
    EC2.CreateVpcPeeringConnectionResult,
    EC2.CreateVpcPeeringConnectionError
  >;
  acceptVpcPeeringConnection(
    input: EC2.AcceptVpcPeeringConnectionRequest,
  ): Effect.Effect<
    EC2.AcceptVpcPeeringConnectionResult,
    EC2.AcceptVpcPeeringConnectionError
  >;
  modifyVpcPeeringConnectionOptions(
    input: EC2.ModifyVpcPeeringConnectionOptionsRequest,
  ): Effect.Effect<
    EC2.ModifyVpcPeeringConnectionOptionsResult,
    EC2.ModifyVpcPeeringConnectionOptionsError
  >;
  createTags(
    input: EC2.CreateTagsRequest,
  ): Effect.Effect<EC2.CreateTagsResponse, EC2.CreateTagsError>;
  deleteTags(
    input: EC2.DeleteTagsRequest,
  ): Effect.Effect<EC2.DeleteTagsResponse, EC2.DeleteTagsError>;
  deleteVpcPeeringConnection(
    input: EC2.DeleteVpcPeeringConnectionRequest,
  ): Effect.Effect<
    EC2.DeleteVpcPeeringConnectionResult,
    EC2.DeleteVpcPeeringConnectionError
  >;
}

export type VpcPeeringConnectionClientResolver<R = never> = (
  identity: VpcPeeringConnectionScope,
) => Effect.Effect<
  VpcPeeringConnectionClient,
  VpcPeeringConnectionClientUnavailable,
  R
>;

type VpcPeeringConnectionScope = Omit<VpcPeeringConnectionEndpoint, "vpcId">;

type VpcPeeringConnectionScopeResolver<R = never> = () => Effect.Effect<
  ReadonlyArray<VpcPeeringConnectionScope>,
  never,
  R
>;

export interface VpcPeeringConnectionProviderOptions {
  /** Credential-free client resolver, primarily for explicit multi-account use. */
  client: VpcPeeringConnectionClientResolver;
  /** Scopes enumerated by `list`; omitted scopes are never searched or deleted. */
  listScopes?: ReadonlyArray<VpcPeeringConnectionScope>;
}

export class VpcPeeringConnectionClientIdentityMismatch extends Data.TaggedError(
  "VpcPeeringConnectionClientIdentityMismatch",
)<{
  requested: Omit<VpcPeeringConnectionEndpoint, "vpcId">;
  actual: Omit<VpcPeeringConnectionEndpoint, "vpcId">;
}> {}

export class VpcPeeringConnectionIdentityConflict extends Data.TaggedError(
  "VpcPeeringConnectionIdentityConflict",
)<{
  requester: VpcPeeringConnectionEndpoint;
  accepter: VpcPeeringConnectionEndpoint;
}> {}

export class VpcPeeringConnectionForeign extends Data.TaggedError(
  "VpcPeeringConnectionForeign",
)<{ vpcPeeringConnectionId: string }> {}

export class VpcPeeringConnectionAdoptionUnsupported extends Data.TaggedError(
  "VpcPeeringConnectionAdoptionUnsupported",
)<{ vpcPeeringConnectionId: string; message: string }> {}

export class VpcPeeringConnectionIdentityDrift extends Data.TaggedError(
  "VpcPeeringConnectionIdentityDrift",
)<{ vpcPeeringConnectionId: string }> {}

export class VpcPeeringConnectionInvalidResponse extends Data.TaggedError(
  "VpcPeeringConnectionInvalidResponse",
)<{ message: string }> {}

export class VpcPeeringConnectionClientUnavailable extends Data.TaggedError(
  "VpcPeeringConnectionClientUnavailable",
)<{ requestedAccountId: string; ambientAccountId: string }> {}

export class VpcPeeringConnectionRequesterScopeUnavailable extends Data.TaggedError(
  "VpcPeeringConnectionRequesterScopeUnavailable",
)<{ accountId: string; region: string }> {}

const defaultClient: VpcPeeringConnectionClientResolver<
  AWSEnvironment | Credentials | HttpClient.HttpClient
> = (identity) =>
  Effect.gen(function* () {
    const environment = yield* AWSEnvironment.current;
    if (identity.accountId !== environment.accountId) {
      return yield* new VpcPeeringConnectionClientUnavailable({
        requestedAccountId: identity.accountId,
        ambientAccountId: environment.accountId,
      });
    }
    const credentials = yield* Credentials;
    const httpClient = yield* HttpClient.HttpClient;
    const provideSdk = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(Credentials, credentials),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
    const inRegion = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      provideSdk(effect).pipe(
        Effect.provideService(Region, Effect.succeed(identity.region)),
      );
    return {
      identity,
      describeVpcPeeringConnections: (
        input: EC2.DescribeVpcPeeringConnectionsRequest,
      ) =>
        inRegion(EC2.describeVpcPeeringConnections(input)).pipe(
          Effect.catchTag("InvalidVpcPeeringConnectionID.NotFound", () =>
            Effect.succeed({ VpcPeeringConnections: [] }),
          ),
        ),
      createVpcPeeringConnection: (
        input: EC2.CreateVpcPeeringConnectionRequest,
      ) => inRegion(EC2.createVpcPeeringConnection(input)),
      acceptVpcPeeringConnection: (
        input: EC2.AcceptVpcPeeringConnectionRequest,
      ) => inRegion(EC2.acceptVpcPeeringConnection(input)),
      modifyVpcPeeringConnectionOptions: (
        input: EC2.ModifyVpcPeeringConnectionOptionsRequest,
      ) => inRegion(EC2.modifyVpcPeeringConnectionOptions(input)),
      createTags: (input: EC2.CreateTagsRequest) =>
        inRegion(EC2.createTags(input)),
      deleteTags: (input: EC2.DeleteTagsRequest) =>
        inRegion(EC2.deleteTags(input)),
      deleteVpcPeeringConnection: (
        input: EC2.DeleteVpcPeeringConnectionRequest,
      ) =>
        inRegion(EC2.deleteVpcPeeringConnection(input)).pipe(
          Effect.catchTag("InvalidVpcPeeringConnectionID.NotFound", () =>
            Effect.succeed({ Return: false }),
          ),
        ),
    };
  });

const defaultListScopes: VpcPeeringConnectionScopeResolver<AWSEnvironment> =
  Effect.fn(function* () {
    const environment = yield* AWSEnvironment.current;
    return [
      {
        accountId: environment.accountId,
        region: environment.region,
      },
    ];
  });

export const VpcPeeringConnectionProvider = () =>
  makeVpcPeeringConnectionProvider({
    client: defaultClient,
    listScopes: defaultListScopes,
    requireListedRequesterScope: true,
  });

export const VpcPeeringConnectionProviderWithClients = (
  options: VpcPeeringConnectionProviderOptions,
) =>
  makeVpcPeeringConnectionProvider({
    client: options.client,
    listScopes: () => Effect.succeed(options.listScopes ?? []),
    requireListedRequesterScope: false,
  });

const makeVpcPeeringConnectionProvider = <ClientR, ScopeR>(options: {
  client: VpcPeeringConnectionClientResolver<ClientR>;
  listScopes: VpcPeeringConnectionScopeResolver<ScopeR>;
  requireListedRequesterScope: boolean;
}) =>
  Provider.effect(
    VpcPeeringConnection,
    Effect.gen(function* () {
      const resolveClient = Effect.fn(function* (
        endpoint: VpcPeeringConnectionEndpoint,
      ) {
        const requested = endpointScope(endpoint);
        const client = yield* options.client(requested);
        if (!sameScope(client.identity, requested)) {
          return yield* new VpcPeeringConnectionClientIdentityMismatch({
            requested,
            actual: client.identity,
          });
        }
        return client;
      });

      return {
        stables: ["vpcPeeringConnectionId", "requester", "accepter"],
        diff: Effect.fn(function* ({ news, olds, output }) {
          if (!isResolved(news)) return;
          if (
            endpointChanged(olds.requester, news.requester) ||
            endpointChanged(olds.accepter, news.accepter) ||
            isTerminalStatus(output?.status)
          ) {
            return { action: "replace" } satisfies Diff;
          }
          if (
            output?.status === "pending" ||
            output?.statusCode === "pending-acceptance" ||
            optionAttributesChanged(
              output?.requesterOptions,
              news.requesterOptions,
            ) ||
            optionAttributesChanged(
              output?.accepterOptions,
              news.accepterOptions,
            )
          ) {
            return { action: "update" } satisfies Diff;
          }
        }),
        read: Effect.fn(function* ({ id, olds, output }) {
          const requesterClient = yield* resolveClient(olds.requester);
          const internalTags = yield* createInternalTags(id);
          let observed: EC2.VpcPeeringConnection | undefined;

          if (output?.vpcPeeringConnectionId) {
            observed = yield* describeById(
              requesterClient,
              output.vpcPeeringConnectionId,
            );
            if (observed && !hasExactIdentity(observed, olds)) {
              return yield* new VpcPeeringConnectionIdentityDrift({
                vpcPeeringConnectionId: output.vpcPeeringConnectionId,
              });
            }
          }
          if (!observed) {
            const matches = yield* findExactConnections(requesterClient, olds);
            if (matches.length > 1) {
              return yield* new VpcPeeringConnectionIdentityConflict({
                requester: olds.requester,
                accepter: olds.accepter,
              });
            }
            observed = matches[0];
          }

          if (!observed) return undefined;
          const attrs = yield* toAttributes(
            observed,
            undefined,
            endpointRegions(olds),
          );
          if (hasTags(internalTags, ownedTags(observed.Tags))) return attrs;
          return yield* adoptionUnsupported(attrs.vpcPeeringConnectionId);
        }),
        list: () =>
          Effect.gen(function* () {
            const listed = yield* Effect.forEach(
              yield* options.listScopes(),
              Effect.fn(function* (scope) {
                const client = yield* options.client(scope);
                if (!sameScope(client.identity, scope)) {
                  return yield* new VpcPeeringConnectionClientIdentityMismatch({
                    requested: scope,
                    actual: client.identity,
                  });
                }
                return (yield* describeAll(client)).map((connection) => ({
                  connection,
                  scope,
                }));
              }),
            );
            const owned = listed
              .flat()
              .filter(
                ({ connection }) =>
                  hasInternalOwnershipTags(connection.Tags) &&
                  !isTerminalCode(connection.Status?.Code),
              );
            return yield* Effect.forEach(owned, ({ connection, scope }) =>
              toAttributes(connection, undefined, {
                requester: scope.region,
                accepter: connection.AccepterVpcInfo?.Region ?? scope.region,
              }),
            );
          }),
        reconcile: Effect.fn(function* ({ id, news, output, session }) {
          if (
            options.requireListedRequesterScope &&
            !(yield* options.listScopes()).some((scope) =>
              sameScope(scope, news.requester),
            )
          ) {
            return yield* new VpcPeeringConnectionRequesterScopeUnavailable({
              accountId: news.requester.accountId,
              region: news.requester.region,
            });
          }
          if (output && Unowned.is(output)) {
            return yield* adoptionUnsupported(output.vpcPeeringConnectionId);
          }
          const requesterClient = yield* resolveClient(news.requester);
          const internalTags = yield* createInternalTags(id);
          const desiredTags = {
            Name: id,
            ...news.tags,
            ...internalTags,
          };

          let observed: EC2.VpcPeeringConnection | undefined;
          let createdByAlchemy = false;
          if (output?.vpcPeeringConnectionId) {
            observed = yield* describeById(
              requesterClient,
              output.vpcPeeringConnectionId,
            );
            if (observed && !hasExactIdentity(observed, news)) {
              return yield* new VpcPeeringConnectionIdentityDrift({
                vpcPeeringConnectionId: output.vpcPeeringConnectionId,
              });
            }
          }

          if (!observed) {
            const matches = yield* findExactConnections(requesterClient, news);
            if (matches.length > 1) {
              return yield* new VpcPeeringConnectionIdentityConflict({
                requester: news.requester,
                accepter: news.accepter,
              });
            }
            observed = matches[0];
          }

          if (!observed) {
            const createResult = yield* Effect.result(
              requesterClient.createVpcPeeringConnection({
                VpcId: news.requester.vpcId,
                PeerVpcId: news.accepter.vpcId,
                PeerOwnerId: news.accepter.accountId,
                PeerRegion: news.accepter.region,
                TagSpecifications: [
                  {
                    ResourceType: "vpc-peering-connection",
                    Tags: createTagsList(desiredTags),
                  },
                ],
                DryRun: false,
              }),
            );
            if (Result.isSuccess(createResult)) {
              observed = createResult.success.VpcPeeringConnection;
              createdByAlchemy = true;
            } else {
              const matches = yield* findExactConnections(
                requesterClient,
                news,
              );
              if (matches.length === 1) {
                observed = matches[0];
              } else if (matches.length > 1) {
                return yield* new VpcPeeringConnectionIdentityConflict({
                  requester: news.requester,
                  accepter: news.accepter,
                });
              } else {
                return yield* Effect.fail(createResult.failure);
              }
            }
            if (!observed?.VpcPeeringConnectionId) {
              return yield* new VpcPeeringConnectionInvalidResponse({
                message: "CreateVpcPeeringConnection returned no connection id",
              });
            }
            yield* session.note(
              `VPC peering connection ${createdByAlchemy ? "created" : "recovered"}: ${observed.VpcPeeringConnectionId}`,
            );
          }

          if (
            !createdByAlchemy &&
            !hasTags(internalTags, ownedTags(observed.Tags))
          ) {
            return yield* adoptionUnsupported(
              observed.VpcPeeringConnectionId ?? "unknown",
            );
          }

          const connectionId = yield* getConnectionId(observed);
          const revalidateOwned = Effect.fn(function* () {
            const current = yield* describeById(requesterClient, connectionId);
            if (
              !current ||
              !hasExactIdentity(current, news) ||
              !hasTags(internalTags, ownedTags(current.Tags))
            ) {
              return yield* new VpcPeeringConnectionForeign({
                vpcPeeringConnectionId: connectionId,
              });
            }
            return current;
          });
          const observedTags = tagsToRecord(observed.Tags);
          const { removed, upsert } = diffTags(observedTags, desiredTags);
          if (removed.length > 0) {
            yield* requesterClient.deleteTags({
              Resources: [connectionId],
              Tags: removed.map((Key) => ({ Key })),
              DryRun: false,
            });
          }
          if (upsert.length > 0) {
            yield* requesterClient.createTags({
              Resources: [connectionId],
              Tags: upsert,
              DryRun: false,
            });
          }

          observed =
            (yield* describeById(requesterClient, connectionId)) ?? observed;
          if (!hasTags(internalTags, ownedTags(observed.Tags))) {
            return yield* new VpcPeeringConnectionForeign({
              vpcPeeringConnectionId: connectionId,
            });
          }
          if (news.autoAccept) {
            observed = yield* observeUntil(
              requesterClient,
              connectionId,
              (status) =>
                status === "pending-acceptance" || status === "active",
              "waiting for acceptance",
            );
            if (!hasTags(internalTags, ownedTags(observed.Tags))) {
              return yield* new VpcPeeringConnectionForeign({
                vpcPeeringConnectionId: connectionId,
              });
            }
          }
          if (
            news.autoAccept &&
            observed.Status?.Code === "pending-acceptance"
          ) {
            const accepterClient = yield* resolveClient(news.accepter);
            yield* accepterClient.acceptVpcPeeringConnection({
              VpcPeeringConnectionId: connectionId,
              DryRun: false,
            });
            yield* session.note(
              `VPC peering connection accepted: ${connectionId}`,
            );
            observed = yield* observeUntil(
              requesterClient,
              connectionId,
              (status) => status === "active",
              "waiting for activation",
            );
            if (!hasTags(internalTags, ownedTags(observed.Tags))) {
              return yield* new VpcPeeringConnectionForeign({
                vpcPeeringConnectionId: connectionId,
              });
            }
          }

          if (observed.Status?.Code === "active") {
            const requesterOptions = news.requesterOptions;
            if (
              optionChanged(
                observed.RequesterVpcInfo?.PeeringOptions,
                requesterOptions,
              )
            ) {
              observed = yield* revalidateOwned();
              yield* requesterClient.modifyVpcPeeringConnectionOptions({
                VpcPeeringConnectionId: connectionId,
                RequesterPeeringConnectionOptions:
                  toSdkOptions(requesterOptions),
                DryRun: false,
              });
            }
            const accepterOptions = news.accepterOptions;
            if (
              optionChanged(
                observed.AccepterVpcInfo?.PeeringOptions,
                accepterOptions,
              )
            ) {
              observed = yield* revalidateOwned();
              const accepterClient = yield* resolveClient(news.accepter);
              yield* accepterClient.modifyVpcPeeringConnectionOptions({
                VpcPeeringConnectionId: connectionId,
                AccepterPeeringConnectionOptions: toSdkOptions(accepterOptions),
                DryRun: false,
              });
            }
          }

          const final = yield* revalidateOwned();
          if (!hasExactIdentity(final, news)) {
            return yield* new VpcPeeringConnectionIdentityDrift({
              vpcPeeringConnectionId: connectionId,
            });
          }
          return yield* toAttributes(final, undefined, endpointRegions(news));
        }),
        delete: Effect.fn(function* ({ id, instanceId, output, session }) {
          const requesterClient = yield* resolveClient(output.requester);
          const observed = yield* describeById(
            requesterClient,
            output.vpcPeeringConnectionId,
          );
          if (!observed || isDeleteCompleteCode(observed.Status?.Code)) return;
          const sameRegion = output.requester.region === output.accepter.region;
          if (
            !infoMatches(
              observed.RequesterVpcInfo,
              output.requester,
              sameRegion,
            ) ||
            !infoMatches(observed.AccepterVpcInfo, output.accepter, sameRegion)
          ) {
            return yield* new VpcPeeringConnectionIdentityDrift({
              vpcPeeringConnectionId: output.vpcPeeringConnectionId,
            });
          }
          const listedOwnership = ownershipTags(output.tags);
          const expectedOwnership =
            instanceId === "" ? listedOwnership : yield* createInternalTags(id);
          if (
            expectedOwnership === undefined ||
            !hasRecordTags(expectedOwnership, output.tags) ||
            !hasTags(expectedOwnership, ownedTags(observed.Tags))
          ) {
            return yield* new VpcPeeringConnectionForeign({
              vpcPeeringConnectionId: output.vpcPeeringConnectionId,
            });
          }
          if (observed.Status?.Code !== "deleting") {
            yield* requesterClient
              .deleteVpcPeeringConnection({
                VpcPeeringConnectionId: output.vpcPeeringConnectionId,
                DryRun: false,
              })
              .pipe(
                Effect.catchTag("InvalidVpcPeeringConnectionID.NotFound", () =>
                  Effect.succeed({ Return: false }),
                ),
              );
          }
          const accepterResult = yield* Effect.result(
            resolveClient(output.accepter),
          );
          const deleteClients =
            Result.isSuccess(accepterResult) &&
            !sameScope(
              requesterClient.identity,
              accepterResult.success.identity,
            )
              ? [requesterClient, accepterResult.success]
              : [requesterClient];
          yield* Effect.forEach(
            deleteClients,
            (client) => waitForDeleted(client, output.vpcPeeringConnectionId),
            { concurrency: "unbounded" },
          );
          yield* session.note(
            `VPC peering connection deleted: ${output.vpcPeeringConnectionId}`,
          );
        }),
      };
    }),
  );

const endpointScope = (
  endpoint: VpcPeeringConnectionEndpoint,
): Omit<VpcPeeringConnectionEndpoint, "vpcId"> => ({
  accountId: endpoint.accountId,
  region: endpoint.region,
});

const sameScope = (
  left: Omit<VpcPeeringConnectionEndpoint, "vpcId">,
  right: Omit<VpcPeeringConnectionEndpoint, "vpcId">,
): boolean =>
  left.accountId === right.accountId && left.region === right.region;

const describeById = (
  client: VpcPeeringConnectionClient,
  connectionId: string,
) =>
  client
    .describeVpcPeeringConnections({
      VpcPeeringConnectionIds: [connectionId],
      DryRun: false,
    })
    .pipe(
      Effect.map((result) => result.VpcPeeringConnections?.[0]),
      Effect.catchTag("InvalidVpcPeeringConnectionID.NotFound", () =>
        Effect.succeed(undefined),
      ),
    );

const describeAll = (client: VpcPeeringConnectionClient) =>
  Effect.gen(function* () {
    const connections: EC2.VpcPeeringConnection[] = [];
    const seenTokens = new Set<string>();
    let nextToken: string | undefined;
    do {
      const page = yield* client.describeVpcPeeringConnections({
        NextToken: nextToken,
        DryRun: false,
      });
      connections.push(...(page.VpcPeeringConnections ?? []));
      nextToken = page.NextToken;
      if (nextToken && seenTokens.has(nextToken)) {
        return yield* new VpcPeeringConnectionInvalidResponse({
          message: `DescribeVpcPeeringConnections repeated token ${nextToken}`,
        });
      }
      if (nextToken) seenTokens.add(nextToken);
    } while (nextToken);
    return connections;
  });

class VpcPeeringConnectionTransitionPending extends Data.TaggedError(
  "VpcPeeringConnectionTransitionPending",
)<{ connectionId: string; status?: string; operation: string }> {}

const observeUntil = (
  client: VpcPeeringConnectionClient,
  connectionId: string,
  ready: (
    status: EC2.VpcPeeringConnectionStateReasonCode | undefined,
  ) => boolean,
  operation: string,
) =>
  Effect.gen(function* () {
    const observed = yield* describeById(client, connectionId);
    if (!observed) {
      return yield* new VpcPeeringConnectionTransitionPending({
        connectionId,
        operation,
      });
    }
    if (ready(observed.Status?.Code)) return observed;
    if (isTerminalCode(observed.Status?.Code)) return observed;
    return yield* new VpcPeeringConnectionTransitionPending({
      connectionId,
      status: observed.Status?.Code,
      operation,
    });
  }).pipe(
    Effect.retry({
      while: (error) => error instanceof VpcPeeringConnectionTransitionPending,
      schedule: Schedule.max([Schedule.fixed("1 second"), Schedule.recurs(8)]),
    }),
  );

const waitForDeleted = (
  client: VpcPeeringConnectionClient,
  connectionId: string,
) =>
  Effect.gen(function* () {
    const observed = yield* describeById(client, connectionId);
    if (!observed || observed.Status?.Code === "deleted") return;
    return yield* new VpcPeeringConnectionTransitionPending({
      connectionId,
      status: observed.Status?.Code,
      operation: "waiting for deletion",
    });
  }).pipe(
    Effect.retry({
      while: (error) => error instanceof VpcPeeringConnectionTransitionPending,
      schedule: Schedule.max([Schedule.fixed("1 second"), Schedule.recurs(8)]),
    }),
  );

const hasExactIdentity = (
  connection: EC2.VpcPeeringConnection,
  props: VpcPeeringConnectionProps,
): boolean => {
  const sameRegion = props.requester.region === props.accepter.region;
  return (
    infoMatches(connection.RequesterVpcInfo, props.requester, sameRegion) &&
    infoMatches(connection.AccepterVpcInfo, props.accepter, sameRegion)
  );
};

const findExactConnections = (
  client: VpcPeeringConnectionClient,
  props: VpcPeeringConnectionProps,
) =>
  describeAll(client).pipe(
    Effect.map((connections) =>
      connections.filter(
        (connection) =>
          hasExactIdentity(connection, props) &&
          !isTerminalCode(connection.Status?.Code),
      ),
    ),
  );

const infoMatches = (
  info: EC2.VpcPeeringConnectionVpcInfo | undefined,
  endpoint: VpcPeeringConnectionEndpoint,
  allowMissingRegion: boolean,
): boolean =>
  info?.OwnerId === endpoint.accountId &&
  (info.Region === endpoint.region ||
    (allowMissingRegion && info.Region === undefined)) &&
  info.VpcId === endpoint.vpcId;

const getConnectionId = (
  connection: EC2.VpcPeeringConnection,
): Effect.Effect<
  VpcPeeringConnectionId,
  VpcPeeringConnectionInvalidResponse
> => {
  if (!connection.VpcPeeringConnectionId) {
    return Effect.fail(
      new VpcPeeringConnectionInvalidResponse({
        message: "VpcPeeringConnection has no id",
      }),
    );
  }
  if (!isVpcPeeringConnectionId(connection.VpcPeeringConnectionId)) {
    return Effect.fail(
      new VpcPeeringConnectionInvalidResponse({
        message: `Invalid VPC peering connection id: ${connection.VpcPeeringConnectionId}`,
      }),
    );
  }
  return Effect.succeed(connection.VpcPeeringConnectionId);
};

const isVpcPeeringConnectionId = (
  value: string,
): value is VpcPeeringConnectionId => /^pcx-[A-Za-z0-9]+$/.test(value);

const isVpcId = (value: string): value is VpcId =>
  /^vpc-[A-Za-z0-9]+$/.test(value);

interface OwnedTag {
  Key: string;
  Value: string;
}

const ownedTags = (tags: EC2.Tag[] | undefined): OwnedTag[] =>
  (tags ?? []).filter(
    (tag): tag is OwnedTag => tag.Key !== undefined && tag.Value !== undefined,
  );

const tagsToRecord = (tags: EC2.Tag[] | undefined): Record<string, string> =>
  Object.fromEntries(ownedTags(tags).map((tag) => [tag.Key, tag.Value]));

const hasRecordTags = (
  expected: Record<string, string>,
  actual: Record<string, string>,
): boolean =>
  Object.entries(expected).every(([key, value]) => actual[key] === value);

const ownershipTags = (tags: Record<string, string>) => {
  const stack = tags["alchemy::stack"];
  const stage = tags["alchemy::stage"];
  const id = tags["alchemy::id"];
  return stack === undefined || stage === undefined || id === undefined
    ? undefined
    : {
        "alchemy::stack": stack,
        "alchemy::stage": stage,
        "alchemy::id": id,
      };
};

const adoptionUnsupported = (vpcPeeringConnectionId: string) =>
  new VpcPeeringConnectionAdoptionUnsupported({
    vpcPeeringConnectionId,
    message:
      "Foreign VPC peering connections cannot be adopted; recreate or import the connection with matching Alchemy ownership tags",
  });

const hasInternalOwnershipTags = (tags: EC2.Tag[] | undefined): boolean => {
  const record = tagsToRecord(tags);
  return (
    record["alchemy::stack"] !== undefined &&
    record["alchemy::stage"] !== undefined &&
    record["alchemy::id"] !== undefined
  );
};

const toOptions = (
  options: EC2.VpcPeeringConnectionOptionsDescription | undefined,
): VpcPeeringConnectionOptions | undefined =>
  options
    ? {
        allowDnsResolutionFromRemoteVpc:
          options.AllowDnsResolutionFromRemoteVpc,
      }
    : undefined;

const toSdkOptions = (
  options: VpcPeeringConnectionOptions | undefined,
): EC2.PeeringConnectionOptionsRequest => ({
  AllowDnsResolutionFromRemoteVpc:
    options?.allowDnsResolutionFromRemoteVpc ?? false,
});

const optionChanged = (
  observed: EC2.VpcPeeringConnectionOptionsDescription | undefined,
  desired: VpcPeeringConnectionOptions | undefined,
): boolean =>
  (observed?.AllowDnsResolutionFromRemoteVpc ?? false) !==
  (desired?.allowDnsResolutionFromRemoteVpc ?? false);

const optionAttributesChanged = (
  observed: VpcPeeringConnectionOptions | undefined,
  desired: VpcPeeringConnectionOptions | undefined,
): boolean =>
  (observed?.allowDnsResolutionFromRemoteVpc ?? false) !==
  (desired?.allowDnsResolutionFromRemoteVpc ?? false);

const toAttributes = Effect.fn(function* (
  connection: EC2.VpcPeeringConnection,
  status?: VpcPeeringConnectionStatus,
  fallbackRegions?: { requester: RegionID; accepter: RegionID },
) {
  const statusCode = connection.Status?.Code;
  if (!statusCode) {
    return yield* new VpcPeeringConnectionInvalidResponse({
      message: "VpcPeeringConnection has no status",
    });
  }
  const requester = connection.RequesterVpcInfo;
  const sameRegion = fallbackRegions?.requester === fallbackRegions?.accepter;
  const requesterRegion =
    requester?.Region ?? (sameRegion ? fallbackRegions?.requester : undefined);
  if (
    !requester?.OwnerId ||
    !requesterRegion ||
    !requester.VpcId ||
    !isVpcId(requester.VpcId)
  ) {
    return yield* new VpcPeeringConnectionInvalidResponse({
      message: "VpcPeeringConnection requester identity is incomplete",
    });
  }
  const accepter = connection.AccepterVpcInfo;
  const accepterRegion =
    accepter?.Region ?? (sameRegion ? fallbackRegions?.accepter : undefined);
  if (
    !accepter?.OwnerId ||
    !accepterRegion ||
    !accepter.VpcId ||
    !isVpcId(accepter.VpcId)
  ) {
    return yield* new VpcPeeringConnectionInvalidResponse({
      message: "VpcPeeringConnection accepter identity is incomplete",
    });
  }
  const attrs: VpcPeeringConnectionAttributes = {
    vpcPeeringConnectionId: yield* getConnectionId(connection),
    requester: {
      accountId: requester.OwnerId,
      region: requesterRegion,
      vpcId: requester.VpcId,
    },
    accepter: {
      accountId: accepter.OwnerId,
      region: accepterRegion,
      vpcId: accepter.VpcId,
    },
    status: status ?? normalizeStatus(statusCode),
    statusCode,
    statusMessage: connection.Status?.Message,
    expirationTime: connection.ExpirationTime,
    requesterOptions: toOptions(connection.RequesterVpcInfo?.PeeringOptions),
    accepterOptions: toOptions(connection.AccepterVpcInfo?.PeeringOptions),
    tags: tagsToRecord(connection.Tags),
  };
  return attrs;
});

const endpointRegions = (props: VpcPeeringConnectionProps) => ({
  requester: props.requester.region,
  accepter: props.accepter.region,
});

const normalizeStatus = (
  status: EC2.VpcPeeringConnectionStateReasonCode,
): VpcPeeringConnectionStatus => {
  switch (status) {
    case "active":
      return "active";
    case "rejected":
      return "rejected";
    case "expired":
      return "expired";
    case "failed":
      return "failed";
    case "deleted":
    case "deleting":
      return "deleted";
    default:
      return "pending";
  }
};

const isTerminalCode = (
  status: EC2.VpcPeeringConnectionStateReasonCode | undefined,
): boolean =>
  status === "rejected" ||
  status === "deleted" ||
  status === "deleting" ||
  status === "expired" ||
  status === "failed";

const isDeleteCompleteCode = (
  status: EC2.VpcPeeringConnectionStateReasonCode | undefined,
): boolean =>
  status === "rejected" ||
  status === "deleted" ||
  status === "expired" ||
  status === "failed";

const endpointChanged = (
  oldEndpoint: VpcPeeringConnectionEndpoint,
  newEndpoint: VpcPeeringConnectionEndpoint,
): boolean =>
  oldEndpoint.accountId !== newEndpoint.accountId ||
  oldEndpoint.region !== newEndpoint.region ||
  oldEndpoint.vpcId !== newEndpoint.vpcId;

const isTerminalStatus = (
  status: VpcPeeringConnectionStatus | undefined,
): boolean =>
  status === "rejected" ||
  status === "deleted" ||
  status === "expired" ||
  status === "failed";
