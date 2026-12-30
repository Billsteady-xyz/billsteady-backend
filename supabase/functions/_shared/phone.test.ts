import { assertEquals } from "jsr:@std/assert@1";
import { normalizeNigerianPhone, toLocalPhone } from "./phone.ts";

Deno.test("phone: every usual way of writing a number means the same number", () => {
  for (const ok of ["08031234567", "0803 123 4567", "+234 803 123 4567", "234-803-123-4567", "+234 (0) 803 123 4567"]) {
    assertEquals(normalizeNigerianPhone(ok), "2348031234567", ok);
  }
  assertEquals(toLocalPhone("2348031234567"), "08031234567");
});

Deno.test("phone: anything else is refused, not repaired", () => {
  for (const bad of ["", "0803123456", "080312345678", "8031234567", "+447911123456", "0503 123 4567", "0803123456a"]) {
    assertEquals(normalizeNigerianPhone(bad), null, bad);
  }
});
