import { adopt, OwnedBySomeoneElse, Unowned } from "@/AdoptPolicy.ts";
import { Providers } from "@/AWS/Providers.ts";
import type { ScopedPlanStatusSession } from "@/Cli/Cli.ts";
import {
  Route,
  RouteIdentityCollision,
  RouteIdentityDrift,
  RouteInvalidResponse,
  RouteInvalidVpcPeeringConnectionId,
  type RouteProps,
} from "@/AWS/EC2/Route.ts";
import {
  type RouteClient,
  RouteProviderWithClient,
} from "@/AWS/EC2/RouteTestSupport.ts";
import type { VpcPeeringConnectionId } from "@/AWS/EC2/VpcPeeringConnection.ts";
import { RouteTableId } from "@/AWS/EC2/RouteTable.ts";
import * as Provider from "@/Provider.ts";
import { isResourceState, type ResourceState, State } from "@/State";
import * as Test from "@/Test/Alchemy.ts";
import * as EC2 from "@distilled.cloud/aws/ec2";
import { describe, expect, it } from "alchemy-test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

const oldProps = {
  routeTableId: RouteTableId("test"),
  destinationCidrBlock: "10.0.0.0/16",
  gatewayId: "igw-old",
} satisfies RouteProps;

const newProps: RouteProps = { ...oldProps, gatewayId: "igw-new" };

const session: ScopedPlanStatusSession = {
  emit: () => Effect.void,
  done: () => Effect.void,
  note: () => Effect.void,
};

const isRouteTableId = (value: string | undefined): value is RouteTableId =>
  value !== undefined && /^rtb-[A-Za-z0-9]+$/.test(value);

const isVpcPeeringConnectionId = (
  value: string | undefined,
): value is VpcPeeringConnectionId =>
  value !== undefined && /^pcx-[A-Za-z0-9]+$/.test(value);

const routeFor = (props: RouteProps): EC2.Route => ({
  DestinationCidrBlock: props.destinationCidrBlock,
  DestinationIpv6CidrBlock: props.destinationIpv6CidrBlock,
  DestinationPrefixListId: props.destinationPrefixListId,
  GatewayId: props.vpcEndpointId ?? props.gatewayId,
  NatGatewayId: props.natGatewayId,
  InstanceId: props.instanceId,
  NetworkInterfaceId: props.networkInterfaceId,
  VpcPeeringConnectionId: props.vpcPeeringConnectionId,
  TransitGatewayId: props.transitGatewayId,
  LocalGatewayId: props.localGatewayId,
  CarrierGatewayId: props.carrierGatewayId,
  EgressOnlyInternetGatewayId: props.egressOnlyInternetGatewayId,
  CoreNetworkArn: props.coreNetworkArn,
  Origin: "CreateRoute",
  State: "active",
});

const outputFor = (
  props: RouteProps & { routeTableId: RouteTableId },
): Route["Attributes"] => ({
  routeTableId: props.routeTableId,
  destinationCidrBlock: props.destinationCidrBlock,
  destinationIpv6CidrBlock: props.destinationIpv6CidrBlock,
  destinationPrefixListId: props.destinationPrefixListId,
  origin: "CreateRoute",
  state: "active",
  gatewayId: props.vpcEndpointId ?? props.gatewayId,
  natGatewayId: props.natGatewayId,
  instanceId: props.instanceId,
  networkInterfaceId: props.networkInterfaceId,
  vpcPeeringConnectionId: isVpcPeeringConnectionId(props.vpcPeeringConnectionId)
    ? props.vpcPeeringConnectionId
    : undefined,
  transitGatewayId: props.transitGatewayId,
  localGatewayId: props.localGatewayId,
  carrierGatewayId: props.carrierGatewayId,
  egressOnlyInternetGatewayId: props.egressOnlyInternetGatewayId,
  coreNetworkArn: props.coreNetworkArn,
});

const makeClient = (
  initial?: EC2.Route,
  options: {
    createRace?: EC2.Route;
    deleteNotFound?: boolean;
    finalAfterReplace?: EC2.Route | "missing";
  } = {},
) => {
  let route = initial;
  const calls: string[] = [];
  const createRoute: RouteClient["createRoute"] = (input) =>
    options.createRace
      ? Effect.sync(() => {
          calls.push("create");
          route = options.createRace;
        }).pipe(
          Effect.flatMap(() => Effect.fail(new EC2.RouteAlreadyExists({}))),
        )
      : Effect.gen(function* () {
          const routeTableId = input.RouteTableId;
          if (!isRouteTableId(routeTableId)) {
            return yield* Effect.die(
              new Error(`invalid RouteTableId: ${routeTableId}`),
            );
          }
          yield* Effect.sync(() => {
            calls.push("create");
            route = routeFor({
              routeTableId,
              destinationCidrBlock: input.DestinationCidrBlock,
              destinationIpv6CidrBlock: input.DestinationIpv6CidrBlock,
              destinationPrefixListId: input.DestinationPrefixListId,
              gatewayId: input.GatewayId,
              natGatewayId: input.NatGatewayId,
              instanceId: input.InstanceId,
              networkInterfaceId: input.NetworkInterfaceId,
              vpcPeeringConnectionId: input.VpcPeeringConnectionId,
              transitGatewayId: input.TransitGatewayId,
              localGatewayId: input.LocalGatewayId,
              carrierGatewayId: input.CarrierGatewayId,
              egressOnlyInternetGatewayId: input.EgressOnlyInternetGatewayId,
              coreNetworkArn: input.CoreNetworkArn,
              vpcEndpointId: input.VpcEndpointId,
            });
          });
          return { Return: true };
        });
  const client = {
    describeRouteTables: () =>
      Effect.sync(() => {
        calls.push("describe");
        return {
          RouteTables: [
            {
              RouteTableId: oldProps.routeTableId,
              Routes: route ? [route] : [],
            },
          ],
        };
      }),
    listRouteTables: () => Effect.succeed([]),
    createRoute,
    replaceRoute: (input: EC2.ReplaceRouteRequest) =>
      Effect.sync(() => {
        calls.push("replace");
        route =
          options.finalAfterReplace === "missing"
            ? undefined
            : (options.finalAfterReplace ??
              routeFor({
                ...newProps,
                gatewayId: input.GatewayId,
                vpcEndpointId: input.VpcEndpointId,
              }));
        return {};
      }),
    deleteRoute: () =>
      Effect.sync(() => {
        calls.push("delete");
        route = undefined;
      }).pipe(
        Effect.flatMap(() =>
          options.deleteNotFound
            ? Effect.fail(new EC2.InvalidRouteNotFound({}))
            : Effect.succeed({}),
        ),
      ),
  } satisfies RouteClient;
  return {
    client,
    calls,
    current: () => route,
    setRoute: (next: EC2.Route | undefined) =>
      Effect.sync(() => {
        route = next;
      }),
    clearCalls: Effect.sync(() => {
      calls.splice(0);
    }),
  };
};

const useProvider = <A, E>(
  client: RouteClient,
  use: (provider: Provider.ProviderService<Route>) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Route);
    return yield* use(provider);
  }).pipe(Effect.provide(RouteProviderWithClient(client)));

const reconcile = (
  provider: Provider.ProviderService<Route>,
  news: RouteProps,
  olds: RouteProps | undefined,
  output: Route["Attributes"] | undefined,
) =>
  provider.reconcile({
    id: "Route",
    fqn: "Route",
    instanceId: "instance",
    news,
    olds,
    output,
    session,
    bindings: [],
  });

const engineFake = makeClient();
const engineProviders = Layer.effect(
  Providers,
  Provider.collection([Route]),
).pipe(Layer.provide(RouteProviderWithClient(engineFake.client)));
const { test: engineTest, beforeEach } = Test.make({
  providers: engineProviders,
});

beforeEach(
  Effect.gen(function* () {
    yield* engineFake.setRoute(undefined);
    yield* engineFake.clearCalls;
  }),
);

const markRouteDeleting = Effect.fn(function* (stackName: string) {
  const state = yield* yield* State;
  const [fqn] = yield* state.list({ stack: stackName, stage: "test" });
  const row = fqn
    ? yield* state.get({ stack: stackName, stage: "test", fqn })
    : undefined;
  if (!fqn || !isResourceState(row)) {
    return yield* Effect.fail(new Error("Route state not found"));
  }
  yield* state.set({
    stack: stackName,
    stage: "test",
    fqn,
    value: {
      ...row,
      status: "deleting",
      props: row.props,
      attr: row.attr,
    } satisfies ResourceState,
  });
});

describe("AWS.EC2.Route offline ownership", () => {
  it.effect(
    "brands route table output and keeps peering output compatible",
    () =>
      Effect.sync(() => {
        const attributes = {
          routeTableId: "rtb-custom",
          vpcPeeringConnectionId: "custom-provider-peer",
        } satisfies Pick<
          Route["Attributes"],
          "routeTableId" | "vpcPeeringConnectionId"
        >;
        const routeTableId: RouteTableId = attributes.routeTableId;
        expect(routeTableId).toBe("rtb-custom");
        expect(attributes.vpcPeeringConnectionId).toBe("custom-provider-peer");
      }),
  );

  it.effect("validates route table IDs before emitting attributes", () => {
    const malformed: RouteProps = {
      ...oldProps,
      routeTableId: "custom-route-table",
    };
    const fake = makeClient();
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const error = yield* reconcile(
          provider,
          malformed,
          undefined,
          undefined,
        ).pipe(Effect.flip);
        expect(error).toBeInstanceOf(RouteInvalidResponse);
        expect(fake.calls).toEqual([]);
      }),
    );
  });

  engineTest.provider(
    "requires adoption when an identical route is recreated after interrupted delete",
    (stack) =>
      Effect.gen(function* () {
        yield* stack.destroy();
        yield* stack.deploy(Route("Route", oldProps));
        yield* markRouteDeleting(stack.name);

        // The original delete succeeded but state persistence failed. A foreign
        // actor then recreated the same route identity and target.
        yield* engineFake.setRoute(undefined);
        yield* engineFake.setRoute(routeFor(oldProps));
        yield* engineFake.clearCalls;

        const exit = yield* stack.destroy().pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const reason = exit.cause.reasons.find(Cause.isFailReason);
          expect(reason?.error).toBeInstanceOf(OwnedBySomeoneElse);
        }
        expect(engineFake.calls).not.toContain("delete");

        yield* stack.destroy().pipe(adopt(true));
        expect(engineFake.calls).toContain("delete");
      }),
  );

  it.effect("fails closed on a cold collision", () => {
    const fake = makeClient(routeFor(newProps));
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        expect(provider.read).toBeDefined();
        if (!provider.read) return;
        const read = yield* provider.read({
          id: "Route",
          fqn: "Route",
          instanceId: "instance",
          olds: newProps,
          output: undefined,
        });
        expect(Unowned.is(read)).toBe(true);
        const error = yield* reconcile(
          provider,
          newProps,
          undefined,
          undefined,
        ).pipe(Effect.flip);
        expect(error).toBeInstanceOf(RouteIdentityCollision);
        expect(fake.calls.filter((call) => call !== "describe")).toEqual([]);
      }),
    );
  });

  it.effect("replaces only an intentionally updated owned target", () => {
    const fake = makeClient(routeFor(oldProps));
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const result = yield* reconcile(
          provider,
          newProps,
          oldProps,
          outputFor(oldProps),
        );
        expect(result.gatewayId).toBe("igw-new");
        expect(fake.calls.filter((call) => call === "replace")).toHaveLength(1);
      }),
    );
  });

  it.effect("refuses to replace a stale foreign target", () => {
    const fake = makeClient(
      routeFor({ ...oldProps, gatewayId: "igw-foreign" }),
    );
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const error = yield* reconcile(
          provider,
          newProps,
          oldProps,
          outputFor(oldProps),
        ).pipe(Effect.flip);
        expect(error).toBeInstanceOf(RouteIdentityDrift);
        expect(fake.calls).not.toContain("replace");
      }),
    );
  });

  it.effect("marks a stale cached target read as unowned", () => {
    const fake = makeClient(
      routeFor({ ...oldProps, gatewayId: "igw-foreign" }),
    );
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        expect(provider.read).toBeDefined();
        if (!provider.read) return;
        const read = yield* provider.read({
          id: "Route",
          fqn: "Route",
          instanceId: "instance",
          olds: oldProps,
          output: outputFor(oldProps),
        });
        expect(Unowned.is(read)).toBe(true);
      }),
    );
  });

  it.effect("matches AWS-canonicalized IPv4 and IPv6 destinations", () => {
    const ipv4News: RouteProps = {
      ...oldProps,
      destinationCidrBlock: "10.0.1.42/16",
    };
    const ipv4Fake = makeClient(routeFor(oldProps));
    const ipv6Stored = {
      routeTableId: oldProps.routeTableId,
      destinationIpv6CidrBlock: "2001:db8::/64",
      gatewayId: oldProps.gatewayId,
    } satisfies RouteProps;
    const ipv6News: RouteProps = {
      ...ipv6Stored,
      destinationIpv6CidrBlock: "2001:0DB8:0000:0000:0001::/64",
    };
    const ipv6Fake = makeClient(routeFor(ipv6Stored));
    return Effect.gen(function* () {
      const ipv4 = yield* useProvider(ipv4Fake.client, (provider) =>
        Effect.gen(function* () {
          expect(provider.diff).toBeDefined();
          const diff = yield* provider.diff!({
            id: "Route",
            fqn: "Route",
            instanceId: "instance",
            news: ipv4News,
            olds: oldProps,
            output: outputFor(oldProps),
            oldBindings: [],
            newBindings: [],
          });
          expect(diff).toBeUndefined();
          return yield* reconcile(
            provider,
            ipv4News,
            oldProps,
            outputFor(oldProps),
          );
        }),
      );
      const ipv6 = yield* useProvider(ipv6Fake.client, (provider) =>
        reconcile(provider, ipv6News, ipv6Stored, outputFor(ipv6Stored)),
      );
      expect(ipv4.destinationCidrBlock).toBe("10.0.0.0/16");
      expect(ipv6.destinationIpv6CidrBlock).toBe("2001:db8::/64");
      expect(ipv4Fake.calls).not.toContain("create");
      expect(ipv6Fake.calls).not.toContain("create");
    });
  });

  it.effect("accepts string peering IDs and validates them at runtime", () => {
    const malformed: RouteProps = {
      routeTableId: oldProps.routeTableId,
      destinationCidrBlock: "10.1.0.0/16",
      vpcPeeringConnectionId: "not-a-peering-id",
    };
    const fake = makeClient();
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const error = yield* reconcile(
          provider,
          malformed,
          undefined,
          undefined,
        ).pipe(Effect.flip);
        expect(error).toBeInstanceOf(RouteInvalidVpcPeeringConnectionId);
        expect(
          (error as RouteInvalidVpcPeeringConnectionId).vpcPeeringConnectionId,
        ).toBe("not-a-peering-id");
        expect(fake.calls).not.toContain("create");
      }),
    );
  });

  it.effect(
    "returns a tagged error when final re-observation is missing",
    () => {
      const fake = makeClient(routeFor(oldProps), {
        finalAfterReplace: "missing",
      });
      return useProvider(fake.client, (provider) =>
        Effect.gen(function* () {
          const error = yield* reconcile(
            provider,
            newProps,
            oldProps,
            outputFor(oldProps),
          ).pipe(Effect.flip);
          expect(error).toBeInstanceOf(RouteInvalidResponse);
        }),
      );
    },
  );

  it.effect("rejects a wrong target during final re-observation", () => {
    const fake = makeClient(routeFor(oldProps), {
      finalAfterReplace: routeFor({ ...newProps, gatewayId: "igw-foreign" }),
    });
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const error = yield* reconcile(
          provider,
          newProps,
          oldProps,
          outputFor(oldProps),
        ).pipe(Effect.flip);
        expect(error).toBeInstanceOf(RouteIdentityDrift);
      }),
    );
  });

  it.effect("fails closed when create loses a duplicate race", () => {
    const fake = makeClient(undefined, { createRace: routeFor(newProps) });
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const error = yield* reconcile(
          provider,
          newProps,
          undefined,
          undefined,
        ).pipe(Effect.flip);
        expect(error).toBeInstanceOf(RouteIdentityCollision);
        expect(fake.calls.filter((call) => call === "create")).toHaveLength(1);
        expect(fake.calls).not.toContain("replace");
      }),
    );
  });

  it.effect("guards delete against target drift", () => {
    const fake = makeClient(
      routeFor({ ...oldProps, gatewayId: "igw-foreign" }),
    );
    return useProvider(fake.client, (provider) =>
      Effect.gen(function* () {
        const error = yield* provider
          .delete({
            id: "Route",
            fqn: "Route",
            instanceId: "instance",
            olds: oldProps,
            output: outputFor(oldProps),
            session,
            bindings: [],
          })
          .pipe(Effect.flip);
        expect(error).toBeInstanceOf(RouteIdentityDrift);
        expect(fake.calls).not.toContain("delete");
      }),
    );
  });

  it.effect("treats a missing delete race as complete", () => {
    const fake = makeClient(routeFor(oldProps), { deleteNotFound: true });
    return useProvider(fake.client, (provider) =>
      provider.delete({
        id: "Route",
        fqn: "Route",
        instanceId: "instance",
        olds: oldProps,
        output: outputFor(oldProps),
        session,
        bindings: [],
      }),
    );
  });
});
