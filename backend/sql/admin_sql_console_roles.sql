-- INSUREARCH Admin SQL Console roles
-- Run as a PostgreSQL database administrator against the INSUREARCH database.
-- This script creates non-login privilege groups. Create separate LOGIN roles
-- for the two environment credential pairs and grant membership as documented
-- in backend/docs/ADMIN_SQL_CONSOLE_DATABASE_ROLES.md.
--
-- The writer group intentionally receives DML only. It does NOT receive
-- CREATE, ALTER, DROP, TRUNCATE, GRANT, role-management, or database ownership.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insurearch_sql_readonly') THEN
    CREATE ROLE insurearch_sql_readonly
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insurearch_sql_writer') THEN
    CREATE ROLE insurearch_sql_writer
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END
$$;

GRANT CONNECT ON DATABASE insurearch TO insurearch_sql_readonly;
GRANT CONNECT ON DATABASE insurearch TO insurearch_sql_writer;

GRANT USAGE ON SCHEMA public TO insurearch_sql_readonly;
GRANT USAGE ON SCHEMA public TO insurearch_sql_writer;

GRANT SELECT ON ALL TABLES IN SCHEMA public TO insurearch_sql_readonly;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON ALL TABLES IN SCHEMA public TO insurearch_sql_writer;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO insurearch_sql_writer;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO insurearch_sql_readonly;

-- Explicitly remove schema-creation rights if they were granted broadly.
REVOKE CREATE ON SCHEMA public FROM insurearch_sql_readonly;
REVOKE CREATE ON SCHEMA public FROM insurearch_sql_writer;

-- IMPORTANT:
-- Configure default privileges for EACH role that creates application tables.
-- Example (replace app_schema_owner with the actual migration/schema owner):
--
-- ALTER DEFAULT PRIVILEGES FOR ROLE app_schema_owner IN SCHEMA public
--   GRANT SELECT ON TABLES TO insurearch_sql_readonly;
-- ALTER DEFAULT PRIVILEGES FOR ROLE app_schema_owner IN SCHEMA public
--   GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO insurearch_sql_writer;
-- ALTER DEFAULT PRIVILEGES FOR ROLE app_schema_owner IN SCHEMA public
--   GRANT USAGE, SELECT ON SEQUENCES TO insurearch_sql_writer;
-- ALTER DEFAULT PRIVILEGES FOR ROLE app_schema_owner IN SCHEMA public
--   GRANT SELECT ON SEQUENCES TO insurearch_sql_readonly;

-- Create dedicated LOGIN users outside this script, set strong unique passwords,
-- then grant only the corresponding group membership:
--
-- GRANT insurearch_sql_readonly TO insurearch_sql_readonly_login;
-- GRANT insurearch_sql_writer TO insurearch_sql_writer_login;
--
-- Ensure login roles are not members of the application owner, DB_USER, or
-- other privileged roles. Do not grant pg_read_all_data, pg_write_all_data,
-- pg_read_server_files, pg_write_server_files, pg_execute_server_program,
-- pg_monitor, pg_signal_backend, or ownership privileges.
