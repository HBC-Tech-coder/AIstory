/**
 * Browser-safe public tuple for the isolated Windows Linghao Passport v4 test
 * profile.
 *
 * Keep selectors, filesystem paths, receipts, credential references and the
 * protected config reference out of this module. This tuple is a separate,
 * default-off registration candidate for a single Windows test host; it is
 * never the production-v1 registration and must never be produced by
 * normalizing or rewriting the production tuple.
 */

export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER =
  "https://passport.hibcglobal.com" as const;
export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_ORIGIN =
  "https://localhost:4312" as const;
export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID =
  "aistory-isolated-test-passport-v4-web" as const;
export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_CALLBACK =
  "https://localhost:4312/api/auth/linghao-passport-v4/callback" as const;
export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_POST_LOGOUT =
  "https://localhost:4312/auth/linghao-passport-v4" as const;
export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_RETURN_PATH =
  "/auth/linghao-passport-v4" as const;
export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_SCOPES = Object.freeze([
  "openid",
  "profile",
  "email",
] as const);
