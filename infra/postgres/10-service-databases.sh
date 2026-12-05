#!/bin/sh
# One database and one login role per service. REVOKE ... FROM PUBLIC means a service's
# role can connect only to its own database: "no service reads another's database" is
# enforced by the database server, not by convention.
# ph_checker is a read-only role used only by the test-time invariant checker.
set -eu

# platform_test is a scratch database for the platform integration tests; it is created last
# and its presence is what the compose healthcheck waits for.
SERVICES="${PH_SERVICE_DATABASES:-gateway application payment allocation admitcard scan evaluation results notification platform_test}"
: "${PH_SERVICE_DB_PASSWORD:?set PH_SERVICE_DB_PASSWORD}"
: "${PH_CHECKER_DB_PASSWORD:?set PH_CHECKER_DB_PASSWORD}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<SQL
CREATE ROLE ph_checker LOGIN PASSWORD '${PH_CHECKER_DB_PASSWORD}';
SQL

for svc in $SERVICES; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<SQL
CREATE ROLE "${svc}" LOGIN PASSWORD '${PH_SERVICE_DB_PASSWORD}';
CREATE DATABASE "${svc}" OWNER "${svc}";
REVOKE ALL ON DATABASE "${svc}" FROM PUBLIC;
GRANT CONNECT ON DATABASE "${svc}" TO ph_checker;
SQL
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "${svc}" <<SQL
GRANT USAGE ON SCHEMA public TO ph_checker;
ALTER DEFAULT PRIVILEGES FOR ROLE "${svc}" IN SCHEMA public GRANT SELECT ON TABLES TO ph_checker;
SQL
  echo "created database and role: ${svc}"
done
