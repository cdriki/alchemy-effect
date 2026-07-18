import * as elbv2 from "@distilled.cloud/aws/elastic-load-balancing-v2";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { OwnedBySomeoneElse, Unowned } from "../../AdoptPolicy.ts";
import { deepEqual, isResolved } from "../../Diff.ts";
import type { Input } from "../../Input.ts";
import * as Provider from "../../Provider.ts";
import { Resource } from "../../Resource.ts";
import {
  createInternalTags,
  createTagsList,
  diffTags,
  hasAlchemyTags,
  hasTags,
} from "../../Tags.ts";
import type { AccountID } from "../Environment.ts";
import type { Providers } from "../Providers.ts";
import type { RegionID } from "../Region.ts";
import { type ListenerAction, serializeActions } from "./common.ts";
import type { LoadBalancer, LoadBalancerArn } from "./LoadBalancer.ts";
import type { TargetGroup, TargetGroupArn } from "./TargetGroup.ts";

type Operation<Fn extends (...args: any[]) => any> = (
  ...args: Parameters<Fn>
) => ReturnType<Fn>;

export interface ListenerClient {
  addListenerCertificates: Operation<typeof elbv2.addListenerCertificates>;
  addTags: Operation<typeof elbv2.addTags>;
  createListener: Operation<typeof elbv2.createListener>;
  deleteListener: Operation<typeof elbv2.deleteListener>;
  describeListenerAttributes: Operation<
    typeof elbv2.describeListenerAttributes
  >;
  describeListenerCertificates: Operation<
    typeof elbv2.describeListenerCertificates
  >;
  describeListeners: Operation<typeof elbv2.describeListeners> & {
    pages: typeof elbv2.describeListeners.pages;
  };
  describeLoadBalancers: Operation<typeof elbv2.describeLoadBalancers> & {
    pages: typeof elbv2.describeLoadBalancers.pages;
  };
  describeTags: Operation<typeof elbv2.describeTags>;
  modifyListener: Operation<typeof elbv2.modifyListener>;
  modifyListenerAttributes: Operation<typeof elbv2.modifyListenerAttributes>;
  removeListenerCertificates: Operation<
    typeof elbv2.removeListenerCertificates
  >;
  removeTags: Operation<typeof elbv2.removeTags>;
}

export type ListenerArn =
  `arn:aws:elasticloadbalancing:${RegionID}:${AccountID}:listener/${string}`;

type ListenerWithArn<T extends elbv2.Listener = elbv2.Listener> = T & {
  ListenerArn: ListenerArn;
};

export class InvalidListenerResponse extends Data.TaggedError(
  "AWS.ELBv2.Listener.InvalidResponse",
)<{
  operation: string;
  message: string;
}> {}

const isListenerArn = (value: string | undefined): value is ListenerArn =>
  typeof value === "string" &&
  /^arn:aws:elasticloadbalancing:[^:]+:[^:]+:listener\/.+$/.test(value);

const hasListenerArn = <T extends elbv2.Listener>(
  listener: T,
): listener is ListenerWithArn<T> => isListenerArn(listener.ListenerArn);

const requireListenerArn = <T extends elbv2.Listener>(
  listener: T | undefined,
  operation: string,
) =>
  listener && hasListenerArn(listener)
    ? Effect.succeed(listener)
    : Effect.fail(
        new InvalidListenerResponse({
          operation,
          message: `${operation} returned no valid listener ARN`,
        }),
      );

/** Application Load Balancer response headers managed by listener attributes. */
export interface ListenerResponseHeaders {
  /** Value of the `Strict-Transport-Security` response header. */
  strictTransportSecurity?: string;
  /** Value of the `Access-Control-Allow-Origin` response header. */
  accessControlAllowOrigin?: string;
  /** Value of the `Access-Control-Allow-Methods` response header. */
  accessControlAllowMethods?: string;
  /** Value of the `Access-Control-Allow-Headers` response header. */
  accessControlAllowHeaders?: string;
  /** Value of the `Access-Control-Allow-Credentials` response header. */
  accessControlAllowCredentials?: string;
  /** Value of the `Access-Control-Expose-Headers` response header. */
  accessControlExposeHeaders?: string;
  /** Value of the `Access-Control-Max-Age` response header. */
  accessControlMaxAge?: string;
  /** Value of the `Content-Security-Policy` response header. */
  contentSecurityPolicy?: string;
  /** Value of the `X-Content-Type-Options` response header. */
  xContentTypeOptions?: string;
  /** Value of the `X-Frame-Options` response header. */
  xFrameOptions?: string;
  /** Whether the ALB emits its `Server` response header. */
  serverEnabled?: boolean;
}

export interface ListenerProps {
  /** The load balancer this listener belongs to. Changing it replaces the listener. */
  loadBalancerArn: Input<LoadBalancerArn> | LoadBalancer;
  /**
   * Single forward target group. Convenience sugar that desugars to a single
   * `{ type: "forward" }` default action. Prefer {@link defaultActions} for the
   * full action surface. Mutually exclusive with `defaultActions`.
   */
  targetGroupArn?: Input<TargetGroupArn> | TargetGroup;
  /**
   * The default actions for the listener (forward / redirect / fixedResponse /
   * authenticateOidc / authenticateCognito). Takes precedence over
   * {@link targetGroupArn}.
   */
  defaultActions?: ListenerAction[];
  /** The port on which the load balancer listens. Updated in place. */
  port: number;
  /**
   * The listener protocol.
   * @default "HTTP"
   */
  protocol?: "HTTP" | "HTTPS" | "TCP" | "TLS" | "UDP" | "TCP_UDP";
  /**
   * The default (and any additional SNI) certificate ARNs. The first entry is
   * the default certificate; the rest are attached as SNI certificates.
   * Prefer this over the legacy single {@link certificateArn}.
   */
  certificates?: string[];
  /**
   * The default certificate ARN (legacy single-cert form). Folded into
   * {@link certificates} as the default certificate.
   */
  certificateArn?: string;
  /** The security policy that defines supported protocols and ciphers (HTTPS/TLS). */
  sslPolicy?: string;
  /** The ALPN policy for TLS listeners (e.g. `HTTP2Optional`). */
  alpnPolicy?: string[];
  /** Mutual TLS (mTLS) configuration for HTTPS listeners. */
  mutualAuthentication?: {
    /** The mTLS mode. */
    mode: "off" | "passthrough" | "verify";
    /** The trust store ARN. Required when `mode` is `verify`. */
    trustStoreArn?: string;
    /** Whether to ignore expired client certificates. */
    ignoreClientCertificateExpiry?: boolean;
    /** Whether to advertise the trust-store CA names in the TLS handshake. */
    advertiseTrustStoreCaNames?: "on" | "off";
  };
  /**
   * Application Load Balancer response headers managed in place through AWS
   * listener attributes. Removing a previously configured field resets it to
   * the AWS default.
   */
  responseHeaders?: ListenerResponseHeaders;
  /**
   * Raw listener attributes managed in place. This includes Application Load
   * Balancer response-header attributes such as
   * `routing.http.response.strict_transport_security.header_value`.
   *
   * Supplied keys are managed. Removing a previously supplied key resets it to
   * its AWS default; keys Alchemy never managed retain their current values.
   * Raw attributes override values produced by {@link responseHeaders} when
   * both specify the same AWS key.
   */
  attributes?: Record<string, string>;
  /** User-defined tags to apply to the listener. */
  tags?: Record<string, string>;
}

export interface Listener extends Resource<
  "AWS.ELBv2.Listener",
  ListenerProps,
  {
    listenerArn: ListenerArn;
    loadBalancerArn: LoadBalancerArn;
    targetGroupArn: TargetGroupArn | undefined;
    port: number;
    protocol: string;
    /** Current listener attributes reported by AWS. */
    attributes: Record<string, string>;
    /** Known response-header attributes reported by AWS. */
    responseHeaders: ListenerResponseHeaders;
    /** Current listener tags, including Alchemy ownership tags. */
    tags: Record<string, string>;
  },
  never,
  Providers
> {}

/**
 * An ELBv2 (Application/Network) Load Balancer listener. A listener checks for
 * connection requests using its configured protocol and port, then routes them
 * to target groups via its default actions (and any attached
 * {@link ListenerRule}s).
 * @resource
 * @section Creating a Listener
 * @example Basic HTTP forward listener
 * ```typescript
 * const listener = yield* Listener("http", {
 *   loadBalancerArn: lb.loadBalancerArn,
 *   targetGroupArn: tg.targetGroupArn,
 *   port: 80,
 *   protocol: "HTTP",
 * });
 * ```
 *
 * @example HTTPS listener with certificate and SSL policy
 * ```typescript
 * const listener = yield* Listener("https", {
 *   loadBalancerArn: lb.loadBalancerArn,
 *   defaultActions: [
 *     { type: "forward", targetGroups: [{ targetGroupArn: tg.targetGroupArn }] },
 *   ],
 *   port: 443,
 *   protocol: "HTTPS",
 *   certificates: [primaryCertArn, sniCertArn],
 *   sslPolicy: "ELBSecurityPolicy-TLS13-1-2-2021-06",
 *   responseHeaders: { strictTransportSecurity: "max-age=31536000" },
 * });
 * ```
 *
 * @section Default Actions
 * @example Redirect HTTP to HTTPS
 * ```typescript
 * const redirect = yield* Listener("redirect", {
 *   loadBalancerArn: lb.loadBalancerArn,
 *   defaultActions: [
 *     { type: "redirect", statusCode: "HTTP_301", protocol: "HTTPS", port: "443" },
 *   ],
 *   port: 80,
 *   protocol: "HTTP",
 * });
 * ```
 *
 * @example Fixed response
 * ```typescript
 * const maintenance = yield* Listener("maintenance", {
 *   loadBalancerArn: lb.loadBalancerArn,
 *   defaultActions: [
 *     { type: "fixedResponse", statusCode: "503", contentType: "text/plain", messageBody: "down" },
 *   ],
 *   port: 80,
 * });
 * ```
 *
 * @example Weighted forward with stickiness
 * ```typescript
 * const weighted = yield* Listener("weighted", {
 *   loadBalancerArn: lb.loadBalancerArn,
 *   defaultActions: [
 *     {
 *       type: "forward",
 *       targetGroups: [
 *         { targetGroupArn: blue.targetGroupArn, weight: 90 },
 *         { targetGroupArn: green.targetGroupArn, weight: 10 },
 *       ],
 *       stickiness: { enabled: true, durationSeconds: 3600 },
 *     },
 *   ],
 *   port: 80,
 * });
 * ```
 *
 * @section Mutual TLS
 * @example mTLS verify mode with a trust store
 * ```typescript
 * const mtls = yield* Listener("mtls", {
 *   loadBalancerArn: lb.loadBalancerArn,
 *   defaultActions: [
 *     { type: "forward", targetGroups: [{ targetGroupArn: tg.targetGroupArn }] },
 *   ],
 *   port: 443,
 *   protocol: "HTTPS",
 *   certificates: [certArn],
 *   mutualAuthentication: { mode: "verify", trustStoreArn: trustStore.trustStoreArn },
 * });
 * ```
 */
export const Listener = Resource<Listener>("AWS.ELBv2.Listener");

// Build the default-action wire shape from desugared props.
const desiredDefaultActions = (props: ListenerProps): elbv2.Action[] => {
  if (props.defaultActions && props.defaultActions.length > 0) {
    return serializeActions(props.defaultActions);
  }
  if (props.targetGroupArn) {
    return serializeActions([
      {
        type: "forward",
        targetGroups: [
          { targetGroupArn: props.targetGroupArn as TargetGroupArn },
        ],
      },
    ]);
  }
  return [];
};

// The default forward target group (if any) for the Attributes shape.
const defaultForwardTargetGroup = (
  actions: elbv2.Action[] | undefined,
): TargetGroupArn | undefined => {
  const forward = (actions ?? []).find((a) => a.Type === "forward");
  return (forward?.TargetGroupArn ??
    forward?.ForwardConfig?.TargetGroups?.[0]?.TargetGroupArn) as
    | TargetGroupArn
    | undefined;
};

// Build certificate list: first = default, the rest are SNI extras.
const desiredCertificates = (props: ListenerProps): string[] => {
  if (props.certificates && props.certificates.length > 0) {
    return props.certificates;
  }
  return props.certificateArn ? [props.certificateArn] : [];
};

const desiredMutualAuth = (
  props: ListenerProps,
): elbv2.MutualAuthenticationAttributes | undefined =>
  props.mutualAuthentication
    ? {
        Mode: props.mutualAuthentication.mode,
        TrustStoreArn: props.mutualAuthentication.trustStoreArn,
        IgnoreClientCertificateExpiry:
          props.mutualAuthentication.ignoreClientCertificateExpiry,
        AdvertiseTrustStoreCaNames:
          props.mutualAuthentication.advertiseTrustStoreCaNames,
      }
    : undefined;

export const ListenerProvider = (client: ListenerClient = elbv2) =>
  Provider.succeed(Listener, {
    stables: ["listenerArn", "loadBalancerArn"],
    diff: Effect.fn(function* ({ olds, news }) {
      if (!isResolved(news)) return;
      if (olds.loadBalancerArn !== news.loadBalancerArn) {
        return { action: "replace" } as const;
      }
    }),
    read: Effect.fn(function* ({ id, olds, output }) {
      const listener = yield* findListener(client, {
        listenerArn: output?.listenerArn,
        loadBalancerArn: olds?.loadBalancerArn as LoadBalancerArn | undefined,
        port: olds?.port,
      });
      if (!listener) return undefined;

      const metadata = yield* readListenerMetadata(
        client,
        listener.ListenerArn,
      ).pipe(
        Effect.catchTag("ListenerNotFoundException", () =>
          Effect.succeed(undefined),
        ),
      );
      if (!metadata) return undefined;
      const { attributes, tags } = metadata;
      const attrs = toListenerAttrs(listener, attributes, tags);
      return (yield* hasAlchemyTags(id, tags)) ? attrs : Unowned(attrs);
    }),
    // Listeners belong to a load balancer; enumerate every load balancer first,
    // then exhaustively page and hydrate each listener.
    list: Effect.fn(function* () {
      const loadBalancerArns = yield* client.describeLoadBalancers
        .pages({})
        .pipe(
          Stream.runCollect,
          Effect.map((chunk) =>
            Array.from(chunk).flatMap((page) =>
              (page.LoadBalancers ?? []).flatMap((lb) =>
                lb.LoadBalancerArn ? [lb.LoadBalancerArn] : [],
              ),
            ),
          ),
        );
      const rows = yield* Effect.forEach(
        loadBalancerArns,
        (loadBalancerArn) =>
          client.describeListeners
            .pages({ LoadBalancerArn: loadBalancerArn })
            .pipe(
              Stream.runCollect,
              Effect.map((chunk) =>
                Array.from(chunk).flatMap((page) => page.Listeners ?? []),
              ),
              Effect.catchTag("LoadBalancerNotFoundException", () =>
                Effect.succeed([]),
              ),
              Effect.catchTag("ListenerNotFoundException", () =>
                Effect.succeed([]),
              ),
            ),
        { concurrency: 10 },
      );
      const listeners = yield* Effect.forEach(rows.flat(), (listener) =>
        requireListenerArn(listener, "DescribeListeners"),
      );
      return yield* Effect.forEach(
        listeners,
        (listener) =>
          readListenerMetadata(client, listener.ListenerArn).pipe(
            Effect.map(({ attributes, tags }) =>
              toListenerAttrs(listener, attributes, tags),
            ),
            Effect.catchTag("ListenerNotFoundException", () =>
              Effect.succeed(undefined),
            ),
          ),
        { concurrency: 10 },
      ).pipe(
        Effect.map((items) =>
          items.filter(
            (item): item is Listener["Attributes"] => item !== undefined,
          ),
        ),
      );
    }),
    reconcile: Effect.fn(function* ({
      id,
      news,
      olds,
      output,
      operation,
      session,
    }) {
      const loadBalancerArn = news.loadBalancerArn as LoadBalancerArn;
      const desiredProtocol = news.protocol ?? "HTTP";
      const defaultActions = desiredDefaultActions(news);
      const certs = desiredCertificates(news);
      const mutualAuthentication = desiredMutualAuth(news);
      const internalTags = yield* createInternalTags(id);
      const desiredTags = {
        ...news.tags,
        ...internalTags,
      };
      const desiredAttributes = {
        ...responseHeadersToAttributes(news.responseHeaders),
        ...news.attributes,
      };
      const previouslyManagedAttributes = olds
        ? {
            ...responseHeadersToAttributes(olds.responseHeaders),
            ...olds.attributes,
          }
        : {};

      // Observe — use the cached ARN first, then recover an interrupted create
      // by the listener's load-balancer + port identity.
      let listener: ListenerWithArn | undefined = yield* findListener(client, {
        listenerArn: output?.listenerArn,
        loadBalancerArn,
        port: news.port,
      });
      const adoption = operation === "adopt";
      let createdByAlchemy = false;
      if (listener && !adoption) {
        const tags = yield* readListenerTags(client, listener.ListenerArn);
        if (!(yield* hasAlchemyTags(id, tags))) {
          const legacySeed =
            output !== undefined &&
            ownershipTags(output.tags) === undefined &&
            ownershipTags(tags) === undefined &&
            listenerMatchesOutput(listener, output);
          if (!legacySeed) {
            return yield* listenerOwnershipError(id, listener.ListenerArn);
          }
          yield* client.addTags({
            ResourceArns: [listener.ListenerArn],
            Tags: createTagsList(internalTags),
          });
        }
      }

      if (listener && adoption) {
        yield* client.addTags({
          ResourceArns: [listener.ListenerArn],
          Tags: createTagsList(internalTags),
        });
      }

      // Ensure — create if missing. CreateListener is idempotent; a duplicate
      // race is re-observed rather than treated as a failed deployment.
      if (!listener) {
        const created = yield* client
          .createListener({
            LoadBalancerArn: loadBalancerArn,
            Port: news.port,
            Protocol: desiredProtocol,
            Certificates:
              certs.length > 0 ? [{ CertificateArn: certs[0] }] : undefined,
            SslPolicy: news.sslPolicy,
            AlpnPolicy: news.alpnPolicy,
            MutualAuthentication: mutualAuthentication,
            DefaultActions: defaultActions,
            Tags: createTagsList(desiredTags),
          })
          .pipe(
            Effect.map((response) => response.Listeners?.[0]),
            Effect.catchTag("DuplicateListenerException", () =>
              Effect.gen(function* () {
                const found = yield* findListener(client, {
                  loadBalancerArn,
                  port: news.port,
                });
                if (found) {
                  const tags = yield* readListenerTags(
                    client,
                    found.ListenerArn,
                  );
                  if (!(yield* hasAlchemyTags(id, tags))) {
                    return yield* listenerOwnershipError(id, found.ListenerArn);
                  }
                }
                return found;
              }),
            ),
          );
        listener = yield* requireListenerArn(created, "CreateListener");
        createdByAlchemy = true;
      } else if (
        writeOnlyActionChanged(olds, news) ||
        listenerConfigurationChanged(listener, {
          port: news.port,
          protocol: desiredProtocol,
          certificateArn: certs[0],
          sslPolicy: news.sslPolicy,
          alpnPolicy: news.alpnPolicy,
          mutualAuthentication,
          defaultActions,
        })
      ) {
        listener = yield* requireOwnedListener(
          client,
          id,
          listener.ListenerArn,
        );
        const modified = yield* client.modifyListener({
          ListenerArn: listener.ListenerArn,
          Port: news.port,
          Protocol: desiredProtocol,
          Certificates:
            certs.length > 0 ? [{ CertificateArn: certs[0] }] : undefined,
          SslPolicy: news.sslPolicy,
          AlpnPolicy: news.alpnPolicy,
          MutualAuthentication: mutualAuthentication,
          DefaultActions: defaultActions,
        });
        listener = yield* requireListenerArn(
          modified.Listeners?.[0],
          "ModifyListener",
        );
      }

      const listenerArn = listener.ListenerArn;

      // Sync additional SNI certificates for secure listeners.
      if (desiredProtocol === "HTTPS" || desiredProtocol === "TLS") {
        const desiredSni = new Set(certs.slice(1));
        const observedCerts = yield* client
          .describeListenerCertificates({ ListenerArn: listenerArn })
          .pipe(
            Effect.catchTag("ListenerNotFoundException", () =>
              Effect.succeed(undefined),
            ),
          );
        const observedSni = (observedCerts?.Certificates ?? [])
          .filter(
            (certificate) =>
              !certificate.IsDefault && certificate.CertificateArn,
          )
          .map((certificate) => certificate.CertificateArn!);
        const toAdd = [...desiredSni].filter(
          (arn) => !observedSni.includes(arn),
        );
        const toRemove = observedSni.filter((arn) => !desiredSni.has(arn));
        if (toAdd.length > 0) {
          if (!createdByAlchemy) {
            yield* requireOwnedListener(client, id, listenerArn);
          }
          yield* client.addListenerCertificates({
            ListenerArn: listenerArn,
            Certificates: toAdd.map((CertificateArn) => ({ CertificateArn })),
          });
        }
        if (toRemove.length > 0) {
          if (!createdByAlchemy) {
            yield* requireOwnedListener(client, id, listenerArn);
          }
          yield* client.removeListenerCertificates({
            ListenerArn: listenerArn,
            Certificates: toRemove.map((CertificateArn) => ({
              CertificateArn,
            })),
          });
        }
      }

      // AWS resets an attribute to its service default when it receives an
      // empty value. Reset only keys Alchemy managed in the previous props.
      const observedAttributes = yield* readListenerAttributes(
        client,
        listenerArn,
      );
      const changedAttributes = [
        ...Object.entries(desiredAttributes).filter(
          ([key, value]) => observedAttributes[key] !== value,
        ),
        ...Object.keys(previouslyManagedAttributes)
          .filter(
            (key) =>
              !Object.hasOwn(desiredAttributes, key) &&
              observedAttributes[key] !== undefined &&
              observedAttributes[key] !== "",
          )
          .map((key) => [key, ""] as const),
      ];
      let finalAttributes = observedAttributes;
      if (changedAttributes.length > 0) {
        if (!createdByAlchemy) {
          yield* requireOwnedListener(client, id, listenerArn);
        }
        yield* client.modifyListenerAttributes({
          ListenerArn: listenerArn,
          Attributes: changedAttributes.map(([Key, Value]) => ({ Key, Value })),
        });
        finalAttributes = yield* readListenerAttributes(client, listenerArn);
      }

      // Sync tags against observed cloud state so adoption and drift converge.
      const observedTags = yield* readListenerTags(client, listenerArn);
      if (!adoption && !(yield* hasAlchemyTags(id, observedTags))) {
        return yield* listenerOwnershipError(id, listenerArn);
      }
      const { removed, upsert } = diffTags(observedTags, desiredTags);
      if (upsert.length > 0) {
        if (!createdByAlchemy) {
          yield* requireOwnedListener(client, id, listenerArn);
        }
        yield* client.addTags({ ResourceArns: [listenerArn], Tags: upsert });
      }
      if (removed.length > 0) {
        if (!createdByAlchemy) {
          yield* requireOwnedListener(client, id, listenerArn);
        }
        yield* client.removeTags({
          ResourceArns: [listenerArn],
          TagKeys: removed,
        });
      }

      yield* session.note(listenerArn);
      return toListenerAttrs(listener, finalAttributes, desiredTags);
    }),
    delete: Effect.fn(function* ({ id, instanceId, output }) {
      const listener = yield* findListener(client, {
        listenerArn: output.listenerArn,
      }).pipe(
        Effect.catchTag("LoadBalancerNotFoundException", () =>
          Effect.succeed(undefined),
        ),
      );
      if (!listener) return;
      const liveTags = yield* readListenerTags(client, output.listenerArn).pipe(
        Effect.catchTag(
          ["ListenerNotFoundException", "LoadBalancerNotFoundException"],
          () => Effect.succeed(undefined),
        ),
      );
      if (liveTags === undefined) return;
      let expectedOwnership =
        instanceId === ""
          ? ownershipTags(output.tags)
          : yield* createInternalTags(id);
      if (
        expectedOwnership !== undefined &&
        !hasTags(expectedOwnership, liveTags) &&
        ownershipTags(output.tags) === undefined &&
        ownershipTags(liveTags) === undefined &&
        listenerMatchesOutput(listener, output)
      ) {
        yield* client.addTags({
          ResourceArns: [output.listenerArn],
          Tags: createTagsList(expectedOwnership),
        });
        expectedOwnership = yield* createInternalTags(id);
      }
      const revalidatedTags = yield* readListenerTags(
        client,
        output.listenerArn,
      );
      if (
        expectedOwnership === undefined ||
        !hasTags(expectedOwnership, revalidatedTags)
      ) {
        return yield* listenerOwnershipError(id, output.listenerArn);
      }
      yield* client
        .deleteListener({ ListenerArn: output.listenerArn })
        .pipe(Effect.catchTag("ListenerNotFoundException", () => Effect.void));
    }),
  });

const listenerOwnershipError = (id: string, listenerArn: string) =>
  new OwnedBySomeoneElse({
    message: `ELBv2 listener ${listenerArn} is not owned by this stack`,
    resourceType: Listener.Type,
    logicalId: id,
    physicalName: listenerArn,
  });

const listenerMatchesOutput = (
  listener: ListenerWithArn,
  output: Listener["Attributes"],
) =>
  listener.ListenerArn === output.listenerArn &&
  listener.LoadBalancerArn === output.loadBalancerArn &&
  listener.Port === output.port;

const requireOwnedListener = Effect.fn(function* (
  client: ListenerClient,
  id: string,
  listenerArn: ListenerArn,
) {
  const listener = yield* findListener(client, { listenerArn });
  if (!listener) return yield* listenerOwnershipError(id, listenerArn);
  const tags = yield* readListenerTags(client, listenerArn);
  if (!(yield* hasAlchemyTags(id, tags))) {
    return yield* listenerOwnershipError(id, listenerArn);
  }
  return listener;
});

const ownershipTags = (tags: Record<string, string> | undefined) => {
  if (tags === undefined) return undefined;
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

const findListener = Effect.fn(function* (
  client: ListenerClient,
  identity: {
    listenerArn?: ListenerArn;
    loadBalancerArn?: LoadBalancerArn;
    port?: number;
  },
) {
  if (identity.listenerArn) {
    const described = yield* client
      .describeListeners({ ListenerArns: [identity.listenerArn] })
      .pipe(
        Effect.catchTag("ListenerNotFoundException", () =>
          Effect.succeed(undefined),
        ),
      );
    const listener = described?.Listeners?.[0];
    if (listener) {
      return yield* requireListenerArn(listener, "DescribeListeners");
    }
  }
  if (identity.loadBalancerArn === undefined || identity.port === undefined) {
    return undefined;
  }
  const listed = yield* client
    .describeListeners({ LoadBalancerArn: identity.loadBalancerArn })
    .pipe(
      Effect.catchTag("LoadBalancerNotFoundException", () =>
        Effect.succeed(undefined),
      ),
      Effect.catchTag("ListenerNotFoundException", () =>
        Effect.succeed(undefined),
      ),
    );
  const listener = listed?.Listeners?.find(
    (listener) => listener.Port === identity.port,
  );
  return listener
    ? yield* requireListenerArn(listener, "DescribeListeners")
    : undefined;
});

const readListenerTags = Effect.fn(function* (
  client: ListenerClient,
  listenerArn: string,
) {
  const response = yield* client.describeTags({ ResourceArns: [listenerArn] });
  return Object.fromEntries(
    (response?.TagDescriptions?.[0]?.Tags ?? [])
      .filter(
        (tag): tag is { Key: string; Value: string } =>
          tag.Key !== undefined && tag.Value !== undefined,
      )
      .map(({ Key, Value }) => [Key, Value]),
  );
});

const readListenerAttributes = Effect.fn(function* (
  client: ListenerClient,
  listenerArn: string,
) {
  const response = yield* client.describeListenerAttributes({
    ListenerArn: listenerArn,
  });
  return Object.fromEntries(
    (response?.Attributes ?? [])
      .filter(
        (attribute): attribute is { Key: string; Value: string } =>
          attribute.Key !== undefined && attribute.Value !== undefined,
      )
      .map(({ Key, Value }) => [Key, Value]),
  );
});

const readListenerMetadata = Effect.fn(function* (
  client: ListenerClient,
  listenerArn: string,
) {
  const [attributes, tags] = yield* Effect.all(
    [
      readListenerAttributes(client, listenerArn),
      readListenerTags(client, listenerArn),
    ],
    { concurrency: "unbounded" },
  );
  return { attributes, tags };
});

const toListenerAttrs = (
  listener: ListenerWithArn,
  attributes: Record<string, string>,
  tags: Record<string, string>,
): Listener["Attributes"] => ({
  listenerArn: listener.ListenerArn,
  loadBalancerArn: listener.LoadBalancerArn as LoadBalancerArn,
  targetGroupArn: defaultForwardTargetGroup(listener.DefaultActions),
  port: listener.Port!,
  protocol: listener.Protocol!,
  attributes,
  responseHeaders: attributesToResponseHeaders(attributes),
  tags,
});

const listenerConfigurationChanged = (
  listener: elbv2.Listener,
  desired: {
    port: number;
    protocol: string;
    certificateArn: string | undefined;
    sslPolicy: string | undefined;
    alpnPolicy: string[] | undefined;
    mutualAuthentication: elbv2.MutualAuthenticationAttributes | undefined;
    defaultActions: elbv2.Action[];
  },
) =>
  !deepEqual(
    {
      port: listener.Port,
      protocol: listener.Protocol,
      certificates: listener.Certificates?.map(({ CertificateArn }) => ({
        CertificateArn,
      })),
      sslPolicy: listener.SslPolicy,
      alpnPolicy: listener.AlpnPolicy,
      mutualAuthentication: normalizeObservedMutualAuth(
        listener.MutualAuthentication,
      ),
      defaultActions: normalizeActions(listener.DefaultActions),
    },
    {
      port: desired.port,
      protocol: desired.protocol,
      certificates: desired.certificateArn
        ? [{ CertificateArn: desired.certificateArn }]
        : undefined,
      sslPolicy: desired.sslPolicy,
      alpnPolicy: desired.alpnPolicy,
      mutualAuthentication: normalizeObservedMutualAuth(
        desired.mutualAuthentication,
      ),
      defaultActions: normalizeActions(desired.defaultActions),
    },
    { stripNullish: true },
  );

const normalizeObservedMutualAuth = (
  value: elbv2.MutualAuthenticationAttributes | undefined,
) =>
  value?.Mode === "off"
    ? undefined
    : value
      ? {
          Mode: value.Mode,
          TrustStoreArn: value.TrustStoreArn,
          IgnoreClientCertificateExpiry: value.IgnoreClientCertificateExpiry,
          AdvertiseTrustStoreCaNames: value.AdvertiseTrustStoreCaNames,
        }
      : undefined;

const normalizeActions = (actions: elbv2.Action[] | undefined) =>
  (actions ?? []).map((action, index) => {
    const base = { type: action.Type, order: action.Order ?? index + 1 };
    switch (action.Type) {
      case "forward": {
        const targetGroups =
          action.ForwardConfig?.TargetGroups ??
          (action.TargetGroupArn
            ? [{ TargetGroupArn: action.TargetGroupArn }]
            : []);
        const stickiness =
          action.ForwardConfig?.TargetGroupStickinessConfig?.Enabled === true
            ? {
                enabled: true,
                durationSeconds:
                  action.ForwardConfig.TargetGroupStickinessConfig
                    .DurationSeconds ?? 3600,
              }
            : undefined;
        return {
          ...base,
          targetGroups: targetGroups.map(({ TargetGroupArn, Weight }) => ({
            targetGroupArn: TargetGroupArn,
            weight: Weight ?? 1,
          })),
          stickiness,
        };
      }
      case "redirect":
        return { ...base, config: action.RedirectConfig };
      case "fixed-response":
        return { ...base, config: action.FixedResponseConfig };
      case "authenticate-oidc":
        return {
          ...base,
          config: action.AuthenticateOidcConfig
            ? {
                issuer: action.AuthenticateOidcConfig.Issuer,
                authorizationEndpoint:
                  action.AuthenticateOidcConfig.AuthorizationEndpoint,
                tokenEndpoint: action.AuthenticateOidcConfig.TokenEndpoint,
                userInfoEndpoint:
                  action.AuthenticateOidcConfig.UserInfoEndpoint,
                clientId: action.AuthenticateOidcConfig.ClientId,
                scope: action.AuthenticateOidcConfig.Scope ?? "openid",
                sessionCookieName:
                  action.AuthenticateOidcConfig.SessionCookieName ??
                  "AWSELBAuthSessionCookie",
                sessionTimeout:
                  action.AuthenticateOidcConfig.SessionTimeout ?? 604800,
                onUnauthenticatedRequest:
                  action.AuthenticateOidcConfig.OnUnauthenticatedRequest ??
                  "authenticate",
              }
            : undefined,
        };
      case "authenticate-cognito":
        return {
          ...base,
          config: action.AuthenticateCognitoConfig
            ? {
                userPoolArn: action.AuthenticateCognitoConfig.UserPoolArn,
                userPoolClientId:
                  action.AuthenticateCognitoConfig.UserPoolClientId,
                userPoolDomain: action.AuthenticateCognitoConfig.UserPoolDomain,
                scope: action.AuthenticateCognitoConfig.Scope ?? "openid",
                sessionCookieName:
                  action.AuthenticateCognitoConfig.SessionCookieName ??
                  "AWSELBAuthSessionCookie",
                sessionTimeout:
                  action.AuthenticateCognitoConfig.SessionTimeout ?? 604800,
                onUnauthenticatedRequest:
                  action.AuthenticateCognitoConfig.OnUnauthenticatedRequest ??
                  "authenticate",
              }
            : undefined,
        };
      default:
        return action;
    }
  });

const writeOnlyActionChanged = (
  olds: ListenerProps | undefined,
  news: ListenerProps,
) => {
  const secrets = (props: ListenerProps | undefined) =>
    (props?.defaultActions ?? []).flatMap((action, index) =>
      action.type === "authenticateOidc"
        ? [
            {
              index,
              clientSecret: action.clientSecret,
              useExistingClientSecret: action.useExistingClientSecret,
            },
          ]
        : [],
    );
  return !deepEqual(secrets(olds), secrets(news), { stripNullish: true });
};

const responseHeaderAttributeKeys = {
  strictTransportSecurity:
    "routing.http.response.strict_transport_security.header_value",
  accessControlAllowOrigin:
    "routing.http.response.access_control_allow_origin.header_value",
  accessControlAllowMethods:
    "routing.http.response.access_control_allow_methods.header_value",
  accessControlAllowHeaders:
    "routing.http.response.access_control_allow_headers.header_value",
  accessControlAllowCredentials:
    "routing.http.response.access_control_allow_credentials.header_value",
  accessControlExposeHeaders:
    "routing.http.response.access_control_expose_headers.header_value",
  accessControlMaxAge:
    "routing.http.response.access_control_max_age.header_value",
  contentSecurityPolicy:
    "routing.http.response.content_security_policy.header_value",
  xContentTypeOptions:
    "routing.http.response.x_content_type_options.header_value",
  xFrameOptions: "routing.http.response.x_frame_options.header_value",
} as const;

const responseHeadersToAttributes = (
  headers: ListenerResponseHeaders | undefined,
): Record<string, string> => {
  if (!headers) return {};
  const attributes = Object.fromEntries(
    Object.entries(responseHeaderAttributeKeys).flatMap(([field, key]) => {
      const value = headers[field as keyof typeof responseHeaderAttributeKeys];
      return value === undefined ? [] : [[key, value]];
    }),
  );
  if (headers.serverEnabled !== undefined) {
    attributes["routing.http.response.server.enabled"] = String(
      headers.serverEnabled,
    );
  }
  return attributes;
};

const attributesToResponseHeaders = (
  attributes: Record<string, string>,
): ListenerResponseHeaders => {
  const headers = Object.fromEntries(
    Object.entries(responseHeaderAttributeKeys).flatMap(([field, key]) =>
      attributes[key] === undefined ? [] : [[field, attributes[key]]],
    ),
  ) as ListenerResponseHeaders;
  if (attributes["routing.http.response.server.enabled"] !== undefined) {
    headers.serverEnabled =
      attributes["routing.http.response.server.enabled"] === "true";
  }
  return headers;
};
