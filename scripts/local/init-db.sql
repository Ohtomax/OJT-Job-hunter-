set log_statement = 'none';
set log_min_error_statement = 'panic';
\getenv password POSTGRES_PASSWORD
alter role supabase_auth_admin password :'password';
alter role supabase_storage_admin password :'password';
