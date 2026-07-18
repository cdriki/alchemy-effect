import * as ec2 from "@distilled.cloud/aws/ec2";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { Unowned } from "../../AdoptPolicy.ts";
import type { ScopedPlanStatusSession } from "../../Cli/Cli.ts";
import { deepEqual, isResolved } from "../../Diff.ts";
import * as Provider from "../../Provider.ts";
import { ReadIdentityUnavailable } from "../../Provider.ts";
import { Resource } from "../../Resource.ts";
import {
  createInternalTags,
  createTagsList,
  diffTags,
  hasTags,
} from "../../Tags.ts";
import type { AccountID } from "../Environment.ts";
import { AWSEnvironment } from "../Environment.ts";
import type { Providers } from "../Providers.ts";
import type { RegionID } from "../Region.ts";

export type VpcFlowLogId = `fl-${string}`;
export type VpcFlowLogArn =
  `arn:aws:ec2:${RegionID}:${AccountID}:vpc-flow-log/${VpcFlowLogId}`;

/** AWS resource scope monitored by a VPC flow log. */
export type VpcFlowLogResourceType =
  | "VPC"
  | "Subnet"
  | "NetworkInterface"
  | "TransitGateway"
  | "TransitGatewayAttachment"
  | "RegionalNatGateway";

/** Traffic selection recorded by the flow log. */
export type VpcFlowLogTrafficType = "ACCEPT" | "REJECT" | "ALL";

/** Supported VPC flow-log destinations. */
export type VpcFlowLogDestinationType =
  | "cloud-watch-logs"
  | "s3"
  | "kinesis-data-firehose";

/** S3 delivery layout options. */
export interface VpcFlowLogDestinationOptions {
  /** Output file format. @default "plain-text" */
  fileFormat?: "plain-text" | "parquet";
  /** Whether to use Hive-compatible S3 partition prefixes. @default false */
  hiveCompatiblePartitions?: boolean;
  /** Whether to partition S3 output hourly. @default false */
  perHourPartition?: boolean;
}

/** Resource tags copied into custom flow-log fields. */
export interface VpcFlowLogTagFieldSpecification {
  /** Resource whose tags are recorded. */
  resourceType: "network-interface" | "instance" | "auto-scaling-group";
  /** One or two tag keys referenced by the custom log format. */
  tagKeys: string[];
}

export interface VpcFlowLogProps {
  /** ID of the VPC, subnet, network interface, transit gateway, attachment, or regional NAT gateway to monitor. */
  resourceId: string;
  /** Explicit AWS resource scope represented by {@link resourceId}. */
  resourceType: VpcFlowLogResourceType;
  /** Traffic to capture. Omit only for transit gateway and transit gateway attachment flow logs. */
  trafficType?: VpcFlowLogTrafficType;
  /** Destination service for the records. */
  logDestinationType: VpcFlowLogDestinationType;
  /** ARN of the CloudWatch Logs log group, S3 bucket/prefix, or Firehose delivery stream. */
  logDestinationArn: string;
  /** Source-account IAM role used for CloudWatch Logs delivery and cross-account Firehose delivery. */
  deliverLogsPermissionArn?: string;
  /** Cross-account IAM role used by cross-account delivery. */
  deliverCrossAccountRoleArn?: string;
  /** Space-separated flow-log record format using `${field-id}` expressions. */
  logFormat?: string;
  /** Maximum aggregation interval in seconds. Transit gateway scopes require 60. @default 600 */
  maxAggregationInterval?: 60 | 600;
  /** S3 file and partition layout. Valid only for S3 destinations. */
  destinationOptions?: VpcFlowLogDestinationOptions;
  /** Tag fields referenced by a custom log format. */
  tagFieldSpecifications?: VpcFlowLogTagFieldSpecification[];
  /** Tags assigned to the flow log, merged with Alchemy ownership tags. */
  tags?: Record<string, string>;
}

export interface VpcFlowLog extends Resource<
  "AWS.EC2.VpcFlowLog",
  VpcFlowLogProps,
  {
    /** AWS-generated flow-log ID. */
    flowLogId: VpcFlowLogId;
    /** ARN of the flow log. */
    flowLogArn: VpcFlowLogArn;
    /** Monitored resource ID. */
    resourceId: string;
    /** Monitored resource scope. */
    resourceType: VpcFlowLogResourceType;
    /** Captured traffic selection. */
    trafficType?: VpcFlowLogTrafficType;
    /** Destination service. */
    logDestinationType: VpcFlowLogDestinationType;
    /** Destination ARN. */
    logDestinationArn: string;
    /** Source-account delivery role ARN. */
    deliverLogsPermissionArn?: string;
    /** Cross-account delivery role ARN. */
    deliverCrossAccountRoleArn?: string;
    /** Flow-log record format. */
    logFormat?: string;
    /** Maximum aggregation interval in seconds. */
    maxAggregationInterval: number;
    /** S3 destination layout. */
    destinationOptions?: VpcFlowLogDestinationOptions;
    /** Custom tag-field definitions. */
    tagFieldSpecifications?: VpcFlowLogTagFieldSpecification[];
    /** AWS flow-log lifecycle status. */
    flowLogStatus?: string;
    /** Delivery status reported by AWS. */
    deliverLogsStatus?: string;
    /** Delivery failure reported by AWS. */
    deliverLogsErrorMessage?: string;
    /** Flow-log creation time. */
    creationTime?: Date;
    /** Observed tags, including Alchemy ownership tags. */
    tags: Record<string, string>;
  },
  never,
  Providers
> {}

/**
 * Captures IP traffic metadata for a VPC, subnet, network interface, transit
 * gateway, transit gateway attachment, or regional NAT gateway.
 *
 * Destination resources and delivery IAM roles are passed explicitly and stay
 * independently owned. Every configuration field except `tags` is immutable;
 * changing one replaces the flow log.
 *
 * @resource
 * @section CloudWatch Logs
 * @example VPC flow log delivered to CloudWatch Logs
 * ```typescript
 * const flowLog = yield* AWS.EC2.VpcFlowLog("VpcFlowLog", {
 *   resourceId: vpc.vpcId,
 *   resourceType: "VPC",
 *   trafficType: "ALL",
 *   logDestinationType: "cloud-watch-logs",
 *   logDestinationArn: logGroup.logGroupArn,
 *   deliverLogsPermissionArn: deliveryRole.roleArn,
 *   maxAggregationInterval: 60,
 * });
 * ```
 *
 * @section Amazon S3
 * @example Parquet flow logs in S3
 * ```typescript
 * const flowLog = yield* AWS.EC2.VpcFlowLog("VpcFlowLog", {
 *   resourceId: vpc.vpcId,
 *   resourceType: "VPC",
 *   trafficType: "ALL",
 *   logDestinationType: "s3",
 *   logDestinationArn: bucket.bucketArn,
 *   destinationOptions: {
 *     fileFormat: "parquet",
 *     hiveCompatiblePartitions: true,
 *     perHourPartition: true,
 *   },
 * });
 * ```
 */
export const VpcFlowLog = Resource<VpcFlowLog>("AWS.EC2.VpcFlowLog");

type DescribeRequirements = Effect.Services<
  ReturnType<typeof ec2.describeFlowLogs>
>;
type CreateRequirements = Effect.Services<
  ReturnType<typeof ec2.createFlowLogs>
>;
type DeleteRequirements = Effect.Services<
  ReturnType<typeof ec2.deleteFlowLogs>
>;
type TagRequirements = Effect.Services<ReturnType<typeof ec2.createTags>>;
type UntagRequirements = Effect.Services<ReturnType<typeof ec2.deleteTags>>;
type LiveRequirements =
  | DescribeRequirements
  | CreateRequirements
  | DeleteRequirements
  | TagRequirements
  | UntagRequirements;

/** Injectable EC2 operation boundary used by the VPC flow-log provider. */
export interface VpcFlowLogClient<Requirements = never> {
  describeFlowLogs: (
    input: ec2.DescribeFlowLogsRequest,
  ) => Effect.Effect<
    ec2.DescribeFlowLogsResult,
    ec2.DescribeFlowLogsError | ec2.InvalidFlowLogIdNotFound,
    Requirements
  >;
  createFlowLogs: (
    input: ec2.CreateFlowLogsRequest,
  ) => Effect.Effect<
    ec2.CreateFlowLogsResult,
    ec2.CreateFlowLogsError,
    Requirements
  >;
  deleteFlowLogs: (
    input: ec2.DeleteFlowLogsRequest,
  ) => Effect.Effect<
    ec2.DeleteFlowLogsResult,
    ec2.DeleteFlowLogsError,
    Requirements
  >;
  createTags: (
    input: ec2.CreateTagsRequest,
  ) => Effect.Effect<ec2.CreateTagsResponse, ec2.CreateTagsError, Requirements>;
  deleteTags: (
    input: ec2.DeleteTagsRequest,
  ) => Effect.Effect<ec2.DeleteTagsResponse, ec2.DeleteTagsError, Requirements>;
}

const liveClient: VpcFlowLogClient<LiveRequirements> = {
  describeFlowLogs: ec2.describeFlowLogs,
  createFlowLogs: ec2.createFlowLogs,
  deleteFlowLogs: ec2.deleteFlowLogs,
  createTags: ec2.createTags,
  deleteTags: ec2.deleteTags,
};

export class VpcFlowLogOperationFailed extends Data.TaggedError(
  "VpcFlowLogOperationFailed",
)<{
  operation: "create" | "delete";
  failures: ReadonlyArray<{
    resourceId?: string;
    code?: string;
    message?: string;
  }>;
}> {}

export class VpcFlowLogConflict extends Data.TaggedError("VpcFlowLogConflict")<{
  flowLogId: string;
  resourceId: string;
}> {}

export class VpcFlowLogImmutableDrift extends Data.TaggedError(
  "VpcFlowLogImmutableDrift",
)<{
  flowLogId: string;
}> {}

export class VpcFlowLogOwnershipMismatch extends Data.TaggedError(
  "VpcFlowLogOwnershipMismatch",
)<{
  flowLogId: string;
}> {}

export class VpcFlowLogValidationError extends Data.TaggedError(
  "VpcFlowLogValidationError",
)<{
  message: string;
}> {}

class VpcFlowLogNotVisible extends Data.TaggedError("VpcFlowLogNotVisible")<{
  flowLogId: string;
}> {}

class VpcFlowLogStillExists extends Data.TaggedError("VpcFlowLogStillExists")<{
  flowLogId: string;
}> {}

class VpcFlowLogTagsStale extends Data.TaggedError("VpcFlowLogTagsStale")<{
  flowLogId: string;
}> {}

class VpcFlowLogPaginationLoop extends Data.TaggedError(
  "VpcFlowLogPaginationLoop",
)<{
  nextToken: string;
}> {}

const observedTags = (flowLog: ec2.FlowLog): Record<string, string> =>
  Object.fromEntries(
    (flowLog.Tags ?? []).flatMap((tag) =>
      tag.Key === undefined || tag.Value === undefined
        ? []
        : [[tag.Key, tag.Value]],
    ),
  );

const generationTag = "alchemy::instance-id";

const hasOwnershipTags = (tags: Record<string, string>) =>
  tags["alchemy::stack"] !== undefined &&
  tags["alchemy::stage"] !== undefined &&
  tags["alchemy::id"] !== undefined;

const destinationOptionsFromProps = (
  options: VpcFlowLogDestinationOptions | undefined,
): ec2.DestinationOptionsRequest | undefined =>
  options === undefined
    ? undefined
    : {
        FileFormat: options.fileFormat,
        HiveCompatiblePartitions: options.hiveCompatiblePartitions,
        PerHourPartition: options.perHourPartition,
      };

const tagFieldsFromProps = (
  fields: VpcFlowLogTagFieldSpecification[] | undefined,
): ec2.TagFieldSpecificationRequest[] | undefined =>
  fields?.map((field) => ({
    ResourceType: field.resourceType,
    TagKeys: field.tagKeys,
  }));

const destinationOptionsFromFlowLog = (
  options: ec2.DestinationOptionsResponse | undefined,
): VpcFlowLogDestinationOptions | undefined =>
  options === undefined
    ? undefined
    : {
        fileFormat: options.FileFormat as
          | VpcFlowLogDestinationOptions["fileFormat"]
          | undefined,
        hiveCompatiblePartitions: options.HiveCompatiblePartitions,
        perHourPartition: options.PerHourPartition,
      };

const tagFieldsFromFlowLog = (
  fields: ec2.TagFieldSpecificationResponse[] | undefined,
): VpcFlowLogTagFieldSpecification[] | undefined =>
  fields?.flatMap((field) => {
    const resourceType =
      field.ResourceType === "network-interface"
        ? ("network-interface" as const)
        : field.ResourceType === "instance"
          ? ("instance" as const)
          : field.ResourceType === "auto-scaling-group"
            ? ("auto-scaling-group" as const)
            : undefined;
    return resourceType === undefined
      ? []
      : [{ resourceType, tagKeys: field.TagKeys ?? [] }];
  });

const defaultVpcLogFormat =
  "${version} ${account-id} ${interface-id} ${srcaddr} ${dstaddr} ${srcport} ${dstport} ${protocol} ${packets} ${bytes} ${start} ${end} ${action} ${log-status}";

const defaultTransitGatewayLogFormat =
  "${version} ${resource-type} ${account-id} ${tgw-id} ${tgw-attachment-id} ${tgw-src-vpc-account-id} ${tgw-dst-vpc-account-id} ${tgw-src-vpc-id} ${tgw-dst-vpc-id} ${tgw-src-subnet-id} ${tgw-dst-subnet-id} ${tgw-src-eni} ${tgw-dst-eni} ${tgw-src-az-id} ${tgw-dst-az-id} ${tgw-pair-attachment-id} ${srcaddr} ${dstaddr} ${srcport} ${dstport} ${protocol} ${packets} ${bytes} ${start} ${end} ${log-status} ${type} ${packets-lost-no-route} ${packets-lost-blackhole} ${packets-lost-mtu-exceeded} ${packets-lost-ttl-expired} ${tcp-flags} ${region} ${flow-direction} ${pkt-src-aws-service} ${pkt-dst-aws-service}";

const defaultLogFormat = (resourceType: VpcFlowLogResourceType) =>
  resourceType === "TransitGateway" ||
  resourceType === "TransitGatewayAttachment"
    ? defaultTransitGatewayLogFormat
    : defaultVpcLogFormat;

const normalizedDestinationOptions = (
  destinationType: VpcFlowLogDestinationType,
  options: VpcFlowLogDestinationOptions | undefined,
): VpcFlowLogDestinationOptions | undefined =>
  destinationType === "s3"
    ? {
        fileFormat: options?.fileFormat ?? "plain-text",
        hiveCompatiblePartitions: options?.hiveCompatiblePartitions ?? false,
        perHourPartition: options?.perHourPartition ?? false,
      }
    : undefined;

const normalizedTagFields = (
  fields: VpcFlowLogTagFieldSpecification[] | undefined,
) =>
  fields
    ?.map((field) => ({
      resourceType: field.resourceType,
      tagKeys: [...field.tagKeys].sort(),
    }))
    .sort((a, b) => a.resourceType.localeCompare(b.resourceType));

const normalizedProps = (props: VpcFlowLogProps) => ({
  resourceId: props.resourceId,
  resourceType: props.resourceType,
  trafficType: props.trafficType,
  logDestinationType: props.logDestinationType,
  logDestinationArn: props.logDestinationArn,
  deliverLogsPermissionArn: props.deliverLogsPermissionArn,
  deliverCrossAccountRoleArn: props.deliverCrossAccountRoleArn,
  logFormat: props.logFormat ?? defaultLogFormat(props.resourceType),
  maxAggregationInterval:
    props.maxAggregationInterval ??
    (props.resourceType === "TransitGateway" ||
    props.resourceType === "TransitGatewayAttachment"
      ? 60
      : 600),
  destinationOptions: normalizedDestinationOptions(
    props.logDestinationType,
    props.destinationOptions,
  ),
  tagFieldSpecifications: normalizedTagFields(props.tagFieldSpecifications),
});

const normalizedAttributes = (attributes: VpcFlowLog["Attributes"]) => ({
  resourceId: attributes.resourceId,
  resourceType: attributes.resourceType,
  trafficType: attributes.trafficType,
  logDestinationType: attributes.logDestinationType,
  logDestinationArn: attributes.logDestinationArn,
  deliverLogsPermissionArn: attributes.deliverLogsPermissionArn,
  deliverCrossAccountRoleArn: attributes.deliverCrossAccountRoleArn,
  logFormat: attributes.logFormat ?? defaultLogFormat(attributes.resourceType),
  maxAggregationInterval: attributes.maxAggregationInterval,
  destinationOptions: normalizedDestinationOptions(
    attributes.logDestinationType,
    attributes.destinationOptions,
  ),
  tagFieldSpecifications: normalizedTagFields(
    attributes.tagFieldSpecifications,
  ),
});

const validateProps = Effect.fn(function* (props: VpcFlowLogProps) {
  const inferredResourceType = resourceTypeFromId(props.resourceId);
  if (inferredResourceType !== props.resourceType) {
    return yield* new VpcFlowLogValidationError({
      message: `resourceId '${props.resourceId}' does not match resourceType '${props.resourceType}'`,
    });
  }
  const isTransitScope =
    props.resourceType === "TransitGateway" ||
    props.resourceType === "TransitGatewayAttachment";
  if (isTransitScope && props.trafficType !== undefined) {
    return yield* new VpcFlowLogValidationError({
      message: `${props.resourceType} flow logs do not accept trafficType`,
    });
  }
  if (!isTransitScope && props.trafficType === undefined) {
    return yield* new VpcFlowLogValidationError({
      message: `trafficType is required for ${props.resourceType} flow logs`,
    });
  }
  if (isTransitScope && props.maxAggregationInterval === 600) {
    return yield* new VpcFlowLogValidationError({
      message: `${props.resourceType} flow logs require a 60-second aggregation interval`,
    });
  }
  if (
    props.logDestinationType === "cloud-watch-logs" &&
    props.deliverLogsPermissionArn === undefined
  ) {
    return yield* new VpcFlowLogValidationError({
      message:
        "deliverLogsPermissionArn is required for CloudWatch Logs delivery",
    });
  }
  if (
    props.logDestinationType !== "kinesis-data-firehose" &&
    props.deliverCrossAccountRoleArn !== undefined
  ) {
    return yield* new VpcFlowLogValidationError({
      message:
        "deliverCrossAccountRoleArn is valid only for Kinesis Data Firehose delivery",
    });
  }
  if (
    props.logDestinationType === "s3" &&
    props.deliverLogsPermissionArn !== undefined
  ) {
    return yield* new VpcFlowLogValidationError({
      message: "deliverLogsPermissionArn is not used for S3 delivery",
    });
  }
  if (
    props.logDestinationType !== "s3" &&
    props.destinationOptions !== undefined
  ) {
    return yield* new VpcFlowLogValidationError({
      message: "destinationOptions are valid only for S3 delivery",
    });
  }
  const tagFields = props.tagFieldSpecifications ?? [];
  if (tagFields.length > 3) {
    return yield* new VpcFlowLogValidationError({
      message: "tagFieldSpecifications supports at most three entries",
    });
  }
  const invalidTagField = tagFields.find(
    (field) => field.tagKeys.length < 1 || field.tagKeys.length > 2,
  );
  if (invalidTagField !== undefined) {
    return yield* new VpcFlowLogValidationError({
      message: "each tag field specification requires one or two tag keys",
    });
  }
});

const normalizedFlowLog = (
  flowLog: ec2.FlowLog,
  resourceType: VpcFlowLogResourceType,
) => ({
  resourceId: flowLog.ResourceId,
  resourceType,
  trafficType: flowLog.TrafficType,
  logDestinationType: flowLog.LogDestinationType,
  logDestinationArn: flowLog.LogDestination,
  deliverLogsPermissionArn: flowLog.DeliverLogsPermissionArn,
  deliverCrossAccountRoleArn: flowLog.DeliverCrossAccountRole,
  logFormat: flowLog.LogFormat ?? defaultLogFormat(resourceType),
  maxAggregationInterval:
    flowLog.MaxAggregationInterval ??
    (resourceType === "TransitGateway" ||
    resourceType === "TransitGatewayAttachment"
      ? 60
      : 600),
  destinationOptions: normalizedDestinationOptions(
    flowLog.LogDestinationType as VpcFlowLogDestinationType,
    destinationOptionsFromFlowLog(flowLog.DestinationOptions),
  ),
  tagFieldSpecifications: normalizedTagFields(
    tagFieldsFromFlowLog(flowLog.TagFieldSpecifications),
  ),
});

function resourceTypeFromId(
  resourceId: string | undefined,
): VpcFlowLogResourceType | undefined {
  if (resourceId?.startsWith("vpc-")) return "VPC";
  if (resourceId?.startsWith("subnet-")) return "Subnet";
  if (resourceId?.startsWith("eni-")) return "NetworkInterface";
  if (resourceId?.startsWith("tgw-attach-")) return "TransitGatewayAttachment";
  if (resourceId?.startsWith("tgw-")) return "TransitGateway";
  if (resourceId?.startsWith("nat-")) return "RegionalNatGateway";
  return undefined;
}

const matchesProps = (
  flowLog: ec2.FlowLog,
  props: VpcFlowLogProps,
): boolean => {
  const resourceType = resourceTypeFromId(flowLog.ResourceId);
  return (
    resourceType === props.resourceType &&
    deepEqual(
      normalizedFlowLog(flowLog, resourceType),
      normalizedProps(props),
      {
        stripNullish: true,
      },
    )
  );
};

const toAttributes = (
  flowLog: ec2.FlowLog,
  resourceType: VpcFlowLogResourceType,
  region: RegionID,
  accountId: AccountID,
): VpcFlowLog["Attributes"] => {
  const flowLogId = flowLog.FlowLogId! as VpcFlowLogId;
  return {
    flowLogId,
    flowLogArn:
      `arn:aws:ec2:${region}:${accountId}:vpc-flow-log/${flowLogId}` as VpcFlowLogArn,
    resourceId: flowLog.ResourceId!,
    resourceType,
    trafficType: flowLog.TrafficType as VpcFlowLogTrafficType | undefined,
    logDestinationType: flowLog.LogDestinationType as VpcFlowLogDestinationType,
    logDestinationArn: flowLog.LogDestination!,
    deliverLogsPermissionArn: flowLog.DeliverLogsPermissionArn,
    deliverCrossAccountRoleArn: flowLog.DeliverCrossAccountRole,
    logFormat: flowLog.LogFormat,
    maxAggregationInterval:
      flowLog.MaxAggregationInterval ??
      (resourceType === "TransitGateway" ||
      resourceType === "TransitGatewayAttachment"
        ? 60
        : 600),
    destinationOptions: destinationOptionsFromFlowLog(
      flowLog.DestinationOptions,
    ),
    tagFieldSpecifications: tagFieldsFromFlowLog(
      flowLog.TagFieldSpecifications,
    ),
    flowLogStatus: flowLog.FlowLogStatus,
    deliverLogsStatus: flowLog.DeliverLogsStatus,
    deliverLogsErrorMessage: flowLog.DeliverLogsErrorMessage,
    creationTime: flowLog.CreationTime,
    tags: observedTags(flowLog),
  };
};

const failuresFrom = (items: ec2.UnsuccessfulItem[] | undefined) =>
  (items ?? []).map((item) => ({
    resourceId: item.ResourceId,
    code: item.Error?.Code,
    message: item.Error?.Message,
  }));

export interface VpcFlowLogProviderOptions {
  /** Initial eventual-consistency backoff in milliseconds. @default 100 */
  consistencyDelay?: number;
}

export const VpcFlowLogProvider = <Requirements = LiveRequirements>(
  client: VpcFlowLogClient<Requirements> = liveClient as VpcFlowLogClient<Requirements>,
  options: VpcFlowLogProviderOptions = {},
) =>
  Provider.effect(
    VpcFlowLog,
    Effect.gen(function* () {
      const consistencySchedule = Schedule.max([
        Schedule.exponential(options.consistencyDelay ?? 100),
        Schedule.recurs(8),
      ]);
      const describeAll = Effect.fn(function* (
        input: Omit<ec2.DescribeFlowLogsRequest, "NextToken">,
      ) {
        const flowLogs: ec2.FlowLog[] = [];
        const tokens = new Set<string>();
        let nextToken: string | undefined;
        do {
          const page = yield* client.describeFlowLogs({
            ...input,
            NextToken: nextToken,
          });
          flowLogs.push(...(page.FlowLogs ?? []));
          nextToken = page.NextToken;
          if (nextToken !== undefined) {
            if (tokens.has(nextToken)) {
              return yield* new VpcFlowLogPaginationLoop({ nextToken });
            }
            tokens.add(nextToken);
          }
        } while (nextToken !== undefined);
        return flowLogs;
      });

      const describeById = Effect.fn(function* (flowLogId: string) {
        const result = yield* client
          .describeFlowLogs({
            FlowLogIds: [flowLogId],
          })
          .pipe(
            Effect.catchTag("InvalidFlowLogId.NotFound", () =>
              Effect.succeed({ FlowLogs: [] }),
            ),
          );
        return result.FlowLogs?.find(
          (flowLog) =>
            flowLog.FlowLogId === flowLogId &&
            flowLog.FlowLogStatus?.toUpperCase() !== "DELETED",
        );
      });

      const findCandidate = Effect.fn(function* (
        props: VpcFlowLogProps,
        internalTags: Record<string, string>,
        includeOwnedDrift = false,
        instanceId?: string,
      ) {
        const candidates = yield* describeAll({
          Filter: [{ Name: "resource-id", Values: [props.resourceId] }],
          MaxResults: 1000,
        });
        const sorted = candidates
          .filter(
            (flowLog) =>
              flowLog.FlowLogId !== undefined &&
              flowLog.FlowLogStatus?.toUpperCase() !== "DELETED",
          )
          .sort((a, b) => a.FlowLogId!.localeCompare(b.FlowLogId!));
        const matching = sorted.filter((flowLog) =>
          matchesProps(flowLog, props),
        );
        const ownership =
          instanceId === undefined
            ? internalTags
            : { ...internalTags, [generationTag]: instanceId };
        return (
          matching.find((flowLog) =>
            hasTags(ownership, observedTags(flowLog)),
          ) ??
          (includeOwnedDrift
            ? sorted.find((flowLog) =>
                hasTags(ownership, observedTags(flowLog)),
              )
            : undefined) ??
          (instanceId === undefined ? matching[0] : undefined)
        );
      });

      const waitUntilVisible = (flowLogId: string) =>
        Effect.gen(function* () {
          const flowLog = yield* describeById(flowLogId);
          if (flowLog === undefined) {
            return yield* new VpcFlowLogNotVisible({ flowLogId });
          }
          return flowLog;
        }).pipe(
          Effect.retry({
            while: (error) => error instanceof VpcFlowLogNotVisible,
            schedule: consistencySchedule,
          }),
        );

      const waitUntilDeleted = (
        flowLogId: string,
        session: ScopedPlanStatusSession,
      ) =>
        Effect.gen(function* () {
          const flowLog = yield* describeById(flowLogId);
          if (
            flowLog !== undefined &&
            flowLog.FlowLogStatus?.toUpperCase() !== "DELETED"
          ) {
            return yield* new VpcFlowLogStillExists({ flowLogId });
          }
        }).pipe(
          Effect.retry({
            while: (error) => error instanceof VpcFlowLogStillExists,
            schedule: consistencySchedule.pipe(
              Schedule.tap(({ attempt }) =>
                session.note(
                  `Waiting for VPC flow log deletion (attempt ${attempt})`,
                ),
              ),
            ),
          }),
        );

      const waitForTags = (
        flowLogId: string,
        desiredTags: Record<string, string>,
      ) =>
        Effect.gen(function* () {
          const flowLog = yield* describeById(flowLogId);
          if (
            flowLog === undefined ||
            !deepEqual(observedTags(flowLog), desiredTags)
          ) {
            return yield* new VpcFlowLogTagsStale({ flowLogId });
          }
          return flowLog;
        }).pipe(
          Effect.retry({
            while: (error) => error instanceof VpcFlowLogTagsStale,
            schedule: consistencySchedule,
          }),
        );

      return {
        stables: ["flowLogId", "flowLogArn"],

        diff: Effect.fn(function* ({ olds, news, output }) {
          if (!isResolved(news)) return;
          yield* validateProps(news);
          if (
            !deepEqual(normalizedProps(olds), normalizedProps(news)) ||
            (output !== undefined &&
              !deepEqual(normalizedAttributes(output), normalizedProps(news), {
                stripNullish: true,
              }))
          ) {
            return { action: "replace" } as const;
          }
        }),

        read: Effect.fn(function* ({ id, instanceId, olds, output, recovery }) {
          yield* validateProps(olds);
          const { accountId, region } = yield* AWSEnvironment.current;
          const internalTags = yield* createInternalTags(id);
          const flowLog = output?.flowLogId
            ? yield* describeById(output.flowLogId)
            : yield* findCandidate(
                olds,
                internalTags,
                true,
                recovery ? instanceId : undefined,
              );
          if (flowLog === undefined && recovery) {
            const ambiguous = yield* findCandidate(olds, internalTags, true);
            if (ambiguous !== undefined) {
              return yield* new ReadIdentityUnavailable({
                message: `Cannot recover VPC flow log generation '${instanceId}' from logical ownership tags`,
              });
            }
          }
          if (flowLog?.FlowLogId === undefined) return undefined;
          const resourceType = resourceTypeFromId(flowLog.ResourceId);
          if (resourceType === undefined) return undefined;
          const tags = observedTags(flowLog);
          const attributes = toAttributes(
            flowLog,
            resourceType,
            region,
            accountId,
          );
          const generationMatches =
            !recovery ||
            output?.tags[generationTag] === undefined ||
            tags[generationTag] === instanceId;
          return hasTags(internalTags, tags) && generationMatches
            ? attributes
            : Unowned(attributes);
        }),

        list: () =>
          Effect.gen(function* () {
            const { accountId, region } = yield* AWSEnvironment.current;
            const flowLogs = yield* describeAll({ MaxResults: 1000 });
            return flowLogs.flatMap((flowLog) => {
              const resourceType = resourceTypeFromId(flowLog.ResourceId);
              const tags = observedTags(flowLog);
              return flowLog.FlowLogId === undefined ||
                flowLog.ResourceId === undefined ||
                flowLog.FlowLogStatus?.toUpperCase() === "DELETED" ||
                resourceType === undefined ||
                !hasOwnershipTags(tags)
                ? []
                : [toAttributes(flowLog, resourceType, region, accountId)];
            });
          }),

        reconcile: Effect.fn(function* ({
          id,
          instanceId,
          news,
          output,
          operation,
          session,
        }) {
          yield* validateProps(news);
          const { accountId, region } = yield* AWSEnvironment.current;
          const internalTags = yield* createInternalTags(id);
          const generationTags = {
            ...internalTags,
            [generationTag]: instanceId,
          };
          const desiredTags = {
            ...news.tags,
            ...(output?.flowLogId === undefined ||
            operation === "adopt" ||
            output.tags[generationTag] !== undefined
              ? generationTags
              : internalTags),
          };

          let flowLog = output?.flowLogId
            ? yield* describeById(output.flowLogId)
            : undefined;
          flowLog ??= yield* findCandidate(
            news,
            internalTags,
            false,
            instanceId,
          );

          if (flowLog === undefined) {
            const collision = yield* findCandidate(news, internalTags);
            if (collision?.FlowLogId !== undefined) {
              return yield* new VpcFlowLogConflict({
                flowLogId: collision.FlowLogId,
                resourceId: news.resourceId,
              });
            }
          }

          if (flowLog?.FlowLogId !== undefined) {
            const recorded = output?.flowLogId === flowLog.FlowLogId;
            const tags = observedTags(flowLog);
            const owned =
              hasTags(generationTags, tags) ||
              (recorded &&
                output?.tags[generationTag] === undefined &&
                hasTags(internalTags, tags));
            if (!owned && recorded && operation !== "adopt") {
              return yield* new VpcFlowLogOwnershipMismatch({
                flowLogId: flowLog.FlowLogId,
              });
            }
            if (!owned && !recorded) {
              return yield* new VpcFlowLogConflict({
                flowLogId: flowLog.FlowLogId,
                resourceId: news.resourceId,
              });
            }
            if (!matchesProps(flowLog, news)) {
              return yield* new VpcFlowLogImmutableDrift({
                flowLogId: flowLog.FlowLogId,
              });
            }
          }

          if (flowLog?.FlowLogId === undefined) {
            const created = yield* client.createFlowLogs({
              ClientToken: instanceId,
              DeliverCrossAccountRole: news.deliverCrossAccountRoleArn,
              DeliverLogsPermissionArn: news.deliverLogsPermissionArn,
              DestinationOptions: destinationOptionsFromProps(
                news.destinationOptions,
              ),
              DryRun: false,
              LogDestination: news.logDestinationArn,
              LogDestinationType: news.logDestinationType,
              LogFormat: news.logFormat,
              MaxAggregationInterval:
                normalizedProps(news).maxAggregationInterval,
              ResourceIds: [news.resourceId],
              ResourceType: news.resourceType,
              TagFieldSpecifications: tagFieldsFromProps(
                news.tagFieldSpecifications,
              ),
              TagSpecifications: [
                {
                  ResourceType: "vpc-flow-log",
                  Tags: createTagsList(desiredTags),
                },
              ],
              TrafficType: news.trafficType,
            });
            const failures = failuresFrom(created.Unsuccessful);
            if (failures.length > 0) {
              if (
                failures.every(
                  (failure) => failure.code === "FlowLogAlreadyExists",
                )
              ) {
                flowLog = yield* Effect.gen(function* () {
                  const candidate = yield* findCandidate(
                    news,
                    internalTags,
                    false,
                    instanceId,
                  );
                  if (candidate === undefined) {
                    return yield* new VpcFlowLogNotVisible({
                      flowLogId: "FlowLogAlreadyExists",
                    });
                  }
                  return candidate;
                }).pipe(
                  Effect.retry({
                    while: (error) => error instanceof VpcFlowLogNotVisible,
                    schedule: consistencySchedule,
                  }),
                );
                if (!hasTags(generationTags, observedTags(flowLog))) {
                  return yield* new VpcFlowLogConflict({
                    flowLogId: flowLog.FlowLogId ?? "unknown",
                    resourceId: news.resourceId,
                  });
                }
              } else {
                return yield* new VpcFlowLogOperationFailed({
                  operation: "create",
                  failures,
                });
              }
            }
            const flowLogId = created.FlowLogIds?.[0];
            if (flowLog === undefined && flowLogId === undefined) {
              return yield* new VpcFlowLogOperationFailed({
                operation: "create",
                failures: [
                  {
                    resourceId: news.resourceId,
                    message: "CreateFlowLogs returned no flow log ID",
                  },
                ],
              });
            }
            if (flowLog === undefined) {
              yield* session.note(`VPC flow log created: ${flowLogId}`);
              flowLog = yield* waitUntilVisible(flowLogId!);
            }
          }

          const flowLogId = flowLog.FlowLogId! as VpcFlowLogId;
          const { removed, upsert } = diffTags(
            observedTags(flowLog),
            desiredTags,
          );
          if (removed.length > 0) {
            yield* client.deleteTags({
              Resources: [flowLogId],
              Tags: removed.map((key) => ({ Key: key })),
              DryRun: false,
            });
          }
          if (upsert.length > 0) {
            yield* client.createTags({
              Resources: [flowLogId],
              Tags: upsert,
              DryRun: false,
            });
          }
          if (removed.length > 0 || upsert.length > 0) {
            flowLog = yield* waitForTags(flowLogId, desiredTags);
          }

          return toAttributes(flowLog, news.resourceType, region, accountId);
        }),

        delete: Effect.fn(function* ({ id, instanceId, output, session }) {
          const flowLog = yield* describeById(output.flowLogId);
          if (flowLog === undefined) return;
          const tags = observedTags(flowLog);
          const listedOwnership = {
            "alchemy::stack": output.tags["alchemy::stack"],
            "alchemy::stage": output.tags["alchemy::stage"],
            "alchemy::id": output.tags["alchemy::id"],
          };
          const persistedGeneration = output.tags[generationTag];
          const expectedOwnership =
            instanceId === ""
              ? {
                  ...listedOwnership,
                  ...(persistedGeneration === undefined
                    ? {}
                    : { [generationTag]: persistedGeneration }),
                }
              : {
                  ...(yield* createInternalTags(id)),
                  ...(persistedGeneration === undefined
                    ? {}
                    : { [generationTag]: instanceId }),
                };
          const owned =
            Object.entries(expectedOwnership).every(
              ([, value]) => value !== undefined,
            ) && hasTags(expectedOwnership as Record<string, string>, tags);
          if (!owned) {
            return yield* new VpcFlowLogOwnershipMismatch({
              flowLogId: output.flowLogId,
            });
          }

          const result = yield* client
            .deleteFlowLogs({
              FlowLogIds: [output.flowLogId],
              DryRun: false,
            })
            .pipe(
              Effect.catchTag("InvalidFlowLogId.NotFound", () =>
                Effect.succeed({ Unsuccessful: [] }),
              ),
            );
          const failures = failuresFrom(result.Unsuccessful).filter(
            (failure) => failure.code !== "InvalidFlowLogId.NotFound",
          );
          if (failures.length > 0) {
            return yield* new VpcFlowLogOperationFailed({
              operation: "delete",
              failures,
            });
          }
          yield* waitUntilDeleted(output.flowLogId, session);
          yield* session.note(`VPC flow log deleted: ${output.flowLogId}`);
        }),
      };
    }),
  );
