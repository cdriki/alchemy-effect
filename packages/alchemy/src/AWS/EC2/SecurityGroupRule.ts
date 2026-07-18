import { Credentials } from "@distilled.cloud/aws/Credentials";
import { UnknownAwsError } from "@distilled.cloud/aws/Errors";
import * as ec2 from "@distilled.cloud/aws/ec2";
import { Region } from "@distilled.cloud/aws/Region";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type * as HttpClient from "effect/unstable/http/HttpClient";

import { Unowned } from "../../AdoptPolicy.ts";
import { isResolved } from "../../Diff.ts";
import * as Provider from "../../Provider.ts";
import { Resource } from "../../Resource.ts";
import type { Providers } from "../Providers.ts";
import {
  createInternalTags,
  createTagsList,
  diffTags,
  hasTags,
} from "../../Tags.ts";
import type { SecurityGroupId } from "./SecurityGroup.ts";
import { cidrEquals } from "./Cidr.ts";

export type SecurityGroupRuleId<ID extends string = string> = `sgr-${ID}`;
export const SecurityGroupRuleId = <ID extends string>(
  id: ID,
): ID & SecurityGroupRuleId<ID> => `sgr-${id}` as ID & SecurityGroupRuleId<ID>;

export interface SecurityGroupRuleProps {
  /**
   * The ID of the security group.
   */
  groupId: SecurityGroupId;

  /**
   * Whether this is an ingress (inbound) or egress (outbound) rule.
   */
  type: "ingress" | "egress";

  /**
   * The IP protocol name or number.
   * Use -1 to specify all protocols.
   */
  ipProtocol: string;

  /**
   * The start of the port range.
   * For ICMP, use the ICMP type number.
   */
  fromPort?: number;

  /**
   * The end of the port range.
   * For ICMP, use the ICMP code.
   */
  toPort?: number;

  /**
   * IPv4 CIDR range to allow.
   */
  cidrIpv4?: string;

  /**
   * IPv6 CIDR range to allow.
   */
  cidrIpv6?: string;

  /**
   * ID of a security group to allow traffic from/to.
   */
  referencedGroupId?: SecurityGroupId;

  /**
   * ID of a prefix list.
   */
  prefixListId?: string;

  /**
   * Description for the rule.
   */
  description?: string;

  /**
   * Tags to assign to the security group rule.
   */
  tags?: Record<string, string>;
}

export interface SecurityGroupRule extends Resource<
  "AWS.EC2.SecurityGroupRule",
  SecurityGroupRuleProps,
  {
    /**
     * The ID of the security group rule.
     */
    securityGroupRuleId: SecurityGroupRuleId;

    /**
     * The ID of the security group.
     */
    groupId: SecurityGroupId;

    /**
     * The ID of the AWS account that owns the security group.
     */
    groupOwnerId: string;

    /**
     * Whether this is an egress rule.
     */
    isEgress: boolean;

    /**
     * The IP protocol.
     */
    ipProtocol: string;

    /**
     * The start of the port range.
     */
    fromPort?: number;

    /**
     * The end of the port range.
     */
    toPort?: number;

    /**
     * The IPv4 CIDR range.
     */
    cidrIpv4?: string | undefined;

    /**
     * The IPv6 CIDR range.
     */
    cidrIpv6?: string | undefined;

    /**
     * The ID of the referenced security group.
     */
    referencedGroupId?: string;

    /**
     * The ID of the prefix list.
     */
    prefixListId?: string;

    /**
     * The description.
     */
    description?: string | undefined;
    /**
     * Tags assigned to the rule, including Alchemy ownership tags.
     */
    tags?: Record<string, string>;
  },
  never,
  Providers
> {}
/**
 * A single ingress or egress rule attached to an existing security group,
 * managed as a standalone resource. Use this when you want to manage a
 * security group's rules independently of the group itself — for example, to
 * add rules to a group owned by another stack, or to add rules without
 * triggering a full re-sync of the group's inline rule set.
 *
 * Most properties (protocol, ports, source, `type`) replace the rule when
 * changed; only `description` and `tags` are updated in place.
 *
 * @resource
 * @section Ingress vs Egress
 * The `type` field decides the direction: `"ingress"` for inbound rules and
 * `"egress"` for outbound. Everything else (protocol, ports, source) is shared
 * between the two directions.
 *
 * @example Inbound HTTPS from anywhere
 * ```typescript
 * const httpsRule = yield* AWS.EC2.SecurityGroupRule("HttpsIngress", {
 *   groupId: sg.groupId,
 *   type: "ingress",
 *   ipProtocol: "tcp",
 *   fromPort: 443,
 *   toPort: 443,
 *   cidrIpv4: "0.0.0.0/0",
 *   description: "Allow HTTPS",
 * });
 * ```
 *
 * Opens TCP 443 inbound from the entire internet on the target group. A single
 * port is expressed by setting `fromPort` and `toPort` to the same value.
 *
 * @example Outbound to a database port
 * ```typescript
 * const egressRule = yield* AWS.EC2.SecurityGroupRule("DbEgress", {
 *   groupId: sg.groupId,
 *   type: "egress",
 *   ipProtocol: "tcp",
 *   fromPort: 5432,
 *   toPort: 5432,
 *   cidrIpv4: "10.0.0.0/16",
 *   description: "Allow PostgreSQL to the VPC",
 * });
 * ```
 *
 * An egress rule restricts where the group's members may connect out to — here,
 * only PostgreSQL within the VPC CIDR. Adding any egress rule to a group
 * supersedes the default allow-all-outbound behavior.
 *
 * @section Rule Sources
 * A rule's source (for ingress) or destination (for egress) is exactly one of:
 * an IPv4 CIDR (`cidrIpv4`), an IPv6 CIDR (`cidrIpv6`), another security group
 * (`referencedGroupId`), or a managed prefix list (`prefixListId`).
 *
 * @example Allow traffic from another security group
 * ```typescript
 * const dbFromWeb = yield* AWS.EC2.SecurityGroupRule("DbFromWeb", {
 *   groupId: dbSg.groupId,
 *   type: "ingress",
 *   ipProtocol: "tcp",
 *   fromPort: 5432,
 *   toPort: 5432,
 *   referencedGroupId: webSg.groupId,
 *   description: "Allow PostgreSQL from web tier",
 * });
 * ```
 *
 * Referencing `webSg` rather than a CIDR means any instance in the web tier can
 * reach the database, even as the tier's IPs change. This is the preferred way
 * to wire trust between tiers.
 *
 * @example Allow an IPv6 range
 * ```typescript
 * const ipv6Rule = yield* AWS.EC2.SecurityGroupRule("HttpsIpv6", {
 *   groupId: sg.groupId,
 *   type: "ingress",
 *   ipProtocol: "tcp",
 *   fromPort: 443,
 *   toPort: 443,
 *   cidrIpv6: "::/0",
 *   description: "Allow HTTPS over IPv6",
 * });
 * ```
 *
 * Use `cidrIpv6` for dual-stack workloads; `::/0` is the IPv6 equivalent of
 * `0.0.0.0/0`. IPv4 and IPv6 are separate rules — you'd pair this with a
 * `cidrIpv4` rule to cover both.
 *
 * @example Allow from a managed prefix list
 * ```typescript
 * const sshRule = yield* AWS.EC2.SecurityGroupRule("SshFromCorp", {
 *   groupId: sg.groupId,
 *   type: "ingress",
 *   ipProtocol: "tcp",
 *   fromPort: 22,
 *   toPort: 22,
 *   prefixListId: "pl-0123456789abcdef0",
 *   description: "Allow SSH from the corporate prefix list",
 * });
 * ```
 *
 * A `prefixListId` references a centrally-managed set of CIDRs by ID, so the
 * rule's effective ranges update automatically whenever the prefix list does.
 *
 * @section Protocols & Ports
 * `ipProtocol` accepts `tcp`, `udp`, `icmp`/`icmpv6`, a protocol number, or `-1`
 * for all protocols. For ICMP, `fromPort` is the ICMP type and `toPort` is the
 * ICMP code, with `-1` meaning "all".
 *
 * @example Allow all traffic from a trusted CIDR
 * ```typescript
 * const allRule = yield* AWS.EC2.SecurityGroupRule("AllFromVpc", {
 *   groupId: sg.groupId,
 *   type: "ingress",
 *   ipProtocol: "-1",
 *   cidrIpv4: "10.0.0.0/16",
 *   description: "Allow all protocols from within the VPC",
 * });
 * ```
 *
 * With `ipProtocol: "-1"`, ports are ignored and every protocol is permitted —
 * appropriate only for fully trusted sources such as your own VPC CIDR.
 *
 * @example Allow ICMP echo (ping)
 * ```typescript
 * const icmpRule = yield* AWS.EC2.SecurityGroupRule("AllowPing", {
 *   groupId: sg.groupId,
 *   type: "ingress",
 *   ipProtocol: "icmp",
 *   fromPort: 8,
 *   toPort: 0,
 *   cidrIpv4: "10.0.0.0/16",
 *   description: "Allow ICMP echo request",
 * });
 * ```
 *
 * For ICMP the port fields carry the type and code: type `8` / code `0` is an
 * echo request (ping). Use `fromPort: -1, toPort: -1` to allow every ICMP
 * type/code instead.
 *
 * Foreign standalone rules are deliberately non-adoptable because AWS cannot
 * atomically transfer rule ownership. Recreate them with Alchemy ownership
 * tags before managing them through this resource.
 */
export const SecurityGroupRule = Resource<SecurityGroupRule>(
  "AWS.EC2.SecurityGroupRule",
);

export class SecurityGroupRuleIdentityConflict extends Data.TaggedError(
  "SecurityGroupRuleIdentityConflict",
)<{ groupId: string }> {}

export class SecurityGroupRuleForeign extends Data.TaggedError(
  "SecurityGroupRuleForeign",
)<{ securityGroupRuleId: string }> {}

export class SecurityGroupRuleAdoptionUnsupported extends Data.TaggedError(
  "SecurityGroupRuleAdoptionUnsupported",
)<{ securityGroupRuleId: string; message: string }> {}

export class SecurityGroupRuleIdentityDrift extends Data.TaggedError(
  "SecurityGroupRuleIdentityDrift",
)<{ securityGroupRuleId: string }> {}

export class SecurityGroupRuleInvalidResponse extends Data.TaggedError(
  "SecurityGroupRuleInvalidResponse",
)<{ message: string }> {}

export class SecurityGroupRuleVisibilityPending extends Data.TaggedError(
  "SecurityGroupRuleVisibilityPending",
)<{ securityGroupRuleId: string }> {}

interface InvalidPermissionDuplicateError {
  readonly _tag: "InvalidPermission.Duplicate";
}

export interface SecurityGroupRuleClient<R = never> {
  describeSecurityGroupRules(
    input: ec2.DescribeSecurityGroupRulesRequest,
  ): Effect.Effect<
    ec2.DescribeSecurityGroupRulesResult,
    ec2.DescribeSecurityGroupRulesError,
    R
  >;
  listSecurityGroupRules(): Effect.Effect<
    ReadonlyArray<ec2.DescribeSecurityGroupRulesResult>,
    ec2.DescribeSecurityGroupRulesError,
    R
  >;
  authorizeSecurityGroupIngress(
    input: ec2.AuthorizeSecurityGroupIngressRequest,
  ): Effect.Effect<
    ec2.AuthorizeSecurityGroupIngressResult,
    ec2.AuthorizeSecurityGroupIngressError | InvalidPermissionDuplicateError,
    R
  >;
  authorizeSecurityGroupEgress(
    input: ec2.AuthorizeSecurityGroupEgressRequest,
  ): Effect.Effect<
    ec2.AuthorizeSecurityGroupEgressResult,
    ec2.AuthorizeSecurityGroupEgressError | InvalidPermissionDuplicateError,
    R
  >;
  updateSecurityGroupRuleDescriptionsIngress(
    input: ec2.UpdateSecurityGroupRuleDescriptionsIngressRequest,
  ): Effect.Effect<
    ec2.UpdateSecurityGroupRuleDescriptionsIngressResult,
    ec2.UpdateSecurityGroupRuleDescriptionsIngressError,
    R
  >;
  updateSecurityGroupRuleDescriptionsEgress(
    input: ec2.UpdateSecurityGroupRuleDescriptionsEgressRequest,
  ): Effect.Effect<
    ec2.UpdateSecurityGroupRuleDescriptionsEgressResult,
    ec2.UpdateSecurityGroupRuleDescriptionsEgressError,
    R
  >;
  createTags(
    input: ec2.CreateTagsRequest,
  ): Effect.Effect<ec2.CreateTagsResponse, ec2.CreateTagsError, R>;
  deleteTags(
    input: ec2.DeleteTagsRequest,
  ): Effect.Effect<ec2.DeleteTagsResponse, ec2.DeleteTagsError, R>;
  revokeSecurityGroupIngress(
    input: ec2.RevokeSecurityGroupIngressRequest,
  ): Effect.Effect<
    ec2.RevokeSecurityGroupIngressResult,
    ec2.RevokeSecurityGroupIngressError,
    R
  >;
  revokeSecurityGroupEgress(
    input: ec2.RevokeSecurityGroupEgressRequest,
  ): Effect.Effect<
    ec2.RevokeSecurityGroupEgressResult,
    ec2.RevokeSecurityGroupEgressError,
    R
  >;
}

const defaultSecurityGroupRuleClient: SecurityGroupRuleClient<
  Credentials | Region | HttpClient.HttpClient
> = {
  describeSecurityGroupRules: ec2.describeSecurityGroupRules,
  listSecurityGroupRules: () =>
    ec2.describeSecurityGroupRules.pages({}).pipe(
      Stream.runCollect,
      Effect.map((pages) => Array.from(pages)),
    ),
  authorizeSecurityGroupIngress: ec2.authorizeSecurityGroupIngress,
  authorizeSecurityGroupEgress: ec2.authorizeSecurityGroupEgress,
  updateSecurityGroupRuleDescriptionsIngress:
    ec2.updateSecurityGroupRuleDescriptionsIngress,
  updateSecurityGroupRuleDescriptionsEgress:
    ec2.updateSecurityGroupRuleDescriptionsEgress,
  createTags: ec2.createTags,
  deleteTags: ec2.deleteTags,
  revokeSecurityGroupIngress: ec2.revokeSecurityGroupIngress,
  revokeSecurityGroupEgress: ec2.revokeSecurityGroupEgress,
};

const defaultVisibilitySchedule = Schedule.max([
  Schedule.exponential(100),
  Schedule.recurs(8),
]);

export const SecurityGroupRuleProvider = () =>
  makeSecurityGroupRuleProvider(
    defaultSecurityGroupRuleClient,
    defaultVisibilitySchedule,
  );

export const SecurityGroupRuleProviderWithClient = (
  client: SecurityGroupRuleClient,
  visibilitySchedule: Schedule.Schedule<unknown> = Schedule.recurs(8),
) => makeSecurityGroupRuleProvider(client, visibilitySchedule);

const makeSecurityGroupRuleProvider = <R>(
  client: SecurityGroupRuleClient<R>,
  visibilitySchedule: Schedule.Schedule<unknown>,
) =>
  Provider.effect(
    SecurityGroupRule,
    Effect.gen(function* () {
      const describeRule = (ruleId: string) =>
        client
          .describeSecurityGroupRules({ SecurityGroupRuleIds: [ruleId] })
          .pipe(
            Effect.catchTag("InvalidSecurityGroupRuleId.NotFound", () =>
              Effect.succeed({ SecurityGroupRules: [] }),
            ),
            Effect.map((r) => r.SecurityGroupRules?.[0]),
          );

      const requireOwnedRule = (
        ruleId: string,
        internalTags: Record<string, string>,
      ) =>
        describeRule(ruleId).pipe(
          Effect.flatMap((rule) =>
            rule && hasTags(internalTags, ownedTags(rule.Tags))
              ? Effect.succeed(rule)
              : new SecurityGroupRuleVisibilityPending({
                  securityGroupRuleId: ruleId,
                }),
          ),
          Effect.retry({
            while: (error) =>
              error instanceof SecurityGroupRuleVisibilityPending,
            schedule: visibilitySchedule,
          }),
        );

      const toAttrs = Effect.fn(function* (rule: ec2.SecurityGroupRule) {
        if (!isSecurityGroupRuleId(rule.SecurityGroupRuleId)) {
          return yield* new SecurityGroupRuleInvalidResponse({
            message: `Invalid security group rule id: ${rule.SecurityGroupRuleId ?? "missing"}`,
          });
        }
        if (!isSecurityGroupId(rule.GroupId)) {
          return yield* new SecurityGroupRuleInvalidResponse({
            message: `Invalid security group id: ${rule.GroupId ?? "missing"}`,
          });
        }
        if (
          rule.GroupOwnerId === undefined ||
          rule.IsEgress === undefined ||
          rule.IpProtocol === undefined
        ) {
          return yield* new SecurityGroupRuleInvalidResponse({
            message: `Security group rule ${rule.SecurityGroupRuleId} has incomplete attributes`,
          });
        }
        const attrs: SecurityGroupRule["Attributes"] = {
          securityGroupRuleId: rule.SecurityGroupRuleId,
          groupId: rule.GroupId,
          groupOwnerId: rule.GroupOwnerId,
          isEgress: rule.IsEgress,
          ipProtocol: rule.IpProtocol,
          fromPort: rule.FromPort,
          toPort: rule.ToPort,
          cidrIpv4: rule.CidrIpv4,
          cidrIpv6: rule.CidrIpv6,
          referencedGroupId: rule.ReferencedGroupInfo?.GroupId,
          prefixListId: rule.PrefixListId,
          description: rule.Description,
          tags: Object.fromEntries(
            ownedTags(rule.Tags).map((tag) => [tag.Key, tag.Value]),
          ),
        };
        return attrs;
      });

      const findExactRules = (props: SecurityGroupRuleProps) =>
        client
          .listSecurityGroupRules()
          .pipe(
            Effect.map((pages) =>
              pages
                .flatMap((page) => page.SecurityGroupRules ?? [])
                .filter((rule) => ruleMatchesProps(rule, props)),
            ),
          );

      return {
        stables: ["securityGroupRuleId", "groupOwnerId"],

        read: Effect.fn(function* ({ id, olds, output }) {
          let foundByCachedId = false;
          let rule = output
            ? yield* describeRule(output.securityGroupRuleId)
            : undefined;
          foundByCachedId = rule !== undefined;
          if (!rule) {
            const matches = yield* findExactRules(olds);
            if (matches.length > 1) {
              return yield* new SecurityGroupRuleIdentityConflict({
                groupId: olds.groupId,
              });
            }
            rule = matches[0];
          }
          if (!rule) return undefined;
          if (foundByCachedId && !ruleMatchesProps(rule, olds)) {
            return yield* new SecurityGroupRuleIdentityDrift({
              securityGroupRuleId: output?.securityGroupRuleId ?? "unknown",
            });
          }
          const attrs = yield* toAttrs(rule);
          const internalTags = yield* createInternalTags(id);
          if (!hasTags(internalTags, ownedTags(rule.Tags))) {
            return yield* adoptionUnsupported(attrs.securityGroupRuleId);
          }
          return attrs;
        }),

        // Account/region-scoped: every rule is enumerable via
        // describeSecurityGroupRules with no filter. Paginate exhaustively.
        list: () =>
          client.listSecurityGroupRules().pipe(
            Effect.flatMap((chunk) =>
              Effect.forEach(
                chunk
                  .flatMap((page) => page.SecurityGroupRules ?? [])
                  .filter((rule) => hasAlchemyOwnershipTags(rule.Tags)),
                (rule) => toAttrs(rule),
              ),
            ),
          ),

        diff: Effect.fn(function* ({ news, olds }) {
          if (!isResolved(news)) return;
          // Most properties require replacement
          if (
            news.groupId !== olds.groupId ||
            news.type !== olds.type ||
            news.ipProtocol !== olds.ipProtocol ||
            news.fromPort !== olds.fromPort ||
            news.toPort !== olds.toPort ||
            !cidrEquals(news.cidrIpv4, olds.cidrIpv4) ||
            !cidrEquals(news.cidrIpv6, olds.cidrIpv6) ||
            news.referencedGroupId !== olds.referencedGroupId ||
            news.prefixListId !== olds.prefixListId
          ) {
            return { action: "replace" };
          }
          // Description and tags can be updated
        }),

        reconcile: Effect.fn(function* ({ id, news, output, session }) {
          if (output && Unowned.is(output)) {
            return yield* adoptionUnsupported(output.securityGroupRuleId);
          }
          const internalTags = yield* createInternalTags(id);
          const desiredTags = {
            Name: id,
            ...news.tags,
            ...internalTags,
          };

          const ipPermission = {
            IpProtocol: news.ipProtocol,
            FromPort: news.fromPort,
            ToPort: news.toPort,
            IpRanges: news.cidrIpv4
              ? [{ CidrIp: news.cidrIpv4, Description: news.description }]
              : undefined,
            Ipv6Ranges: news.cidrIpv6
              ? [{ CidrIpv6: news.cidrIpv6, Description: news.description }]
              : undefined,
            UserIdGroupPairs: news.referencedGroupId
              ? [
                  {
                    GroupId: news.referencedGroupId,
                    Description: news.description,
                  },
                ]
              : undefined,
            PrefixListIds: news.prefixListId
              ? [
                  {
                    PrefixListId: news.prefixListId,
                    Description: news.description,
                  },
                ]
              : undefined,
          };

          // Observe — find the rule via cached id, else fall through to
          // create. SG rule identity is the SecurityGroupRuleId.
          let observed: ec2.SecurityGroupRule | undefined;
          if (output?.securityGroupRuleId) {
            observed = yield* describeRule(output.securityGroupRuleId);
            if (observed && !ruleMatchesProps(observed, news)) {
              return yield* new SecurityGroupRuleIdentityDrift({
                securityGroupRuleId: output.securityGroupRuleId,
              });
            }
          }
          if (!observed) {
            const matches = yield* findExactRules(news);
            if (matches.length > 1) {
              return yield* new SecurityGroupRuleIdentityConflict({
                groupId: news.groupId,
              });
            }
            observed = matches[0];
          }
          if (observed && !hasTags(internalTags, ownedTags(observed.Tags))) {
            return yield* adoptionUnsupported(
              observed.SecurityGroupRuleId ?? "unknown",
            );
          }

          // Ensure — Authorize{Ingress,Egress} when missing.
          if (observed === undefined) {
            yield* session.note("Creating Security Group Rule...");
            const tagSpec: ec2.TagSpecification[] = [
              {
                ResourceType: "security-group-rule",
                Tags: createTagsList(desiredTags),
              },
            ];
            const result = yield* Effect.result(
              news.type === "ingress"
                ? client.authorizeSecurityGroupIngress({
                    GroupId: news.groupId,
                    IpPermissions: [ipPermission],
                    TagSpecifications: tagSpec,
                    DryRun: false,
                  })
                : client.authorizeSecurityGroupEgress({
                    GroupId: news.groupId,
                    IpPermissions: [ipPermission],
                    TagSpecifications: tagSpec,
                    DryRun: false,
                  }),
            );
            if (Result.isSuccess(result)) {
              const newRuleId =
                result.success.SecurityGroupRules?.[0]?.SecurityGroupRuleId;
              if (!isSecurityGroupRuleId(newRuleId)) {
                return yield* new SecurityGroupRuleInvalidResponse({
                  message: "AuthorizeSecurityGroup returned no valid rule id",
                });
              }
              yield* session.note(`Security Group Rule created: ${newRuleId}`);
              observed = yield* requireOwnedRule(newRuleId, internalTags);
            } else if (isInvalidPermissionDuplicate(result.failure)) {
              const matches = yield* findExactRules(news).pipe(
                Effect.flatMap((matches) =>
                  matches.length > 0
                    ? Effect.succeed(matches)
                    : new SecurityGroupRuleVisibilityPending({
                        securityGroupRuleId: "duplicate",
                      }),
                ),
                Effect.retry({
                  while: (error) =>
                    error instanceof SecurityGroupRuleVisibilityPending,
                  schedule: visibilitySchedule,
                }),
              );
              if (matches.length > 1) {
                return yield* new SecurityGroupRuleIdentityConflict({
                  groupId: news.groupId,
                });
              }
              observed = matches[0];
            } else {
              return yield* Effect.fail(result.failure);
            }
          }

          const ruleId = observed.SecurityGroupRuleId;
          if (!isSecurityGroupRuleId(ruleId)) {
            return yield* new SecurityGroupRuleInvalidResponse({
              message: `Invalid security group rule id: ${ruleId ?? "missing"}`,
            });
          }

          if (!ruleMatchesProps(observed, news)) {
            return yield* new SecurityGroupRuleIdentityDrift({
              securityGroupRuleId: ruleId,
            });
          }
          if (!hasTags(internalTags, ownedTags(observed.Tags))) {
            return yield* adoptionUnsupported(ruleId);
          }

          // Sync only the mutable description. ModifySecurityGroupRules also
          // replaces the traffic fields, which risks overwriting live policy.
          if ((observed.Description ?? undefined) !== news.description) {
            const request = {
              GroupId: news.groupId,
              SecurityGroupRuleDescriptions: [
                {
                  SecurityGroupRuleId: ruleId,
                  Description: news.description,
                },
              ],
              DryRun: false,
            };
            yield* news.type === "ingress"
              ? client.updateSecurityGroupRuleDescriptionsIngress(request)
              : client.updateSecurityGroupRuleDescriptionsEgress(request);
          }

          // Sync tags — observed cloud tags vs desired.
          const currentTags = Object.fromEntries(
            ownedTags(observed.Tags).map((tag) => [tag.Key, tag.Value]),
          );
          const { removed, upsert } = diffTags(currentTags, desiredTags);
          if (removed.length > 0) {
            yield* client.deleteTags({
              Resources: [ruleId],
              Tags: removed.map((key) => ({ Key: key })),
              DryRun: false,
            });
          }
          if (upsert.length > 0) {
            yield* client.createTags({
              Resources: [ruleId],
              Tags: upsert,
              DryRun: false,
            });
          }

          // Re-read final state.
          const final = yield* requireOwnedRule(ruleId, internalTags);
          if (!ruleMatchesProps(final, news)) {
            return yield* new SecurityGroupRuleIdentityDrift({
              securityGroupRuleId: ruleId,
            });
          }
          return yield* toAttrs(final);
        }),

        delete: Effect.fn(function* ({ id, instanceId, output, session }) {
          const ruleId = output.securityGroupRuleId;
          const groupId = output.groupId;
          const isEgress = output.isEgress;

          yield* session.note(`Deleting Security Group Rule: ${ruleId}`);

          const observed = yield* describeRule(ruleId);
          if (!observed) return;
          if (!ruleMatchesAttributes(observed, output)) {
            return yield* new SecurityGroupRuleIdentityDrift({
              securityGroupRuleId: ruleId,
            });
          }
          const expectedOwnership =
            instanceId === ""
              ? listedOwnershipTags(output.tags)
              : yield* createInternalTags(id);
          const owned =
            expectedOwnership !== undefined &&
            (instanceId === "" ||
              output.tags === undefined ||
              hasRecordTags(expectedOwnership, output.tags)) &&
            hasTags(expectedOwnership, ownedTags(observed.Tags));
          if (!owned) {
            return yield* new SecurityGroupRuleForeign({
              securityGroupRuleId: ruleId,
            });
          }

          // The whole security group may already be gone, taking its rules
          // with it (InvalidGroup.NotFound) — the rule is deleted either way.
          if (isEgress) {
            yield* client
              .revokeSecurityGroupEgress({
                GroupId: groupId,
                SecurityGroupRuleIds: [ruleId],
                DryRun: false,
              })
              .pipe(
                Effect.catchTag(
                  "InvalidPermission.NotFound",
                  () => Effect.void,
                ),
                Effect.catchTag("InvalidGroup.NotFound", () => Effect.void),
              );
          } else {
            yield* client
              .revokeSecurityGroupIngress({
                GroupId: groupId,
                SecurityGroupRuleIds: [ruleId],
                DryRun: false,
              })
              .pipe(
                Effect.catchTag(
                  "InvalidPermission.NotFound",
                  () => Effect.void,
                ),
                Effect.catchTag("InvalidGroup.NotFound", () => Effect.void),
              );
          }

          yield* describeRule(ruleId).pipe(
            Effect.flatMap((rule) =>
              rule === undefined
                ? Effect.void
                : new SecurityGroupRuleVisibilityPending({
                    securityGroupRuleId: ruleId,
                  }),
            ),
            Effect.retry({
              while: (error) =>
                error instanceof SecurityGroupRuleVisibilityPending,
              schedule: visibilitySchedule,
            }),
          );

          yield* session.note(`Security Group Rule ${ruleId} deleted`);
        }),
      };
    }),
  );

const ruleMatchesProps = (
  rule: ec2.SecurityGroupRule,
  props: SecurityGroupRuleProps,
): boolean =>
  rule.GroupId === props.groupId &&
  rule.IsEgress === (props.type === "egress") &&
  rule.IpProtocol === props.ipProtocol &&
  rule.FromPort === props.fromPort &&
  rule.ToPort === props.toPort &&
  cidrEquals(rule.CidrIpv4, props.cidrIpv4) &&
  cidrEquals(rule.CidrIpv6, props.cidrIpv6) &&
  rule.ReferencedGroupInfo?.GroupId === props.referencedGroupId &&
  rule.PrefixListId === props.prefixListId;

// AWS's machine-readable EC2 model omits this real service error, so released
// Distilled uses UnknownAwsError. Match only its exact wire code temporarily;
// post-error reconciliation still handles races and validates uniqueness and
// ownership. Remove this bridge once corrected Distilled is the minimum version.
const isInvalidPermissionDuplicate = (
  error:
    | ec2.AuthorizeSecurityGroupIngressError
    | ec2.AuthorizeSecurityGroupEgressError
    | InvalidPermissionDuplicateError,
): boolean =>
  error._tag === "InvalidPermission.Duplicate" ||
  (error instanceof UnknownAwsError &&
    error.errorTag === "InvalidPermission.Duplicate");

const ruleMatchesAttributes = (
  rule: ec2.SecurityGroupRule,
  attrs: SecurityGroupRule["Attributes"],
): boolean =>
  rule.GroupId === attrs.groupId &&
  rule.IsEgress === attrs.isEgress &&
  rule.IpProtocol === attrs.ipProtocol &&
  rule.FromPort === attrs.fromPort &&
  rule.ToPort === attrs.toPort &&
  cidrEquals(rule.CidrIpv4, attrs.cidrIpv4) &&
  cidrEquals(rule.CidrIpv6, attrs.cidrIpv6) &&
  rule.ReferencedGroupInfo?.GroupId === attrs.referencedGroupId &&
  rule.PrefixListId === attrs.prefixListId;

const hasAlchemyOwnershipTags = (tags: ec2.Tag[] | undefined): boolean => {
  const record = Object.fromEntries(
    ownedTags(tags).map((tag) => [tag.Key, tag.Value]),
  );
  return (
    record["alchemy::stack"] !== undefined &&
    record["alchemy::stage"] !== undefined &&
    record["alchemy::id"] !== undefined
  );
};

interface OwnedTag {
  Key: string;
  Value: string;
}

const ownedTags = (tags: ec2.Tag[] | undefined): OwnedTag[] =>
  (tags ?? []).filter(
    (tag): tag is OwnedTag => tag.Key !== undefined && tag.Value !== undefined,
  );

const hasRecordTags = (
  expected: Record<string, string>,
  actual: Record<string, string>,
): boolean =>
  Object.entries(expected).every(([key, value]) => actual[key] === value);

const listedOwnershipTags = (
  tags: Record<string, string> | undefined,
): Record<string, string> | undefined => {
  const ownership = tags
    ? {
        "alchemy::stack": tags["alchemy::stack"],
        "alchemy::stage": tags["alchemy::stage"],
        "alchemy::id": tags["alchemy::id"],
      }
    : undefined;
  return ownership &&
    Object.values(ownership).every((value) => value !== undefined)
    ? (ownership as Record<string, string>)
    : undefined;
};

const adoptionUnsupported = (securityGroupRuleId: string) =>
  new SecurityGroupRuleAdoptionUnsupported({
    securityGroupRuleId,
    message:
      "Foreign security group rules cannot be adopted; recreate the rule with matching Alchemy ownership tags",
  });

const isSecurityGroupRuleId = (
  value: string | undefined,
): value is SecurityGroupRuleId =>
  value !== undefined && /^sgr-[A-Za-z0-9]+$/.test(value);

const isSecurityGroupId = (
  value: string | undefined,
): value is SecurityGroupId =>
  value !== undefined && /^sg-[A-Za-z0-9]+$/.test(value);
