import { describe, expect, test } from "vitest";
import { buildOtpAuthUrl, generateTotpSecret, totpCodeAt, verifyTotp } from "../src/modules/superadmin/totp.ts";

describe("superadmin TOTP", () => {
  test("genera secreto base32 válido y verifica códigos en ventana", () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    const now = Date.now();
    const code = totpCodeAt(secret, now);
    expect(code).toMatch(/^\d{6}$/);
    expect(verifyTotp(secret, code, 1, now)).toBe(true);
    expect(verifyTotp(secret, "000000", 0, now + 90_000)).toBe(false);
    expect(buildOtpAuthUrl(secret, "owner@rooms.local")).toContain("otpauth://totp/");
  });
});
