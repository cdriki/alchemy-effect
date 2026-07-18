import type { CertificateClient } from "@/AWS/ACM/Certificate.ts";
import type { ListenerArn, ListenerClient } from "@/AWS/ELBv2/Listener.ts";
import { AWSEnvironment } from "@/AWS/Environment.ts";
import type { ScopedPlanStatusSession } from "@/Cli/Cli.ts";
import { Stack } from "@/Stack.ts";
import { Stage } from "@/Stage.ts";
import { Region as AwsRegion } from "@distilled.cloud/aws/Region";
import * as acm from "@distilled.cloud/aws/acm";
import * as Credentials from "@distilled.cloud/aws/Credentials";
import * as elbv2 from "@distilled.cloud/aws/elastic-load-balancing-v2";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";

export interface AwsCall {
  operation: string;
  input: unknown;
  region: string;
}

const recordCall = (calls: AwsCall[], operation: string, input: unknown) =>
  Effect.gen(function* () {
    const region = yield* yield* AwsRegion;
    calls.push({ operation, input, region });
    return region;
  });

export interface MockCertificate {
  detail: acm.CertificateDetail;
  tags: Record<string, string>;
}

const cloneValue = <A>(value: A) => Effect.sync(() => structuredClone(value));

export const makeCertificateClient = (
  initial: MockCertificate[] = [],
  options: { pageSize?: number; deleteAfterDescribe?: boolean } = {},
): {
  client: CertificateClient;
  calls: AwsCall[];
  certificates: Map<string, MockCertificate>;
} => {
  const calls: AwsCall[] = [];
  const certificates = new Map(
    initial.map((certificate) => [
      certificate.detail.CertificateArn!,
      {
        detail: { ...certificate.detail },
        tags: { ...certificate.tags },
      },
    ]),
  );
  const certificateInRegion = (certificateArn: string, region: string) =>
    certificateArn.split(":")[3] === region;
  let deleteAfterDescribe = options.deleteAfterDescribe ?? false;

  const listCertificates = (input: acm.ListCertificatesRequest) =>
    Effect.gen(function* () {
      const region = yield* recordCall(calls, "ListCertificates", input);
      return {
        CertificateSummaryList: [...certificates.values()]
          .filter(
            ({ detail }) =>
              detail.CertificateArn !== undefined &&
              certificateInRegion(detail.CertificateArn, region),
          )
          .map(({ detail }) => ({
            CertificateArn: detail.CertificateArn,
            DomainName: detail.DomainName,
          })),
      };
    });

  const listCertificatePages = (input: acm.ListCertificatesRequest) =>
    Stream.fromEffect(recordCall(calls, "ListCertificates", input)).pipe(
      Stream.flatMap((region) => {
        const summaries = [...certificates.values()]
          .filter(
            ({ detail }) =>
              detail.CertificateArn !== undefined &&
              certificateInRegion(detail.CertificateArn, region),
          )
          .map(({ detail }) => ({
            CertificateArn: detail.CertificateArn,
            DomainName: detail.DomainName,
          }));
        const pageSize = options.pageSize ?? Math.max(summaries.length, 1);
        const pages: acm.ListCertificatesResponse[] = [];
        for (let index = 0; index < summaries.length; index += pageSize) {
          pages.push({
            CertificateSummaryList: summaries.slice(index, index + pageSize),
          });
        }
        if (pages.length === 0) pages.push({ CertificateSummaryList: [] });
        return Stream.fromIterable(pages);
      }),
    );

  const client = {
    listCertificates: Object.assign(listCertificates, {
      pages: listCertificatePages,
    }),
    requestCertificate: (input: acm.RequestCertificateRequest) =>
      Effect.gen(function* () {
        const region = yield* recordCall(calls, "RequestCertificate", input);
        const arn = `arn:aws:acm:${region}:123456789012:certificate/mock-${certificates.size + 1}`;
        certificates.set(arn, {
          detail: {
            CertificateArn: arn,
            DomainName: input.DomainName,
            SubjectAlternativeNames: input.SubjectAlternativeNames ?? [],
            DomainValidationOptions: [],
            Status: "PENDING_VALIDATION",
            KeyAlgorithm: input.KeyAlgorithm,
          },
          tags: Object.fromEntries(
            (input.Tags ?? []).map(({ Key, Value }) => [Key, Value ?? ""]),
          ),
        });
        return { CertificateArn: arn };
      }),
    describeCertificate: (input: acm.DescribeCertificateRequest) =>
      Effect.gen(function* () {
        const region = yield* recordCall(calls, "DescribeCertificate", input);
        const certificate = certificates.get(input.CertificateArn);
        if (
          !certificate ||
          !certificateInRegion(input.CertificateArn, region)
        ) {
          return yield* Effect.fail(
            new acm.ResourceNotFoundException({ message: "missing" }),
          );
        }
        const detail = yield* cloneValue(certificate.detail);
        if (deleteAfterDescribe) {
          deleteAfterDescribe = false;
          certificates.delete(input.CertificateArn);
        }
        return { Certificate: detail };
      }),
    listTagsForCertificate: (input: acm.ListTagsForCertificateRequest) =>
      Effect.gen(function* () {
        const region = yield* recordCall(
          calls,
          "ListTagsForCertificate",
          input,
        );
        const certificate = certificates.get(input.CertificateArn);
        if (
          !certificate ||
          !certificateInRegion(input.CertificateArn, region)
        ) {
          return yield* Effect.fail(
            new acm.ResourceNotFoundException({ message: "missing" }),
          );
        }
        return {
          Tags: Object.entries(certificate.tags).map(([Key, Value]) => ({
            Key,
            Value,
          })),
        };
      }),
    addTagsToCertificate: (input: acm.AddTagsToCertificateRequest) =>
      Effect.gen(function* () {
        const region = yield* recordCall(calls, "AddTagsToCertificate", input);
        const certificate = certificates.get(input.CertificateArn);
        if (
          !certificate ||
          !certificateInRegion(input.CertificateArn, region)
        ) {
          return yield* Effect.fail(
            new acm.ResourceNotFoundException({ message: "missing" }),
          );
        }
        for (const { Key, Value } of input.Tags) {
          certificate.tags[Key] = Value ?? "";
        }
        return {};
      }),
    removeTagsFromCertificate: (input: acm.RemoveTagsFromCertificateRequest) =>
      Effect.gen(function* () {
        const region = yield* recordCall(
          calls,
          "RemoveTagsFromCertificate",
          input,
        );
        const certificate = certificates.get(input.CertificateArn);
        if (
          !certificate ||
          !certificateInRegion(input.CertificateArn, region)
        ) {
          return yield* Effect.fail(
            new acm.ResourceNotFoundException({ message: "missing" }),
          );
        }
        for (const { Key } of input.Tags) {
          delete certificate.tags[Key];
        }
        return {};
      }),
    deleteCertificate: (input: acm.DeleteCertificateRequest) =>
      Effect.gen(function* () {
        const region = yield* recordCall(calls, "DeleteCertificate", input);
        if (
          !certificateInRegion(input.CertificateArn, region) ||
          !certificates.delete(input.CertificateArn)
        ) {
          return yield* Effect.fail(
            new acm.ResourceNotFoundException({ message: "missing" }),
          );
        }
        return {};
      }),
  } satisfies CertificateClient;

  return { client, calls, certificates };
};

type DescribedListener = NonNullable<
  elbv2.DescribeListenersOutput["Listeners"]
>[number];
type DescribedAction = DescribedListener["DefaultActions"][number];
type DescribedListenerWithArn = DescribedListener & {
  ListenerArn: ListenerArn;
};

export interface MockListener {
  listener: elbv2.Listener & { ListenerArn: ListenerArn };
  tags: Record<string, string>;
  attributes: Record<string, string>;
  certificates?: elbv2.Certificate[];
}

interface StoredMockListener extends Omit<MockListener, "listener"> {
  listener: DescribedListenerWithArn;
}

const toDescribedAction = (action: elbv2.Action): DescribedAction => ({
  ...action,
  Type: action.Type ?? "forward",
  AuthenticateOidcConfig: {
    ...action.AuthenticateOidcConfig,
    Issuer: action.AuthenticateOidcConfig?.Issuer ?? "",
    AuthorizationEndpoint:
      action.AuthenticateOidcConfig?.AuthorizationEndpoint ?? "",
    TokenEndpoint: action.AuthenticateOidcConfig?.TokenEndpoint ?? "",
    UserInfoEndpoint: action.AuthenticateOidcConfig?.UserInfoEndpoint ?? "",
    ClientId: action.AuthenticateOidcConfig?.ClientId ?? "",
  },
  AuthenticateCognitoConfig: {
    ...action.AuthenticateCognitoConfig,
    UserPoolArn: action.AuthenticateCognitoConfig?.UserPoolArn ?? "",
    UserPoolClientId: action.AuthenticateCognitoConfig?.UserPoolClientId ?? "",
    UserPoolDomain: action.AuthenticateCognitoConfig?.UserPoolDomain ?? "",
  },
  RedirectConfig: {
    ...action.RedirectConfig,
    StatusCode: action.RedirectConfig?.StatusCode ?? "HTTP_301",
  },
  FixedResponseConfig: {
    ...action.FixedResponseConfig,
    StatusCode: action.FixedResponseConfig?.StatusCode ?? "200",
  },
  JwtValidationConfig: {
    ...action.JwtValidationConfig,
    JwksEndpoint: action.JwtValidationConfig?.JwksEndpoint ?? "",
    Issuer: action.JwtValidationConfig?.Issuer ?? "",
    AdditionalClaims: (action.JwtValidationConfig?.AdditionalClaims ?? []).map(
      (claim) => ({
        ...claim,
        Format: claim.Format ?? "single-string",
        Name: claim.Name ?? "",
        Values: claim.Values ?? [],
      }),
    ),
  },
});

const toStoredListener = (entry: MockListener): StoredMockListener => ({
  ...entry,
  tags: { ...entry.tags },
  attributes: { ...entry.attributes },
  certificates: entry.certificates?.map((certificate) => ({ ...certificate })),
  listener: {
    ...entry.listener,
    Certificates: entry.listener.Certificates?.map((certificate) => ({
      ...certificate,
    })),
    DefaultActions: (entry.listener.DefaultActions ?? []).map(
      toDescribedAction,
    ),
  },
});

const omitListenerArn = (
  listener: DescribedListenerWithArn,
): DescribedListener => {
  const { ListenerArn: _listenerArn, ...rest } = listener;
  return rest;
};

export const makeListenerClient = (
  initial: MockListener[] = [],
  options: {
    raceListener?: MockListener;
    deleteAfterDescribe?: boolean;
    loadBalancerMissingOnTags?: boolean;
    attributeDefaults?: Record<string, string>;
    omitCreateListenerArn?: boolean;
    omitModifyListenerArn?: boolean;
  } = {},
): {
  client: ListenerClient;
  calls: AwsCall[];
} => {
  const calls: AwsCall[] = [];
  let raceListener = options.raceListener;
  let deleteAfterDescribe = options.deleteAfterDescribe ?? false;
  const attributeDefaults = options.attributeDefaults ?? {};
  const listeners = new Map<string, StoredMockListener>(
    initial.map((entry) => [
      entry.listener.ListenerArn,
      toStoredListener(entry),
    ]),
  );

  const requireStoredListener = (listenerArn: string | undefined) => {
    const listener = listenerArn ? listeners.get(listenerArn) : undefined;
    return listener
      ? Effect.succeed(listener)
      : Effect.fail(
          new elbv2.ListenerNotFoundException({ Message: "missing" }),
        );
  };

  const findListeners = (input: elbv2.DescribeListenersInput) =>
    [...listeners.values()]
      .map(({ listener }) => listener)
      .filter((listener) =>
        input.ListenerArns
          ? input.ListenerArns.includes(listener.ListenerArn)
          : listener.LoadBalancerArn === input.LoadBalancerArn,
      );

  const describeListeners = (input: elbv2.DescribeListenersInput) =>
    Effect.gen(function* () {
      yield* recordCall(calls, "DescribeListeners", input);
      const found = yield* cloneValue(findListeners(input));
      if (deleteAfterDescribe) {
        deleteAfterDescribe = false;
        for (const listener of found) listeners.delete(listener.ListenerArn);
      }
      return { Listeners: found } satisfies elbv2.DescribeListenersOutput;
    });

  const client = {
    describeListeners: Object.assign(describeListeners, {
      pages: (input: elbv2.DescribeListenersInput) =>
        Stream.fromEffect(describeListeners(input)),
    }),
    describeLoadBalancers: Object.assign(
      (_input: elbv2.DescribeLoadBalancersInput) =>
        Effect.succeed({ LoadBalancers: [] }),
      { pages: () => Stream.succeed({ LoadBalancers: [] }) },
    ),
    createListener: (input: elbv2.CreateListenerInput) =>
      Effect.gen(function* () {
        const region = yield* recordCall(calls, "CreateListener", input);
        if (raceListener) {
          listeners.set(
            raceListener.listener.ListenerArn,
            toStoredListener(raceListener),
          );
          raceListener = undefined;
        }
        if (
          [...listeners.values()].some(
            ({ listener }) =>
              listener.LoadBalancerArn === input.LoadBalancerArn &&
              listener.Port === input.Port,
          )
        ) {
          return yield* Effect.fail(
            new elbv2.DuplicateListenerException({ Message: "duplicate" }),
          );
        }
        const arn: ListenerArn = `arn:aws:elasticloadbalancing:${region}:123456789012:listener/app/mock/${listeners.size + 1}`;
        const stored = toStoredListener({
          listener: {
            ListenerArn: arn,
            LoadBalancerArn: input.LoadBalancerArn,
            Port: input.Port,
            Protocol: input.Protocol,
            Certificates: input.Certificates,
            SslPolicy: input.SslPolicy,
            DefaultActions: input.DefaultActions,
            AlpnPolicy: input.AlpnPolicy,
            MutualAuthentication: input.MutualAuthentication,
          },
          tags: Object.fromEntries(
            (input.Tags ?? []).flatMap(({ Key, Value }) =>
              Key === undefined ? [] : [[Key, Value ?? ""]],
            ),
          ),
          attributes: {},
          certificates: (input.Certificates ?? []).map((certificate) => ({
            ...certificate,
            IsDefault: true,
          })),
        });
        listeners.set(arn, stored);
        return {
          Listeners: [
            options.omitCreateListenerArn
              ? omitListenerArn(stored.listener)
              : yield* cloneValue(stored.listener),
          ],
        } satisfies elbv2.CreateListenerOutput;
      }),
    modifyListener: (input: elbv2.ModifyListenerInput) =>
      Effect.gen(function* () {
        yield* recordCall(calls, "ModifyListener", input);
        const entry = yield* requireStoredListener(input.ListenerArn);
        entry.listener = toStoredListener({
          ...entry,
          listener: {
            ...entry.listener,
            Port: input.Port,
            Protocol: input.Protocol,
            Certificates: input.Certificates,
            SslPolicy: input.SslPolicy,
            DefaultActions: input.DefaultActions,
            AlpnPolicy: input.AlpnPolicy,
            MutualAuthentication: input.MutualAuthentication,
          },
        }).listener;
        entry.certificates = [
          ...(input.Certificates ?? []).map((certificate) => ({
            ...certificate,
            IsDefault: true,
          })),
          ...(entry.certificates ?? []).filter(
            (certificate) => !certificate.IsDefault,
          ),
        ];
        return {
          Listeners: [
            options.omitModifyListenerArn
              ? omitListenerArn(entry.listener)
              : yield* cloneValue(entry.listener),
          ],
        } satisfies elbv2.ModifyListenerOutput;
      }),
    describeListenerCertificates: (
      input: elbv2.DescribeListenerCertificatesInput,
    ) =>
      Effect.gen(function* () {
        yield* recordCall(calls, "DescribeListenerCertificates", input);
        const entry = yield* requireStoredListener(input.ListenerArn);
        return { Certificates: yield* cloneValue(entry.certificates ?? []) };
      }),
    addListenerCertificates: (input: elbv2.AddListenerCertificatesInput) =>
      Effect.gen(function* () {
        yield* recordCall(calls, "AddListenerCertificates", input);
        const entry = yield* requireStoredListener(input.ListenerArn);
        entry.certificates ??= [];
        entry.certificates.push(
          ...(input.Certificates ?? []).map((certificate) => ({
            ...certificate,
            IsDefault: false,
          })),
        );
        return {};
      }),
    removeListenerCertificates: (
      input: elbv2.RemoveListenerCertificatesInput,
    ) =>
      Effect.gen(function* () {
        yield* recordCall(calls, "RemoveListenerCertificates", input);
        const entry = yield* requireStoredListener(input.ListenerArn);
        const removed = new Set(
          (input.Certificates ?? []).map(
            ({ CertificateArn }) => CertificateArn,
          ),
        );
        entry.certificates = (entry.certificates ?? []).filter(
          ({ CertificateArn }) => !removed.has(CertificateArn),
        );
        return {};
      }),
    describeListenerAttributes: (
      input: elbv2.DescribeListenerAttributesInput,
    ) =>
      Effect.gen(function* () {
        yield* recordCall(calls, "DescribeListenerAttributes", input);
        const listener = yield* requireStoredListener(input.ListenerArn);
        return {
          Attributes: Object.entries(listener.attributes).map(
            ([Key, Value]) => ({ Key, Value }),
          ),
        };
      }),
    modifyListenerAttributes: (input: elbv2.ModifyListenerAttributesInput) =>
      Effect.gen(function* () {
        yield* recordCall(calls, "ModifyListenerAttributes", input);
        const entry = yield* requireStoredListener(input.ListenerArn);
        for (const { Key, Value } of input.Attributes ?? []) {
          if (Key !== undefined && Value !== undefined) {
            entry.attributes[Key] =
              Value === "" ? (attributeDefaults[Key] ?? "") : Value;
          }
        }
        return { Attributes: input.Attributes };
      }),
    describeTags: (input: elbv2.DescribeTagsInput) =>
      Effect.gen(function* () {
        yield* recordCall(calls, "DescribeTags", input);
        if (options.loadBalancerMissingOnTags) {
          return yield* Effect.fail(
            new elbv2.LoadBalancerNotFoundException({ Message: "missing" }),
          );
        }
        if (
          (input.ResourceArns ?? []).some(
            (resourceArn) => !listeners.has(resourceArn),
          )
        ) {
          return yield* Effect.fail(
            new elbv2.ListenerNotFoundException({ Message: "missing" }),
          );
        }
        return {
          TagDescriptions: (input.ResourceArns ?? []).map((ResourceArn) => ({
            ResourceArn,
            Tags: Object.entries(listeners.get(ResourceArn)?.tags ?? {}).map(
              ([Key, Value]) => ({ Key, Value }),
            ),
          })),
        };
      }),
    addTags: (input: elbv2.AddTagsInput) =>
      Effect.gen(function* () {
        yield* recordCall(calls, "AddTags", input);
        for (const arn of input.ResourceArns ?? []) {
          const tags = (yield* requireStoredListener(arn)).tags;
          for (const { Key, Value } of input.Tags ?? []) {
            if (Key !== undefined) tags[Key] = Value ?? "";
          }
        }
        return {};
      }),
    removeTags: (input: elbv2.RemoveTagsInput) =>
      Effect.gen(function* () {
        yield* recordCall(calls, "RemoveTags", input);
        for (const arn of input.ResourceArns ?? []) {
          const tags = (yield* requireStoredListener(arn)).tags;
          for (const key of input.TagKeys ?? []) delete tags[key];
        }
        return {};
      }),
    deleteListener: (input: elbv2.DeleteListenerInput) =>
      Effect.gen(function* () {
        yield* recordCall(calls, "DeleteListener", input);
        if (!input.ListenerArn || !listeners.delete(input.ListenerArn)) {
          return yield* Effect.fail(
            new elbv2.ListenerNotFoundException({ Message: "missing" }),
          );
        }
        return {};
      }),
  } satisfies ListenerClient;

  return { client, calls };
};

export const testSession = {
  note: () => Effect.void,
} as unknown as ScopedPlanStatusSession;

export const provideAwsLifecycle =
  (region: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(
        AWSEnvironment,
        Effect.succeed({
          accountId: "123456789012",
          region,
          credentials: Effect.succeed({
            accessKeyId: Redacted.make("test"),
            secretAccessKey: Redacted.make("test"),
            sessionToken: undefined,
          }),
        }),
      ),
      Effect.provideService(Stack, {
        name: "tls-ingress-test",
        stage: "test",
        resources: {},
        bindings: {},
        actions: {},
      } as never),
      Effect.provideService(Stage, "test"),
      Effect.provideService(AwsRegion, Effect.succeed(region)),
      Effect.provide(Credentials.mock),
      Effect.provide(FetchHttpClient.layer),
    );
