// The whole plugin: bb's fake host, a real SQLite file, and Telegram faked at the HTTP level.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { createFakePluginHost, experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { poll } from "../src/poll.ts";
import { TelegramError, createTelegram } from "../src/telegram.ts";
import { BOT_ID, CLIENT, OWNER, TOKEN, fakeSdk, fakeTelegram, forward, message, press } from "./helpers.ts";

const realFetch = globalThis.fetch;
let telegram: ReturnType<typeof fakeTelegram>;
let hosts: ReturnType<typeof createFakePluginHost>[] = [];
beforeEach(() => {
  telegram = fakeTelegram();
  globalThis.fetch = telegram.fetch;
});
afterEach(async () => {
  for (const { harness } of hosts) await harness.lifecycle.dispose();
  hosts = [];
  globalThis.fetch = realFetch;
});

async function load(settings: Record<string, unknown> = { botToken: TOKEN, waitSeconds: 1 }) {
  const fake = fakeSdk();
  const host = createFakePluginHost({ pluginId: "telegram-inbox", settings: settings as never, sdk: fake.sdk as never });
  hosts.push(host);
  await plugin(host.bb);
  return { ...host, ...fake };
}

async function until(check: () => unknown, what: string) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for: ${what}`);
}

test("from linking to delivery, through the running service", async () => {
  const { harness, posted } = await load();
  const service = harness.behavior.runService("telegram");
  const status = async () => (await harness.behavior.runCli(["status"])).stdout ?? "";
  assert.match(await status(), /Linked to: nobody yet/);

  const link = JSON.parse((await harness.behavior.runCli(["pair", "--json"])).stdout!).link as string;
  const url = new URL(link);
  assert.equal(url.origin + url.pathname, "https://t.me/test_inbox_bot");
  assert.match(url.searchParams.get("start")!, /^[A-Za-z0-9_-]{32,64}$/, "allowed in a Telegram start link");

  telegram.push(message({ text: `/start ${url.searchParams.get("start")}` }));
  await until(() => telegram.chat.size === 1, "the linked reply");
  assert.match(telegram.card().text, /^Linked\. Only you can use this bot\./);
  assert.match(await status(), /Linked to: Pat Owner/);
  assert.match((await harness.behavior.runCli(["pair"])).stderr ?? "", /already linked to Pat Owner/);

  telegram.push(forward({ text: "please fix" }));
  await until(() => telegram.card().text.includes("Which thread"), "the card");
  assert.match(await status(), /Waiting for the owner in Telegram: 1 message/);
  telegram.push(press(telegram.card(), "Newest"));
  await until(() => telegram.card().text.includes("To “Newest thread”"), "the send card");
  const send = press(telegram.card(), "Send");
  telegram.push(send);
  await until(() => posted.length === 1, "the delivery");
  await until(() => telegram.card().text.startsWith("✅ Sent"), "the confirmation");
  assert.equal(await hosts[0]!.bb.storage.kv.get(`offset:${BOT_ID}`), send.update_id + 1);

  service.controller.abort();
  await service.done;
  assert.ok(!JSON.stringify(harness.logEntries).includes(TOKEN), "the token is never logged");
  assert.ok(!JSON.stringify(harness.logEntries).includes("please fix"), "message text is never logged");
});

test("without a token the plugin asks for one and contacts nobody", async () => {
  const { harness } = await load({});
  assert.match(harness.needsConfigurationMessages.at(-1)!, /@BotFather/);
  await harness.behavior.runService("telegram").done;
  assert.equal(telegram.calls.length, 0);
  assert.match((await harness.behavior.runCli(["status"])).stderr ?? "", /no bot token is set/);
});

test("a rejected token stops the service with a clear message", async () => {
  telegram.settings.badToken = true;
  const { harness } = await load();
  await harness.behavior.runService("telegram").done;
  assert.match(harness.needsConfigurationMessages.at(-1)!, /does not accept the bot token/);
});

test("a bot that serves another program is refused and left untouched", async () => {
  telegram.settings.webhook = "https://automation.example/hook";
  const { harness } = await load();
  await harness.behavior.runService("telegram").done;
  assert.match(harness.needsConfigurationMessages.at(-1)!, /Create a separate bot/);
  assert.deepEqual([...new Set(telegram.calls.map((c) => c.method))], ["getMe", "getWebhookInfo"], "its webhook and messages are not touched");
});

test("a new token takes effect at once and starts unlinked", async () => {
  const { harness, bb } = await load();
  await bb.storage.kv.set(`owner:${BOT_ID + 1}`, { id: CLIENT.id, name: "Someone else" });
  const service = harness.behavior.runService("telegram");
  await until(() => telegram.calls.some((c) => c.method === "getUpdates"), "the first poll");
  const before = telegram.calls.filter((c) => c.method === "getMe").length;
  await harness.behavior.setSettings({ botToken: "999:OTHER" });
  await until(() => telegram.calls.filter((c) => c.method === "getMe").length > before, "a new connection");
  service.controller.abort();
  await service.done;
});

const idleInbox = { handle: async () => {}, tick: async () => {}, dueIn: () => null, recover: () => {} };

test("two programs reading one bot: a brief overlap is tolerated, a lasting one stops the service", async () => {
  const run = async (conflicts: number) => {
    const controller = new AbortController();
    let calls = 0;
    await poll({
      telegram: {
        getUpdates: async () => {
          if (++calls <= conflicts) throw new TelegramError("conflict", "Conflict: terminated by other getUpdates request");
          controller.abort();
          return [];
        },
      },
      inbox: idleInbox,
      offset: { get: async () => null, set: async () => {} },
      state: { lastPollAt: null, lastError: null },
      signal: controller.signal,
      log: () => {},
      pause: async () => {},
    });
  };
  await run(4);
  await assert.rejects(run(5), { name: "NeedsConfigurationError" });
});

test("an outage is waited out, and an update of an unknown shape is skipped", async () => {
  const controller = new AbortController();
  const offsets: number[] = [];
  const handled: number[] = [];
  const pauses: number[] = [];
  const script: (() => unknown[])[] = [
    () => {
      throw new TelegramError("temporary", "could not reach Telegram");
    },
    () => {
      throw new TelegramError("temporary", "Too Many Requests", 7000);
    },
    () => [{ update_id: 1, message: { odd: true } }, message({ text: "hi" })],
    () => (controller.abort(), []),
  ];
  await poll({
    telegram: { getUpdates: async () => script.shift()!() },
    inbox: { ...idleInbox, handle: async (u) => void handled.push(u.update_id) },
    offset: { get: async () => offsets.at(-1) ?? null, set: async (v) => void offsets.push(v) },
    state: { lastPollAt: null, lastError: null },
    signal: controller.signal,
    log: () => {},
    pause: async (ms) => void pauses.push(ms),
  });
  assert.deepEqual(pauses, [2000, 7000], "Telegram's own waiting time wins");
  assert.equal(handled.length, 1);
  assert.deepEqual(offsets, [2, handled[0]! + 1]);
});

test("a button is confirmed before it acts, a message only after it is stored", async () => {
  const order: string[] = [];
  const controller = new AbortController();
  const card = { id: 1, text: "", buttons: [{ text: "Send", callback_data: "1:send" }] };
  const batches = [[message({ text: "hi" }), press(card, "Send")]];
  await poll({
    telegram: { getUpdates: async () => batches.shift() ?? (controller.abort(), []) },
    inbox: { ...idleInbox, handle: async (u) => void order.push(u.message ? "store message" : "press") },
    offset: { get: async () => null, set: async () => void order.push("confirm") },
    state: { lastPollAt: null, lastError: null },
    signal: controller.signal,
    log: () => {},
  });
  assert.deepEqual(order, ["store message", "confirm", "confirm", "press"]);
});

test("network errors never carry the token", async () => {
  const client = createTelegram({ token: TOKEN, fetch: telegram.fetch, retryDelayMs: 1 });
  telegram.failures.push(...Array.from({ length: 3 }, () => ({ method: "sendMessage", status: 0, body: null })));
  await assert.rejects(client.send(OWNER.id, "x"), (error: Error) => {
    assert.ok(!`${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error.cause)}`.includes(TOKEN));
    return true;
  });
});

test("only public SDK paths are used", async () => {
  const result = await experimental_scanPublicSdkOnly(new URL("..", import.meta.url).pathname, { allow: [/^@get-bb\/plugin-sdk\/testing$/] });
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.privateDependencies, []);
});
