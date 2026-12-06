import {
  CreateTableCommand,
  DescribeTableCommand,
  DescribeTimeToLiveCommand,
  DynamoDBClient,
  UpdateTimeToLiveCommand,
} from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";

export interface UsageEvent {
  requestId: string;
  tenantId: string;
  startedAt: string;
  provider: string;
  status: number;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
}

export interface DailyUsage {
  day: string;
  requests: number;
  errors: number;
  prompt_tokens: number;
  completion_tokens: number;
  unknown_usage: number;
}

const dayMs = 86_400_000;

function parseDay(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return undefined;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) &&
    new Date(time).toISOString().slice(0, 10) === value
    ? time
    : undefined;
}

export function usageDays(
  fromValue: unknown,
  toValue: unknown,
  now = Date.now(),
): string[] {
  const today = new Date(now).toISOString().slice(0, 10);
  const from = parseDay(fromValue ?? today);
  const to = parseDay(toValue ?? today);
  if (
    from === undefined ||
    to === undefined ||
    to < from ||
    to - from >= 31 * dayMs
  ) {
    throw new RangeError(
      "Use valid UTC dates (YYYY-MM-DD) covering at most 31 days",
    );
  }
  return Array.from({ length: (to - from) / dayMs + 1 }, (_, i) =>
    new Date(from + i * dayMs).toISOString().slice(0, 10),
  );
}

export class UsageStore {
  private readonly client: DynamoDBClient;
  private readonly documents: DynamoDBDocumentClient;

  constructor(
    private readonly table: string,
    private readonly retentionDays: number,
    private readonly endpoint: string | undefined,
    region: string,
  ) {
    this.client = new DynamoDBClient({
      region,
      maxAttempts: 2,
      ...(endpoint
        ? {
            endpoint,
            credentials: { accessKeyId: "local", secretAccessKey: "local" },
          }
        : {}),
    });
    this.documents = DynamoDBDocumentClient.from(this.client);
  }

  async initializeLocal(): Promise<void> {
    if (!this.endpoint) {
      throw new Error("Local DynamoDB endpoint is required for initialization");
    }
    try {
      await this.client.send(
        new CreateTableCommand({
          TableName: this.table,
          BillingMode: "PAY_PER_REQUEST",
          AttributeDefinitions: [
            { AttributeName: "pk", AttributeType: "S" },
            { AttributeName: "sk", AttributeType: "S" },
          ],
          KeySchema: [
            { AttributeName: "pk", KeyType: "HASH" },
            { AttributeName: "sk", KeyType: "RANGE" },
          ],
        }),
        { abortSignal: AbortSignal.timeout(3000) },
      );
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.name !== "ResourceInUseException"
      ) {
        throw error;
      }
    }
    await this.enableLocalExpiry();
  }

  private async enableLocalExpiry(): Promise<void> {
    const { TimeToLiveDescription } = await this.client.send(
      new DescribeTimeToLiveCommand({ TableName: this.table }),
      { abortSignal: AbortSignal.timeout(3000) },
    );
    if (TimeToLiveDescription?.TimeToLiveStatus === "DISABLED") {
      try {
        await this.client.send(
          new UpdateTimeToLiveCommand({
            TableName: this.table,
            TimeToLiveSpecification: {
              AttributeName: "expiresAt",
              Enabled: true,
            },
          }),
          { abortSignal: AbortSignal.timeout(3000) },
        );
      } catch (error) {
        // Concurrent local initialization may enable TTL after the describe call.
        if (
          !(error instanceof Error) ||
          error.name !== "ValidationException" ||
          !/already enabled/i.test(error.message)
        ) {
          throw error;
        }
      }
    }
  }

  async ready(): Promise<void> {
    await this.client.send(
      new DescribeTableCommand({ TableName: this.table }),
      { abortSignal: AbortSignal.timeout(1500) },
    );
  }

  async record(event: UsageEvent): Promise<void> {
    await this.documents.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          ...event,
          pk: `${event.tenantId}#${event.startedAt.slice(0, 10)}`,
          sk: `${event.startedAt}#${event.requestId}`,
          expiresAt:
            Math.floor(Date.parse(event.startedAt) / 1000) +
            this.retentionDays * 86400,
        },
      }),
      { abortSignal: AbortSignal.timeout(2500) },
    );
  }

  async daily(tenantId: string, days: string[]): Promise<DailyUsage[]> {
    const signal = AbortSignal.timeout(4000);
    const now = Math.floor(Date.now() / 1000);
    const data: DailyUsage[] = [];
    for (const day of days) {
      const row: DailyUsage = {
        day,
        requests: 0,
        errors: 0,
        prompt_tokens: 0,
        completion_tokens: 0,
        unknown_usage: 0,
      };
      let cursor:
        | NonNullable<QueryCommand["input"]["ExclusiveStartKey"]>
        | undefined;
      do {
        const page = await this.documents.send(
          new QueryCommand({
            TableName: this.table,
            ConsistentRead: true,
            KeyConditionExpression: "pk = :pk",
            FilterExpression: "expiresAt > :now",
            ProjectionExpression: "promptTokens, completionTokens, #status",
            ExpressionAttributeNames: { "#status": "status" },
            ExpressionAttributeValues: {
              ":pk": `${tenantId}#${day}`,
              ":now": now,
            },
            ExclusiveStartKey: cursor,
          }),
          { abortSignal: signal },
        );
        for (const item of page.Items ?? []) {
          row.requests++;
          row.errors += Number(item["status"] >= 400);
          row.prompt_tokens += item["promptTokens"] ?? 0;
          row.completion_tokens += item["completionTokens"] ?? 0;
          row.unknown_usage += Number(
            item["promptTokens"] === null || item["completionTokens"] === null,
          );
        }
        cursor = page.LastEvaluatedKey;
      } while (cursor);
      data.push(row);
    }
    return data;
  }

  close(): void {
    this.client.destroy();
  }
}
