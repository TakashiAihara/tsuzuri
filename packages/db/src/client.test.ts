import { expect, test } from "bun:test";

import { forDriver } from "./client.ts";

const host = "postgres://reader:secret@ep-1.us-west-2.aws.neon.tech/tsuzuri";

test.each([
  ["what Neon hands out", "?sslmode=require&channel_binding=require", "?sslmode=verify-full"],
  ["binding without TLS named", "?channel_binding=require", "?sslmode=verify-full"],
  ["binding that is only preferred", "?sslmode=require&channel_binding=prefer", "?sslmode=require"],
  [
    "a question mark in a value",
    "?channel_binding=disable&application_name=a?b",
    "?application_name=a%3Fb",
  ],
  ["nothing else in the string", "?channel_binding=disable", ""],
  [
    "no binding",
    "?sslmode=require&application_name=x%20y",
    "?sslmode=require&application_name=x%20y",
  ],
  ["no parameters", "", ""],
])("channel_binding: %s", (_, given, used) => {
  expect(forDriver(host + given)).toBe(host + used);
});
