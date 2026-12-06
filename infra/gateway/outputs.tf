output "public_ip" {
  description = "Create an A record for var.domain at this address"
  value       = aws_eip.gateway.public_ip
}

output "url" {
  description = "Gateway HTTPS URL after DNS and certificate issuance"
  value       = "https://${var.domain}"
}

output "instance_id" {
  description = "EC2 instance ID for AWS Systems Manager Session Manager"
  value       = aws_instance.gateway.id
}

output "usage_table" {
  description = "DynamoDB usage table"
  value       = aws_dynamodb_table.usage.name
}
