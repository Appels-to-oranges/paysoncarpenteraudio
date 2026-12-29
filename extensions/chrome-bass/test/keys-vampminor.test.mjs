import test from "node:test";
import { allKeys } from "./helpers.mjs";

test("finds the root in all 12 keys (vampMinor)", () => allKeys("vampMinor"));
