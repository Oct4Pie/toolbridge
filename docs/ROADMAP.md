# Roadmap

- Run the 59 opt-in cases against named OpenAI-compatible and Ollama model versions. Check tool choice, schema handling, and streamed usage.
- Verify the [AWS reference](../infra/gateway/README.md) on EC2. Bootstrap, IAM, TLS, and cloud capacity have only had local checks.
- Measure sustained load with a separate load generator, providers, and datastores. The local slow-reader and stream lifetime tests use a simulated socket and clock.
- Exercise backups, Redis restart, long streams, and DynamoDB throttling. Make metering durable and pre-aggregate daily usage before sizing for hot tenants.
