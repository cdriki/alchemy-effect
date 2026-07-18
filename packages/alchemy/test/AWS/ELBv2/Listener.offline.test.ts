import {
  InvalidListenerResponse,
  Listener,
  ListenerProvider,
  type ListenerArn,
  type ListenerClient,
  type ListenerProps,
} from "@/AWS/ELBv2/index.ts";
import { Unowned } from "@/AdoptPolicy.ts";
import * as Provider from "@/Provider.ts";
import { expect, it } from "alchemy-test";
import * as Effect from "effect/Effect";
import {
  makeListenerClient,
  type MockListener,
  provideAwsLifecycle,
  testSession,
} from "../TlsIngressMockClients.ts";

const loadBalancerArn =
  "arn:aws:elasticloadbalancing:eu-south-1:123456789012:loadbalancer/app/jobs/123" as const;
const targetGroupArn =
  "arn:aws:elasticloadbalancing:eu-south-1:123456789012:targetgroup/jobs/123" as const;
const certificateArn = "arn:aws:acm:eu-south-1:123456789012:certificate/jobs";
const hstsKey = "routing.http.response.strict_transport_security.header_value";
const serverEnabledKey = "routing.http.response.server.enabled";
const unmanagedAttributeKey =
  "routing.http.response.x_frame_options.header_value";
const makeListenerArn = (suffix: string): ListenerArn =>
  `arn:aws:elasticloadbalancing:eu-south-1:123456789012:listener/app/jobs/${suffix}`;
const props: ListenerProps = {
  loadBalancerArn,
  targetGroupArn,
  port: 443,
  protocol: "HTTPS",
  certificates: [certificateArn],
  sslPolicy: "ELBSecurityPolicy-TLS13-1-2-2021-06",
  responseHeaders: { strictTransportSecurity: "max-age=31536000" },
  tags: { Name: "jobs-https-listener", "alchemy::id": "spoofed" },
};

const lifecycleInput = {
  id: "HttpsListener",
  fqn: "HttpsListener",
  instanceId: "listener-instance",
  bindings: [],
};

const ownedTags = {
  "alchemy::stack": "tls-ingress-test",
  "alchemy::stage": "test",
  "alchemy::id": "HttpsListener",
  Name: "jobs-https-listener",
};

const listenerState = (
  listenerArn: ListenerArn,
  overrides: Partial<MockListener> = {},
): MockListener => ({
  listener: {
    ListenerArn: listenerArn,
    LoadBalancerArn: loadBalancerArn,
    Port: props.port,
    Protocol: props.protocol,
    Certificates: [{ CertificateArn: certificateArn }],
    SslPolicy: props.sslPolicy,
    DefaultActions: [
      {
        Type: "forward",
        Order: 1,
        ForwardConfig: {
          TargetGroups: [{ TargetGroupArn: targetGroupArn, Weight: 1 }],
          TargetGroupStickinessConfig: { Enabled: false },
        },
      },
    ],
  },
  certificates: [{ CertificateArn: certificateArn, IsDefault: true }],
  tags: ownedTags,
  attributes: { [hstsKey]: "max-age=31536000" },
  ...overrides,
});

const listenerOutput = (listenerArn: ListenerArn): Listener["Attributes"] => ({
  listenerArn,
  loadBalancerArn,
  targetGroupArn,
  port: 443,
  protocol: "HTTPS",
  tags: ownedTags,
  attributes: { [hstsKey]: "max-age=31536000" },
  responseHeaders: { strictTransportSecurity: "max-age=31536000" },
});

const legacyListenerOutput = (
  listenerArn: ListenerArn,
): Listener["Attributes"] => {
  const { tags: _tags, ...output } = listenerOutput(listenerArn);
  return output as Listener["Attributes"];
};

const attributesFromInput = (input: unknown): unknown =>
  typeof input === "object" && input !== null && "Attributes" in input
    ? input.Attributes
    : undefined;

it.live("creates a tagged listener and configures HSTS", () => {
  const mock = makeListenerClient();
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Listener);
    const output = yield* provider.reconcile({
      ...lifecycleInput,
      news: props,
      olds: undefined,
      output: undefined,
      session: testSession,
    });

    expect(output.tags).toEqual(ownedTags);
    expect(output.attributes).toEqual({ [hstsKey]: "max-age=31536000" });
    expect(output.responseHeaders).toEqual({
      strictTransportSecurity: "max-age=31536000",
    });
    expect(mock.calls.map(({ operation }) => operation)).toEqual([
      "DescribeListeners",
      "CreateListener",
      "DescribeListenerCertificates",
      "DescribeListenerAttributes",
      "ModifyListenerAttributes",
      "DescribeListenerAttributes",
      "DescribeTags",
    ]);
    expect(
      mock.calls.find(({ operation }) => operation === "CreateListener")?.input,
    ).toMatchObject({
      Tags: expect.arrayContaining([
        { Key: "alchemy::id", Value: "HttpsListener" },
        { Key: "Name", Value: "jobs-https-listener" },
      ]),
    });
  }).pipe(
    Effect.provide(ListenerProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live("adopts owned listeners and rejects foreign port collisions", () => {
  const ownedArn = makeListenerArn("owned");
  const foreignArn = makeListenerArn("foreign");
  const owned = makeListenerClient([listenerState(ownedArn)]);
  const foreign = makeListenerClient([
    listenerState(foreignArn, { tags: { Name: "foreign" } }),
  ]);

  const read = (client: ListenerClient) =>
    Effect.gen(function* () {
      const provider = yield* Provider.findProvider(Listener);
      return yield* provider.read!({
        ...lifecycleInput,
        olds: props,
        output: undefined,
      });
    }).pipe(
      Effect.provide(ListenerProvider(client)),
      provideAwsLifecycle("eu-south-1"),
    );

  return Effect.gen(function* () {
    const ownedOutput = yield* read(owned.client);
    const foreignOutput = yield* read(foreign.client);

    expect(ownedOutput?.listenerArn).toBe(ownedArn);
    expect(Unowned.is(ownedOutput)).toBe(false);
    expect(foreignOutput?.listenerArn).toBe(foreignArn);
    expect(Unowned.is(foreignOutput)).toBe(true);
    if (!foreignOutput) {
      return yield* Effect.fail(new Error("expected foreign listener output"));
    }

    const rejected = yield* Effect.gen(function* () {
      const provider = yield* Provider.findProvider(Listener);
      return yield* provider
        .reconcile({
          ...lifecycleInput,
          news: props,
          olds: undefined,
          output: undefined,
          session: testSession,
        })
        .pipe(Effect.flip);
    }).pipe(
      Effect.provide(ListenerProvider(foreign.client)),
      provideAwsLifecycle("eu-south-1"),
    );
    expect(rejected._tag).toBe("OwnedBySomeoneElse");

    const adopted = yield* Effect.gen(function* () {
      const provider = yield* Provider.findProvider(Listener);
      return yield* provider.reconcile({
        ...lifecycleInput,
        news: props,
        olds: props,
        output: foreignOutput,
        operation: "adopt",
        session: testSession,
      });
    }).pipe(
      Effect.provide(ListenerProvider(foreign.client)),
      provideAwsLifecycle("eu-south-1"),
    );
    expect(adopted.tags).toEqual(ownedTags);
  });
});

it.live("fails with a typed error when AWS omits a listener ARN", () => {
  const createMock = makeListenerClient([], { omitCreateListenerArn: true });
  const arn = makeListenerArn("missing-modify-arn");
  const modifyMock = makeListenerClient(
    [
      listenerState(arn, {
        listener: {
          ...listenerState(arn).listener,
          SslPolicy: "ELBSecurityPolicy-2016-08",
        },
      }),
    ],
    { omitModifyListenerArn: true },
  );

  const reconcile = (
    client: ListenerClient,
    output: Listener["Attributes"] | undefined,
  ) =>
    Effect.gen(function* () {
      const provider = yield* Provider.findProvider(Listener);
      return yield* provider
        .reconcile({
          ...lifecycleInput,
          news: props,
          olds: output ? props : undefined,
          output,
          session: testSession,
        })
        .pipe(Effect.flip);
    }).pipe(
      Effect.provide(ListenerProvider(client)),
      provideAwsLifecycle("eu-south-1"),
    );

  return Effect.gen(function* () {
    const createError = yield* reconcile(createMock.client, undefined);
    const modifyError = yield* reconcile(modifyMock.client, {
      listenerArn: arn,
      loadBalancerArn,
      targetGroupArn,
      port: 443,
      protocol: "HTTPS",
      tags: ownedTags,
      attributes: { [hstsKey]: "max-age=31536000" },
      responseHeaders: { strictTransportSecurity: "max-age=31536000" },
    });

    expect(createError).toMatchObject({
      _tag: "AWS.ELBv2.Listener.InvalidResponse",
      operation: "CreateListener",
    });
    expect(modifyError).toMatchObject({
      _tag: "AWS.ELBv2.Listener.InvalidResponse",
      operation: "ModifyListener",
    });
    expect(createError).toBeInstanceOf(InvalidListenerResponse);
    expect(modifyError).toBeInstanceOf(InvalidListenerResponse);
  });
});

it.live("rejects a foreign listener created during the create race", () => {
  const raceArn = makeListenerArn("race");
  const mock = makeListenerClient([], {
    raceListener: listenerState(raceArn, { tags: { Name: "foreign" } }),
  });
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Listener);
    const error = yield* provider
      .reconcile({
        ...lifecycleInput,
        news: props,
        olds: undefined,
        output: undefined,
        session: testSession,
      })
      .pipe(Effect.flip);

    expect(error._tag).toBe("OwnedBySomeoneElse");
    expect(mock.calls.map(({ operation }) => operation)).toEqual([
      "DescribeListeners",
      "CreateListener",
      "DescribeListeners",
      "DescribeTags",
    ]);
  }).pipe(
    Effect.provide(ListenerProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live("returns missing when a listener disappears during read", () => {
  const arn = makeListenerArn("disappearing");
  const mock = makeListenerClient([listenerState(arn)], {
    deleteAfterDescribe: true,
  });
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Listener);
    const output = yield* provider.read!({
      ...lifecycleInput,
      olds: props,
      output: listenerOutput(arn),
    });

    expect(output).toBeUndefined();
  }).pipe(
    Effect.provide(ListenerProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live("repairs observed listener, HSTS, and tag drift", () => {
  const arn = makeListenerArn("drifted");
  const mock = makeListenerClient([
    listenerState(arn, {
      listener: {
        ...listenerState(arn).listener,
        SslPolicy: "ELBSecurityPolicy-2016-08",
      },
      attributes: { [hstsKey]: "max-age=60" },
      tags: { ...ownedTags, Name: "stale", Obsolete: "remove" },
    }),
  ]);
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Listener);
    const output = yield* provider.reconcile({
      ...lifecycleInput,
      news: props,
      olds: props,
      output: listenerOutput(arn),
      session: testSession,
    });

    expect(output.tags).toEqual(ownedTags);
    expect(output.attributes).toEqual({ [hstsKey]: "max-age=31536000" });
    expect(output.responseHeaders.strictTransportSecurity).toBe(
      "max-age=31536000",
    );
    expect(mock.calls.map(({ operation }) => operation)).toContain(
      "ModifyListener",
    );
    expect(mock.calls.map(({ operation }) => operation)).toContain(
      "ModifyListenerAttributes",
    );
    expect(mock.calls.map(({ operation }) => operation)).toContain("AddTags");
    expect(mock.calls.map(({ operation }) => operation)).toContain(
      "RemoveTags",
    );
  }).pipe(
    Effect.provide(ListenerProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.effect("migrates verified legacy listener state before mutation", () => {
  const arn = makeListenerArn("legacy-seeded");
  const mock = makeListenerClient([
    listenerState(arn, {
      listener: {
        ...listenerState(arn).listener,
        SslPolicy: "ELBSecurityPolicy-2016-08",
      },
      tags: {},
    }),
  ]);
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Listener);
    const output = yield* provider.reconcile({
      ...lifecycleInput,
      news: props,
      olds: props,
      output: legacyListenerOutput(arn),
      operation: "recover",
      session: testSession,
    });

    expect(output.tags).toEqual(ownedTags);
    const operations = mock.calls.map(({ operation }) => operation);
    expect(operations.indexOf("AddTags")).toBeLessThan(
      operations.indexOf("ModifyListener"),
    );
  }).pipe(
    Effect.provide(ListenerProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.effect("refuses to migrate legacy state over a re-owned listener", () => {
  const arn = makeListenerArn("legacy-reowned");
  const mock = makeListenerClient([
    listenerState(arn, {
      listener: {
        ...listenerState(arn).listener,
        SslPolicy: "ELBSecurityPolicy-2016-08",
      },
      tags: {
        "alchemy::stack": "other-stack",
        "alchemy::stage": "production",
        "alchemy::id": "OtherListener",
      },
    }),
  ]);
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Listener);
    const error = yield* provider
      .reconcile({
        ...lifecycleInput,
        news: props,
        olds: props,
        output: legacyListenerOutput(arn),
        operation: "recover",
        session: testSession,
      })
      .pipe(Effect.flip);

    expect(error).toMatchObject({ _tag: "OwnedBySomeoneElse" });
    expect(
      mock.calls.filter(({ operation }) =>
        /^(Modify|Add|Remove|Delete)/.test(operation),
      ),
    ).toEqual([]);
  }).pipe(
    Effect.provide(ListenerProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live("refuses cached listener mutation after ownership drift", () => {
  const arn = makeListenerArn("foreign-cached");
  const mock = makeListenerClient([
    listenerState(arn, {
      listener: {
        ...listenerState(arn).listener,
        SslPolicy: "ELBSecurityPolicy-2016-08",
      },
      attributes: { [hstsKey]: "max-age=60" },
      tags: {
        "alchemy::stack": "other-stack",
        "alchemy::stage": "production",
        "alchemy::id": "OtherListener",
      },
    }),
  ]);
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Listener);
    const error = yield* provider
      .reconcile({
        ...lifecycleInput,
        news: props,
        olds: props,
        output: listenerOutput(arn),
        session: testSession,
      })
      .pipe(Effect.flip);

    expect(error).toMatchObject({ _tag: "OwnedBySomeoneElse" });
    expect(
      mock.calls.filter(({ operation }) =>
        /^(Modify|Add|Remove|Delete)/.test(operation),
      ),
    ).toEqual([]);
  }).pipe(
    Effect.provide(ListenerProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live("resets previously managed HSTS when removed from props", () => {
  const arn = makeListenerArn("remove-hsts");
  const mock = makeListenerClient([listenerState(arn)]);
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Listener);
    const output = yield* provider.reconcile({
      ...lifecycleInput,
      news: { ...props, responseHeaders: undefined },
      olds: props,
      output: listenerOutput(arn),
      session: testSession,
    });

    const modifiedAttributes = attributesFromInput(
      mock.calls.find(
        ({ operation }) => operation === "ModifyListenerAttributes",
      )?.input,
    );
    expect(modifiedAttributes).toEqual([{ Key: hstsKey, Value: "" }]);
    expect(output.attributes[hstsKey]).toBe("");
    expect(output.responseHeaders.strictTransportSecurity).toBe("");
    expect(
      mock.calls.filter(
        ({ operation }) => operation === "DescribeListenerAttributes",
      ),
    ).toHaveLength(2);
  }).pipe(
    Effect.provide(ListenerProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live(
  "resets a removed raw attribute without changing unmanaged attributes",
  () => {
    const arn = makeListenerArn("remove-raw-attribute");
    const mock = makeListenerClient(
      [
        listenerState(arn, {
          attributes: {
            [serverEnabledKey]: "false",
            [unmanagedAttributeKey]: "DENY",
          },
        }),
      ],
      { attributeDefaults: { [serverEnabledKey]: "true" } },
    );
    const olds: ListenerProps = {
      ...props,
      responseHeaders: undefined,
      attributes: { [serverEnabledKey]: "false" },
    };
    const news: ListenerProps = {
      ...props,
      responseHeaders: undefined,
      attributes: undefined,
    };

    return Effect.gen(function* () {
      const provider = yield* Provider.findProvider(Listener);
      const output = yield* provider.reconcile({
        ...lifecycleInput,
        news,
        olds,
        output: listenerOutput(arn),
        session: testSession,
      });

      const modifiedAttributes = attributesFromInput(
        mock.calls.find(
          ({ operation }) => operation === "ModifyListenerAttributes",
        )?.input,
      );
      expect(modifiedAttributes).toEqual([
        { Key: serverEnabledKey, Value: "" },
      ]);
      expect(output.attributes).toEqual({
        [serverEnabledKey]: "true",
        [unmanagedAttributeKey]: "DENY",
      });
      expect(output.responseHeaders.serverEnabled).toBe(true);
    }).pipe(
      Effect.provide(ListenerProvider(mock.client)),
      provideAwsLifecycle("eu-south-1"),
    );
  },
);

it.live(
  "is a no-op after convergence and after interrupted persistence",
  () => {
    const arn = makeListenerArn("converged");
    const mock = makeListenerClient([listenerState(arn)]);
    return Effect.gen(function* () {
      const provider = yield* Provider.findProvider(Listener);
      const reconcile = (output: Listener["Attributes"] | undefined) =>
        provider.reconcile({
          ...lifecycleInput,
          news: props,
          olds: output ? props : undefined,
          output,
          session: testSession,
        });

      const first = yield* reconcile({
        listenerArn: arn,
        loadBalancerArn,
        targetGroupArn,
        port: 443,
        protocol: "HTTPS",
        tags: ownedTags,
        attributes: { [hstsKey]: "max-age=31536000" },
        responseHeaders: { strictTransportSecurity: "max-age=31536000" },
      });
      const mutationsAfterNoop = mock.calls.filter(
        ({ operation }) =>
          operation.startsWith("Create") ||
          operation.startsWith("Modify") ||
          operation.startsWith("Add") ||
          operation.startsWith("Remove"),
      );
      expect(mutationsAfterNoop).toEqual([]);

      mock.calls.length = 0;
      const recovered = yield* reconcile(undefined);
      expect(recovered.listenerArn).toBe(first.listenerArn);
      expect(
        mock.calls.filter(({ operation }) =>
          /^(Create|Modify|Add|Remove)/.test(operation),
        ),
      ).toEqual([]);
    }).pipe(
      Effect.provide(ListenerProvider(mock.client)),
      provideAwsLifecycle("eu-south-1"),
    );
  },
);

it.live("treats observed mutual TLS off mode as converged", () => {
  const arn = makeListenerArn("mtls-off");
  const state = listenerState(arn);
  const mock = makeListenerClient([
    {
      ...state,
      listener: {
        ...state.listener,
        MutualAuthentication: { Mode: "off" },
      },
    },
  ]);
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Listener);
    yield* provider.reconcile({
      ...lifecycleInput,
      news: { ...props, mutualAuthentication: { mode: "off" } },
      olds: props,
      output: listenerOutput(arn),
      session: testSession,
    });

    expect(mock.calls.map(({ operation }) => operation)).not.toContain(
      "ModifyListener",
    );
  }).pipe(
    Effect.provide(ListenerProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live("normalizes auth defaults and updates write-only OIDC secrets", () => {
  const arn = makeListenerArn("auth");
  const authProps: ListenerProps = {
    ...props,
    defaultActions: [
      {
        type: "authenticateOidc",
        issuer: "https://issuer.example.com",
        authorizationEndpoint: "https://issuer.example.com/authorize",
        tokenEndpoint: "https://issuer.example.com/token",
        userInfoEndpoint: "https://issuer.example.com/userinfo",
        clientId: "client-id",
        clientSecret: "initial-secret",
      },
      { type: "forward", targetGroups: [{ targetGroupArn }] },
    ],
  };
  const state = listenerState(arn);
  const mock = makeListenerClient([
    {
      ...state,
      listener: {
        ...state.listener,
        DefaultActions: [
          {
            Type: "authenticate-oidc",
            Order: 1,
            AuthenticateOidcConfig: {
              Issuer: "https://issuer.example.com",
              AuthorizationEndpoint: "https://issuer.example.com/authorize",
              TokenEndpoint: "https://issuer.example.com/token",
              UserInfoEndpoint: "https://issuer.example.com/userinfo",
              ClientId: "client-id",
              Scope: "openid",
              SessionCookieName: "AWSELBAuthSessionCookie",
              SessionTimeout: 604800,
              OnUnauthenticatedRequest: "authenticate",
            },
          },
          {
            Type: "forward",
            Order: 2,
            ForwardConfig: {
              TargetGroups: [{ TargetGroupArn: targetGroupArn, Weight: 1 }],
              TargetGroupStickinessConfig: { Enabled: false },
            },
          },
        ],
      },
    },
  ]);
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Listener);
    const reconcile = (olds: ListenerProps, news: ListenerProps) =>
      provider.reconcile({
        ...lifecycleInput,
        news,
        olds,
        output: listenerOutput(arn),
        session: testSession,
      });

    yield* reconcile(authProps, authProps);
    expect(mock.calls.map(({ operation }) => operation)).not.toContain(
      "ModifyListener",
    );

    mock.calls.length = 0;
    const rotated = {
      ...authProps,
      defaultActions: (authProps.defaultActions ?? []).map((action) =>
        action.type === "authenticateOidc"
          ? { ...action, clientSecret: "rotated-secret" }
          : action,
      ),
    };
    yield* reconcile(authProps, rotated);
    expect(mock.calls.map(({ operation }) => operation)).toContain(
      "ModifyListener",
    );
  }).pipe(
    Effect.provide(ListenerProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live("replaces only when the load balancer changes", () => {
  const mock = makeListenerClient();
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Listener);
    const updated = yield* provider.diff!({
      ...lifecycleInput,
      olds: props,
      news: {
        ...props,
        responseHeaders: { strictTransportSecurity: "max-age=60" },
        tags: { Name: "renamed" },
      },
      oldBindings: [],
      newBindings: [],
      output: undefined,
    });
    const replaced = yield* provider.diff!({
      ...lifecycleInput,
      olds: props,
      news: {
        ...props,
        loadBalancerArn:
          "arn:aws:elasticloadbalancing:eu-south-1:123456789012:loadbalancer/app/other/456",
      },
      oldBindings: [],
      newBindings: [],
      output: undefined,
    });

    expect(updated).toBeUndefined();
    expect(replaced).toEqual({ action: "replace" });
  }).pipe(
    Effect.provide(ListenerProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live("deletes only listeners whose live ownership still matches", () => {
  const ownedArn = makeListenerArn("owned-delete");
  const foreignArn = makeListenerArn("foreign-delete");
  const owned = makeListenerClient([listenerState(ownedArn)]);
  const foreign = makeListenerClient([
    listenerState(foreignArn, {
      tags: {
        "alchemy::stack": "other-stack",
        "alchemy::stage": "production",
        "alchemy::id": "OtherListener",
      },
    }),
  ]);
  return Effect.gen(function* () {
    const deleteWith = (
      client: ListenerClient,
      output: Listener["Attributes"],
    ) =>
      Effect.gen(function* () {
        const provider = yield* Provider.findProvider(Listener);
        return yield* provider.delete({
          ...lifecycleInput,
          olds: props,
          output,
          session: testSession,
        });
      }).pipe(
        Effect.provide(ListenerProvider(client)),
        provideAwsLifecycle("eu-south-1"),
      );

    yield* deleteWith(owned.client, listenerOutput(ownedArn));
    const error = yield* deleteWith(
      foreign.client,
      listenerOutput(foreignArn),
    ).pipe(Effect.flip);

    expect(error).toMatchObject({ _tag: "OwnedBySomeoneElse" });
    expect(owned.calls.map(({ operation }) => operation)).toContain(
      "DeleteListener",
    );
    expect(foreign.calls.map(({ operation }) => operation)).not.toContain(
      "DeleteListener",
    );
  });
});

it.effect("migrates exact legacy listener state before delete", () => {
  const arn = makeListenerArn("legacy-delete");
  const mock = makeListenerClient([listenerState(arn, { tags: {} })]);
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Listener);
    yield* provider.delete({
      ...lifecycleInput,
      olds: props,
      output: legacyListenerOutput(arn),
      session: testSession,
    });
    const operations = mock.calls.map(({ operation }) => operation);
    expect(operations.indexOf("AddTags")).toBeLessThan(
      operations.indexOf("DeleteListener"),
    );
  }).pipe(
    Effect.provide(ListenerProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.effect("refuses legacy deletion after the listener is re-owned", () => {
  const arn = makeListenerArn("legacy-reowned-delete");
  const mock = makeListenerClient([
    listenerState(arn, {
      tags: {
        "alchemy::stack": "other-stack",
        "alchemy::stage": "production",
        "alchemy::id": "OtherListener",
      },
    }),
  ]);
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Listener);
    const error = yield* provider
      .delete({
        ...lifecycleInput,
        olds: props,
        output: legacyListenerOutput(arn),
        session: testSession,
      })
      .pipe(Effect.flip);
    expect(error).toMatchObject({ _tag: "OwnedBySomeoneElse" });
    expect(mock.calls.map(({ operation }) => operation)).not.toContain(
      "DeleteListener",
    );
  }).pipe(
    Effect.provide(ListenerProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live("treats an already-missing listener as deleted", () => {
  const arn = makeListenerArn("missing");
  const mock = makeListenerClient();
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Listener);
    yield* provider.delete({
      ...lifecycleInput,
      olds: props,
      output: listenerOutput(arn),
      session: testSession,
    });
    expect(mock.calls.map(({ operation }) => operation)).toEqual([
      "DescribeListeners",
    ]);
  }).pipe(
    Effect.provide(ListenerProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});

it.live("treats a concurrently deleted listener parent as deleted", () => {
  const arn = makeListenerArn("missing-parent");
  const mock = makeListenerClient([listenerState(arn)], {
    loadBalancerMissingOnTags: true,
  });
  return Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Listener);
    yield* provider.delete({
      ...lifecycleInput,
      olds: props,
      output: listenerOutput(arn),
      session: testSession,
    });
    expect(mock.calls.map(({ operation }) => operation)).not.toContain(
      "DeleteListener",
    );
  }).pipe(
    Effect.provide(ListenerProvider(mock.client)),
    provideAwsLifecycle("eu-south-1"),
  );
});
