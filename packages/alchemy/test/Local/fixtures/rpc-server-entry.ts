// Relative import (not `@/` alias) so this file runs under both Bun and Node
// without a paths-aware loader. This fixture is excluded from the test
// project's typecheck (see tsconfig.test.json) because the relative path
// crosses composite-project boundaries.
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Unowned } from "../../../src/AdoptPolicy.ts";
import { launch } from "../../../src/Local/RpcServer.ts";

class RemoteReadIdentityUnavailable extends Data.TaggedError(
  "ReadIdentityUnavailable",
)<{
  message: string;
}> {}

/**
 * Minimal test fixture for `RpcServer.launch`. Registers a single service
 * keyed by `"Test.Echo"` which is what the parent looks up via
 * `getProvider("Test.Echo")`.
 */
export class TestEcho extends Context.Service<
  TestEcho,
  {
    echo: (msg: string) => Effect.Effect<string>;
    boom: () => Effect.Effect<never, { _tag: "Boom"; msg: string }>;
    read: () => Effect.Effect<never, RemoteReadIdentityUnavailable>;
    readUnowned: () => Effect.Effect<{ id: string }>;
  }
>()("Test.Echo") {}

const TestEchoLive = Layer.succeed(TestEcho, {
  echo: (msg) => Effect.succeed(`echo:${msg}`),
  boom: () => Effect.fail({ _tag: "Boom" as const, msg: "kaboom" }),
  read: () =>
    Effect.fail(
      new RemoteReadIdentityUnavailable({
        message: "remote identity unavailable",
      }),
    ),
  readUnowned: () => Effect.succeed(Unowned({ id: "remote-foreign" })),
});

launch(TestEchoLive);
