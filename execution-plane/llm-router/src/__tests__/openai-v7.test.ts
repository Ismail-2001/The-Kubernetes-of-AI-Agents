import http from "http";
import { AddressInfo } from "net";
import OpenAI from "openai";
import { Agent } from "undici";

let server: http.Server;
let dispatcher: Agent;
let client: OpenAI;
let requestBody = "";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requestBody = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion.chunk",
        created: 1,
        model: "gpt-4o",
        choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion.chunk",
        created: 1,
        model: "gpt-4o",
        choices: [],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  dispatcher = new Agent({ connections: 50 });
  client = new OpenAI({
    apiKey: "local-test-key",
    baseURL: `http://127.0.0.1:${port}/v1`,
    timeout: 5000,
    maxRetries: 0,
    fetchOptions: { dispatcher },
  });
});

afterAll(async () => {
  await dispatcher.close();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
});

it("streams Chat Completions through an Undici dispatcher", async () => {
  const stream = await client.chat.completions.create({
    model: "gpt-4o",
    messages: [{ role: "user", content: "Hi" }],
    temperature: 0.7,
    max_tokens: 100,
    stream: true,
    stream_options: { include_usage: true },
  });

  const chunks: string[] = [];
  let usage: unknown;
  for await (const chunk of stream) {
    const content = chunk.choices[0]?.delta?.content;
    if (typeof content === "string") chunks.push(content);
    if (chunk.usage) usage = chunk.usage;
  }

  expect(chunks.join("")).toBe("hello");
  expect(usage).toEqual({
    prompt_tokens: 2,
    completion_tokens: 1,
    total_tokens: 3,
  });
  expect(JSON.parse(requestBody)).toMatchObject({
    model: "gpt-4o",
    stream: true,
    stream_options: { include_usage: true },
  });
});
