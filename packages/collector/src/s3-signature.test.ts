import { expect, test } from "bun:test";

import { signS3Get } from "./s3-signature.ts";

/** From the examples in "Signature Calculations for the Authorization Header" of the S3 docs. */
const EXAMPLE = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  region: "us-east-1",
};
const AT = new Date("2013-05-24T00:00:00Z");

test("signs a listing as the example in Amazon's documentation does", () => {
  const url = "https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J";
  expect(signS3Get(url, EXAMPLE, AT)).toEqual({
    "x-amz-content-sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "x-amz-date": "20130524T000000Z",
    authorization:
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
      "SignedHeaders=host;x-amz-content-sha256;x-amz-date, " +
      "Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
  });
});

test("the same address signs the same however it is written", () => {
  const sign = (url: string) => signS3Get(url, EXAMPLE, AT).authorization;
  expect(sign("https://e.com/b/dt=1/(a)+b.json?b=1&a=x%20y")).toBe(
    sign("https://e.com/b/dt%3D1/%28a%29%2Bb.json?a=x+y&b=1"),
  );
});

test("parameters are signed by name, also where one name starts another", () => {
  // What botocore, the library of Amazon's own tools, signs it with.
  expect(signS3Get("https://e.com/b?a-b=2&a=1", EXAMPLE, AT).authorization).toEndWith(
    "Signature=f1f4bf4b80d2cee820e84a30a57eb6d533e28e11bcf6afc5fbc6af0ad0b07cd2",
  );
});
