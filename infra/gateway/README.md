# AWS gateway reference

This Terraform root creates a VPC, public subnet, static IPv4 address, Graviton EC2 instance,
and a DynamoDB on-demand usage table with TTL. Caddy handles HTTPS. PostgreSQL and Redis run
on a private Docker network with named volumes on the encrypted root disk. The only public
listeners are Caddy's ports 80 and 443. Use SSM Session Manager for host access.

The instance role grants the gateway write, query and describe access to its table and fetches
one pre-existing SSM SecureString at startup. It can pull a private ECR image if its repository
also allows that role. Terraform receives only the secret parameter's name. The referenced
image should support ARM64 and be pinned by digest.

## Monthly estimate

US East (N. Virginia), USD, 730 hours at on-demand rates. The EC2 instance uses standard CPU
credits. These are list prices, separate from the measured results.

| Component | Estimate per month |
| --- | ---: |
| t4g.small at $0.0168/hour | $12.26 |
| 20 GiB gp3 at $0.08/GiB-month | $1.60 |
| One public IPv4 at $0.005/hour | $3.65 |
| Fixed subtotal | **$17.51** |
| Example usage at 1 million write units and 1 million read units | $0.75 |

DynamoDB storage, transfer, image storage, backups, DNS, tax and model provider charges vary with
usage. A tenant usage query can consume multiple read units. Sources are the [EC2 instance price](https://cloud.cloudquell.com/aws/ec2/t4g.small/us-east-1/),
[AWS gp3 price](https://aws.amazon.com/ebs/general-purpose/),
[AWS IPv4 price](https://aws.amazon.com/vpc/pricing/), and [DynamoDB on-demand price](https://aws.amazon.com/dynamodb/pricing/).

## Local checks

```bash
terraform -chdir=infra/gateway init -backend=false
terraform -chdir=infra/gateway fmt -check
terraform -chdir=infra/gateway validate
tflint --chdir=infra/gateway
```

See [NEXT_STEPS.md](../../docs/NEXT_STEPS.md) for an authorized deployment and teardown. The cloud
run is pending. This stack is single-host. Back up Postgres before changing the image or cloud-init,
because those changes replace the EC2 instance and its data disk. Destroying the stack removes the
usage table and releases the IPv4 address. Remove the separately managed DNS record and secret
parameter afterward if they were created for this stack.
