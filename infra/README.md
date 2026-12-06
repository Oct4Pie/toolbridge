# EKS reference deployment

This Terraform example costs an estimated USD 130 to 150 per month in
`us-east-1`. For a single VPS, see the [Compose deployment](../deploy/README.md).

Two availability zones host EKS 1.34 on spot `t3.small` nodes, with ECR image
scanning, an ALB with a 600-second idle timeout, and 2 to 10 workload replicas.
Container Insights, a dashboard, and three SNS alarms cover the workload.

Monthly estimate in USD: EKS 73, two spot nodes 10, load balancer 17 to 20,
public IPv4 addresses 15, Container Insights 5 to 15, control-plane logs
2 to 10, and storage, registry, alarms, and state 6. A NAT gateway adds about
33. Extended EKS support brings the control plane to about 438 per month.
Check the [EKS support calendar](https://docs.aws.amazon.com/eks/latest/userguide/kubernetes-versions.html)
before deploying.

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

Destroy through Terraform so it can also clean up the ALB created by the Ingress.
