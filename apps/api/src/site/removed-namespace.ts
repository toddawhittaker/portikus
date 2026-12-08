/**
 * The `users.upstream_issuer` of a removed single sign-on or LDAP account.
 * No provider's namespace can take it (they are `local`, `google`, or start
 * `oidc:`, `entra:` or `ldap:`), so the account's identity never signs in
 * again, is never carried over, and setup's guard skips it. The value is
 * pinned with packaging/site/write-settings by the shared namespaces table
 * (SPEC.md section 24.13).
 */
export const REMOVED_NAMESPACE = "removed";
