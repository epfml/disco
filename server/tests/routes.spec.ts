import type * as http from "node:http";

import * as msgpack from "@msgpack/msgpack";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { z } from "zod";

import type {
  DataType,
  ModelCard,
  Network,
  Task,
  TaskProvider,
} from "@epfml/discojs";
import {
  dataTypeValues,
  defaultModels,
  defaultTasks,
  fetchModels,
  fetchTask,
  fetchTasks,
  pushTask,
  modelDecode,
  modelEncode,
  mtype,
  serializeTaskToJSON,
  TFJS,
} from "@epfml/discojs";

import { Server } from "../src/index.js";

let handle: http.Server | undefined;

async function startServer(
  modelCards: ModelCard<DataType>[],
  taskProviders: TaskProvider<DataType, Network>[],
): Promise<URL> {
  const server = await Server.with(modelCards, taskProviders);

  const [started, url] = await server.serve();
  handle = started;
  return url;
}

afterEach(async () => {
  const started = handle;
  handle = undefined;
  if (started === undefined) return;

  // `close` waits for in-flight requests, some of which are never answered
  started.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    started.close((e) => {
      if (e !== undefined) reject(e);
      else resolve();
    }),
  );
});

const modelInfoSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  dataType: z.enum(dataTypeValues),
  contextLength: z.number().optional(),
});

/** ID that the server gave to the task created by a successful POST */
async function createdID(res: Response): Promise<string> {
  return z.object({ id: z.string() }).parse(await res.json()).id;
}

/** POST a task to a running server, returning the raw response */
async function postTask(url: URL, body: unknown): Promise<Response> {
  return await fetch(new URL("tasks", url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("GET /models", { timeout: 20_000 }, () => {
  it("lists the registered model cards", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier, defaultModels.Wikitext],
      [defaultTasks.titanic],
    );

    const res = await fetch(new URL("models", url));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);

    // strict objects: the encoded weights must not leak into the listing
    const infos = z.array(modelInfoSchema).parse(await res.json());
    // the set is an immutable Map, hence the unordered comparison
    expect(infos).toHaveLength(2);
    expect(infos).toEqual(
      expect.arrayContaining([
        defaultModels.TitanicClassifier.card, // without contextLength
        defaultModels.Wikitext.card, // with contextLength
      ]),
    );
  });

  it("lists models that no task references", async () => {
    // LUSClassifier is registered but only the titanic task is
    const url = await startServer(
      [defaultModels.TitanicClassifier, defaultModels.LUSClassifier],
      [defaultTasks.titanic],
    );

    const infos = z
      .array(modelInfoSchema)
      .parse(await (await fetch(new URL("models", url))).json());

    expect(infos.map((i) => i.id).sort()).toEqual(
      [
        defaultModels.TitanicClassifier.card.id,
        defaultModels.LUSClassifier.card.id,
      ].sort(),
    );
  });

  it("is empty on a server without models", async () => {
    const url = await startServer([], []);

    const res = await fetch(new URL("models", url));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it("is readable by the discojs client", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier, defaultModels.Wikitext],
      [defaultTasks.titanic],
    );

    const infos = await fetchModels(url);

    expect(infos.get(defaultModels.TitanicClassifier.card.id)).toEqual(
      defaultModels.TitanicClassifier.card,
    );
    expect(infos.get(defaultModels.Wikitext.card.id)).toEqual(
      defaultModels.Wikitext.card,
    );
  });
});

describe("GET /tasks", { timeout: 20_000 }, () => {
  it("lists the registered tasks", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );

    const res = await fetch(new URL("tasks", url));

    expect(res.status).toBe(200);
    const tasks = z
      .array(
        z.looseObject({ id: z.string(), dataType: z.enum(dataTypeValues) }),
      )
      .parse(await res.json());
    expect(tasks.map((t) => t.id)).toEqual([
      (await defaultTasks.titanic.getTask()).id,
    ]);
  });

  it("is readable by the discojs client", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );

    const expected = await defaultTasks.titanic.getTask();
    const tasks = await fetchTasks(url);

    expect(tasks.keySeq().toArray()).toEqual([expected.id]);
    expect(tasks.get(expected.id)?.trainingInformation).toEqual(
      expected.trainingInformation,
    );
  });
});

describe("GET /tasks/schema", { timeout: 20_000 }, () => {
  it("serves a JSON Schema of the task definition", async () => {
    // the schema covers every data type whatever is registered, and a text
    // task's tokenizer is a `z.instanceof`, which JSON Schema cannot
    // represent: without `unrepresentable: "any"` the conversion throws and
    // the route answers 500
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );

    const res = await fetch(new URL("tasks/schema", url));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);

    const schema = z
      .looseObject({ $schema: z.string(), allOf: z.array(z.unknown()) })
      .parse(await res.json());
    // an intersection of the base, data type and network schemas
    expect(schema.allOf.length).toBeGreaterThanOrEqual(2);
  });

  it("leaves out the ID, which the server gives", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );

    const schema = z
      .looseObject({
        allOf: z.array(
          // unions of data types or networks have no properties of their own
          z.looseObject({
            properties: z.record(z.string(), z.unknown()).optional(),
          }),
        ),
      })
      .parse(await (await fetch(new URL("tasks/schema", url))).json());

    for (const { properties = {} } of schema.allOf)
      expect(properties).not.toHaveProperty("id");
  });

  it("describes the task fields", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );

    const schema = JSON.stringify(
      await (await fetch(new URL("tasks/schema", url))).json(),
    );

    // guards against the whole schema degrading to `{}`
    for (const field of [
      "displayInformation",
      "trainingInformation",
      "epochs",
      "aggregationStrategy",
    ])
      expect(schema).toContain(field);
  });
});

describe("GET /tasks/:id/model.json", { timeout: 20_000 }, () => {
  it("serves the encoded model of a registered task", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );
    const { id } = await defaultTasks.titanic.getTask();

    const res = await fetch(new URL(`tasks/${id}/model.json`, url));

    expect(res.status).toBe(200);
    const encoded = new Uint8Array(await res.arrayBuffer());
    expect(encoded.length).toBeGreaterThan(0);
    const model = await modelDecode(encoded);
    expect(model).toBeInstanceOf(TFJS);
  });

  it("answers 404 for an unknown task", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );

    const res = await fetch(new URL("tasks/not-a-task/model.json", url));

    expect(res.status).toBe(404);
  });

  it("answers 404 for an unknown file", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );
    const { id } = await defaultTasks.titanic.getTask();

    const res = await fetch(new URL(`tasks/${id}/not-a-model-file`, url), {
      signal: AbortSignal.timeout(2_000),
    });

    expect(res.status).toBe(404);
  });
});

describe("POST /tasks", { timeout: 20_000 }, () => {
  /** titanic's definition, for a task that isn't registered yet */
  async function newTask(): Promise<Task.Definition<"tabular", "federated">> {
    const { id: _, ...definition } = await defaultTasks.titanic.getTask();
    return definition;
  }

  it("registers a task referencing an available model", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );

    const res = await postTask(url, {
      task: serializeTaskToJSON(await newTask()),
      model: defaultModels.TitanicClassifier.card.id,
    });

    expect(res.status).toBe(200);
    const id = await createdID(res);
    expect((await fetchTasks(url)).keySeq().toArray()).toContain(id);
  });

  it("gives each task a random ID, ignoring the one sent", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );
    // titanic's own ID, which is already taken
    const body = {
      task: serializeTaskToJSON(await defaultTasks.titanic.getTask()),
      model: defaultModels.TitanicClassifier.card.id,
    };

    const ids = await Promise.all(
      [1, 2].map(async () => {
        const res = await postTask(url, body);
        expect(res.status).toBe(200);
        return await createdID(res);
      }),
    );

    for (const id of ids)
      expect(id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("registers a task with an uploaded model", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );
    const task = await newTask();
    const encoded = await modelEncode(
      await defaultModels.TitanicClassifier.getModel(),
    );

    const res = await postTask(url, {
      task: serializeTaskToJSON(task),
      model: [...encoded],
    });

    expect(res.status).toBe(200);
    const id = await createdID(res);
    expect((await fetchTasks(url)).keySeq().toArray()).toContain(id);

    // the upload is registered as a model of its own, named after the task
    const uploaded = (await fetchModels(url)).get(`${id}-model`);
    expect(uploaded).toEqual({
      id: `${id}-model`,
      name: task.displayInformation.title,
      dataType: "tabular",
    });

    const served = await fetch(new URL(`tasks/${id}/model.json`, url));
    expect(served.status).toBe(200);
  });

  it("keeps a private task's uploaded model to the task", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );
    const encoded = await modelEncode(
      await defaultModels.TitanicClassifier.getModel(),
    );

    const res = await postTask(url, {
      task: serializeTaskToJSON(await newTask()),
      model: [...encoded],
      private: true,
    });
    expect(res.status).toBe(200);
    const { id, token } = z
      .object({ id: z.string(), token: z.string() })
      .parse(await res.json());

    // the listing would give away the task's ID and title
    expect((await fetchModels(url)).keySeq().toArray()).toEqual([
      defaultModels.TitanicClassifier.card.id,
    ]);
    // a public task reusing it would serve its weights to anyone
    const reuse = await postTask(url, {
      task: serializeTaskToJSON(await newTask()),
      model: `${id}-model`,
    });
    expect(reuse.status).toBe(409);

    const served = await fetch(new URL(`tasks/${id}/model.json`, url), {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(served.status).toBe(200);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(encoded);
  });

  it("answers 400 when the model is missing or undecodable", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );
    const task = serializeTaskToJSON(await newTask());

    // no model at all
    expect((await postTask(url, { task })).status).toBe(400);
    // shaped like an upload, but not an encoded model
    expect((await postTask(url, { task, model: [1, 2, 3] })).status).toBe(400);
  });

  it("rejects an uploaded model whose data type doesn't match the task", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );
    // an image model, while the task is tabular. The mismatch is caught from
    // the model itself, nothing in the request states its data type
    const encoded = await modelEncode(
      await defaultModels.LUSClassifier.getModel(),
    );

    const res = await postTask(url, {
      task: serializeTaskToJSON(await newTask()),
      model: [...encoded],
    });

    expect(res.status).toBe(409);
    // the rejected upload is not left behind in the model set
    expect((await fetchModels(url)).keySeq().toArray()).toEqual([
      defaultModels.TitanicClassifier.card.id,
    ]);
  });

  it("rejects an unknown model ID", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );

    const res = await postTask(url, {
      task: serializeTaskToJSON(await newTask()),
      model: "not-a-model",
    });

    expect(res.status).toBe(409);
  });

  it("rejects a model whose data type doesn't match the task", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier, defaultModels.LUSClassifier],
      [defaultTasks.titanic],
    );

    const res = await postTask(url, {
      task: serializeTaskToJSON(await newTask()), // tabular
      model: defaultModels.LUSClassifier.card.id, // image
    });

    expect(res.status).toBe(409);
  });

  it("answers 400 when the task is malformed", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );

    const res = await postTask(url, {
      task: { dataType: "malformed" },
      model: defaultModels.TitanicClassifier.card.id,
    });

    expect(res.status).toBe(400);
  });

  it("serves the model of a task added at runtime", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );

    const posted = await postTask(url, {
      task: serializeTaskToJSON(await newTask()),
      model: defaultModels.TitanicClassifier.card.id,
    });
    expect(posted.status).toBe(200);
    const id = await createdID(posted);

    const res = await fetch(new URL(`tasks/${id}/model.json`, url));
    expect(res.status).toBe(200);
  });

  it("accepts a model uploaded by the discojs client", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );
    const task = await newTask();

    const created = await pushTask(
      url,
      task,
      await defaultModels.TitanicClassifier.getModel(),
    );

    expect(created).toEqual({ ...task, id: created.id });
    expect((await fetchTasks(url)).keySeq().toArray()).toContain(created.id);
  });

  it("gives the discojs client the token of a private task", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );

    const { task, token } = await pushTask(
      url,
      await newTask(),
      defaultModels.TitanicClassifier.card.id,
      { private: true },
    );

    expect((await fetchTask(url, task.id, token)).id).toBe(task.id);
    await expect(fetchTask(url, task.id)).rejects.toThrow("HTTP status 404");
    expect((await fetchTasks(url)).has(task.id)).toBe(false);
  });

  it("accepts a model ID from the discojs client", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );

    const created = await pushTask(
      url,
      await newTask(),
      defaultModels.TitanicClassifier.card.id,
    );

    expect((await fetchTasks(url)).keySeq().toArray()).toContain(created.id);
    // referencing an existing model adds no new one
    expect((await fetchModels(url)).keySeq().toArray()).toEqual([
      defaultModels.TitanicClassifier.card.id,
    ]);
  });
});

describe("WebSocket /federated/:id", { timeout: 20_000 }, () => {
  /** Join a task, resolving with how the server answered */
  async function join(
    url: URL,
    id: string,
    token?: string,
  ): Promise<{ answer: mtype.MType } | { closeCode: number }> {
    const wsURL = new URL(`federated/${id}`, url);
    wsURL.protocol = "ws:";
    const ws = new WebSocket(wsURL);

    try {
      return await new Promise((resolve, reject) => {
        ws.once("error", reject);
        ws.once("open", () => {
          const msg: mtype.ClientConnected = {
            type: mtype.MType.ClientConnected,
            // left out rather than undefined, which msgpack would send as null
            ...(token === undefined ? {} : { token }),
          };
          ws.send(msgpack.encode(msg));
        });
        ws.once("message", (data: Buffer) =>
          resolve({
            answer: (msgpack.decode(data) as { type: mtype.MType }).type,
          }),
        );
        ws.once("close", (closeCode) => resolve({ closeCode }));
      });
    } finally {
      ws.terminate();
    }
  }

  it("lets only the holders of a private task's token join it", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );
    const res = await postTask(url, {
      task: serializeTaskToJSON(await defaultTasks.titanic.getTask()),
      model: defaultModels.TitanicClassifier.card.id,
      private: true,
    });
    assert(res.ok);
    const { id, token } = (await res.json()) as { id: string; token: string };

    // the route only exists once the task's model is decoded
    await vi.waitFor(async () =>
      expect(await join(url, id, token)).toEqual({
        answer: mtype.MType.NewFederatedNodeInfo,
      }),
    );

    // not without a token
    expect(await join(url, id)).toEqual({
      closeCode: mtype.INVALID_TOKEN_CLOSE_CODE,
    });
    // nor with a token that isn't the task's
    expect(await join(url, id, "another-token")).toEqual({
      closeCode: mtype.INVALID_TOKEN_CLOSE_CODE,
    });
  });

  it("lets anyone join a public task", async () => {
    const url = await startServer(
      [defaultModels.TitanicClassifier],
      [defaultTasks.titanic],
    );

    await vi.waitFor(async () =>
      expect(await join(url, "titanic")).toEqual({
        answer: mtype.MType.NewFederatedNodeInfo,
      }),
    );
  });
});
