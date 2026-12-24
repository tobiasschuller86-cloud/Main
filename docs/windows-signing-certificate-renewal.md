# Replace the Windows signing certificate

Use these steps when the Windows signing certificate is expiring or has expired.
Only repository administrators who are authorized to manage Actions secrets
should make this change.

1. Obtain a currently valid publisher code-signing certificate from the
   project's approved certificate provider. Export a password-protected PFX
   containing the publisher certificate, its private key, and any required
   intermediate certificates. The root certificate must be trusted separately;
   adding a root to the PFX does not establish trust.
2. Base64-encode the complete PFX without line breaks. Do not commit the PFX,
   encoded value, or password to the repository.
3. In GitHub, open the repository's **Settings → Secrets and variables →
   Actions**. Replace the `WINDOWS_CERTIFICATE_BASE64` repository secret with
   the new Base64 PFX and replace `WINDOWS_CERTIFICATE_PASSWORD` with its
   password. Update both secrets as part of the same maintenance window.
4. Open the **Windows desktop builds** workflow run linked from the alert after
   the next scheduled certificate check. Confirm that
   **Check configured Windows signing certificate validity** succeeded and
   that its log reports the expected `valid through YYYY-MM-DD UTC` date. The
   check also validates that the certificate is currently usable for signing.
5. Before the next Windows release, confirm the build's signed installer passes
   the project's Authenticode signature checks.

Never paste the PFX, its Base64 value, its password, private-key material, or
full certificate contents into an issue, pull request, chat, or workflow log.
The scheduled check reports only the certificate's expiry date, not its
contents or password.
