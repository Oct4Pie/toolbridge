# Next steps

## Live provider behavior

**Not yet measured.** The 59 existing real-backend tests are opt-in. For a later run, set
`BACKEND_LLM_API_KEY` from an explicitly configured test account or use a local compatible
model. For local Ollama, configure an instance with both protocols and a tool-capable model
already loaded. Point the original proxy tests to that runtime without using a real API key.

```bash
export OLLAMA_TEST_URL=http://127.0.0.1:11434
export OLLAMA_TEST_MODEL=qwen3:8b
RUN_REAL_BACKEND_TESTS=true BACKEND_LLM_API_KEY=local-test-only \
  BACKEND_LLM_BASE_URL="$OLLAMA_TEST_URL/v1" \
  OLLAMA_BASE_URL="$OLLAMA_TEST_URL" TEST_BACKEND_OLLAMA_URL="$OLLAMA_TEST_URL" \
  TEST_BACKEND_OPENAI_COMPATIBLE_URL="$OLLAMA_TEST_URL/v1" \
  TEST_MODEL_OPENAI_COMPATIBLE="$OLLAMA_TEST_MODEL" TEST_MODEL_OLLAMA="$OLLAMA_TEST_MODEL" \
  npm run test:integration
```

For the standalone real-LLM harness, configure the intended provider URL, model and authorized
key explicitly. The harness lives outside the default Mocha glob.

```bash
npm run build
BACKEND_LLM_BASE_URL="$APPROVED_LLM_URL" BACKEND_LLM_API_KEY="$APPROVED_LLM_TEST_KEY" \
  TEST_MODEL="$APPROVED_LLM_MODEL" PROXY_PORT=59100 \
  npx mocha dist/src/test/integration/real-llm-tests.js
```

Ollama compatibility is model-dependent, so record model IDs, protocol, and streaming usage
support with any real run.

## Verify an AWS deployment

**Not yet measured.** Local checks cover Terraform syntax and Docker configuration. AWS resource
creation, bootstrap, instance-role access, HTTPS and AWS-side capacity still need a live check.
The commands below are for a future authorized deployment in the intended AWS account.

Provide an existing approved ARM64 image via `IMAGE_DIGEST_REF`. Create a private runtime
file with raw, unquoted values for `POSTGRES_PASSWORD`, `GATEWAY_DATABASE_URL`, and
`GATEWAY_ROUTES_JSON`, followed by any provider variables referenced by `apiKeyEnv`.
Use an alphanumeric random Postgres password or percent-encode it in the database URL.
The URL is `postgres://toolbridge:PASSWORD@postgres:5432/toolbridge`, with the same password.
The command uses the AWS-managed Systems Manager KMS key. For a customer-managed key, grant
the EC2 role decrypt access before bootstrap.

```bash
export TF_VAR_domain="$GATEWAY_DNS_NAME"
export TF_VAR_gateway_image="$IMAGE_DIGEST_REF"
export TF_VAR_secret_parameter_name=/toolbridge-gateway/runtime
aws ssm put-parameter --region us-east-1 --name "$TF_VAR_secret_parameter_name" \
  --type SecureString --value "file://$GATEWAY_RUNTIME_ENV_PATH"
terraform -chdir=infra/gateway init
terraform -chdir=infra/gateway plan -out=gateway.tfplan
terraform -chdir=infra/gateway apply gateway.tfplan
terraform -chdir=infra/gateway output public_ip
aws ssm start-session --region us-east-1 \
  --target "$(terraform -chdir=infra/gateway output -raw instance_id)"
```

Create or update the domain's A record with the recorded IP. On the host, use SSM to check
bootstrap and issue the first tenant key.

```bash
sudo journalctl -u toolbridge-bootstrap.service --no-pager
cd /opt/toolbridge
sudo docker compose ps
sudo docker compose exec gateway node dist/src/gateway/admin.js create-tenant verification
sudo docker compose exec gateway node dist/src/gateway/admin.js issue-key "$TENANT_ID" "$MODEL_ALIAS" 120 100000
```

Set `TENANT_ID` from the first CLI output. From a client, use the issued secret as `KEY` and
check TLS, chat, and usage. Run from a separate load generator for host-capacity measurements.

```bash
BASE=$(terraform -chdir=infra/gateway output -raw url)
curl -fsS "$BASE/healthz"
curl -fsS "$BASE/v1/models" -H "Authorization: Bearer $KEY"
curl -fsS "$BASE/v1/usage" -H "Authorization: Bearer $KEY"
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/metrics"  # expected 404
```

Tear down when done. Remove the A record and delete the parameter if it was made solely for
this deployment. Terraform will remove the DynamoDB usage table and the EC2 data disk. Export or
back up data you want to keep beforehand.

```bash
terraform -chdir=infra/gateway destroy
aws ssm delete-parameter --region us-east-1 --name "$TF_VAR_secret_parameter_name"
```

## Sustained capacity and recovery

**Not yet measured.** Repeat with an isolated load host, a longer run, and separate provider and
datastore machines before sizing an AWS deployment. Measure Redis restart behavior with
persistence, long-lived streams and slow readers, DynamoDB throttling and replay after outages,
and Postgres backup restoration. The first changes I'd make for sustained usage are durable
metering and faster daily rollups for hot tenant partitions.

```bash
# Longer loopback soak against the local mock and datastores
RESULT_DIR=.cache/soak DURATION=5m RATES="25 75 150" DIRECT_RATES="150" ./bench/run.sh

# Exercise gateway admission, failover, stream termination, and expiration against local services
docker compose -f deploy/gateway.compose.yml up -d --wait postgres redis dynamodb
npm run test:gateway

# Local Postgres backup and verification of the archive contents
docker compose -f deploy/gateway.compose.yml exec -T postgres \
  pg_dump -U toolbridge -Fc toolbridge > .cache/toolbridge.pgbackup
docker compose -f deploy/gateway.compose.yml exec -T postgres \
  pg_restore --list < .cache/toolbridge.pgbackup
```
