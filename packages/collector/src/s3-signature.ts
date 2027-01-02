import { createHash, createHmac } from "node:crypto";
import type { S3Credentials } from "@tsuzuri/core";

/** SHA-256 of nothing, which is what a GET has for a body. */
const NO_BODY = createHash("sha256").update("").digest("hex");

/**
 * The headers that make a GET one of S3's: AWS Signature Version 4, which
 * every storage that speaks the protocol takes.
 *
 * Signed here and not by Bun's S3 client, because that one connects by itself:
 * past the check of where a request goes, the time limit and the size limit.
 */
export function signS3Get(
  target: string,
  { accessKeyId, secretAccessKey, region }: S3Credentials,
  now: Date,
): Record<string, string> {
  const url = new URL(target);
  const time = now.toISOString().replace(/[-:]|\.\d+/g, "");
  const headers = { host: url.host, "x-amz-content-sha256": NO_BODY, "x-amz-date": time };
  const names = Object.keys(headers).join(";");
  const request = [
    "GET",
    url.pathname
      .split("/")
      .map((segment) => encodeStrictly(decodeURIComponent(segment)))
      .join("/"),
    [...url.searchParams]
      .map((pair) => pair.map(encodeStrictly) as [string, string])
      // By name and then by value: written out, `a-b=` would be before `a=`.
      .sort(([a, x], [b, y]) => (a === b ? compare(x, y) : compare(a, b)))
      .map((pair) => pair.join("="))
      .join("&"),
    ...Object.entries(headers).map(([name, value]) => `${name}:${value}`),
    "",
    names,
    NO_BODY,
  ].join("\n");

  const day = time.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const text = ["AWS4-HMAC-SHA256", time, scope, sha256(request)].join("\n");
  const key = [day, region, "s3", "aws4_request"].reduce<string | Buffer>(
    (previous, part) => hmac(previous, part),
    `AWS4${secretAccessKey}`,
  );
  const { host: _sentAnyway, ...added } = headers;
  return {
    ...added,
    authorization:
      `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, ` +
      `SignedHeaders=${names}, Signature=${hmac(key, text).toString("hex")}`,
  };
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const hmac = (key: string | Buffer, text: string) =>
  createHmac("sha256", key).update(text).digest();

/** Everything but letters, digits and `-._~` in percent, which is the form that is signed. */
export function encodeStrictly(text: string): string {
  return encodeURIComponent(text).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
