import { Unowned } from "@/AdoptPolicy.ts";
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
import * as Provider from "@/Provider.ts";
import * as EC2 from "@distilled.cloud/aws/ec2";
import { describe, expect, it } from "alchemy-test";
import * as Effect from "effect/Effect";

const oldProps: RouteProps = {
  routeTableId: "rtb-test",
  destinationCidrBlock: "10.0.0.0/16",
  gatewayId: "igw-old",
};

const newProps: RouteProps = { ...oldProps, gatewayId: "igw-new" };

const session: ScopedPlanStatusSession = {
  emit: () => Effect.void,
  done: () => Effect.void,
  note: () => Effect.void,
};

const isRouteTableId = (
  value: string | undefined,
): value is RouteProps["routeTableId"] =>
  value !== undefined && /^rtb-[A-Za-z0-9]+$/.test(value);

const isVpcPeeringConnectionId = (
  value: string | undefined,
): value is NonNullable<RouteProps["vpcPeeringConnectionId"]> =>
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

const outputFor = (props: RouteProps): Route["Attributes"] => ({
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
  vpcPeeringConnectionId: props.vpcPeeringConnectionId,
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
    createRoute: (input: EC2.CreateRouteRequest) =>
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
              return yield* new UnknownAwsError({
                errorTag: "InvalidRouteTableId.Malformed",
                errorData: { value: routeTableId },
                message: "invalid RouteTableId",
              });
            }
            const vpcPeeringConnectionId = input.VpcPeeringConnectionId;
            if (
              vpcPeeringConnectionId !== undefined &&
              !isVpcPeeringConnectionId(vpcPeeringConnectionId)
            ) {
              return yield* new UnknownAwsError({
                errorTag: "InvalidVpcPeeringConnectionId.Malformed",
                errorData: { value: vpcPeeringConnectionId },
                message: "invalid VpcPeeringConnectionId",
              });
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
                vpcPeeringConnectionId,
                transitGatewayId: input.TransitGatewayId,
                localGatewayId: input.LocalGatewayId,
                carrierGatewayId: input.CarrierGatewayId,
                egressOnlyInternetGatewayId: input.EgressOnlyInternetGatewayId,
                coreNetworkArn: input.CoreNetworkArn,
                vpcEndpointId: input.VpcEndpointId,
              });
            });
            return { Return: true };
          }),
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
  return { client, calls, current: () => route };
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

describe("AWS.EC2.Route offline ownership", () => {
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
    const ipv6Stored: RouteProps = {
      routeTableId: oldProps.routeTableId,
      destinationIpv6CidrBlock: "2001:db8::/64",
      gatewayId: oldProps.gatewayId,
    };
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
        reconcile(
          provider,
          ipv6News,
          ipv6Stored,
          outputFor(ipv6Stored),
        ),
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
          (error as RouteInvalidVpcPeeringConnectionId)
            .vpcPeeringConnectionId,
        ).toBe(
          "not-a-peering-id",
        );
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
