import * as route53 from "@distilled.cloud/aws/route-53";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { Unowned } from "../../AdoptPolicy.ts";
import { deepEqual, isResolved } from "../../Diff.ts";
import * as Provider from "../../Provider.ts";
import { Resource } from "../../Resource.ts";
import type { Providers } from "../Providers.ts";

export interface RecordAliasTarget {
  /**
   * Hosted zone ID for the alias target.
   */
  hostedZoneId: string;
  /**
   * DNS name for the alias target.
   */
  dnsName: string;
  /**
   * Whether Route 53 should evaluate target health for the alias.
   * @default false
   */
  evaluateTargetHealth?: boolean;
}

export interface ResolvedRecordAliasTarget {
  hostedZoneId: string;
  dnsName: string;
  evaluateTargetHealth?: boolean;
}

export interface RecordGeoLocation {
  /**
   * Two-letter continent code (e.g. `"NA"`, `"EU"`). Mutually exclusive with
   * `countryCode`.
   */
  continentCode?: string;
  /**
   * Two-letter country code, or `"*"` for the default (catch-all) record.
   */
  countryCode?: string;
  /**
   * Subdivision code (e.g. a US state). Requires `countryCode`.
   */
  subdivisionCode?: string;
}

export interface RecordGeoProximityCoordinates {
  /** Latitude as a string (e.g. `"49.22"`). */
  latitude: string;
  /** Longitude as a string (e.g. `"-122.41"`). */
  longitude: string;
}

export interface RecordGeoProximityLocation {
  /** AWS Region for the endpoint. Mutually exclusive with `coordinates`. */
  awsRegion?: string;
  /** Local Zone Group for the endpoint. */
  localZoneGroup?: string;
  /** Explicit latitude/longitude of the endpoint. */
  coordinates?: RecordGeoProximityCoordinates;
  /** Bias (-99 to 99) that expands or shrinks the geographic region. */
  bias?: number;
}

export interface RecordCidrRoutingConfig {
  /** ID of the CIDR collection. */
  collectionId: string;
  /** Name of the CIDR location within the collection. */
  locationName: string;
}

export interface RecordProps {
  /**
   * Hosted zone that owns the record.
   */
  hostedZoneId: string;
  /**
   * Record name.
   */
  name: string;
  /**
   * Record type.
   */
  type: route53.RRType;
  /**
   * TTL in seconds for non-alias records.
   */
  ttl?: number;
  /**
   * Record values for non-alias records.
   */
  records?: string[];
  /**
   * Alias target for alias records.
   */
  aliasTarget?: RecordAliasTarget;
  /**
   * Optional set identifier for weighted, latency, failover, and other routing
   * policies that require unique record identities.
   */
  setIdentifier?: string;
  /**
   * Weight (0-255) for weighted routing. Requires `setIdentifier`.
   */
  weight?: number;
  /**
   * AWS Region for latency-based routing. Requires `setIdentifier`.
   */
  region?: route53.ResourceRecordSetRegion;
  /**
   * Failover role for failover routing. Requires `setIdentifier`.
   */
  failover?: "PRIMARY" | "SECONDARY";
  /**
   * Geolocation routing rule. Requires `setIdentifier`.
   */
  geoLocation?: RecordGeoLocation;
  /**
   * Geoproximity routing rule. Requires `setIdentifier`.
   */
  geoProximityLocation?: RecordGeoProximityLocation;
  /**
   * Whether this record participates in multivalue answer routing. Requires
   * `setIdentifier`.
   */
  multiValueAnswer?: boolean;
  /**
   * IP-based (CIDR) routing rule. Requires `setIdentifier`.
   */
  cidrRoutingConfig?: RecordCidrRoutingConfig;
  /**
   * Health check that gates whether Route 53 returns this record. Typically a
   * `HealthCheck.id`.
   */
  healthCheckId?: string;
}

/**
 * Raised when a Route 53 record exists but Alchemy cannot prove it is still
 * the exact record represented by its persisted state.
 */
export class RecordOwnershipConflict extends Data.TaggedError(
  "Route53RecordOwnershipConflict",
)<{
  /** Human-readable collision or drift description. */
  message: string;
  /** Hosted zone containing the conflicting record. */
  hostedZoneId: string;
  /** Normalized record name. */
  name: string;
  /** Record type. */
  type: route53.RRType;
  /** Routing-policy set identifier, when present. */
  setIdentifier?: string;
}> {}

/**
 * Raised when Route 53 accepts a change but the desired record cannot be read
 * after the change reaches `INSYNC`.
 */
export class RecordNotFoundAfterChange extends Data.TaggedError(
  "RecordNotFoundAfterChange",
)<{
  /** Hosted zone where the change was submitted. */
  hostedZoneId: string;
  /** Normalized desired record name. */
  name: string;
  /** Desired record type. */
  type: route53.RRType;
  /** Routing-policy set identifier, when present. */
  setIdentifier?: string;
}> {}

/** Raised when a submitted Route 53 change never reaches `INSYNC`. */
export class RecordChangePropagationTimeout extends Data.TaggedError(
  "Route53RecordChangePropagationTimeout",
)<{
  /** Human-readable timeout description. */
  message: string;
  /** Route 53 change identifier. */
  changeId: string;
  /** Last status observed before the retry budget was exhausted. */
  lastStatus: string;
}> {}

/** Raised when Route 53 record-set pagination cannot advance safely. */
export class RecordPaginationError extends Data.TaggedError(
  "Route53RecordPaginationError",
)<{
  /** Human-readable pagination failure description. */
  message: string;
  /** Hosted zone being enumerated. */
  hostedZoneId: string;
  /** Pagination operation that failed. */
  operation: "find" | "list" | "hosted-zones";
  /** Why pagination could not continue safely. */
  reason: "repeated-cursor" | "missing-cursor" | "page-limit";
  /** Number of pages already requested. */
  pageCount: number;
  /** Cursor that could not be accepted. */
  cursor: string;
}> {}

interface RecordProviderOptions {
  changePollInterval?: Duration.Input;
  changePollAttempts?: number;
  maxRecordSetPages?: number;
  maxHostedZonePages?: number;
}

export interface Record extends Resource<
  "AWS.Route53.Record",
  RecordProps,
  {
    /**
     * Hosted zone that owns the record.
     */
    hostedZoneId: string;
    /**
     * Fully qualified record name.
     */
    name: string;
    /**
     * Record type.
     */
    type: route53.RRType;
    /**
     * Current TTL for non-alias records.
     */
    ttl: number | undefined;
    /**
     * Current non-alias record values.
     */
    records: string[] | undefined;
    /**
     * Current alias target, when this record is an alias.
     */
    aliasTarget: ResolvedRecordAliasTarget | undefined;
    /**
     * Optional routing set identifier.
     */
    setIdentifier: string | undefined;
    /**
     * Weight for weighted routing.
     */
    weight: number | undefined;
    /**
     * AWS Region for latency routing.
     */
    region: route53.ResourceRecordSetRegion | undefined;
    /**
     * Failover role for failover routing.
     */
    failover: "PRIMARY" | "SECONDARY" | undefined;
    /**
     * Geolocation routing rule.
     */
    geoLocation: RecordGeoLocation | undefined;
    /**
     * Geoproximity routing rule.
     */
    geoProximityLocation: RecordGeoProximityLocation | undefined;
    /**
     * Whether this record participates in multivalue answer routing.
     */
    multiValueAnswer: boolean | undefined;
    /**
     * IP-based (CIDR) routing rule.
     */
    cidrRoutingConfig: RecordCidrRoutingConfig | undefined;
    /**
     * Health check that gates this record.
     */
    healthCheckId: string | undefined;
  },
  never,
  Providers
> {}

/**
 * A Route 53 DNS record set.
 *
 * Fresh records are created with Route 53 `CREATE`, so an existing record is
 * never overwritten implicitly. Because Route 53 records cannot carry Alchemy
 * ownership tags, a matching record found without persisted Alchemy state is
 * reported as unowned and requires `--adopt` or {@link adopt}. Adoption only
 * succeeds when the complete observed record already matches the desired
 * record, including routing policy, alias or values, TTL, and health settings.
 *
 * Updates use one transactional batch that exactly deletes the observed prior
 * record and creates the desired replacement. Unexpected drift makes the
 * whole batch fail instead of overwriting or deleting the live record. This is
 * a safety-breaking change from beta versions that used `UPSERT` for fresh
 * creation and silently adopted matching identities.
 * @resource
 * @section Creating Records
 * @example A Record Alias To CloudFront
 * ```typescript
 * const record = yield* Record("WebsiteAlias", {
 *   hostedZoneId: "Z1234567890",
 *   name: "www.example.com",
 *   type: "A",
 *   aliasTarget: {
 *     hostedZoneId: distribution.hostedZoneId,
 *     dnsName: distribution.domainName,
 *   },
 * });
 * ```
 *
 * @example TXT Record
 * ```typescript
 * const record = yield* Record("VerificationRecord", {
 *   hostedZoneId: "Z1234567890",
 *   name: "_acme-challenge.example.com",
 *   type: "TXT",
 *   ttl: 60,
 *   records: ["\"value\""],
 * });
 * ```
 *
 * @section Routing Policies
 * @example Weighted Routing
 * ```typescript
 * const blue = yield* Record("Blue", {
 *   hostedZoneId: zone.id,
 *   name: "api.example.com",
 *   type: "A",
 *   ttl: 60,
 *   records: ["1.2.3.4"],
 *   setIdentifier: "blue",
 *   weight: 90,
 * });
 * const green = yield* Record("Green", {
 *   hostedZoneId: zone.id,
 *   name: "api.example.com",
 *   type: "A",
 *   ttl: 60,
 *   records: ["5.6.7.8"],
 *   setIdentifier: "green",
 *   weight: 10,
 * });
 * ```
 *
 * @example Failover Routing With Health Check
 * ```typescript
 * const primary = yield* Record("Primary", {
 *   hostedZoneId: zone.id,
 *   name: "app.example.com",
 *   type: "A",
 *   ttl: 60,
 *   records: ["1.2.3.4"],
 *   setIdentifier: "primary",
 *   failover: "PRIMARY",
 *   healthCheckId: healthCheck.id,
 * });
 * const secondary = yield* Record("Secondary", {
 *   hostedZoneId: zone.id,
 *   name: "app.example.com",
 *   type: "A",
 *   ttl: 60,
 *   records: ["5.6.7.8"],
 *   setIdentifier: "secondary",
 *   failover: "SECONDARY",
 * });
 * ```
 *
 * @example Latency Routing
 * ```typescript
 * const record = yield* Record("UsEast", {
 *   hostedZoneId: zone.id,
 *   name: "api.example.com",
 *   type: "A",
 *   ttl: 60,
 *   records: ["1.2.3.4"],
 *   setIdentifier: "us-east-1",
 *   region: "us-east-1",
 * });
 * ```
 *
 * @example Geolocation Routing
 * ```typescript
 * const record = yield* Record("Default", {
 *   hostedZoneId: zone.id,
 *   name: "www.example.com",
 *   type: "A",
 *   ttl: 60,
 *   records: ["1.2.3.4"],
 *   setIdentifier: "default",
 *   geoLocation: { countryCode: "*" },
 * });
 * ```
 *
 * @section Adopting Existing Records
 * @example Adopt an Exact Existing Record
 * ```typescript
 * import { adopt } from "alchemy/AdoptPolicy";
 *
 * const record = yield* Record("ExistingApiRecord", {
 *   hostedZoneId: zone.id,
 *   name: "api.example.com",
 *   type: "A",
 *   ttl: 60,
 *   records: ["1.2.3.4"],
 * }).pipe(adopt(true));
 * ```
 *
 * Adoption does not authorize mutation. Every supported field must already
 * match; otherwise the deployment fails with `RecordOwnershipConflict`.
 */
export const Record = Resource<Record>("AWS.Route53.Record");

/**
 * Route 53 operations used by {@link RecordProvider}.
 *
 * Supplying this client is primarily useful for deterministic lifecycle tests.
 * Production callers should use the default distilled client.
 */
interface RecordProviderClient {
  getChange: (
    request: route53.GetChangeRequest,
  ) => ReturnType<typeof route53.getChange>;
  listResourceRecordSets: (
    request: route53.ListResourceRecordSetsRequest,
  ) => ReturnType<typeof route53.listResourceRecordSets>;
  listHostedZones: (
    request: route53.ListHostedZonesRequest,
  ) => ReturnType<typeof route53.listHostedZones>;
  changeResourceRecordSets: (
    request: route53.ChangeResourceRecordSetsRequest,
  ) => ReturnType<typeof route53.changeResourceRecordSets>;
}

const liveRecordClient: RecordProviderClient = {
  getChange: route53.getChange,
  listResourceRecordSets: route53.listResourceRecordSets,
  listHostedZones: route53.listHostedZones,
  changeResourceRecordSets: route53.changeResourceRecordSets,
};

const normalizeHostedZoneId = (hostedZoneId: string) =>
  hostedZoneId.replace(/^\/hostedzone\//, "");

const normalizeName = (name: string) =>
  name.endsWith(".") ? name : `${name}.`;

const canonicalDnsName = (name: string) =>
  normalizeName(name)
    .replace(/\\([0-7]{3})/g, (_, octal: string) =>
      String.fromCharCode(Number.parseInt(octal, 8)),
    )
    .toLowerCase();

const canonicalRecordValue = (type: route53.RRType, value: string) => {
  const fields = value.trim().split(/\s+/);
  if (type === "CNAME" || type === "NS" || type === "PTR") {
    return canonicalDnsName(value);
  }
  const [first, second, , fourth] = fields;
  if (type === "MX" && fields.length === 2 && first && second) {
    return `${first} ${canonicalDnsName(second)}`;
  }
  if (type === "SRV" && fields.length === 4 && fourth) {
    return `${fields.slice(0, 3).join(" ")} ${canonicalDnsName(fourth)}`;
  }
  if (type === "SOA" && fields.length === 7 && first && second) {
    return `${canonicalDnsName(first)} ${canonicalDnsName(second)} ${fields.slice(2).join(" ")}`;
  }
  return value;
};

const toAliasTarget = (
  aliasTarget: route53.AliasTarget | undefined,
): ResolvedRecordAliasTarget | undefined =>
  aliasTarget
    ? {
        hostedZoneId: aliasTarget.HostedZoneId,
        dnsName: aliasTarget.DNSName,
        evaluateTargetHealth: aliasTarget.EvaluateTargetHealth,
      }
    : undefined;

const toGeoLocation = (
  geo: RecordGeoLocation | undefined,
): route53.GeoLocation | undefined =>
  geo
    ? {
        ContinentCode: geo.continentCode,
        CountryCode: geo.countryCode,
        SubdivisionCode: geo.subdivisionCode,
      }
    : undefined;

const fromGeoLocation = (
  geo: route53.GeoLocation | undefined,
): RecordGeoLocation | undefined =>
  geo
    ? {
        continentCode: geo.ContinentCode,
        countryCode: geo.CountryCode,
        subdivisionCode: geo.SubdivisionCode,
      }
    : undefined;

const toGeoProximity = (
  geo: RecordGeoProximityLocation | undefined,
): route53.GeoProximityLocation | undefined =>
  geo
    ? {
        AWSRegion: geo.awsRegion,
        LocalZoneGroup: geo.localZoneGroup,
        Coordinates: geo.coordinates
          ? {
              Latitude: geo.coordinates.latitude,
              Longitude: geo.coordinates.longitude,
            }
          : undefined,
        Bias: geo.bias,
      }
    : undefined;

const fromGeoProximity = (
  geo: route53.GeoProximityLocation | undefined,
): RecordGeoProximityLocation | undefined =>
  geo
    ? {
        awsRegion: geo.AWSRegion,
        localZoneGroup: geo.LocalZoneGroup,
        coordinates: geo.Coordinates
          ? {
              latitude: geo.Coordinates.Latitude,
              longitude: geo.Coordinates.Longitude,
            }
          : undefined,
        bias: geo.Bias,
      }
    : undefined;

const toCidrRouting = (
  cidr: RecordCidrRoutingConfig | undefined,
): route53.CidrRoutingConfig | undefined =>
  cidr
    ? { CollectionId: cidr.collectionId, LocationName: cidr.locationName }
    : undefined;

const fromCidrRouting = (
  cidr: route53.CidrRoutingConfig | undefined,
): RecordCidrRoutingConfig | undefined =>
  cidr
    ? { collectionId: cidr.CollectionId, locationName: cidr.LocationName }
    : undefined;

/**
 * Build the complete desired `ResourceRecordSet` wire shape for CREATE
 * requests and ownership comparisons.
 */
const toRecordSet = (
  props: Pick<
    RecordProps,
    | "name"
    | "type"
    | "ttl"
    | "records"
    | "aliasTarget"
    | "setIdentifier"
    | "weight"
    | "region"
    | "failover"
    | "geoLocation"
    | "geoProximityLocation"
    | "multiValueAnswer"
    | "cidrRoutingConfig"
    | "healthCheckId"
  >,
): route53.ResourceRecordSet => ({
  Name: normalizeName(props.name),
  Type: props.type,
  SetIdentifier: props.setIdentifier,
  Weight: props.weight,
  Region: props.region,
  Failover: props.failover,
  GeoLocation: toGeoLocation(props.geoLocation),
  GeoProximityLocation: toGeoProximity(props.geoProximityLocation),
  MultiValueAnswer: props.multiValueAnswer,
  CidrRoutingConfig: toCidrRouting(props.cidrRoutingConfig),
  HealthCheckId: props.healthCheckId,
  TTL: props.aliasTarget ? undefined : props.ttl,
  ResourceRecords: props.aliasTarget
    ? undefined
    : (props.records ?? []).map((Value) => ({ Value })),
  AliasTarget: props.aliasTarget
    ? {
        HostedZoneId: normalizeHostedZoneId(props.aliasTarget.hostedZoneId),
        DNSName: props.aliasTarget.dnsName,
        EvaluateTargetHealth: props.aliasTarget.evaluateTargetHealth ?? false,
      }
    : undefined,
});

const toAttrs = (
  recordSet: route53.ResourceRecordSet,
  hostedZoneId: string,
) => ({
  hostedZoneId: normalizeHostedZoneId(hostedZoneId),
  name: recordSet.Name,
  type: recordSet.Type,
  ttl: recordSet.TTL,
  records: recordSet.ResourceRecords?.map((record) => record.Value),
  aliasTarget: toAliasTarget(recordSet.AliasTarget),
  setIdentifier: recordSet.SetIdentifier,
  weight: recordSet.Weight,
  region: recordSet.Region,
  failover: recordSet.Failover as "PRIMARY" | "SECONDARY" | undefined,
  geoLocation: fromGeoLocation(recordSet.GeoLocation),
  geoProximityLocation: fromGeoProximity(recordSet.GeoProximityLocation),
  multiValueAnswer: recordSet.MultiValueAnswer,
  cidrRoutingConfig: fromCidrRouting(recordSet.CidrRoutingConfig),
  healthCheckId: recordSet.HealthCheckId,
});

const canonicalRecordSet = (recordSet: route53.ResourceRecordSet) => ({
  name: canonicalDnsName(recordSet.Name),
  type: recordSet.Type,
  setIdentifier: recordSet.SetIdentifier,
  weight: recordSet.Weight,
  region: recordSet.Region,
  failover: recordSet.Failover,
  geoLocation: recordSet.GeoLocation,
  geoProximityLocation: recordSet.GeoProximityLocation,
  multiValueAnswer: recordSet.MultiValueAnswer ?? false,
  cidrRoutingConfig: recordSet.CidrRoutingConfig,
  healthCheckId: recordSet.HealthCheckId,
  trafficPolicyInstanceId: recordSet.TrafficPolicyInstanceId,
  ttl: recordSet.TTL,
  records: recordSet.ResourceRecords?.map(({ Value }) =>
    canonicalRecordValue(recordSet.Type, Value),
  ).sort(),
  aliasTarget: recordSet.AliasTarget
    ? {
        hostedZoneId: normalizeHostedZoneId(recordSet.AliasTarget.HostedZoneId),
        dnsName: canonicalDnsName(recordSet.AliasTarget.DNSName),
        evaluateTargetHealth: recordSet.AliasTarget.EvaluateTargetHealth,
      }
    : undefined,
});

const sameRecordSet = (
  left: route53.ResourceRecordSet,
  right: route53.ResourceRecordSet,
) => deepEqual(canonicalRecordSet(left), canonicalRecordSet(right));

type RecordIdentity = Pick<
  RecordProps,
  "hostedZoneId" | "name" | "type" | "setIdentifier"
>;

const sameRecordIdentity = (left: RecordIdentity, right: RecordIdentity) =>
  left.hostedZoneId !== undefined &&
  right.hostedZoneId !== undefined &&
  left.name !== undefined &&
  right.name !== undefined &&
  left.type !== undefined &&
  right.type !== undefined &&
  normalizeHostedZoneId(left.hostedZoneId) ===
    normalizeHostedZoneId(right.hostedZoneId) &&
  canonicalDnsName(left.name) === canonicalDnsName(right.name) &&
  left.type === right.type &&
  left.setIdentifier === right.setIdentifier;

const ownershipConflict = (props: RecordIdentity, message: string) =>
  new RecordOwnershipConflict({
    message,
    hostedZoneId: normalizeHostedZoneId(props.hostedZoneId),
    name: normalizeName(props.name),
    type: props.type,
    setIdentifier: props.setIdentifier,
  });

export const RecordProvider = (
  client: RecordProviderClient = liveRecordClient,
  options: RecordProviderOptions = {},
) =>
  Provider.effect(
    Record,
    Effect.gen(function* () {
      const maxRecordSetPages = options.maxRecordSetPages ?? 1_000;
      const maxHostedZonePages = options.maxHostedZonePages ?? 1_000;

      // Poll `getChange` until the change reaches INSYNC. `getChange` is
      // eventually consistent and can briefly return `NoSuchChange` right after
      // submit, so coalesce that to a non-INSYNC status and keep polling.
      // `ChangeInfo.Id` comes back as "/change/C..." but `getChange` only
      // accepts the bare id — the prefixed form returns `NoSuchChange`
      // forever, silently burning the full repeat cap on every change.
      const waitForChange = Effect.fn(function* (changeId: string) {
        const normalizedChangeId = changeId.replace(/^\/change\//, "");
        const status = yield* client.getChange({ Id: normalizedChangeId }).pipe(
          Effect.map((response) => response.ChangeInfo.Status),
          Effect.catchTag("NoSuchChange", () => Effect.succeed("PENDING")),
          Effect.repeat({
            schedule: Schedule.spaced(
              options.changePollInterval ?? "2 seconds",
            ),
            until: (status) => status === "INSYNC",
            times: Math.min(options.changePollAttempts ?? 9, 9),
          }),
        );
        if (status !== "INSYNC") {
          return yield* new RecordChangePropagationTimeout({
            message: `Route 53 change '${normalizedChangeId}' did not reach INSYNC`,
            changeId: normalizedChangeId,
            lastStatus: status,
          });
        }
      });

      const findRecord = Effect.fn(function* (
        hostedZoneId: string,
        props: Pick<RecordProps, "name" | "type" | "setIdentifier">,
      ) {
        const requestedName = canonicalDnsName(props.name);
        let request: route53.ListResourceRecordSetsRequest = {
          HostedZoneId: normalizeHostedZoneId(hostedZoneId),
          StartRecordName: normalizeName(props.name),
          StartRecordType: props.type,
          MaxItems: 300,
        };
        const seenCursors = new Set<string>();
        let pageCount = 0;

        return yield* Effect.gen(function* () {
          while (true) {
            const cursor = [
              request.StartRecordName ?? "",
              request.StartRecordType ?? "",
              request.StartRecordIdentifier ?? "",
            ].join("\u0000");
            if (seenCursors.has(cursor)) {
              return yield* new RecordPaginationError({
                message: "Route 53 record lookup returned a repeated cursor",
                hostedZoneId: normalizeHostedZoneId(hostedZoneId),
                operation: "find",
                reason: "repeated-cursor",
                pageCount,
                cursor,
              });
            }
            if (pageCount >= maxRecordSetPages) {
              return yield* new RecordPaginationError({
                message: "Route 53 record lookup exceeded the page limit",
                hostedZoneId: normalizeHostedZoneId(hostedZoneId),
                operation: "find",
                reason: "page-limit",
                pageCount,
                cursor,
              });
            }
            seenCursors.add(cursor);
            pageCount += 1;
            const response = yield* client.listResourceRecordSets(request);
            const found = (response.ResourceRecordSets ?? []).find(
              (recordSet) =>
                canonicalDnsName(recordSet.Name) === requestedName &&
                recordSet.Type === props.type &&
                (recordSet.SetIdentifier ?? undefined) === props.setIdentifier,
            );
            if (found) return found;
            if (!response.IsTruncated) {
              return undefined;
            }
            if (
              response.NextRecordName === undefined ||
              response.NextRecordType === undefined
            ) {
              return yield* new RecordPaginationError({
                message: "Route 53 record lookup omitted its next cursor",
                hostedZoneId: normalizeHostedZoneId(hostedZoneId),
                operation: "find",
                reason: "missing-cursor",
                pageCount,
                cursor,
              });
            }
            if (
              response.NextRecordType !== props.type ||
              canonicalDnsName(response.NextRecordName) !== requestedName
            ) {
              return undefined;
            }
            request = {
              HostedZoneId: normalizeHostedZoneId(hostedZoneId),
              StartRecordName: response.NextRecordName,
              StartRecordType: response.NextRecordType,
              StartRecordIdentifier: response.NextRecordIdentifier,
              MaxItems: 300,
            };
          }
        }).pipe(
          Effect.catchTag("NoSuchHostedZone", () => Effect.succeed(undefined)),
        );
      });

      const changeRecord = Effect.fn(function* (
        props: RecordProps,
        action: "CREATE",
      ) {
        const response = yield* client.changeResourceRecordSets({
          HostedZoneId: normalizeHostedZoneId(props.hostedZoneId),
          ChangeBatch: {
            Comment: `Alchemy Route53 record ${action.toLowerCase()}`,
            Changes: [
              {
                Action: action,
                ResourceRecordSet: toRecordSet(props),
              },
            ],
          },
        });

        yield* waitForChange(response.ChangeInfo.Id);
      });

      const updateRecord = Effect.fn(function* (
        observed: route53.ResourceRecordSet,
        props: RecordProps,
      ) {
        const response = yield* client.changeResourceRecordSets({
          HostedZoneId: normalizeHostedZoneId(props.hostedZoneId),
          ChangeBatch: {
            Comment: "Alchemy Route53 record update",
            Changes: [
              { Action: "DELETE", ResourceRecordSet: observed },
              { Action: "CREATE", ResourceRecordSet: toRecordSet(props) },
            ],
          },
        });

        yield* waitForChange(response.ChangeInfo.Id);
      });

      // `listResourceRecordSets` is not paginated by distilled, so manually
      // walk the `IsTruncated` / `NextRecord*` cursor to collect every record
      // set in a hosted zone.
      const listAllRecordSets = Effect.fn(function* (hostedZoneId: string) {
        const all: route53.ResourceRecordSet[] = [];
        let request: route53.ListResourceRecordSetsRequest = {
          HostedZoneId: normalizeHostedZoneId(hostedZoneId),
          MaxItems: 300,
        };
        const seenCursors = new Set<string>();
        let pageCount = 0;
        while (true) {
          const cursor = [
            request.StartRecordName ?? "",
            request.StartRecordType ?? "",
            request.StartRecordIdentifier ?? "",
          ].join("\u0000");
          if (seenCursors.has(cursor)) {
            return yield* new RecordPaginationError({
              message: "Route 53 record listing returned a repeated cursor",
              hostedZoneId: normalizeHostedZoneId(hostedZoneId),
              operation: "list",
              reason: "repeated-cursor",
              pageCount,
              cursor,
            });
          }
          if (pageCount >= maxRecordSetPages) {
            return yield* new RecordPaginationError({
              message: "Route 53 record listing exceeded the page limit",
              hostedZoneId: normalizeHostedZoneId(hostedZoneId),
              operation: "list",
              reason: "page-limit",
              pageCount,
              cursor,
            });
          }
          seenCursors.add(cursor);
          pageCount += 1;
          const response = yield* client.listResourceRecordSets(request);
          all.push(...(response.ResourceRecordSets ?? []));
          if (!response.IsTruncated) {
            break;
          }
          if (
            response.NextRecordName === undefined ||
            response.NextRecordType === undefined
          ) {
            return yield* new RecordPaginationError({
              message: "Route 53 record listing omitted its next cursor",
              hostedZoneId: normalizeHostedZoneId(hostedZoneId),
              operation: "list",
              reason: "missing-cursor",
              pageCount,
              cursor,
            });
          }
          request = {
            HostedZoneId: normalizeHostedZoneId(hostedZoneId),
            StartRecordName: response.NextRecordName,
            StartRecordType: response.NextRecordType,
            StartRecordIdentifier: response.NextRecordIdentifier,
            MaxItems: 300,
          };
        }
        return all;
      });

      const listAllHostedZones = Effect.fn(function* () {
        const zones: route53.HostedZone[] = [];
        let request: route53.ListHostedZonesRequest = { MaxItems: 100 };
        const seenMarkers = new Set<string>();
        let pageCount = 0;
        while (true) {
          const marker = request.Marker ?? "";
          if (seenMarkers.has(marker)) {
            return yield* new RecordPaginationError({
              message:
                "Route 53 hosted-zone listing returned a repeated marker",
              hostedZoneId: "",
              operation: "hosted-zones",
              reason: "repeated-cursor",
              pageCount,
              cursor: marker,
            });
          }
          if (pageCount >= maxHostedZonePages) {
            return yield* new RecordPaginationError({
              message: "Route 53 hosted-zone listing exceeded the page limit",
              hostedZoneId: "",
              operation: "hosted-zones",
              reason: "page-limit",
              pageCount,
              cursor: marker,
            });
          }
          seenMarkers.add(marker);
          pageCount += 1;
          const response = yield* client.listHostedZones(request);
          zones.push(...(response.HostedZones ?? []));
          if (!response.IsTruncated) return zones;
          if (response.NextMarker === undefined) {
            return yield* new RecordPaginationError({
              message: "Route 53 hosted-zone listing omitted its next marker",
              hostedZoneId: "",
              operation: "hosted-zones",
              reason: "missing-cursor",
              pageCount,
              cursor: marker,
            });
          }
          request = { Marker: response.NextMarker, MaxItems: 100 };
        }
      });

      return {
        stables: ["hostedZoneId", "name"],
        sameIdentity: (left, right) =>
          Effect.succeed(sameRecordIdentity(left, right)),
        list: () =>
          Effect.gen(function* () {
            // Records are hosted-zone-scoped: enumerate every hosted zone
            // (paginated), then fan out one `listResourceRecordSets` walk per
            // zone with bounded concurrency.
            const zones = yield* listAllHostedZones();

            const rows = yield* Effect.forEach(
              zones,
              (zone) =>
                listAllRecordSets(zone.Id).pipe(
                  Effect.map((recordSets) =>
                    recordSets.map((recordSet) => toAttrs(recordSet, zone.Id)),
                  ),
                  // A zone may be deleted concurrently with enumeration; treat
                  // a vanished zone as contributing no records.
                  Effect.catchTag("NoSuchHostedZone", () => Effect.succeed([])),
                ),
              { concurrency: 10 },
            );

            return rows.flat();
          }),
        diff: Effect.fn(function* ({ olds, news }) {
          if (!isResolved(news)) return undefined;
          // Zone/name changes require replacement. Type and routing identity
          // changes stay updates so Route 53 can apply an atomic exact-old
          // DELETE + desired CREATE batch when both identities cannot coexist.
          // Only compare known old values because Output-valued props may be
          // absent from an interrupted creating-state row.
          if (
            (olds.hostedZoneId !== undefined &&
              normalizeHostedZoneId(olds.hostedZoneId) !==
                normalizeHostedZoneId(news.hostedZoneId)) ||
            (olds.name !== undefined &&
              normalizeName(olds.name).toLowerCase() !==
                normalizeName(news.name).toLowerCase())
          ) {
            return { action: "replace" } as const;
          }
        }),
        read: Effect.fn(function* ({ olds, output, recovery }) {
          const hostedZoneId = output?.hostedZoneId ?? olds?.hostedZoneId;
          const name = output?.name ?? olds?.name;
          const type = output?.type ?? olds?.type;
          if (
            hostedZoneId === undefined ||
            name === undefined ||
            type === undefined
          ) {
            return yield* new Provider.ReadIdentityUnavailable({
              message:
                "Cannot read Route 53 record because its persisted identity is incomplete",
            });
          }
          const recordSet = yield* findRecord(hostedZoneId, {
            name,
            type,
            setIdentifier: output?.setIdentifier ?? olds?.setIdentifier,
          });

          if (!recordSet) {
            return undefined;
          }

          const attrs = toAttrs(recordSet, hostedZoneId);
          if (recovery && output !== undefined) {
            return Unowned(attrs);
          }
          if (output === undefined) {
            const desired = toRecordSet(olds);
            if (!sameRecordSet(recordSet, desired)) {
              if (recovery) {
                return yield* new Provider.ReadIdentityUnavailable({
                  message:
                    "Persisted Route 53 record props are incomplete for recovery",
                });
              }
              return yield* ownershipConflict(
                olds,
                "Existing Route 53 record does not exactly match the record requested for adoption",
              );
            }
            return Unowned(attrs);
          }
          return attrs;
        }),
        reconcile: Effect.fn(function* ({ news, olds, output, session }) {
          if (output && !sameRecordIdentity(output, olds ?? news)) {
            return yield* ownershipConflict(
              news,
              "Previous Route 53 record identity does not match Alchemy's persisted state",
            );
          }
          if (
            output &&
            (normalizeHostedZoneId(output.hostedZoneId) !==
              normalizeHostedZoneId(news.hostedZoneId) ||
              normalizeName(output.name).toLowerCase() !==
                normalizeName(news.name).toLowerCase())
          ) {
            return yield* ownershipConflict(
              news,
              "Route 53 zone or name changed without a replacement",
            );
          }
          const observed = output
            ? yield* findRecord(output.hostedZoneId, output)
            : yield* findRecord(news.hostedZoneId, news);
          const desired = toRecordSet(news);

          if (!observed) {
            yield* changeRecord(news, "CREATE").pipe(
              Effect.catchTag("InvalidChangeBatch", (error) =>
                Effect.gen(function* () {
                  const raced = yield* findRecord(news.hostedZoneId, news);
                  if (raced) {
                    return yield* ownershipConflict(
                      news,
                      "Route 53 record was created concurrently; refusing to overwrite it",
                    );
                  }
                  return yield* error;
                }),
              ),
            );
          } else if (output === undefined) {
            return yield* ownershipConflict(
              news,
              "Route 53 record appeared during creation; refusing to overwrite it",
            );
          } else {
            const persisted = toRecordSet(output);
            const previousDesired = olds ? toRecordSet(olds) : persisted;
            if (
              !sameRecordSet(observed, persisted) ||
              !sameRecordSet(observed, previousDesired)
            ) {
              return yield* ownershipConflict(
                news,
                "Observed Route 53 record does not match Alchemy's persisted state",
              );
            }
            if (sameRecordSet(observed, desired)) {
              yield* session.note(`${news.type} ${normalizeName(news.name)}`);
              return toAttrs(observed, news.hostedZoneId);
            }
            yield* updateRecord(observed, news).pipe(
              Effect.catchTag("InvalidChangeBatch", (error) =>
                Effect.gen(function* () {
                  const current = yield* findRecord(news.hostedZoneId, news);
                  if (current && sameRecordSet(current, persisted)) {
                    return yield* error;
                  }
                  return yield* ownershipConflict(
                    news,
                    "Route 53 record changed during update; refusing to overwrite it",
                  );
                }),
              ),
            );
          }

          // Re-read so the returned attributes reflect the actual current
          // record (including server-applied defaults).
          const recordSet = yield* findRecord(news.hostedZoneId, news);

          if (!recordSet) {
            return yield* new RecordNotFoundAfterChange({
              hostedZoneId: normalizeHostedZoneId(news.hostedZoneId),
              name: normalizeName(news.name),
              type: news.type,
              setIdentifier: news.setIdentifier,
            });
          }
          if (!sameRecordSet(recordSet, desired)) {
            return yield* ownershipConflict(
              news,
              "Route 53 record changed after reconciliation; refusing to persist it as owned",
            );
          }

          yield* session.note(`${news.type} ${normalizeName(news.name)}`);
          return toAttrs(recordSet, news.hostedZoneId);
        }),
        delete: Effect.fn(function* ({ output }) {
          const observed = yield* findRecord(output.hostedZoneId, output);
          if (!observed) return;

          const persisted = toRecordSet(output);
          if (!sameRecordSet(observed, persisted)) {
            return yield* ownershipConflict(
              output,
              "Observed Route 53 record does not match Alchemy's persisted state; refusing to delete it",
            );
          }

          yield* client
            .changeResourceRecordSets({
              HostedZoneId: normalizeHostedZoneId(output.hostedZoneId),
              ChangeBatch: {
                Comment: "Alchemy Route53 record delete",
                Changes: [
                  {
                    Action: "DELETE",
                    // Route 53 requires DELETE to exactly match the live wire
                    // shape, including routing and server-normalized fields.
                    ResourceRecordSet: observed,
                  },
                ],
              },
            })
            .pipe(
              Effect.flatMap((response) =>
                waitForChange(response.ChangeInfo.Id),
              ),
              Effect.catchTag("NoSuchHostedZone", () => Effect.void),
              Effect.catchTag("InvalidChangeBatch", (error) =>
                Effect.gen(function* () {
                  const current = yield* findRecord(
                    output.hostedZoneId,
                    output,
                  );
                  if (!current) return;
                  if (!sameRecordSet(current, persisted)) {
                    return yield* ownershipConflict(
                      output,
                      "Route 53 record changed during deletion; refusing to delete it",
                    );
                  }
                  return yield* error;
                }),
              ),
            );
        }),
      };
    }),
  );
