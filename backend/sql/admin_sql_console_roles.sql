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
GRANT SELECT ON ALL TABLES IN SCHEMA public TO insurearch_sql_writer;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO insurearch_sql_readonly;

-- Deliberately narrow the default writer scope. The console can read all public
-- tables, but direct DML is limited to these operational tables. In particular,
-- it cannot modify users, roles/configuration, or audit_logs.
GRANT INSERT, UPDATE, DELETE ON TABLE
  documents, document_versions, file_requests, notifications
TO insurearch_sql_writer;

-- Grant sequence access only for sequences owned by the writer-allowlisted tables.
DO $writer_sequences$
DECLARE
  sequence_record RECORD;
BEGIN
  FOR sequence_record IN
    SELECT sequence_namespace.nspname AS schema_name,
           sequence_class.relname AS sequence_name
      FROM pg_class AS sequence_class
      JOIN pg_namespace AS sequence_namespace
        ON sequence_namespace.oid = sequence_class.relnamespace
      JOIN pg_depend AS dependency
        ON dependency.objid = sequence_class.oid
       AND dependency.classid = 'pg_class'::regclass
       AND dependency.refclassid = 'pg_class'::regclass
      JOIN pg_class AS owning_table
        ON owning_table.oid = dependency.refobjid
     WHERE sequence_class.relkind = 'S'
       AND sequence_namespace.nspname = 'public'
       AND owning_table.relname = ANY (
         ARRAY['documents', 'document_versions', 'file_requests', 'notifications']
       )
  LOOP
    EXECUTE format(
      'GRANT USAGE, SELECT ON SEQUENCE %I.%I TO insurearch_sql_writer',
      sequence_record.schema_name,
      sequence_record.sequence_name
    );
  END LOOP;
END
$writer_sequences$;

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
