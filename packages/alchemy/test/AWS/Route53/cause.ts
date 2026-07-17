import * as Cause from "effect/Cause";

export const findCauseFailure = <A>(
  cause: Cause.Cause<unknown>,
  isFailure: (value: unknown) => value is A,
): A | undefined =>
  cause.reasons
    .filter(Cause.isFailReason)
    .map((reason) => reason.error)
    .find(isFailure);
