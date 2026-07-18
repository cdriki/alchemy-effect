import type { ScopedPlanStatusSession } from "@/Cli/Cli.ts";
import {
  SecurityGroupRule,
  SecurityGroupRuleAdoptionUnsupported,
  SecurityGroupRuleForeign,
  SecurityGroupRuleIdentityConflict,
  SecurityGroupRuleIdentityDrift,
  type SecurityGroupRuleProps,
  SecurityGroupRuleVisibilityPending,
} from "@/AWS/EC2/SecurityGroupRule.ts";
import {
  type SecurityGroupRuleClient,
  SecurityGroupRuleProviderWithClient,
} from "@/AWS/EC2/SecurityGroupRuleTestSupport.ts";
import * as Provider from "@/Provider.ts";
import { Stack, type StackSpec } from "@/Stack.ts";
import { Stage } from "@/Stage.ts";
import { UnknownAwsError } from "@distilled.cloud/aws/Errors";
import * as EC2 from "@distilled.cloud/aws/ec2";
import { describe, expect, it } from "alchemy-test";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

class TypedDuplicateError extends Data.TaggedError(
  "InvalidPermission.Duplicate",
)<{}> {}

type AuthorizeError = TypedDuplicateError | UnknownAwsError;

const props: SecurityGroupRuleProps = {
  groupId: "sg-test",
  type: "ingress",
  ipProtocol: "tcp",
  fromPort: 5432,
  toPort: 5432,
  cidrIpv4: "10.0.0.0/16",
  description: "database",
};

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

const ownershipTags = [
  { Key: "alchemy::stack", Value: "test-stack" },
  { Key: "alchemy::stage", Value: "test" },
  { Key: "alchemy::id", Value: "Rule" },
];

const ruleFor = (
  overrides: Partial<EC2.SecurityGroupRule> = {},
): EC2.SecurityGroupRule => ({
  SecurityGroupRuleId: "sgr-test",
  GroupId: props.groupId,
  GroupOwnerId: "111111111111",
  IsEgress: false,
  IpProtocol: props.ipProtocol,
  FromPort: props.fromPort,
  ToPort: props.toPort,
  CidrIpv4: props.cidrIpv4,
  Description: props.description,
  Tags: ownershipTags,
  ...overrides,
});

const outputFor = (
  rule: EC2.SecurityGroupRule = ruleFor(),
): SecurityGroupRule["Attributes"] => ({
  securityGroupRuleId: "sgr-test",
  groupId: "sg-test",
  groupOwnerId: rule.GroupOwnerId ?? "111111111111",
  isEgress: rule.IsEgress ?? false,
  ipProtocol: rule.IpProtocol ?? "tcp",
  fromPort: rule.FromPort,
  toPort: rule.ToPort,
  cidrIpv4: rule.CidrIpv4,
  cidrIpv6: rule.CidrIpv6,
  referencedGroupId: rule.ReferencedGroupInfo?.GroupId,
  prefixListId: rule.PrefixListId,
  description: rule.Description,
  tags: Object.fromEntries(ownershipTags.map((tag) => [tag.Key, tag.Value])),
});

const makeClient = (
  initial: ReadonlyArray<EC2.SecurityGroupRule> = [],
  options: {
    authorizeError?: AuthorizeError;
    raceRuleCount?: number;
    raceTags?: EC2.Tag[];
    hiddenIdReads?: number;
    hiddenListReadsAfterAuthorize?: number;
    revokeNotFound?: boolean;
  } = {},
) => {
  const rules = [...initial];
  const calls: string[] = [];
  const descriptionRequests: Array<
    | EC2.UpdateSecurityGroupRuleDescriptionsIngressRequest
    | EC2.UpdateSecurityGroupRuleDescriptionsEgressRequest
  > = [];
  const visibility: string[] = [];
  const listVisibility: string[] = [];
  let hiddenIdReads = options.hiddenIdReads ?? 0;
  let hiddenListReads = 0;

  const authorize = () =>
    Effect.sync(() => {
      const created = Array.from(
        {
          length: options.raceRuleCount ?? (options.authorizeError ? 0 : 1),
        },
        (_, index) =>
          ruleFor({
            SecurityGroupRuleId: `sgr-test${index || ""}`,
            Tags: options.raceTags ?? ownershipTags,
          }),
      );
      rules.push(...created);
      calls.push("authorize");
      hiddenListReads = options.hiddenListReadsAfterAuthorize ?? 0;
      return created;
    }).pipe(
      Effect.flatMap((created) =>
        options.authorizeError
          ? Effect.fail(options.authorizeError)
          : Effect.succeed({ SecurityGroupRules: created }),
      ),
    );

  const revoke = () =>
    Effect.sync(() => {
      calls.push("revoke");
      rules.splice(0, rules.length);
    }).pipe(
      Effect.flatMap(() =>
        options.revokeNotFound
          ? Effect.fail(new EC2.InvalidPermissionNotFound({}))
          : Effect.succeed({ Return: true }),
      ),
    );

  const updateDescription = (
    direction: "ingress" | "egress",
    input:
      | EC2.UpdateSecurityGroupRuleDescriptionsIngressRequest
      | EC2.UpdateSecurityGroupRuleDescriptionsEgressRequest,
  ) =>
    Effect.sync(() => {
      calls.push(`update-description-${direction}`);
      descriptionRequests.push(input);
      for (const description of input.SecurityGroupRuleDescriptions ?? []) {
        const rule = rules.find(
          (candidate) =>
            candidate.SecurityGroupRuleId === description.SecurityGroupRuleId,
        );
        if (rule) rule.Description = description.Description;
      }
      return { Return: true };
    });

  const client = {
    describeSecurityGroupRules: (
      input: EC2.DescribeSecurityGroupRulesRequest,
    ) =>
      Effect.sync(() => {
        calls.push("describe");
        if (input.SecurityGroupRuleIds && hiddenIdReads > 0) {
          hiddenIdReads -= 1;
          visibility.push("hidden");
          return { SecurityGroupRules: [] };
        }
        if (input.SecurityGroupRuleIds) visibility.push("visible");
        return {
          SecurityGroupRules: input.SecurityGroupRuleIds
            ? rules.filter((rule) =>
                input.SecurityGroupRuleIds?.includes(
                  rule.SecurityGroupRuleId ?? "",
                ),
              )
            : [...rules],
        };
      }),
    listSecurityGroupRules: () =>
      Effect.sync(() => {
        if (hiddenListReads > 0) {
          hiddenListReads -= 1;
          listVisibility.push("hidden");
          return [{ SecurityGroupRules: [] }];
        }
        listVisibility.push("visible");
        return [{ SecurityGroupRules: [...rules] }];
      }),
    authorizeSecurityGroupIngress: authorize,
    authorizeSecurityGroupEgress: authorize,
    updateSecurityGroupRuleDescriptionsIngress: (input) =>
      updateDescription("ingress", input),
    updateSecurityGroupRuleDescriptionsEgress: (input) =>
      updateDescription("egress", input),
    createTags: () =>
      Effect.sync(() => {
        calls.push("createTags");
        return {};
      }),
    deleteTags: () =>
      Effect.sync(() => {
        calls.push("deleteTags");
        return {};
      }),
    revokeSecurityGroupIngress: revoke,
    revokeSecurityGroupEgress: revoke,
  } satisfies SecurityGroupRuleClient;

  return {
    client,
    calls,
    rules,
    visibility,
    listVisibility,
    descriptionRequests,
  };
};

const useProvider = <A, E>(
  client: SecurityGroupRuleClient,
  use: (
    provider: Provider.ProviderService<SecurityGroupRule>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const provider = yield* Provider.findProvider(SecurityGroupRule);
    return yield* use(provider);
  }).pipe(
    Effect.provide(SecurityGroupRuleProviderWithClient(client)),
    Effect.provideService(Stack, stack),
    Effect.provideService(Stage, "test"),
  );

const reconcile = (
  provider: Provider.ProviderService<SecurityGroupRule>,
  output?: SecurityGroupRule["Attributes"],
) =>
  provider.reconcile({
    id: "Rule",
    fqn: "Rule",
    instanceId: "instance",
    news: props,
    olds: output ? props : undefined,
    output,
    session,
    bindings: [],
  });

describe("AWS.EC2.SecurityGroupRule offline ownership", () => {
  it.effect("recovers an exact owned rule without authorizing", () => {
    const fake = makeClient([ruleFor()]);
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const result = yield* reconcile(provider);
        expect(result.securityGroupRuleId).toBe("sgr-test");
        expect(fake.calls).not.toContain("authorize");
      }),
    );
  });

  it.effect("recovers a typed duplicate create race", () => {
    const fake = makeClient([], {
      authorizeError: new TypedDuplicateError(),
      raceRuleCount: 1,
    });
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const result = yield* reconcile(provider);
        expect(result.securityGroupRuleId).toBe("sgr-test");
        expect(fake.calls.filter((call) => call === "authorize")).toHaveLength(
          1,
        );
      }),
    );
  });

  it.effect("recovers a released Distilled duplicate create race", () => {
    const fake = makeClient([], {
      authorizeError: new UnknownAwsError({
        errorTag: "InvalidPermission.Duplicate",
        errorData: {},
        message: "duplicate permission",
      }),
      raceRuleCount: 1,
    });
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const result = yield* reconcile(provider);
        expect(result.securityGroupRuleId).toBe("sgr-test");
        expect(fake.calls.filter((call) => call === "authorize")).toHaveLength(
          1,
        );
      }),
    );
  });

  it.effect("passes through other unknown AWS errors", () => {
    const authorizeError = new UnknownAwsError({
      errorTag: "InvalidGroup.NotFound",
      errorData: {},
      message: "group not found",
    });
    const fake = makeClient([], { authorizeError });
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const error = yield* reconcile(provider).pipe(Effect.flip);
        expect(error).toBe(authorizeError);
        expect(fake.calls.filter((call) => call === "authorize")).toHaveLength(
          1,
        );
      }),
    );
  });

  it.effect("rejects an ambiguous duplicate create race", () => {
    const fake = makeClient([], {
      authorizeError: new UnknownAwsError({
        errorTag: "InvalidPermission.Duplicate",
        errorData: {},
        message: "duplicate permission",
      }),
      raceRuleCount: 2,
    });
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const error = yield* reconcile(provider).pipe(Effect.flip);
        expect(error).toBeInstanceOf(SecurityGroupRuleIdentityConflict);
      }),
    );
  });

  it.effect("waits for duplicate race visibility", () => {
    const fake = makeClient([], {
      authorizeError: new UnknownAwsError({
        errorTag: "InvalidPermission.Duplicate",
        errorData: {},
        message: "duplicate permission",
      }),
      raceRuleCount: 1,
      hiddenListReadsAfterAuthorize: 2,
    });
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const result = yield* reconcile(provider);
        expect(result.securityGroupRuleId).toBe("sgr-test");
        expect(fake.listVisibility).toEqual([
          "visible",
          "hidden",
          "hidden",
          "visible",
        ]);
      }),
    );
  });

  it.effect("rejects a foreign duplicate-race winner", () => {
    const fake = makeClient([], {
      authorizeError: new TypedDuplicateError(),
      raceRuleCount: 1,
      raceTags: [],
    });
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const error = yield* reconcile(provider).pipe(Effect.flip);
        expect(error).toBeInstanceOf(SecurityGroupRuleAdoptionUnsupported);
        expect(fake.calls).not.toContain("update-description-ingress");
        expect(fake.calls).not.toContain("createTags");
      }),
    );
  });

  it.effect("fails closed on an exact foreign collision", () => {
    const fake = makeClient([ruleFor({ Tags: [] })]);
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        expect(provider.read).toBeDefined();
        if (!provider.read) return;
        const readError = yield* provider
          .read({
            id: "Rule",
            fqn: "Rule",
            instanceId: "instance",
            olds: props,
            output: undefined,
          })
          .pipe(Effect.flip);
        expect(readError).toBeInstanceOf(SecurityGroupRuleAdoptionUnsupported);
        if (!(readError instanceof SecurityGroupRuleAdoptionUnsupported)) {
          return;
        }
        expect(readError.message).toContain("cannot be adopted");
        const error = yield* reconcile(provider).pipe(Effect.flip);
        expect(error).toBeInstanceOf(SecurityGroupRuleAdoptionUnsupported);
        expect(fake.calls).not.toContain("update-description-ingress");
        expect(fake.calls).not.toContain("createTags");
      }),
    );
  });

  it.effect("refuses cached identity drift", () => {
    const drifted = ruleFor({ FromPort: 3306, ToPort: 3306 });
    const fake = makeClient([drifted]);
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const error = yield* reconcile(provider, outputFor()).pipe(Effect.flip);
        expect(error).toBeInstanceOf(SecurityGroupRuleIdentityDrift);
        expect(fake.calls).not.toContain("update-description-ingress");
      }),
    );
  });

  it.effect("reports cached identity drift during read", () => {
    const drifted = ruleFor({ FromPort: 3306, ToPort: 3306 });
    const fake = makeClient([drifted]);
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        expect(provider.read).toBeDefined();
        if (!provider.read) return;
        const error = yield* provider
          .read({
            id: "Rule",
            fqn: "Rule",
            instanceId: "instance",
            olds: props,
            output: outputFor(),
          })
          .pipe(Effect.flip);
        expect(error).toBeInstanceOf(SecurityGroupRuleIdentityDrift);
      }),
    );
  });

  it.effect("updates only an ingress rule description", () => {
    const oldRule = ruleFor({ Description: "old description" });
    const fake = makeClient([oldRule]);
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const result = yield* reconcile(provider, outputFor(oldRule));
        expect(result.description).toBe("database");
        expect(fake.calls).toContain("update-description-ingress");
        expect(fake.descriptionRequests).toEqual([
          {
            GroupId: "sg-test",
            SecurityGroupRuleDescriptions: [
              {
                SecurityGroupRuleId: "sgr-test",
                Description: "database",
              },
            ],
            DryRun: false,
          },
        ]);
        expect(fake.descriptionRequests[0]).not.toHaveProperty(
          "SecurityGroupRules",
        );
      }),
    );
  });

  it.effect("uses the dedicated egress description operation", () => {
    const egressProps: SecurityGroupRuleProps = {
      ...props,
      type: "egress",
    };
    const oldRule = ruleFor({
      IsEgress: true,
      Description: "old description",
    });
    const fake = makeClient([oldRule]);
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        yield* provider.reconcile({
          id: "Rule",
          fqn: "Rule",
          instanceId: "instance",
          news: egressProps,
          olds: egressProps,
          output: { ...outputFor(oldRule), isEgress: true },
          session,
          bindings: [],
        });
        expect(fake.calls).toContain("update-description-egress");
        expect(fake.calls).not.toContain("update-description-ingress");
      }),
    );
  });

  it.effect("matches AWS-canonicalized IPv4 and IPv6 CIDRs", () => {
    const ipv4Fake = makeClient([ruleFor()]);
    const ipv6Props: SecurityGroupRuleProps = {
      ...props,
      cidrIpv4: undefined,
      cidrIpv6: "2001:0DB8:0000:0000:0001::/64",
    };
    const ipv6Rule = ruleFor({
      CidrIpv4: undefined,
      CidrIpv6: "2001:db8::/64",
    });
    const ipv6Fake = makeClient([ipv6Rule]);
    return Effect.gen(function* () {
      yield* useProvider(ipv4Fake.client, (provider) =>
        Effect.gen(function* () {
          expect(provider.diff).toBeDefined();
          const news = { ...props, cidrIpv4: "10.0.1.42/16" };
          const diff = yield* provider.diff!({
            id: "Rule",
            fqn: "Rule",
            instanceId: "instance",
            news,
            olds: props,
            output: outputFor(),
            oldBindings: [],
            newBindings: [],
          });
          expect(diff).toBeUndefined();
          yield* provider.reconcile({
            id: "Rule",
            fqn: "Rule",
            instanceId: "instance",
            news,
            olds: undefined,
            output: undefined,
            session,
            bindings: [],
          });
        }),
      );
      yield* useProvider(ipv6Fake.client, (provider) =>
        provider.reconcile({
          id: "Rule",
          fqn: "Rule",
          instanceId: "instance",
          news: ipv6Props,
          olds: undefined,
          output: undefined,
          session,
          bindings: [],
        }),
      );
      expect(ipv4Fake.calls).not.toContain("authorize");
      expect(ipv6Fake.calls).not.toContain("authorize");
    });
  });

  it.effect("guards delete with live ownership and identity", () => {
    const fake = makeClient([ruleFor({ Tags: [] })]);
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const error = yield* provider
          .delete({
            id: "Rule",
            fqn: "Rule",
            instanceId: "instance",
            olds: props,
            output: outputFor(),
            session,
            bindings: [],
          })
          .pipe(Effect.flip);
        expect(error).toBeInstanceOf(SecurityGroupRuleForeign);
        expect(fake.calls).not.toContain("revoke");
      }),
    );
  });

  it.effect("guards delete against live identity drift", () => {
    const fake = makeClient([ruleFor({ FromPort: 3306, ToPort: 3306 })]);
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const error = yield* provider
          .delete({
            id: "Rule",
            fqn: "Rule",
            instanceId: "instance",
            olds: props,
            output: outputFor(),
            session,
            bindings: [],
          })
          .pipe(Effect.flip);
        expect(error).toBeInstanceOf(SecurityGroupRuleIdentityDrift);
        expect(fake.calls).not.toContain("revoke");
      }),
    );
  });

  it.effect("uses listed ownership tags during nuke deletion", () => {
    const fake = makeClient([ruleFor()]);
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        yield* provider.delete({
          id: "sgr-test",
          fqn: "sgr-test",
          instanceId: "",
          olds: props,
          output: outputFor(),
          session,
          bindings: [],
        });
        expect(fake.calls).toContain("revoke");
      }),
    );
  });

  it.effect("fails closed when nuke output lacks ownership tags", () => {
    const fake = makeClient([ruleFor()]);
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const error = yield* provider
          .delete({
            id: "sgr-test",
            fqn: "sgr-test",
            instanceId: "",
            olds: props,
            output: { ...outputFor(), tags: {} },
            session,
            bindings: [],
          })
          .pipe(Effect.flip);
        expect(error).toBeInstanceOf(SecurityGroupRuleForeign);
        expect(fake.calls).not.toContain("revoke");
      }),
    );
  });

  it.effect("treats missing delete as idempotent", () => {
    const absent = makeClient();
    const raced = makeClient([ruleFor()], { revokeNotFound: true });
    return Effect.gen(function* () {
      yield* useProvider(absent.client, (provider) =>
        provider.delete({
          id: "Rule",
          fqn: "Rule",
          instanceId: "instance",
          olds: props,
          output: outputFor(),
          session,
          bindings: [],
        }),
      );
      yield* useProvider(raced.client, (provider) =>
        provider.delete({
          id: "Rule",
          fqn: "Rule",
          instanceId: "instance",
          olds: props,
          output: outputFor(),
          session,
          bindings: [],
        }),
      );
      expect(raced.calls.filter((call) => call === "revoke")).toHaveLength(1);
    });
  });

  it.effect("waits for eventual post-create visibility", () => {
    const fake = makeClient([], { hiddenIdReads: 2 });
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const result = yield* reconcile(provider);
        expect(result.securityGroupRuleId).toBe("sgr-test");
        expect(fake.visibility.slice(0, 3)).toEqual([
          "hidden",
          "hidden",
          "visible",
        ]);
      }),
    );
  });

  it.effect("bounds exhausted post-create visibility", () => {
    const fake = makeClient([], { hiddenIdReads: 20 });
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const error = yield* reconcile(provider).pipe(Effect.flip);
        expect(error).toBeInstanceOf(SecurityGroupRuleVisibilityPending);
        expect(fake.calls.filter((call) => call === "authorize")).toHaveLength(
          1,
        );
        expect(fake.visibility.every((state) => state === "hidden")).toBe(true);
      }),
    );
  });
});
