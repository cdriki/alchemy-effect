import {
  Region as AwsRegion,
  type RegionName,
} from "@distilled.cloud/aws/Region";
import * as acm from "@distilled.cloud/aws/acm";
import * as route53 from "@distilled.cloud/aws/route-53";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { deepEqual, isResolved } from "../../Diff.ts";
import { Unowned } from "../../AdoptPolicy.ts";
import * as Provider from "../../Provider.ts";
import { Resource } from "../../Resource.ts";
import {
  createInternalTags,
  createTagsList,
  diffTags,
  hasAlchemyTags,
} from "../../Tags.ts";
import type { Providers } from "../Providers.ts";
import { AWSEnvironment } from "../Environment.ts";

type Operation<Fn extends (...args: any[]) => any> = (
  ...args: Parameters<Fn>
) => ReturnType<Fn>;

export interface CertificateClient {
  addTagsToCertificate: Operation<typeof acm.addTagsToCertificate>;
  deleteCertificate: Operation<typeof acm.deleteCertificate>;
  describeCertificate: Operation<typeof acm.describeCertificate>;
  listCertificates: Operation<typeof acm.listCertificates> & {
    pages: typeof acm.listCertificates.pages;
  };
  listTagsForCertificate: Operation<typeof acm.listTagsForCertificate>;
  removeTagsFromCertificate: Operation<typeof acm.removeTagsFromCertificate>;
  requestCertificate: Operation<typeof acm.requestCertificate>;
}

export interface CertificateProps {
  /**
   * Primary domain name for the certificate.
   */
  domainName: string;
  /**
   * AWS region in which to request and manage the certificate.
   *
   * Defaults to the resource's current AWS region. CloudFront viewer
   * certificates must explicitly set `"us-east-1"` when the stack runs in a
   * different region. Changing the effective region replaces the certificate.
   */
  region?: RegionName;
  /**
   * Additional domain names to include on the certificate.
   */
  subjectAlternativeNames?: string[];
  /**
   * Validation method for the certificate request.
   * @default "DNS"
   */
  validationMethod?: acm.ValidationMethod;
  /**
   * Route 53 hosted zone used to auto-create DNS validation records.
   *
   * When provided together with `validationMethod: "DNS"`, the certificate
   * provider will upsert the validation records and wait for issuance.
   */
  hostedZoneId?: string;
  /**
   * Requested key algorithm.
   */
  keyAlgorithm?: acm.KeyAlgorithm;
  /**
   * Certificate transparency logging preference.
   */
  certificateTransparencyLoggingPreference?: "ENABLED" | "DISABLED" | undefined;
  /**
   * User-defined tags to apply to the certificate.
   */
  tags?: Record<string, string>;
}

export interface Certificate extends Resource<
  "AWS.ACM.Certificate",
  CertificateProps,
  {
    /**
     * ARN of the certificate.
     */
    certificateArn: string;
    /** AWS region containing the certificate. */
    region: RegionName;
    /**
     * Primary domain name of the certificate.
     */
    domainName: string;
    /**
     * Additional subject alternative names on the certificate.
     */
    subjectAlternativeNames: string[];
    /**
     * Current ACM certificate status.
     */
    status: acm.CertificateStatus | undefined;
    /**
     * ACM-managed domain validation details, including DNS validation records.
     */
    domainValidationOptions: acm.DomainValidation[];
    /**
     * Requested validation method.
     */
    validationMethod: acm.ValidationMethod | undefined;
    /**
     * Requested key algorithm.
     */
    keyAlgorithm: acm.KeyAlgorithm | undefined;
    /**
     * Route 53 hosted zone used for automatic DNS validation, when configured.
     */
    hostedZoneId: string | undefined;
    /**
     * Current tags on the certificate.
     */
    tags: Record<string, string>;
    /**
     * Certificate issue timestamp, when issued.
     */
    issuedAt: Date | undefined;
    /**
     * Certificate expiration timestamp, when issued.
     */
    notAfter: Date | undefined;
  },
  never,
  Providers
> {}

/**
 * An ACM certificate for regional or global AWS endpoints.
 *
 * Certificates default to the resource's current AWS region. Set
 * `region: "us-east-1"` explicitly for CloudFront viewer certificates. When
 * `hostedZoneId` is provided for DNS validation, the provider creates or
 * updates the Route 53 validation records and waits for issuance.
 *
 * Before `2.0.0-beta.64`, certificates implicitly used `us-east-1`. Existing
 * state remains manageable because the provider recovers the region from the
 * persisted certificate ARN. Callers that relied on the old CloudFront default
 * must add `region: "us-east-1"`; changing a certificate's effective region
 * replaces it.
 * @resource
 * @section Requesting Certificates
 * @example DNS-Validated Certificate
 * ```typescript
 * const cert = yield* Certificate("WebsiteCertificate", {
 *   domainName: "www.example.com",
 *   hostedZoneId: "Z1234567890",
 * });
 * ```
 *
 * @example Certificate With SANs
 * ```typescript
 * const cert = yield* Certificate("WebsiteCertificate", {
 *   domainName: "example.com",
 *   subjectAlternativeNames: ["www.example.com"],
 *   hostedZoneId: "Z1234567890",
 * });
 * ```
 *
 * @section CloudFront Certificates
 * @example Certificate in us-east-1
 * ```typescript
 * const cert = yield* Certificate("CloudFrontCertificate", {
 *   domainName: "www.example.com",
 *   hostedZoneId: "Z1234567890",
 *   region: "us-east-1",
 * });
 * ```
 */
export const Certificate = Resource<Certificate>("AWS.ACM.Certificate");

export const CertificateProvider = (client: CertificateClient = acm) =>
  Provider.effect(
    Certificate,
    Effect.gen(function* () {
      const describeCertificate = Effect.fn(function* (
        certificateArn: string,
        region: RegionName,
      ) {
        return yield* withAcmRegion(
          client.describeCertificate({ CertificateArn: certificateArn }).pipe(
            Effect.map((response) => response.Certificate),
            Effect.catchTag("ResourceNotFoundException", () =>
              Effect.succeed(undefined),
            ),
          ),
          region,
        );
      });

      const listCertificateTags = Effect.fn(function* (
        certificateArn: string,
        region: RegionName,
      ) {
        return yield* withAcmRegion(
          client
            .listTagsForCertificate({ CertificateArn: certificateArn })
            .pipe(
              Effect.map((response) => toTagRecord(response.Tags)),
              Effect.catchTag("ResourceNotFoundException", () =>
                Effect.succeed({}),
              ),
            ),
          region,
        );
      });

      const findCertificate = Effect.fn(function* (
        id: string,
        props: CertificateProps,
        region: RegionName,
      ) {
        const summaries = yield* withAcmRegion(
          client.listCertificates
            .pages({
              Includes: {
                keyTypes: props.keyAlgorithm
                  ? [props.keyAlgorithm]
                  : allKeyAlgorithms,
              },
            })
            .pipe(
              Stream.runCollect,
              Effect.map((pages) =>
                Array.from(pages).flatMap(
                  (page) => page.CertificateSummaryList ?? [],
                ),
              ),
            ),
          region,
        );

        const matching = summaries.filter(
          (summary) => summary.DomainName === props.domainName,
        );

        let foreign:
          | {
              detail: acm.CertificateDetail;
              tags: Record<string, string>;
              owned: false;
            }
          | undefined;
        for (const summary of matching) {
          if (!summary.CertificateArn) {
            continue;
          }
          const detail = yield* describeCertificate(
            summary.CertificateArn,
            region,
          );
          if (!detail?.CertificateArn) {
            continue;
          }
          if (!certificateMatchesProps(detail, props)) {
            continue;
          }
          const tags = yield* listCertificateTags(
            detail.CertificateArn,
            region,
          );
          if (yield* hasAlchemyTags(id, tags)) {
            return { detail, tags, owned: true as const };
          }
          foreign ??= { detail, tags, owned: false as const };
        }

        return foreign;
      });

      const waitForValidationRecords = Effect.fn(function* (
        certificateArn: string,
        region: RegionName,
      ) {
        return yield* describeCertificate(certificateArn, region).pipe(
          Effect.flatMap((detail) => {
            const validations = detail?.DomainValidationOptions ?? [];
            if (
              validations.length === 0 ||
              validations.some((option) => option.ResourceRecord === undefined)
            ) {
              return Effect.fail(
                new Error("CertificateValidationRecordPending"),
              );
            }
            return Effect.succeed(detail!);
          }),
          Effect.retry({
            while: (error) =>
              error instanceof Error &&
              error.message === "CertificateValidationRecordPending",
            schedule: Schedule.max([
              Schedule.fixed("2 seconds"),
              Schedule.recurs(60),
            ]),
          }),
        );
      });

      const waitForIssued = Effect.fn(function* (
        certificateArn: string,
        region: RegionName,
      ) {
        return yield* describeCertificate(certificateArn, region).pipe(
          Effect.flatMap((detail) => {
            if (!detail?.CertificateArn) {
              return Effect.fail(new Error("CertificateNotFound"));
            }
            if (detail.Status === "ISSUED") {
              return Effect.succeed(detail);
            }
            if (isTerminalFailure(detail.Status)) {
              return Effect.fail(
                new Error(
                  `Certificate issuance failed with status ${detail.Status}${detail.FailureReason ? ` (${detail.FailureReason})` : ""}`,
                ),
              );
            }
            return Effect.fail(new Error("CertificatePendingValidation"));
          }),
          Effect.retry({
            while: (error) =>
              error instanceof Error &&
              error.message === "CertificatePendingValidation",
            schedule: Schedule.max([
              Schedule.fixed("10 seconds"),
              Schedule.recurs(60),
            ]),
          }),
        );
      });

      const upsertValidationRecords = Effect.fn(function* (
        hostedZoneId: string,
        certificate: acm.CertificateDetail,
      ) {
        const changes = (certificate.DomainValidationOptions ?? [])
          .flatMap((option) =>
            option.ResourceRecord ? [option.ResourceRecord] : [],
          )
          .map((record) => ({
            Action: "UPSERT" as const,
            ResourceRecordSet: {
              Name: record.Name,
              Type: record.Type,
              TTL: 60,
              ResourceRecords: [{ Value: record.Value }],
            },
          }));

        if (changes.length === 0) {
          return;
        }

        const response = yield* route53.changeResourceRecordSets({
          HostedZoneId: normalizeHostedZoneId(hostedZoneId),
          ChangeBatch: {
            Comment: "Alchemy ACM DNS validation",
            Changes: changes,
          },
        });

        yield* waitForRoute53Change(response.ChangeInfo.Id);
      });

      return {
        stables: ["certificateArn", "region"],
        list: () =>
          Effect.gen(function* () {
            const region = yield* currentRegion;
            // Enumerate every certificate in the ambient region, then hydrate
            // each to the full Attributes shape via describe + list tags.
            const summaries = yield* withAcmRegion(
              client.listCertificates
                .pages({ Includes: { keyTypes: allKeyAlgorithms } })
                .pipe(
                  Stream.runCollect,
                  Effect.map((chunk) =>
                    Array.from(chunk).flatMap(
                      (page) => page.CertificateSummaryList ?? [],
                    ),
                  ),
                ),
              region,
            );
            const rows = yield* Effect.forEach(
              summaries,
              (summary) =>
                Effect.gen(function* () {
                  if (!summary.CertificateArn) {
                    return undefined;
                  }
                  const detail = yield* describeCertificate(
                    summary.CertificateArn,
                    region,
                  );
                  if (!detail?.CertificateArn) {
                    return undefined;
                  }
                  const tags = yield* listCertificateTags(
                    detail.CertificateArn,
                    region,
                  );
                  return toAttrs(
                    {
                      domainName: detail.DomainName ?? "",
                      validationMethod:
                        detail.DomainValidationOptions?.[0]?.ValidationMethod,
                    },
                    detail,
                    tags,
                    region,
                  );
                }),
              { concurrency: 10 },
            );
            return rows.filter(
              (row): row is ReturnType<typeof toAttrs> => row !== undefined,
            );
          }),
        diff: Effect.fn(function* ({ olds, news: _news, output }) {
          if (!isResolved(_news)) return undefined;
          const news = _news as typeof olds;
          const ambientRegion = yield* currentRegion;
          const oldRegion =
            output?.region ??
            regionFromArn(output?.certificateArn) ??
            olds.region ??
            ambientRegion;
          const newRegion = news.region ?? ambientRegion;
          if (
            oldRegion !== newRegion ||
            olds.domainName !== news.domainName ||
            !deepEqual(
              normalizeSanList(olds.subjectAlternativeNames),
              normalizeSanList(news.subjectAlternativeNames),
            ) ||
            (olds.validationMethod ?? defaultValidationMethod) !==
              (news.validationMethod ?? defaultValidationMethod) ||
            olds.keyAlgorithm !== news.keyAlgorithm ||
            olds.certificateTransparencyLoggingPreference !==
              news.certificateTransparencyLoggingPreference
          ) {
            return { action: "replace" } as const;
          }
        }),
        read: Effect.fn(function* ({ id, olds, output }) {
          const region = yield* resolveCertificateRegion(olds, output);
          // `olds.domainName` may be `undefined` when a `creating` row was
          // persisted before upstream Outputs resolved — without a domain
          // there is nothing to search for, so report "not found" and let
          // the engine re-drive the create (reconcile finds any managed
          // certificate by tags before requesting a new one).
          const found = output?.certificateArn
            ? yield* describeCertificate(output.certificateArn, region).pipe(
                Effect.flatMap((detail) =>
                  detail?.CertificateArn
                    ? listCertificateTags(detail.CertificateArn, region).pipe(
                        Effect.map((tags) => ({ detail, tags })),
                      )
                    : Effect.succeed(undefined),
                ),
              )
            : olds?.domainName !== undefined
              ? yield* findCertificate(id, olds, region)
              : undefined;

          if (!found?.detail.CertificateArn) {
            return undefined;
          }

          const attrs = toAttrs(
            olds ?? { domainName: found.detail.DomainName! },
            found.detail,
            found.tags,
            region,
          );
          return (yield* hasAlchemyTags(id, found.tags))
            ? attrs
            : Unowned(attrs);
        }),
        reconcile: Effect.fn(function* ({
          id,
          instanceId,
          news,
          output,
          session,
        }) {
          const region = yield* resolveCertificateRegion(news, output);
          const internalTags = yield* createInternalTags(id);
          const desiredTags = { ...news.tags, ...internalTags };

          // Observe — find the live certificate. Domain + SAN combo plus
          // alchemy-owned tags identify a certificate uniquely; if we have
          // a cached ARN, prefer that as the fast path. ACM certificates
          // can't be renamed, and most fields trigger replace via diff,
          // so the only real ensure path is "request if no managed
          // certificate exists".
          let certificate = output?.certificateArn
            ? yield* describeCertificate(output.certificateArn, region)
            : undefined;
          if (!certificate?.CertificateArn) {
            const found = yield* findCertificate(id, news, region);
            certificate = found?.owned ? found.detail : undefined;
          }

          // Ensure — request a new certificate if none exists. The
          // `IdempotencyToken` (derived from `instanceId`) makes the
          // request safe to retry.
          if (!certificate?.CertificateArn) {
            certificate = yield* withAcmRegion(
              client
                .requestCertificate({
                  DomainName: news.domainName,
                  SubjectAlternativeNames: news.subjectAlternativeNames,
                  ValidationMethod:
                    news.validationMethod ?? defaultValidationMethod,
                  KeyAlgorithm: news.keyAlgorithm,
                  Options: news.certificateTransparencyLoggingPreference
                    ? {
                        CertificateTransparencyLoggingPreference:
                          news.certificateTransparencyLoggingPreference,
                      }
                    : undefined,
                  IdempotencyToken: instanceId
                    .replaceAll(/[^a-zA-Z0-9]/g, "")
                    .slice(0, 32),
                  Tags: createTagsList(desiredTags),
                })
                .pipe(
                  Effect.flatMap((response) =>
                    response.CertificateArn
                      ? describeCertificate(
                          response.CertificateArn,
                          region,
                        ).pipe(Effect.map((detail) => detail!))
                      : Effect.fail(
                          new Error(
                            "requestCertificate returned no certificate ARN",
                          ),
                        ),
                  ),
                ),
              region,
            );
          }

          if (!certificate?.CertificateArn) {
            return yield* Effect.fail(
              new Error("Failed to obtain ACM certificate"),
            );
          }

          const certificateArn = certificate.CertificateArn;
          yield* session.note(certificateArn);

          // Sync DNS validation. If the user wired a hostedZoneId, ensure
          // validation records are upserted and the cert reaches `ISSUED`.
          // For an already-issued cert this is mostly a fast-path: we only
          // wait for validation records when the cert isn't already issued.
          const shouldAutoValidate =
            (news.validationMethod ?? defaultValidationMethod) === "DNS" &&
            news.hostedZoneId !== undefined;

          if (shouldAutoValidate && certificate.Status !== "ISSUED") {
            const withRecords = yield* waitForValidationRecords(
              certificateArn,
              region,
            );
            yield* upsertValidationRecords(news.hostedZoneId!, withRecords);
            certificate = yield* waitForIssued(certificateArn, region);
          }

          // Sync tags — diff observed cloud tags against desired so
          // adoption rewrites ownership tags correctly.
          const observedTags = yield* listCertificateTags(
            certificateArn,
            region,
          );
          const { removed, upsert } = diffTags(observedTags, desiredTags);

          if (upsert.length > 0) {
            yield* withAcmRegion(
              client.addTagsToCertificate({
                CertificateArn: certificateArn,
                Tags: upsert,
              }),
              region,
            );
          }
          if (removed.length > 0) {
            yield* withAcmRegion(
              client.removeTagsFromCertificate({
                CertificateArn: certificateArn,
                Tags: removed.map((Key) => ({ Key })),
              }),
              region,
            );
          }

          // Re-read so the returned attributes reflect any tag mutation.
          const finalTags = yield* listCertificateTags(certificateArn, region);
          return toAttrs(news, certificate, finalTags, region);
        }),
        delete: Effect.fn(function* ({ olds, output }) {
          const region = yield* resolveCertificateRegion(olds, output);
          yield* withAcmRegion(
            client
              .deleteCertificate({
                CertificateArn: output.certificateArn,
              })
              .pipe(
                Effect.retry({
                  while: (e) => e._tag === "ConflictException",
                  schedule: Schedule.max([
                    Schedule.fixed("2 seconds"),
                    Schedule.recurs(15),
                  ]),
                }),
                Effect.catchTag("ResourceNotFoundException", () => Effect.void),
              ),
            region,
          );
        }),
      };
    }),
  );

/** @internal */
export const waitForRoute53Change = Effect.fn(function* (changeId: string) {
  return yield* route53
    .getChange({
      Id: changeId.replace(/^\/change\//, ""),
    })
    .pipe(
      Effect.map((response) => response.ChangeInfo),
      Effect.flatMap((changeInfo) =>
        changeInfo.Status === "INSYNC"
          ? Effect.succeed(changeInfo)
          : Effect.fail(new Error("Route53ChangePending")),
      ),
      Effect.retry({
        while: (error) =>
          error instanceof Error && error.message === "Route53ChangePending",
        schedule: Schedule.max([
          Schedule.fixed("2 seconds"),
          Schedule.recurs(60),
        ]),
      }),
    );
});

const defaultValidationMethod = "DNS" as const;
const allKeyAlgorithms: acm.KeyAlgorithm[] = [
  "RSA_1024",
  "RSA_2048",
  "RSA_3072",
  "RSA_4096",
  "EC_prime256v1",
  "EC_secp384r1",
  "EC_secp521r1",
];

const withAcmRegion = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  region: RegionName,
) =>
  // `AwsRegion`'s service value is an `Effect<RegionName>` (see
  // `@distilled.cloud/aws/Region`), so it must be provided as an effect, not a
  // bare string — providing a raw string yields a primitive into the run loop.
  effect.pipe(Effect.provideService(AwsRegion, Effect.succeed(region)));

const currentRegion = AWSEnvironment.current.pipe(
  Effect.map(({ region }) => region as RegionName),
);

const regionFromArn = (certificateArn: string | undefined) =>
  certificateArn?.match(/^arn:[^:]+:acm:([^:]+):/)?.[1] as
    | RegionName
    | undefined;

const resolveCertificateRegion = Effect.fn(function* (
  props: CertificateProps | undefined,
  output: Certificate["Attributes"] | undefined,
) {
  return (
    output?.region ??
    regionFromArn(output?.certificateArn) ??
    props?.region ??
    (yield* currentRegion)
  );
});

const normalizeHostedZoneId = (hostedZoneId: string) =>
  hostedZoneId.replace(/^\/hostedzone\//, "");

const normalizeSanList = (names: string[] | undefined) =>
  [...(names ?? [])].sort((a, b) => a.localeCompare(b));

const certificateMatchesProps = (
  detail: acm.CertificateDetail,
  props: CertificateProps,
) =>
  detail.DomainName === props.domainName &&
  deepEqual(
    normalizeSanList(detail.SubjectAlternativeNames),
    normalizeSanList(props.subjectAlternativeNames),
  ) &&
  (detail.DomainValidationOptions?.[0]?.ValidationMethod ??
    defaultValidationMethod) ===
    (props.validationMethod ?? defaultValidationMethod) &&
  (detail.KeyAlgorithm ?? "RSA_2048") === (props.keyAlgorithm ?? "RSA_2048") &&
  (detail.Options?.CertificateTransparencyLoggingPreference ?? "ENABLED") ===
    (props.certificateTransparencyLoggingPreference ?? "ENABLED");

const toTagRecord = (tags: acm.Tag[] | undefined) =>
  Object.fromEntries(
    (tags ?? [])
      .filter(
        (tag): tag is { Key: string; Value: string } =>
          typeof tag.Key === "string" && typeof tag.Value === "string",
      )
      .map((tag) => [tag.Key, tag.Value]),
  );

const toAttrs = (
  props: CertificateProps,
  detail: acm.CertificateDetail,
  tags: Record<string, string>,
  region: RegionName,
) => ({
  certificateArn: detail.CertificateArn!,
  region,
  domainName: detail.DomainName ?? props.domainName,
  subjectAlternativeNames: detail.SubjectAlternativeNames ?? [],
  status: detail.Status,
  domainValidationOptions: detail.DomainValidationOptions ?? [],
  validationMethod: props.validationMethod ?? defaultValidationMethod,
  keyAlgorithm: detail.KeyAlgorithm ?? props.keyAlgorithm,
  hostedZoneId: props.hostedZoneId
    ? normalizeHostedZoneId(props.hostedZoneId)
    : undefined,
  tags,
  issuedAt: detail.IssuedAt,
  notAfter: detail.NotAfter,
});

const isTerminalFailure = (status: acm.CertificateStatus | undefined) =>
  status === "FAILED" || status === "VALIDATION_TIMED_OUT";
