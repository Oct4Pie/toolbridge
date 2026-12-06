# Infrastructure

Use the [single-instance EC2 stack](gateway/README.md) for ToolBridge Gateway with Postgres,
Redis, and DynamoDB. The EKS reference below runs the original proxy.

## Original AWS reference deployment (EKS)

Terraform for running ToolBridge on Amazon EKS. This is a reference setup and is not what
hosts the public instance (see [`deploy/`](../deploy/README.md)). It costs roughly
**USD 130–150/month** while it exists, so destroy it when you're done.

## Resources

| Layer | Resource |
|---|---|
| Network | VPC across 2 AZs, public and private subnets |
| Compute | EKS 1.34, managed node group on spot `t3.small` |
| Registry | ECR, immutable tags, scan on push |
| Ingress | AWS Load Balancer Controller, internet-facing ALB, 600 s idle timeout |
| Workload | Deployment (2 replicas), Service, Ingress, HPA 2–10, PodDisruptionBudget |
| Observability | Container Insights, log group, dashboard, 3 alarms to SNS |

## Cost

Approximate, us-east-1:

| Item | USD/mo |
|---|---:|
| EKS control plane (standard support) | 73 |
| 2 × `t3.small` spot | 10 |
| Application Load Balancer | 17–20 |
| Public IPv4 addresses | 15 |
| Container Insights | 5–15 |
| Control-plane logs | 2–10 |
| EBS, ECR, alarms, state bucket | 6 |

If `cluster_version` falls out of standard support, the control plane moves to extended
support at about USD 438/month. Check the
[EKS version calendar](https://docs.aws.amazon.com/eks/latest/userguide/kubernetes-versions.html)
before applying. `enable_nat_gateway = true` adds about USD 33/month.

## Deploy

```bash
cd infra/terraform
terraform init -backend=false        # or: terraform init -backend-config=backend.hcl

export TF_VAR_backend_llm_api_key="$BACKEND_LLM_API_KEY"
export TF_VAR_proxy_api_keys='["'"$(openssl rand -hex 32)"'"]'
# export TF_VAR_acm_certificate_arn=arn:aws:acm:...   # enables HTTPS
terraform apply
```

Then push an image (pods stay in `ImagePullBackOff` until you do):

```bash
ECR=$(terraform output -raw ecr_repository_url)
aws ecr get-login-password | docker login --username AWS --password-stdin "${ECR%%/*}"
docker build -t "$ECR:sha-$(git rev-parse HEAD)" ../..
docker push "$ECR:sha-$(git rev-parse HEAD)"
terraform apply -var="image_tag=sha-$(git rev-parse HEAD)"
```

Check it:

```bash
aws eks update-kubeconfig --name toolbridge-prod
kubectl -n toolbridge get pods,ingress,hpa
curl "$(terraform output -raw service_url)/healthz"
```

## Teardown

```bash
terraform destroy
```

Destroy through Terraform rather than deleting the cluster first, or the ALB created by the
Ingress is orphaned and keeps billing.
