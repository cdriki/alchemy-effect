import {
  Region as AwsRegion,
  type RegionName,
} from "@distilled.cloud/aws/Region";
import * as acm from "@distilled.cloud/aws/acm";
import * as route53 from "@distilled.cloud/aws/route-53";
import * as Data from "effect/Data";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { deepEqual, isResolved } from "../../Diff.ts";
import { OwnedBySomeoneElse, Unowned } from "../../AdoptPolicy.ts";
import * as Provider from "../../Provider.ts";
import { Resource } from "../../Resource.ts";
import {
  createInternalTags,
  createTagsList,
  diffTags,
  hasAlchemyTags,
  hasTags,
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

export interface CertificateRoute53Client {
  changeResourceRecordSets: Operation<typeof route53.changeResourceRecordSets>;
  getChange: Operation<typeof route53.getChange>;
  listResourceRecordSets: Operation<typeof route53.listResourceRecordSets>;
}

/** Raised when an ACM DNS validation name is occupied by another record. */
export class CertificateValidationRecordConflict extends Data.TaggedError(
  "ACMCertificateValidationRecordConflict",
)<{
  /** Why the validation record could not be safely reused or created. */
  message: string;
  /** Hosted zone containing the conflicting validation record. */
  hostedZoneId: string;
  /** Normalized ACM validation record name. */
  name: string;
  /** ACM validation record type. */
  type: acm.RecordType;
  /** CNAME target required by ACM. */
  expectedValue: string;
  /** Values currently stored at the validation name. */
  observedValues: string[];
}> {}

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
   * provider creates missing validation records and waits for issuance. An
   * existing record is reused only when it already targets the exact value
   * requested by ACM; conflicting records are never overwritten. Validation
   * records are retained on certificate deletion because ACM tokens can be
   * shared by replacement and cross-region certificates.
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
 * `hostedZoneId` is provided for DNS validation, the provider creates missing
 * Route 53 validation records and waits for issuance. Existing exact CNAMEs
 * are reused; conflicting records fail without being overwritten. Validation
 * CNAMEs are retained when the certificate is deleted because other ACM
 * certificates may share them.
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

interface CertificateProviderOptions {
  /** Poll interval while ACM prepares DNS validation records. @default "5 seconds" */
  validationRecordPollInterval?: Duration.Input;
  /** Poll interval while ACM validates and issues the certificate. @default "6 seconds" */
  issuancePollInterval?: Duration.Input;
}

export const CertificateProvider = (
  client: CertificateClient = acm,
  route53Client: CertificateRoute53Client = route53,
  options: CertificateProviderOptions = {},
) =>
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
            schedule: Schedule.fixed(
              options.validationRecordPollInterval ?? "5 seconds",
            ),
            times: 9,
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
            schedule: Schedule.fixed(
              options.issuancePollInterval ?? "6 seconds",
            ),
            times: 9,
          }),
        );
      });

      const findValidationRecords = Effect.fn(function* (
        hostedZoneId: string,
        record: acm.ResourceRecord,
      ) {
        const requestedName = canonicalDnsName(record.Name);
        const records: route53.ResourceRecordSet[] = [];
        let request: route53.ListResourceRecordSetsRequest = {
          HostedZoneId: normalizeHostedZoneId(hostedZoneId),
          StartRecordName: normalizeDnsName(record.Name),
          MaxItems: 100,
        };
        const seenCursors = new Set<string>();

        for (let page = 0; page < 1_000; page += 1) {
          const cursor = [
            request.StartRecordName ?? "",
            request.StartRecordType ?? "",
            request.StartRecordIdentifier ?? "",
          ].join("\u0000");
          if (seenCursors.has(cursor)) {
            return yield* Effect.fail(
              new Error("Route53 validation lookup returned a repeated cursor"),
            );
          }
          seenCursors.add(cursor);

          const response = yield* route53Client.listResourceRecordSets(request);
          records.push(
            ...(response.ResourceRecordSets ?? []).filter(
              (candidate) => canonicalDnsName(candidate.Name) === requestedName,
            ),
          );
          if (!response.IsTruncated) return records;
          if (
            response.NextRecordName === undefined ||
            response.NextRecordType === undefined
          ) {
            return yield* Effect.fail(
              new Error("Route53 validation lookup omitted its next cursor"),
            );
          }
          if (canonicalDnsName(response.NextRecordName) !== requestedName) {
            return records;
          }
          request = {
            HostedZoneId: normalizeHostedZoneId(hostedZoneId),
            StartRecordName: response.NextRecordName,
            StartRecordType: response.NextRecordType,
            StartRecordIdentifier: response.NextRecordIdentifier,
            MaxItems: 100,
          };
        }

        return yield* Effect.fail(
          new Error("Route53 validation lookup exceeded the page limit"),
        );
      });

      const validationConflict = (
        hostedZoneId: string,
        record: acm.ResourceRecord,
        observed: readonly route53.ResourceRecordSet[],
        message: string,
      ) =>
        new CertificateValidationRecordConflict({
          message,
          hostedZoneId: normalizeHostedZoneId(hostedZoneId),
          name: normalizeDnsName(record.Name),
          type: record.Type,
          expectedValue: record.Value,
          observedValues: observed.flatMap((candidate) =>
            (candidate.ResourceRecords ?? []).map(({ Value }) => Value),
          ),
        });

      const acceptValidationRecord = Effect.fn(function* (
        hostedZoneId: string,
        record: acm.ResourceRecord,
        observed: readonly route53.ResourceRecordSet[],
      ) {
        if (observed.length !== 1) {
          return yield* validationConflict(
            hostedZoneId,
            record,
            observed,
            observed.length === 0
              ? "ACM validation record was not found after creation"
              : "ACM validation name has multiple or ambiguous record sets",
          );
        }
        if (!validationRecordMatches(observed[0]!, record)) {
          return yield* validationConflict(
            hostedZoneId,
            record,
            observed,
            "ACM validation name is occupied by a foreign record",
          );
        }
      });

      const ensureValidationRecord = Effect.fn(function* (
        hostedZoneId: string,
        record: acm.ResourceRecord,
      ) {
        const observed = yield* findValidationRecords(hostedZoneId, record);
        if (observed.length > 0) {
          return yield* acceptValidationRecord(hostedZoneId, record, observed);
        }

        const response = yield* route53Client
          .changeResourceRecordSets({
            HostedZoneId: normalizeHostedZoneId(hostedZoneId),
            ChangeBatch: {
              Comment: "Alchemy ACM DNS validation",
              Changes: [
                {
                  Action: "CREATE",
                  ResourceRecordSet: {
                    Name: record.Name,
                    Type: record.Type as route53.RRType,
                    TTL: 60,
                    ResourceRecords: [{ Value: record.Value }],
                  },
                },
              ],
            },
          })
          .pipe(
            Effect.catchTag("InvalidChangeBatch", () =>
              findValidationRecords(hostedZoneId, record).pipe(
                Effect.flatMap((raced) =>
                  acceptValidationRecord(hostedZoneId, record, raced),
                ),
              ),
            ),
          );

        if (response === undefined) {
          return;
        }

        yield* waitForRoute53Change(response.ChangeInfo.Id, route53Client);
        yield* acceptValidationRecord(
          hostedZoneId,
          record,
          yield* findValidationRecords(hostedZoneId, record),
        );
      });

      const ensureValidationRecords = Effect.fn(function* (
        hostedZoneId: string,
        certificate: acm.CertificateDetail,
      ) {
        const records = new Map<string, acm.ResourceRecord>();
        for (const validation of certificate.DomainValidationOptions ?? []) {
          const record = validation.ResourceRecord;
          if (record !== undefined) {
            if (record.Type !== "CNAME") {
              return yield* validationConflict(
                hostedZoneId,
                record,
                [],
                `Unsupported ACM validation record type '${record.Type}'`,
              );
            }
            const key = `${canonicalDnsName(record.Name)}\u0000${record.Type}`;
            const duplicate = records.get(key);
            if (
              duplicate !== undefined &&
              canonicalDnsName(duplicate.Value) !==
                canonicalDnsName(record.Value)
            ) {
              return yield* validationConflict(
                hostedZoneId,
                record,
                [],
                "ACM returned conflicting values for one validation name",
              );
            }
            records.set(key, record);
          }
        }
        yield* Effect.forEach(
          [...records.entries()]
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([, record]) => record),
          (record) => ensureValidationRecord(hostedZoneId, record),
          { concurrency: 1, discard: true },
        );
      });

      const ownershipError = (id: string, certificateArn: string) =>
        new OwnedBySomeoneElse({
          message: `ACM certificate ${certificateArn} is not owned by this stack`,
          resourceType: Certificate.Type,
          logicalId: id,
          physicalName: certificateArn,
        });

      const requireCertificateOwnership = Effect.fn(function* (
        id: string,
        certificateArn: string,
        tags: Record<string, string>,
      ) {
        if (!(yield* hasAlchemyTags(id, tags))) {
          return yield* ownershipError(id, certificateArn);
        }
      });

      return {
        stables: ["certificateArn", "region"],
        list: () =>
          Effect.gen(function* () {
            const regions = candidateCertificateRegions(
              yield* currentRegion,
              undefined,
              undefined,
            );
            const rows = yield* Effect.forEach(
              regions,
              (region) =>
                Effect.gen(function* () {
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
                  return yield* Effect.forEach(
                    summaries,
                    (summary) =>
                      Effect.gen(function* () {
                        if (!summary.CertificateArn) return undefined;
                        const detail = yield* describeCertificate(
                          summary.CertificateArn,
                          region,
                        );
                        if (!detail?.CertificateArn) return undefined;
                        const tags = yield* listCertificateTags(
                          detail.CertificateArn,
                          region,
                        );
                        return toAttrs(
                          {
                            domainName: detail.DomainName ?? "",
                            validationMethod:
                              detail.DomainValidationOptions?.[0]
                                ?.ValidationMethod,
                          },
                          detail,
                          tags,
                          region,
                        );
                      }),
                    { concurrency: 10 },
                  );
                }),
              { concurrency: regions.length },
            );
            return [
              ...new Map(
                rows
                  .flat()
                  .filter(
                    (row): row is ReturnType<typeof toAttrs> =>
                      row !== undefined,
                  )
                  .map((row) => [row.certificateArn, row]),
              ).values(),
            ];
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
          const newRegion =
            news.region ??
            (olds.region === undefined ? oldRegion : ambientRegion);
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
          const ambientRegion = yield* currentRegion;
          let region = yield* resolveCertificateRegion(olds, output);
          // `olds.domainName` may be `undefined` when a `creating` row was
          // persisted before upstream Outputs resolved — without a domain
          // there is nothing to search for, so report "not found" and let
          // the engine re-drive the create (reconcile finds any managed
          // certificate by tags before requesting a new one).
          let found:
            | {
                detail: acm.CertificateDetail;
                tags: Record<string, string>;
              }
            | undefined;
          for (const candidateRegion of candidateCertificateRegions(
            ambientRegion,
            olds,
            output,
          )) {
            const candidate = output?.certificateArn
              ? yield* describeCertificate(
                  output.certificateArn,
                  candidateRegion,
                ).pipe(
                  Effect.flatMap((detail) =>
                    detail?.CertificateArn
                      ? listCertificateTags(
                          detail.CertificateArn,
                          candidateRegion,
                        ).pipe(Effect.map((tags) => ({ detail, tags })))
                      : Effect.succeed(undefined),
                  ),
                )
              : olds?.domainName !== undefined
                ? yield* findCertificate(id, olds, candidateRegion)
                : undefined;
            if (candidate !== undefined) {
              found = candidate;
              region = candidateRegion;
              break;
            }
          }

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
          operation,
          session,
        }) {
          const ambientRegion = yield* currentRegion;
          let region = yield* resolveCertificateRegion(news, output);
          const internalTags = yield* createInternalTags(id);
          const desiredTags = { ...news.tags, ...internalTags };
          const adoption = operation === "adopt";

          // Observe — find the live certificate. Domain + SAN combo plus
          // alchemy-owned tags identify a certificate uniquely; if we have
          // a cached ARN, prefer that as the fast path. ACM certificates
          // can't be renamed, and most fields trigger replace via diff,
          // so the only real ensure path is "request if no managed
          // certificate exists".
          let createdByAlchemy = false;
          let certificate = output?.certificateArn
            ? yield* describeCertificate(output.certificateArn, region)
            : undefined;
          if (certificate?.CertificateArn && !adoption) {
            yield* requireCertificateOwnership(
              id,
              certificate.CertificateArn,
              yield* listCertificateTags(certificate.CertificateArn, region),
            );
          }
          if (!certificate?.CertificateArn) {
            for (const candidateRegion of candidateCertificateRegions(
              ambientRegion,
              news,
              output,
            )) {
              const found = yield* findCertificate(id, news, candidateRegion);
              if (found?.owned) {
                certificate = found.detail;
                region = candidateRegion;
                break;
              }
            }
          }

          // Ensure — request a new certificate if none exists. The
          // `IdempotencyToken` (derived from `instanceId`) makes the
          // request safe to retry.
          if (!certificate?.CertificateArn) {
            createdByAlchemy = true;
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

          // Existing exact validation CNAMEs are reused without ownership;
          // missing records use CREATE and every collision fails closed.
          // Issued certificates are still checked because ACM needs the CNAME
          // for managed renewal.
          const shouldAutoValidate =
            (news.validationMethod ?? defaultValidationMethod) === "DNS" &&
            news.hostedZoneId !== undefined;

          if (shouldAutoValidate) {
            const validations = certificate.DomainValidationOptions ?? [];
            const withRecords =
              validations.length > 0 &&
              validations.every((option) => option.ResourceRecord !== undefined)
                ? certificate
                : yield* waitForValidationRecords(certificateArn, region);
            if (!adoption && !createdByAlchemy) {
              yield* requireCertificateOwnership(
                id,
                certificateArn,
                yield* listCertificateTags(certificateArn, region),
              );
            }
            yield* ensureValidationRecords(news.hostedZoneId!, withRecords);
            certificate =
              certificate.Status === "ISSUED"
                ? withRecords
                : yield* waitForIssued(certificateArn, region);
          }

          // Sync tags — diff observed cloud tags against desired so
          // adoption rewrites ownership tags correctly.
          const observedTags = yield* listCertificateTags(
            certificateArn,
            region,
          );
          if (!adoption && !createdByAlchemy) {
            yield* requireCertificateOwnership(
              id,
              certificateArn,
              observedTags,
            );
          }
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
        delete: Effect.fn(function* ({ id, instanceId, olds, output }) {
          const region = yield* resolveCertificateRegion(olds, output);
          const certificate = yield* describeCertificate(
            output.certificateArn,
            region,
          );
          if (!certificate?.CertificateArn) return;
          const liveTags = yield* withAcmRegion(
            client
              .listTagsForCertificate({
                CertificateArn: output.certificateArn,
              })
              .pipe(
                Effect.map((response) => toTagRecord(response.Tags)),
                Effect.catchTag("ResourceNotFoundException", () =>
                  Effect.succeed(undefined),
                ),
              ),
            region,
          );
          if (liveTags === undefined) return;
          const listedOwnership = ownershipTags(output.tags);
          const expectedOwnership =
            instanceId === "" ? listedOwnership : yield* createInternalTags(id);
          if (
            expectedOwnership === undefined ||
            !hasTags(expectedOwnership, liveTags)
          ) {
            return yield* ownershipError(id, output.certificateArn);
          }
          yield* withAcmRegion(
            client
              .deleteCertificate({
                CertificateArn: output.certificateArn,
              })
              .pipe(
                Effect.retry({
                  while: (e) => e._tag === "ConflictException",
                  schedule: Schedule.fixed("2 seconds"),
                  times: 9,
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
export const waitForRoute53Change = <R = never>(
  changeId: string,
  client: {
    getChange: (
      input: route53.GetChangeRequest,
    ) => Effect.Effect<route53.GetChangeResponse, route53.GetChangeError, R>;
  } = route53 as unknown as {
    getChange: (
      input: route53.GetChangeRequest,
    ) => Effect.Effect<route53.GetChangeResponse, route53.GetChangeError, R>;
  },
  pollInterval: Duration.Input = "2 seconds",
): Effect.Effect<
  route53.ChangeInfo,
  route53.GetChangeError | CertificateRoute53ChangeTimeout,
  R
> => {
  const normalizedChangeId = changeId.replace(/^\/change\//, "");
  const observe = (
    attempt: number,
  ): Effect.Effect<
    route53.GetChangeResponse,
    route53.GetChangeError | CertificateRoute53ChangeTimeout,
    R
  > =>
    client.getChange({ Id: normalizedChangeId }).pipe(
      Effect.catchTag("NoSuchChange", () => Effect.succeed(undefined)),
      Effect.flatMap((response) => {
        if (response?.ChangeInfo.Status === "INSYNC") {
          return Effect.succeed(response);
        }
        if (attempt >= 10) {
          return Effect.fail(
            new CertificateRoute53ChangeTimeout({
              changeId: normalizedChangeId,
              observations: attempt,
            }),
          );
        }
        return Effect.sleep(pollInterval).pipe(
          Effect.flatMap(() => Effect.suspend(() => observe(attempt + 1))),
        );
      }),
    );
  return observe(1).pipe(Effect.map((response) => response.ChangeInfo));
};

export class CertificateRoute53ChangeTimeout extends Data.TaggedError(
  "CertificateRoute53ChangeTimeout",
)<{ changeId: string; observations: number }> {}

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

const candidateCertificateRegions = (
  ambientRegion: RegionName,
  props: CertificateProps | undefined,
  output: Certificate["Attributes"] | undefined,
): RegionName[] =>
  props?.region !== undefined || output?.certificateArn !== undefined
    ? [
        output?.region ??
          regionFromArn(output?.certificateArn) ??
          props?.region ??
          ambientRegion,
      ]
    : [...new Set<RegionName>([ambientRegion, "us-east-1"] as RegionName[])];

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

const normalizeHostedZoneId = (hostedZoneId: string) =>
  hostedZoneId.replace(/^\/hostedzone\//, "");

const canonicalDnsName = (name: string) =>
  name
    .trim()
    .replace(/\\([0-7]{3})/g, (_, octal: string) =>
      String.fromCharCode(Number.parseInt(octal, 8)),
    )
    .replace(/\.+$/, "")
    .toLowerCase();

const normalizeDnsName = (name: string) => `${canonicalDnsName(name)}.`;

const validationRecordMatches = (
  observed: route53.ResourceRecordSet,
  expected: acm.ResourceRecord,
) =>
  canonicalDnsName(observed.Name) === canonicalDnsName(expected.Name) &&
  observed.Type === "CNAME" &&
  expected.Type === "CNAME" &&
  observed.SetIdentifier === undefined &&
  observed.Weight === undefined &&
  observed.Region === undefined &&
  observed.GeoLocation === undefined &&
  observed.Failover === undefined &&
  observed.MultiValueAnswer !== true &&
  observed.AliasTarget === undefined &&
  observed.HealthCheckId === undefined &&
  observed.TrafficPolicyInstanceId === undefined &&
  observed.CidrRoutingConfig === undefined &&
  observed.GeoProximityLocation === undefined &&
  observed.ResourceRecords?.length === 1 &&
  canonicalDnsName(observed.ResourceRecords[0]!.Value) ===
    canonicalDnsName(expected.Value);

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
