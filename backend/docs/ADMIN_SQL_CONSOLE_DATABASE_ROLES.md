# Admin SQL Console: dedicated PostgreSQL roles

The SQL console does not use the application's normal `DB_USER` identity.
It uses two independent PostgreSQL login roles:

| Console mode | Environment variables | Required privilege group |
| --- | --- | --- |
| Read-only | `ADMIN_SQL_READONLY_DB_USER`, `ADMIN_SQL_READONLY_DB_PASSWORD` | `insurearch_sql_readonly` |
| Write enabled | `ADMIN_SQL_WRITER_DB_USER`, `ADMIN_SQL_WRITER_DB_PASSWORD` | `insurearch_sql_writer` |

## Provisioning

1. Connect to the target INSUREARCH database as a database administrator.
2. Review and run `backend/sql/admin_sql_console_roles.sql`.
3. Create two dedicated LOGIN roles with strong, unique passwords. Do not reuse the application database account.
4. Grant the read-only login role membership in `insurearch_sql_readonly`.
5. Grant the writer login role membership in `insurearch_sql_writer`.
6. Confirm neither login role is a member of the application owner or another privileged role.
7. Configure the four environment variables above in the backend secret manager or deployment environment.
8. Restart the backend and test both modes against a non-production database before enabling the console in production.

The supplied SQL grants the writer group SELECT, INSERT, UPDATE, and DELETE on existing tables in the `public` schema, plus sequence USAGE/SELECT. It does not grant schema creation, DDL, TRUNCATE, role management, or database ownership. Review the table grants and reduce them to an explicit table allowlist if the console should not modify every application table.

## Future tables

PostgreSQL grants on existing tables do not automatically cover tables created later. Apply the documented `ALTER DEFAULT PRIVILEGES` statements for every role that creates application tables. The writer's DML allowlist is intentionally not expanded automatically for future tables; a DBA must explicitly approve and grant DML on each additional table. Re-run the privilege review after schema-owner or migration-role changes.

## Fail-closed behavior

If either credential pair is absent, the corresponding console mode returns HTTP 503. It never falls back to `DB_USER` / `DB_PASSWORD`. Configure both pairs before enabling the SQL console for administrators.

## Operational restrictions

- Keep the application database identity separate from both SQL-console identities.
- Never grant either console login role SUPERUSER, CREATEDB, CREATEROLE, schema ownership, table ownership, or membership in privileged PostgreSQL roles.
- Do not grant server-file, program-execution, replication, or broad predefined data-access roles.
- Rotate console credentials independently and store them in a secret manager.
- Use the SQL console only for trusted administrators. Database roles limit blast radius; they do not replace application authorization or audit review.
- Audit events are written through the application's normal database connection. Review audit retention and access controls separately.
- Test the exact privileges in a staging database before production rollout.
