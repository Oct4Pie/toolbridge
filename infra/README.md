# EKS proxy reference

This EKS stack runs the standalone proxy. For the gateway use the [EC2 stack](gateway/README.md).

The original us-east-1 estimate was $130–150/month, including $73 for standard EKS support,
$10 for two spot nodes, $17–20 for the load balancer, and $15 for public IPv4. Container Insights added $5–15, control-plane logs $2–10,
and storage, registry, alarms, and state about $6. Extended EKS
support was about $438/month and optional NAT about $33/month. Check the
[EKS version calendar](https://docs.aws.amazon.com/eks/latest/userguide/kubernetes-versions.html)
before deployment.

The stack spans two availability zones and starts two replicas. It scales from two to ten
replicas, gives the ALB a 600-second idle timeout, and sends three CloudWatch alarms to SNS.

## Deploy

```bash
cd infra/terraform
terraform init -backend=false        # or: terraform init -backend-config=backend.hcl

export TF_VAR_backend_llm_api_key="$BACKEND_LLM_API_KEY"
export TF_VAR_proxy_api_keys='["'"$(openssl rand -hex 32)"'"]'
# export TF_VAR_acm_certificate_arn=arn:aws:acm:...   # enables HTTPS
terraform apply
```

Build and push the image so the pods can start.

```bash
ECR=$(terraform output -raw ecr_repository_url)
aws ecr get-login-password | docker login --username AWS --password-stdin "${ECR%%/*}"
docker build -t "$ECR:sha-$(git rev-parse HEAD)" ../..
docker push "$ECR:sha-$(git rev-parse HEAD)"
terraform apply -var="image_tag=sha-$(git rev-parse HEAD)"
```

Check the deployment.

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
