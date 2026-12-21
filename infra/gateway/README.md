# EC2 gateway reference

One ARM EC2 instance runs the gateway, Caddy, Postgres, and Redis. DynamoDB stores usage.
SSM provides host access. Caddy serves TLS and blocks public access to metrics and readiness.
Postgres and Redis use an encrypted root disk and share the host's failure domain.
The instance role can read one SSM SecureString, access the usage table, and pull from
private ECR when its repository policy allows it. AWS bootstrap, TLS, IAM, and capacity
still need a live run.

The original us-east-1 estimate was $17.51 per 730-hour month: $12.26 for a t4g.small at
$0.0168/hour, $1.60 for 20 GiB gp3, and $3.65 for public IPv4. One million write and one
million read units added $0.75. Storage, transfer, backups, DNS, image storage, tax, and
provider charges vary. Usage queries can consume several read units.

## Deploy

Supply a digest-pinned ARM64 image and a domain. Prepare a private runtime file with raw,
unquoted `POSTGRES_PASSWORD`, `GATEWAY_DATABASE_URL`, `GATEWAY_ROUTES_JSON`, and any
variables referenced by `apiKeyEnv`. Use the same password in
`postgres://toolbridge:PASSWORD@postgres:5432/toolbridge`, percent-encoded if needed.
For a customer-managed KMS key, grant the instance role decrypt access.

```sh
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

Point the domain's A record at the public IP. On the host, check bootstrap and create a key.

```sh
sudo journalctl -u toolbridge-bootstrap.service --no-pager
cd /opt/toolbridge
sudo docker compose ps
sudo docker compose exec gateway node dist/src/gateway/admin.js create-tenant verification
sudo docker compose exec gateway node dist/src/gateway/admin.js issue-key "$TENANT_ID" "$MODEL_ALIAS" 120 100000
```

Use the returned tenant ID for `TENANT_ID`. Set `KEY` to the issued secret on the client,
then check TLS, the catalog, chat, and usage using the request shape in
[operations](../../docs/OPERATIONS.md#local-stack).

```sh
BASE=$(terraform -chdir=infra/gateway output -raw url)
curl -fsS "$BASE/healthz"
curl -fsS "$BASE/v1/models" -H "Authorization: Bearer $KEY"
curl -fsS "$BASE/v1/usage" -H "Authorization: Bearer $KEY"
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/metrics"
```

Expect 404 for the public metrics request. Back up Postgres before replacing the instance
through an image or cloud-init change. Destroy removes the disk, table, and IPv4 address.
Back up any data you need and remove the DNS record and runtime parameter if dedicated to this stack.

```sh
terraform -chdir=infra/gateway destroy
aws ssm delete-parameter --region us-east-1 --name "$TF_VAR_secret_parameter_name"
```

For local validation use `terraform init -backend=false`, `terraform fmt -check`,
`terraform validate`, and `tflint` in this directory.
