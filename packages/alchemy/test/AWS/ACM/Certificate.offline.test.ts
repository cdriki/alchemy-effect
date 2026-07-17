import {
  Certificate,
  CertificateProvider,
  type CertificateProps,
} from "@/AWS/ACM/Certificate.ts";
import { Unowned } from "@/AdoptPolicy.ts";
import * as Provider from "@/Provider.ts";
import { expect, it } from "alchemy-test";
import * as Effect from "effect/Effect";
import {
  makeCertificateClient,
  provideAwsLifecycle,
  testSession,
} from "../TlsIngressMockClients.ts";

const props: CertificateProps = {
  domainName: "jobs-api.dev.datapizza.tech",
  subjectAlternativeNames: ["api.dev.datapizza.tech"],
  tags: { Name: "jobs-api-certificate", "alchemy::id": "spoofed" },
};

const lifecycleInput = {
  id: "ApiCertificate",
  fqn: "ApiCertificate",
  instanceId: "certificate-instance",
  bindings: [],
};

it.live("requests an ACM certificate in the current AWS region", () => {
  const mock = makeCertificateClient();
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Certificate);
    const output = yield* provider.reconcile({
      ...lifecycleInput,
      news: props,
      olds: undefined,
      output: undefined,
      session: testSession,
    });

    expect(output.region).toBe("eu-south-1");
    expect(output.certificateArn).toContain("arn:aws:acm:eu-south-1:");
    expect(mock.calls.map(({ operation }) => operation)).toEqual([
      "ListCertificates",
      "RequestCertificate",
      "DescribeCertificate",
      "ListTagsForCertificate",
      "ListTagsForCertificate",
    ]);
    expect(mock.calls.every(({ region }) => region === "eu-south-1")).toBe(
      true,
    );
    expect(mock.calls[0]?.input).toMatchObject({
      Includes: {
        keyTypes: expect.arrayContaining(["RSA_2048", "EC_prime256v1"]),
      },
    });
  }).pipe(
    Effect.provide(CertificateProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live("allows CloudFront certificates to opt into us-east-1", () => {
  const mock = makeCertificateClient();
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Certificate);
    const output = yield* provider.reconcile({
      ...lifecycleInput,
      news: { ...props, region: "us-east-1" },
      olds: undefined,
      output: undefined,
      session: testSession,
    });

    expect(output.region).toBe("us-east-1");
    expect(mock.calls.every(({ region }) => region === "us-east-1")).toBe(true);
  }).pipe(
    Effect.provide(CertificateProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live("reports a foreign matching certificate as unowned", () => {
  const arn =
    "arn:aws:acm:eu-south-1:123456789012:certificate/foreign-certificate";
  const mock = makeCertificateClient([
    {
      detail: {
        CertificateArn: arn,
        DomainName: props.domainName,
        SubjectAlternativeNames: props.subjectAlternativeNames,
        Status: "ISSUED",
      },
      tags: { Name: "foreign" },
    },
  ]);
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Certificate);
    const output = yield* provider.read!({
      ...lifecycleInput,
      olds: props,
      output: undefined,
    });

    expect(output?.certificateArn).toBe(arn);
    expect(Unowned.is(output)).toBe(true);

    const adopted = yield* provider.reconcile({
      ...lifecycleInput,
      news: props,
      olds: undefined,
      output: output!,
      session: testSession,
    });
    expect(adopted.tags).toEqual({
      "alchemy::stack": "tls-ingress-test",
      "alchemy::stage": "test",
      "alchemy::id": "ApiCertificate",
      Name: "jobs-api-certificate",
    });
  }).pipe(
    Effect.provide(CertificateProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live("recovers interrupted creation and repairs observed tag drift", () => {
  const arn =
    "arn:aws:acm:eu-south-1:123456789012:certificate/interrupted-certificate";
  const mock = makeCertificateClient([
    {
      detail: {
        CertificateArn: arn,
        DomainName: props.domainName,
        SubjectAlternativeNames: props.subjectAlternativeNames,
        Status: "ISSUED",
      },
      tags: {
        "alchemy::stack": "tls-ingress-test",
        "alchemy::stage": "test",
        "alchemy::id": "ApiCertificate",
        Name: "stale-name",
        Obsolete: "remove-me",
      },
    },
  ]);
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Certificate);
    const output = yield* provider.reconcile({
      ...lifecycleInput,
      news: props,
      olds: undefined,
      output: undefined,
      session: testSession,
    });

    expect(output.certificateArn).toBe(arn);
    expect(
      mock.calls.some(({ operation }) => operation === "RequestCertificate"),
    ).toBe(false);
    expect(mock.calls.map(({ operation }) => operation)).toContain(
      "AddTagsToCertificate",
    );
    expect(mock.calls.map(({ operation }) => operation)).toContain(
      "RemoveTagsFromCertificate",
    );
    expect(mock.certificates.get(arn)?.tags).toEqual({
      "alchemy::stack": "tls-ingress-test",
      "alchemy::stage": "test",
      "alchemy::id": "ApiCertificate",
      Name: "jobs-api-certificate",
    });
  }).pipe(
    Effect.provide(CertificateProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live("recovers an owned certificate from a later list page", () => {
  const arn =
    "arn:aws:acm:eu-south-1:123456789012:certificate/later-page-certificate";
  const mock = makeCertificateClient(
    [
      {
        detail: {
          CertificateArn:
            "arn:aws:acm:eu-south-1:123456789012:certificate/first-page",
          DomainName: "other.example.com",
          SubjectAlternativeNames: [],
        },
        tags: { Name: "other" },
      },
      {
        detail: {
          CertificateArn: arn,
          DomainName: props.domainName,
          SubjectAlternativeNames: props.subjectAlternativeNames,
          Status: "ISSUED",
        },
        tags: {
          "alchemy::stack": "tls-ingress-test",
          "alchemy::stage": "test",
          "alchemy::id": "ApiCertificate",
          Name: "jobs-api-certificate",
        },
      },
    ],
    { pageSize: 1 },
  );
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Certificate);
    const output = yield* provider.reconcile({
      ...lifecycleInput,
      news: props,
      olds: undefined,
      output: undefined,
      session: testSession,
    });

    expect(output.certificateArn).toBe(arn);
    expect(
      mock.calls.some(({ operation }) => operation === "RequestCertificate"),
    ).toBe(false);
  }).pipe(
    Effect.provide(CertificateProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live(
  "does not recover an owned certificate with replaced properties",
  () => {
    const oldArn =
      "arn:aws:acm:eu-south-1:123456789012:certificate/old-key-algorithm";
    const mock = makeCertificateClient([
      {
        detail: {
          CertificateArn: oldArn,
          DomainName: props.domainName,
          SubjectAlternativeNames: props.subjectAlternativeNames,
          Status: "ISSUED",
          KeyAlgorithm: "EC_prime256v1",
        },
        tags: {
          "alchemy::stack": "tls-ingress-test",
          "alchemy::stage": "test",
          "alchemy::id": "ApiCertificate",
          Name: "jobs-api-certificate",
        },
      },
    ]);
    return Effect.gen(function* () {
      const provider = yield* Provider.findProvider(Certificate);
      const output = yield* provider.reconcile({
        ...lifecycleInput,
        news: props,
        olds: undefined,
        output: undefined,
        session: testSession,
      });

      expect(output.certificateArn).not.toBe(oldArn);
      expect(mock.calls.map(({ operation }) => operation)).toContain(
        "RequestCertificate",
      );
    }).pipe(
      Effect.provide(CertificateProvider(mock.client)),
      provideAwsLifecycle("eu-south-1"),
    );
  },
);

it.live("does not mutate an already converged certificate", () => {
  const arn =
    "arn:aws:acm:eu-south-1:123456789012:certificate/converged-certificate";
  const mock = makeCertificateClient([
    {
      detail: {
        CertificateArn: arn,
        DomainName: props.domainName,
        SubjectAlternativeNames: props.subjectAlternativeNames,
        Status: "ISSUED",
      },
      tags: {
        "alchemy::stack": "tls-ingress-test",
        "alchemy::stage": "test",
        "alchemy::id": "ApiCertificate",
        Name: "jobs-api-certificate",
      },
    },
  ]);
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Certificate);
    yield* provider.reconcile({
      ...lifecycleInput,
      news: props,
      olds: props,
      output: {
        certificateArn: arn,
        region: "eu-south-1",
      } as never,
      session: testSession,
    });

    expect(
      mock.calls.filter(({ operation }) =>
        [
          "RequestCertificate",
          "AddTagsToCertificate",
          "RemoveTagsFromCertificate",
        ].includes(operation),
      ),
    ).toEqual([]);
  }).pipe(
    Effect.provide(CertificateProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live(
  "replaces certificates only when their effective region changes",
  () => {
    const mock = makeCertificateClient();
    return Effect.gen(function* () {
      const provider = yield* Provider.findProvider(Certificate);
      const same = yield* provider.diff!({
        ...lifecycleInput,
        olds: props,
        news: { ...props, region: "eu-south-1" },
        oldBindings: [],
        newBindings: [],
        output: undefined,
      });
      const changed = yield* provider.diff!({
        ...lifecycleInput,
        olds: props,
        news: { ...props, region: "us-east-1" },
        oldBindings: [],
        newBindings: [],
        output: undefined,
      });
      const renamed = yield* provider.diff!({
        ...lifecycleInput,
        olds: props,
        news: { ...props, domainName: "renamed.example.com" },
        oldBindings: [],
        newBindings: [],
        output: undefined,
      });

      expect(same).toBeUndefined();
      expect(changed).toEqual({ action: "replace" });
      expect(renamed).toEqual({ action: "replace" });
    }).pipe(
      Effect.provide(CertificateProvider(mock.client)),
      provideAwsLifecycle("eu-south-1"),
    );
  },
);

it.live(
  "deletes legacy and already-missing certificates in their ARN region",
  () => {
    const arn =
      "arn:aws:acm:us-east-1:123456789012:certificate/legacy-certificate";
    const mock = makeCertificateClient();
    return Effect.gen(function* () {
      const provider = yield* Provider.findProvider(Certificate);
      yield* provider.delete({
        ...lifecycleInput,
        olds: props,
        output: { certificateArn: arn } as never,
        session: testSession,
      });

      expect(mock.calls).toEqual([
        {
          operation: "DeleteCertificate",
          input: { CertificateArn: arn },
          region: "us-east-1",
        },
      ]);
    }).pipe(
      Effect.provide(CertificateProvider(mock.client)),
      provideAwsLifecycle("eu-south-1"),
    );
  },
);
