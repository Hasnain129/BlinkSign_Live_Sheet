# Security Specification — Zoho Live Sheet Custom Columns (Firestore)

## 1. Data Invariants
1. **Default Deny**: Every unmatched path in Firestore (including `/test/connection`) denies all reads and writes.
2. **Verified Identity Required**: Every read and write requires an authenticated Firebase user with `request.auth.token.email_verified == true`.
3. **Workspace Membership Master Gate**: Access to `/workspaces/{workspaceId}`, `/columns/{columnId}`, and `/cells/{cellId}` is restricted strictly to the bootstrapped admin (`hasnain@blinkswag.com`), listed workspace members (`/members/{uid}`), or invited verified emails (`/invites/{emailKey}`).
4. **Admin-Only Membership Management**: Only workspace admins (`hasnain@blinkswag.com` or members with `role == 'admin'`) can create/delete invites, modify roles, or manage workspace metadata.
5. **PII Isolation**: Email addresses live strictly inside `/members/{uid}` (readable only by that user or an admin) and `/invites/{inviteId}` (readable/writable only by admins). `/cells/{cellId}` and `/columns/{columnId}` never store email addresses.
6. **Stable Record Key Binding**: Cell documents use deterministic IDs `{columnId}__{recordKey}` where `recordKey` is a SHA-256 hex digest of a unique Zoho record ID (or collision-free canonical row signature), never a row number or sort position.
7. **Orphan Prevention**: Creating a cell requires the referenced custom column document to exist in the same workspace (`exists(...)`), and creating a column requires the workspace doc to exist after the batch (`existsAfter(...)`).
8. **Strict Key Allowlists & Validation Blueprints**: Every `create` verifies `keys().hasAll(...)` and `keys().hasOnly(...)`; every `update` begins with `isValid[Entity](incoming())`, uses `diff(existing()).affectedKeys().hasOnly(...)`, enforces immutable fields, and verifies `updatedAt == request.time`.
9. **Path Hardening & Size Bounds**: Every single-document ID passes `isValidId(id)` (`^[a-zA-Z0-9_\-]+$`, `<= 128` chars) and every string has explicit min/max length limits (cell values `<= 4000`, column names `1..80`).

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Unauthenticated read/write**: Request with `auth == null` reading `/workspaces/zoho_1_2/cells/default_comments__abc12345` → `PERMISSION_DENIED`.
2. **Unverified email spoofing**: Request with `email: 'hasnain@blinkswag.com'` and `email_verified: false` reading `/workspaces/zoho_1_2` → `PERMISSION_DENIED`.
3. **Uninvited Google account**: Verified user `stranger@example.com` listing `/workspaces/zoho_1_2/columns` → `PERMISSION_DENIED`.
4. **Self-assigned admin role**: Invited editor creating `/workspaces/zoho_1_2/members/{uid}` with `role: 'admin'` → `PERMISSION_DENIED`.
5. **Shadow field injection on column create**: Member creating column with extra ghost field `isSystem: true` → `PERMISSION_DENIED`.
6. **Identity spoofing on cell write**: Member writing cell with `updatedByUid: 'someone_else'` → `PERMISSION_DENIED`.
7. **Orphaned cell write**: Member creating cell pointing to nonexistent `columnId: 'missing_col'` → `PERMISSION_DENIED`.
8. **Mismatched cell ID key poisoning**: Member creating `/cells/fake_id` with `columnId: 'default_comments'` and `recordKey: '12345678'` → `PERMISSION_DENIED`.
9. **Value poisoning / Denial of Wallet**: Member updating cell `value` with a 5,000-character string or numeric type → `PERMISSION_DENIED`.
10. **Immutable field tampering**: Member updating `createdAt`, `recordKey`, `columnId`, or `isDefault` on an existing document → `PERMISSION_DENIED`.
11. **Fake client timestamp**: Member creating a column with `createdAt` set to a past timestamp instead of `request.time` → `PERMISSION_DENIED`.
12. **Cross-user PII read**: Non-admin member reading another user's `/members/{otherUid}` or listing `/invites` → `PERMISSION_DENIED`.

## 3. Red Team Verification Checklist
- Default-deny rule sits first inside `match /databases/{database}/documents`.
- Zero `request.resource` / `incoming()` references inside `allow read` or `allow delete`.
- Every `allow list` validates `resource.data.workspaceId == workspaceId` and membership.
- Every `allow update` starts with `isValid[Entity](incoming())` and uses action-based `affectedKeys().hasOnly(...)`.
- ESLint `@firebase/eslint-plugin-security-rules` passes with zero errors.
