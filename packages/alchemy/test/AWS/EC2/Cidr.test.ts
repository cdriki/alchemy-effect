import { cidrEquals } from "@/AWS/EC2/Cidr.ts";
import { expect, it } from "alchemy-test";
import * as Effect from "effect/Effect";

it.effect("accepts dotted IPv4 only in the final IPv6 words", () =>
  Effect.sync(() => {
    expect(cidrEquals("::ffff:192.0.2.1/128", "::ffff:c000:201/128")).toBe(
      true,
    );
    expect(cidrEquals("192.0.2.1::/64", "c000:201::/64")).toBe(false);
    expect(
      cidrEquals("2001:db8:192.0.2.1::/96", "2001:db8:c000:201::/96"),
    ).toBe(false);
  }),
);
