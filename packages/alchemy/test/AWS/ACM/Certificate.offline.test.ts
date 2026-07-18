import {
  Certificate,
  CertificateProvider,
  CertificateValidationRecordConflict,
  type CertificateRoute53Client,
  type CertificateProps,
  waitForRoute53Change,
} from "@/AWS/ACM/Certificate.ts";
import { Unowned } from "@/AdoptPolicy.ts";
import * as Provider from "@/Provider.ts";
import * as route53 from "@distilled.cloud/aws/route-53";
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

const validationRecord = {
  Name: "_validation.jobs-api.dev.datapizza.tech.",
  Type: "CNAME" as const,
  Value: "_token.acm-validations.aws.",
};

const makeValidationRoute53Client = (
  initial: route53.ResourceRecordSet[] = [],
  options: {
    rejectCreate?: boolean;
    raceRecord?: route53.ResourceRecordSet;
    onList?: () => void;
    onCreate?: () => void;
    noSuchChangeOnce?: boolean;
    pendingChange?: boolean;
  } = {},
) => {
  const records = [...initial];
  const calls: Array<{ operation: string; input: unknown }> = [];
  let raceRecord = options.raceRecord;
  let noSuchChange = options.noSuchChangeOnce === true;
  const cloneValue = <A>(value: A) => Effect.sync(() => structuredClone(value));
  const client = {
    listResourceRecordSets: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "ListResourceRecordSets", input });
        options.onList?.();
        return {
          ResourceRecordSets: structuredClone(records),
          IsTruncated: false,
          MaxItems: records.length,
        };
      }),
    changeResourceRecordSets: (input) =>
      Effect.gen(function* () {
        calls.push({ operation: "ChangeResourceRecordSets", input });
        if (raceRecord !== undefined) {
          records.push(yield* cloneValue(raceRecord));
          raceRecord = undefined;
          options.onCreate?.();
          return yield* Effect.fail(
            new route53.InvalidChangeBatch({ message: "record exists" }),
          );
        }
        if (options.rejectCreate) {
          return yield* Effect.fail(
            new route53.InvalidChangeBatch({ message: "create rejected" }),
          );
        }
        const created = input.ChangeBatch.Changes[0]?.ResourceRecordSet;
        if (created !== undefined) records.push(yield* cloneValue(created));
        options.onCreate?.();
        return {
          ChangeInfo: {
            Id: "/change/C1",
            Status: "PENDING",
            SubmittedAt: new Date(0),
          },
        };
      }),
    getChange: (input) =>
      Effect.suspend(() => {
        calls.push({ operation: "GetChange", input });
        if (noSuchChange) {
          noSuchChange = false;
          return Effect.fail(
            new route53.NoSuchChange({ message: "not visible" }),
          );
        }
        return Effect.succeed({
          ChangeInfo: {
            Id: input.Id,
            Status: options.pendingChange ? "PENDING" : "INSYNC",
            SubmittedAt: new Date(0),
          },
        });
      }),
  } satisfies CertificateRoute53Client;
  return { calls, client, records };
};

const makePendingValidationCertificate = () => {
  const arn = "arn:aws:acm:eu-south-1:123456789012:certificate/dns-validation";
  const mock = makeCertificateClient([
    {
      detail: {
        CertificateArn: arn,
        DomainName: props.domainName,
        SubjectAlternativeNames: props.subjectAlternativeNames,
        Status: "PENDING_VALIDATION",
        DomainValidationOptions: [
          {
            DomainName: props.domainName,
            ValidationMethod: "DNS",
            ValidationStatus: "PENDING_VALIDATION",
            ResourceRecord: validationRecord,
          },
        ],
      },
      tags: {
        "alchemy::stack": "tls-ingress-test",
        "alchemy::stage": "test",
        "alchemy::id": "ApiCertificate",
        Name: "jobs-api-certificate",
      },
    },
  ]);
  const issue = () => {
    mock.certificates.get(arn)!.detail.Status = "ISSUED";
  };
  return { arn, issue, mock };
};

const reconcileDnsValidation = (
  certificate: ReturnType<typeof makePendingValidationCertificate>,
  route53Client: CertificateRoute53Client,
  providerOptions: NonNullable<Parameters<typeof CertificateProvider>[2]> = {},
) =>
  Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Certificate);
    return yield* provider.reconcile({
      ...lifecycleInput,
      news: { ...props, hostedZoneId: "/hostedzone/Z123" },
      olds: undefined,
      output: undefined,
      session: testSession,
    });
  }).pipe(
    Effect.provide(
      CertificateProvider(
        certificate.mock.client,
        route53Client,
        providerOptions,
      ),
    ),
    provideAwsLifecycle("eu-south-1"),
  );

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
      "ListCertificates",
      "RequestCertificate",
      "DescribeCertificate",
      "ListTagsForCertificate",
      "ListTagsForCertificate",
    ]);
    expect(
      mock.calls.find(({ operation }) => operation === "RequestCertificate")
        ?.region,
    ).toBe("eu-south-1");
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

it.live("creates a missing DNS validation record without UPSERT", () => {
  const certificate = makePendingValidationCertificate();
  const validation = makeValidationRoute53Client([], {
    onCreate: certificate.issue,
  });
  return reconcileDnsValidation(certificate, validation.client).pipe(
    Effect.map((output) => {
      expect(output.status).toBe("ISSUED");
      expect(validation.records).toEqual([
        {
          Name: validationRecord.Name,
          Type: "CNAME",
          TTL: 60,
          ResourceRecords: [{ Value: validationRecord.Value }],
        },
      ]);
      expect(
        validation.calls.find(
          ({ operation }) => operation === "ChangeResourceRecordSets",
        )?.input,
      ).toMatchObject({
        HostedZoneId: "Z123",
        ChangeBatch: {
          Changes: [{ Action: "CREATE" }],
        },
      });
    }),
  );
});

it.live("reuses an exact DNS validation CNAME without mutation", () => {
  const certificate = makePendingValidationCertificate();
  const validation = makeValidationRoute53Client(
    [
      {
        Name: validationRecord.Name.toUpperCase(),
        Type: "CNAME",
        TTL: 300,
        ResourceRecords: [{ Value: validationRecord.Value.slice(0, -1) }],
      },
    ],
    { onList: certificate.issue },
  );
  return reconcileDnsValidation(certificate, validation.client).pipe(
    Effect.map((output) => {
      expect(output.status).toBe("ISSUED");
      expect(
        validation.calls.some(
          ({ operation }) => operation === "ChangeResourceRecordSets",
        ),
      ).toBe(false);
    }),
  );
});

it.live("rejects a conflicting DNS validation record without mutation", () => {
  const certificate = makePendingValidationCertificate();
  const validation = makeValidationRoute53Client([
    {
      Name: validationRecord.Name,
      Type: "CNAME",
      TTL: 60,
      ResourceRecords: [{ Value: "foreign.example.com." }],
    },
  ]);
  return reconcileDnsValidation(certificate, validation.client).pipe(
    Effect.flip,
    Effect.map((error) => {
      expect(error).toBeInstanceOf(CertificateValidationRecordConflict);
      expect(error).toMatchObject({
        hostedZoneId: "Z123",
        name: validationRecord.Name,
        expectedValue: validationRecord.Value,
        observedValues: ["foreign.example.com."],
      });
      expect(
        validation.calls.some(
          ({ operation }) => operation === "ChangeResourceRecordSets",
        ),
      ).toBe(false);
    }),
  );
});

it.live("rejects a different record type at the validation name", () => {
  const certificate = makePendingValidationCertificate();
  const validation = makeValidationRoute53Client([
    {
      Name: validationRecord.Name,
      Type: "TXT",
      TTL: 60,
      ResourceRecords: [{ Value: '"foreign"' }],
    },
  ]);
  return reconcileDnsValidation(certificate, validation.client).pipe(
    Effect.flip,
    Effect.map((error) => {
      expect(error).toBeInstanceOf(CertificateValidationRecordConflict);
      expect(error).toMatchObject({
        name: validationRecord.Name,
        expectedValue: validationRecord.Value,
        observedValues: ['"foreign"'],
      });
      expect(
        validation.calls.some(
          ({ operation }) => operation === "ChangeResourceRecordSets",
        ),
      ).toBe(false);
    }),
  );
});

it.live("accepts an exact DNS validation record won by a create race", () => {
  const certificate = makePendingValidationCertificate();
  const racedRecord: route53.ResourceRecordSet = {
    Name: validationRecord.Name,
    Type: "CNAME",
    TTL: 60,
    ResourceRecords: [{ Value: validationRecord.Value }],
  };
  const validation = makeValidationRoute53Client([], {
    raceRecord: racedRecord,
    onCreate: certificate.issue,
  });
  return reconcileDnsValidation(certificate, validation.client).pipe(
    Effect.map((output) => {
      expect(output.status).toBe("ISSUED");
      expect(
        validation.calls.filter(
          ({ operation }) => operation === "ChangeResourceRecordSets",
        ),
      ).toHaveLength(1);
      expect(
        validation.calls.filter(
          ({ operation }) => operation === "ListResourceRecordSets",
        ),
      ).toHaveLength(2);
    }),
  );
});

it.live("rejects a conflicting DNS validation create-race winner", () => {
  const certificate = makePendingValidationCertificate();
  const validation = makeValidationRoute53Client([], {
    raceRecord: {
      Name: validationRecord.Name,
      Type: "CNAME",
      TTL: 60,
      ResourceRecords: [{ Value: "foreign.example.com." }],
    },
  });
  return reconcileDnsValidation(certificate, validation.client).pipe(
    Effect.flip,
    Effect.map((error) => {
      expect(error).toBeInstanceOf(CertificateValidationRecordConflict);
      expect(validation.calls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ operation: "ChangeResourceRecordSets" }),
        ]),
      );
      expect(
        validation.calls.filter(
          ({ operation }) => operation === "ListResourceRecordSets",
        ),
      ).toHaveLength(2);
    }),
  );
});

it.live("types an unobservable InvalidChangeBatch as a collision", () => {
  const certificate = makePendingValidationCertificate();
  const validation = makeValidationRoute53Client([], { rejectCreate: true });
  return reconcileDnsValidation(certificate, validation.client).pipe(
    Effect.flip,
    Effect.map((error) => {
      expect(error).toBeInstanceOf(CertificateValidationRecordConflict);
      expect(error).toMatchObject({
        message: "ACM validation record was not found after creation",
        observedValues: [],
      });
      expect(
        validation.calls.some(({ operation }) => operation === "GetChange"),
      ).toBe(false);
    }),
  );
});

it.live("caps validation-record visibility at ten observations", () => {
  const certificate = makePendingValidationCertificate();
  certificate.mock.certificates.get(
    certificate.arn,
  )!.detail.DomainValidationOptions = [];
  const validation = makeValidationRoute53Client();
  return reconcileDnsValidation(certificate, validation.client, {
    validationRecordPollInterval: 0,
  }).pipe(
    Effect.flip,
    Effect.map((error) => {
      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toBe("CertificateValidationRecordPending");
      }
      expect(
        certificate.mock.calls.filter(
          ({ operation }) => operation === "DescribeCertificate",
        ),
      ).toHaveLength(11);
      expect(validation.calls).toEqual([]);
    }),
  );
});

it.live("caps certificate issuance at ten observations", () => {
  const certificate = makePendingValidationCertificate();
  const validation = makeValidationRoute53Client([
    {
      Name: validationRecord.Name,
      Type: "CNAME",
      TTL: 60,
      ResourceRecords: [{ Value: validationRecord.Value }],
    },
  ]);
  return reconcileDnsValidation(certificate, validation.client, {
    issuancePollInterval: 0,
  }).pipe(
    Effect.flip,
    Effect.map((error) => {
      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toBe("CertificatePendingValidation");
      }
      expect(
        certificate.mock.calls.filter(
          ({ operation }) => operation === "DescribeCertificate",
        ),
      ).toHaveLength(11);
    }),
  );
});

it.live("deduplicates repeated ACM validation records", () => {
  const certificate = makePendingValidationCertificate();
  const detail = certificate.mock.certificates.get(certificate.arn)!.detail;
  detail.DomainValidationOptions?.push({
    DomainName: `*.${props.domainName}`,
    ValidationMethod: "DNS",
    ValidationStatus: "PENDING_VALIDATION",
    ResourceRecord: { ...validationRecord },
  });
  const validation = makeValidationRoute53Client([], {
    onCreate: certificate.issue,
  });
  return reconcileDnsValidation(certificate, validation.client).pipe(
    Effect.map(() => {
      expect(
        validation.calls.filter(
          ({ operation }) => operation === "ChangeResourceRecordSets",
        ),
      ).toHaveLength(1);
    }),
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
      olds: props,
      output: output!,
      operation: "adopt",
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
      const legacy = yield* provider.diff!({
        ...lifecycleInput,
        olds: props,
        news: props,
        oldBindings: [],
        newBindings: [],
        output: {
          certificateArn:
            "arn:aws:acm:us-east-1:123456789012:certificate/legacy",
          region: "us-east-1",
        } as never,
      });
      const legacyArnOnly = yield* provider.diff!({
        ...lifecycleInput,
        olds: props,
        news: props,
        oldBindings: [],
        newBindings: [],
        output: {
          certificateArn:
            "arn:aws:acm:us-east-1:123456789012:certificate/legacy-arn-only",
        } as never,
      });
      const explicitRemoval = yield* provider.diff!({
        ...lifecycleInput,
        olds: { ...props, region: "us-east-1" },
        news: props,
        oldBindings: [],
        newBindings: [],
        output: {
          certificateArn:
            "arn:aws:acm:us-east-1:123456789012:certificate/explicit",
          region: "us-east-1",
        } as never,
      });

      expect(same).toBeUndefined();
      expect(changed).toEqual({ action: "replace" });
      expect(renamed).toEqual({ action: "replace" });
      expect(legacy).toBeUndefined();
      expect(legacyArnOnly).toBeUndefined();
      expect(explicitRemoval).toEqual({ action: "replace" });
    }).pipe(
      Effect.provide(CertificateProvider(mock.client)),
      provideAwsLifecycle("eu-south-1"),
    );
  },
);

it.live("recovers attr-less legacy certificates from us-east-1", () => {
  const arn = "arn:aws:acm:us-east-1:123456789012:certificate/legacy-recovery";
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
    const output = yield* provider.reconcile({
      ...lifecycleInput,
      news: props,
      olds: undefined,
      output: undefined,
      session: testSession,
    });

    expect(output).toMatchObject({ certificateArn: arn, region: "us-east-1" });
    expect(
      mock.calls
        .filter(({ operation }) => operation === "ListCertificates")
        .map(({ region }) => region),
    ).toEqual(["eu-south-1", "us-east-1"]);
    expect(
      mock.calls.some(({ operation }) => operation === "RequestCertificate"),
    ).toBe(false);
  }).pipe(
    Effect.provide(CertificateProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.effect("reads attr-less legacy certificates from us-east-1", () => {
  const arn = "arn:aws:acm:us-east-1:123456789012:certificate/legacy-read";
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
      },
    },
  ]);
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Certificate);
    const output = yield* provider.read!({
      ...lifecycleInput,
      olds: props,
      output: undefined,
      recovery: true,
    });
    expect(output).toMatchObject({ certificateArn: arn, region: "us-east-1" });
  }).pipe(
    Effect.provide(CertificateProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.effect("retries an eventually consistent Route53 change", () => {
  const route53Client = makeValidationRoute53Client([], {
    noSuchChangeOnce: true,
  });
  return waitForRoute53Change(
    "/change/C1",
    route53Client.client,
    "0 millis",
  ).pipe(
    Effect.map((change) => {
      expect(change.Status).toBe("INSYNC");
      expect(route53Client.calls).toHaveLength(2);
    }),
  );
});

it.effect("caps Route53 change polling at ten observations", () => {
  const route53Client = makeValidationRoute53Client([], {
    pendingChange: true,
  });
  return waitForRoute53Change(
    "/change/C1",
    route53Client.client,
    "0 millis",
  ).pipe(
    Effect.flip,
    Effect.map((error) => {
      expect(error).toMatchObject({
        _tag: "CertificateRoute53ChangeTimeout",
        observations: 10,
      });
      expect(route53Client.calls).toHaveLength(10);
    }),
  );
});

it.live(
  "lists ambient and legacy certificate regions without duplicates",
  () => {
    const ambientArn =
      "arn:aws:acm:eu-south-1:123456789012:certificate/ambient";
    const legacyArn =
      "arn:aws:acm:us-east-1:123456789012:certificate/legacy-list";
    const certificates = [
      {
        detail: {
          CertificateArn: ambientArn,
          DomainName: "ambient.example.com",
          Status: "ISSUED" as const,
        },
        tags: {
          "alchemy::stack": "tls-ingress-test",
          "alchemy::stage": "test",
          "alchemy::id": "AmbientCertificate",
        },
      },
      {
        detail: {
          CertificateArn: legacyArn,
          DomainName: "legacy.example.com",
          Status: "ISSUED" as const,
        },
        tags: {
          "alchemy::stack": "legacy-stack",
          "alchemy::stage": "production",
          "alchemy::id": "LegacyCertificate",
        },
      },
    ];
    const regional = makeCertificateClient(certificates);
    const east = makeCertificateClient(certificates);
    return Effect.gen(function* () {
      const regionalRows = yield* Effect.gen(function* () {
        const provider = yield* Provider.findProvider(Certificate);
        const rows = yield* provider.list();
        const legacy = rows.find(
          ({ certificateArn }) => certificateArn === legacyArn,
        )!;
        yield* provider.delete({
          ...lifecycleInput,
          id: legacyArn,
          fqn: legacyArn,
          instanceId: "",
          olds: props,
          output: legacy,
          session: testSession,
        });
        return rows;
      }).pipe(
        Effect.provide(CertificateProvider(regional.client)),
        provideAwsLifecycle("eu-south-1"),
      );
      const eastRows = yield* Effect.gen(function* () {
        const provider = yield* Provider.findProvider(Certificate);
        return yield* provider.list();
      }).pipe(
        Effect.provide(CertificateProvider(east.client)),
        provideAwsLifecycle("us-east-1"),
      );

      expect(
        regionalRows.map(({ certificateArn }) => certificateArn).sort(),
      ).toEqual([ambientArn, legacyArn].sort());
      expect(
        regional.calls
          .filter(({ operation }) => operation === "ListCertificates")
          .map(({ region }) => region),
      ).toEqual(["eu-south-1", "us-east-1"]);
      expect(
        regional.calls.find(
          ({ operation }) => operation === "DeleteCertificate",
        ),
      ).toMatchObject({ region: "us-east-1" });
      expect(eastRows).toHaveLength(1);
      expect(
        east.calls.filter(({ operation }) => operation === "ListCertificates"),
      ).toHaveLength(1);
    });
  },
);

it.live("refuses cached certificate mutation after ownership drift", () => {
  const arn = "arn:aws:acm:eu-south-1:123456789012:certificate/ownership-drift";
  const mock = makeCertificateClient([
    {
      detail: {
        CertificateArn: arn,
        DomainName: props.domainName,
        SubjectAlternativeNames: props.subjectAlternativeNames,
        Status: "ISSUED",
      },
      tags: {
        "alchemy::stack": "other-stack",
        "alchemy::stage": "production",
        "alchemy::id": "OtherCertificate",
      },
    },
  ]);
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Certificate);
    const error = yield* provider
      .reconcile({
        ...lifecycleInput,
        news: props,
        olds: props,
        output: {
          certificateArn: arn,
          region: "eu-south-1",
          tags: {
            "alchemy::stack": "tls-ingress-test",
            "alchemy::stage": "test",
            "alchemy::id": "ApiCertificate",
          },
        } as never,
        session: testSession,
      })
      .pipe(Effect.flip);

    expect(error).toMatchObject({ _tag: "OwnedBySomeoneElse" });
    expect(
      mock.calls.some(({ operation }) =>
        [
          "AddTagsToCertificate",
          "RemoveTagsFromCertificate",
          "DeleteCertificate",
        ].includes(operation),
      ),
    ).toBe(false);
  }).pipe(
    Effect.provide(CertificateProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live("refuses cached certificate deletion after ownership drift", () => {
  const arn =
    "arn:aws:acm:eu-south-1:123456789012:certificate/delete-ownership-drift";
  const mock = makeCertificateClient([
    {
      detail: {
        CertificateArn: arn,
        DomainName: props.domainName,
        Status: "ISSUED",
      },
      tags: {
        "alchemy::stack": "other-stack",
        "alchemy::stage": "production",
        "alchemy::id": "OtherCertificate",
      },
    },
  ]);
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Certificate);
    const error = yield* provider
      .delete({
        ...lifecycleInput,
        olds: props,
        output: {
          certificateArn: arn,
          region: "eu-south-1",
          tags: {
            "alchemy::stack": "tls-ingress-test",
            "alchemy::stage": "test",
            "alchemy::id": "ApiCertificate",
          },
        } as never,
        session: testSession,
      })
      .pipe(Effect.flip);

    expect(error).toMatchObject({ _tag: "OwnedBySomeoneElse" });
    expect(
      mock.calls.some(({ operation }) => operation === "DeleteCertificate"),
    ).toBe(false);
  }).pipe(
    Effect.provide(CertificateProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live("treats disappearance during certificate deletion as complete", () => {
  const arn = "arn:aws:acm:eu-south-1:123456789012:certificate/delete-race";
  const mock = makeCertificateClient(
    [
      {
        detail: {
          CertificateArn: arn,
          DomainName: props.domainName,
          Status: "ISSUED",
        },
        tags: {
          "alchemy::stack": "tls-ingress-test",
          "alchemy::stage": "test",
          "alchemy::id": "ApiCertificate",
        },
      },
    ],
    { deleteAfterDescribe: true },
  );
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Certificate);
    yield* provider.delete({
      ...lifecycleInput,
      olds: props,
      output: {
        certificateArn: arn,
        region: "eu-south-1",
        tags: {
          "alchemy::stack": "tls-ingress-test",
          "alchemy::stage": "test",
          "alchemy::id": "ApiCertificate",
        },
      } as never,
      session: testSession,
    });

    expect(
      mock.calls.some(({ operation }) => operation === "DeleteCertificate"),
    ).toBe(false);
  }).pipe(
    Effect.provide(CertificateProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live(
  "treats missing certificate deletion as complete in its ARN region",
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
          operation: "DescribeCertificate",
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
