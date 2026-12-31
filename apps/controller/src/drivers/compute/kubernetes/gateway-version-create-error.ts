import { asRecord, numericErrorStatus } from "@openclaw-enterprise/utils";

function rejectedCreate(error: unknown): boolean {
  const status = numericErrorStatus(error);
  // The SDK discards the body of a CREATE 401; authentication rejected the request.
  if (status === 401) {
    return true;
  }
  if (status !== 403 && status !== 422) {
    return false;
  }
  // client-node returns text for undocumented errors. Never log the response or
  // treat a proxy error, truncated body or ambiguous write as proof of rejection.
  let value = asRecord(error)?.body;
  if (typeof value === "string") {
    if (Buffer.byteLength(value) > 64 * 1024) {
      return false;
    }
    try {
      value = JSON.parse(value);
    } catch {
      return false;
    }
  }
  const body = asRecord(value);
  return (
    body?.apiVersion === "v1" &&
    body.kind === "Status" &&
    body.status === "Failure" &&
    body.code === status &&
    body.reason === (status === 403 ? "Forbidden" : "Invalid")
  );
}

/** Handle a failed CREATE, not a preflight refusal. Never resolve an ambiguous
 * write from its error. Propagate the SDK failure after any required receipt. */
export async function handleGatewayVersionCreateError(
  error: unknown,
  recordCreation: (receipt: null) => Promise<void>,
): Promise<never> {
  if (rejectedCreate(error)) {
    await recordCreation(null);
  }
  throw error;
}
