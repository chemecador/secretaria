/* eslint-disable require-jsdoc, @typescript-eslint/no-var-requires */

const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const admin = require("firebase-admin");
const { hashMcpToken, isRealDate, parseReminderInput } =
  require("../lib/mcp");

const PROJECT_ID = "demo-secretaria";
const FUNCTIONS_HOST = process.env.FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:15001";
const URL = `http://${FUNCTIONS_HOST}/${PROJECT_ID}/europe-west1/mcp`;
const UID = "mcp-user";
const TOKEN = "sec_test-token";

let db;

function rpc(body, token = TOKEN) {
  return fetch(URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

function call(args, id = 1) {
  return rpc({
    jsonrpc: "2.0", id, method: "tools/call",
    params: { name: "create_reminder", arguments: args },
  });
}

async function tool(name, args = {}, token = TOKEN) {
  const res = await (await rpc({
    jsonrpc: "2.0", id: 9, method: "tools/call",
    params: { name, arguments: args },
  }, token)).json();
  return res.result;
}

function at(seconds) {
  return admin.firestore.Timestamp.fromMillis(seconds * 1000);
}

before(async () => {
  assert.ok(process.env.FIRESTORE_EMULATOR_HOST, "Run with the Firestore emulator.");
  admin.initializeApp({ projectId: PROJECT_ID });
  db = admin.firestore();
  await db.collection("mcpTokens").doc(hashMcpToken(TOKEN)).set({
    uid: UID, revoked: false,
  });
});

after(async () => {
  await admin.app().delete();
});

test("isRealDate rejects impossible calendar days", () => {
  assert.equal(isRealDate("2028-02-29"), true);
  assert.equal(isRealDate("2027-02-29"), false);
  assert.equal(isRealDate("2027-13-01"), false);
  assert.equal(isRealDate("2027-1-01"), false);
});

test("parseReminderInput validates and normalises", () => {
  assert.deepEqual(parseReminderInput({ text: " a ", description: "  " }), {
    text: "a", description: null, dueDate: null, dueTime: null,
  });
  assert.throws(() => parseReminderInput({}), /text is required/);
  assert.throws(() => parseReminderInput({ text: "a", dueTime: "10:00" }),
    /requires dueDate/);
  assert.throws(() => parseReminderInput({
    text: "a", dueDate: "2027-01-01", dueTime: "24:00" }), /real time/);
});

test("rejects missing, wrong and revoked tokens", async () => {
  const body = { jsonrpc: "2.0", id: 1, method: "ping" };
  assert.equal((await rpc(body, null)).status, 401);
  assert.equal((await rpc(body, "sec_nope")).status, 401);
  await db.collection("mcpTokens").doc(hashMcpToken("sec_revoked"))
    .set({ uid: UID, revoked: true });
  assert.equal((await rpc(body, "sec_revoked")).status, 401);
  const get = await fetch(URL);
  assert.equal(get.status, 405);
});

test("initialize and tools/list", async () => {
  const init = await (await rpc({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  })).json();
  assert.equal(init.result.protocolVersion, "2025-03-26");
  const list = await (await rpc({
    jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
  assert.deepEqual(list.result.tools.map((t) => t.name), ["create_reminder",
    "list_reminders", "delete_reminder", "list_lists", "list_notes"]);
  // Los clientes piden confirmacion segun estas pistas.
  assert.deepEqual(list.result.tools
    .filter((t) => t.annotations.destructiveHint).map((t) => t.name),
  ["delete_reminder"]);
  assert.deepEqual(list.result.tools
    .filter((t) => !t.annotations.readOnlyHint).map((t) => t.name),
  ["create_reminder", "delete_reminder"]);
  const note = await rpc({
    jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(note.status, 202);
});

test("create_reminder writes the document the client expects", async () => {
  const res = await (await call({
    text: "Comprar pan", dueDate: "2027-03-01", dueTime: "09:30" })).json();
  assert.notEqual(res.result.isError, true);
  const docs = await db.collection(`users/${UID}/reminders`).get();
  assert.equal(docs.size, 1);
  const data = docs.docs[0].data();
  assert.equal(data.text, "Comprar pan");
  assert.equal(data.description, null);
  assert.equal(data.dueDate, "2027-03-01");
  assert.equal(data.dueTime, "09:30");
  assert.equal(data.completed, false);
  assert.equal(data.order, 0);
  assert.deepEqual(data.contributors, [UID]);
});

test("validation errors come back as tool results", async () => {
  const res = await (await call({ text: "x", dueDate: "2027-02-30" })).json();
  assert.equal(res.result.isError, true);
});

function list(args) {
  return tool("list_reminders", args);
}

test("list_reminders returns pending in order, with shared ones", async () => {
  const other = "users/other-user/reminders";
  await db.collection(other).doc("sh").set({
    text: "Compartido", completed: false, order: 99, contributors: ["other-user", UID],
    date: admin.firestore.Timestamp.now(),
  });
  await db.collection(other).doc("private").set({
    text: "Ajeno", completed: false, order: 0, contributors: ["other-user"],
    date: admin.firestore.Timestamp.now(),
  });
  await db.collection(`users/${UID}/reminders`).doc("done").set({
    text: "Hecho", completed: true, order: 0, contributors: [UID],
    date: admin.firestore.Timestamp.now(),
    completedAt: admin.firestore.Timestamp.now(),
  });
  const result = await list();
  assert.notEqual(result.isError, true);
  const rows = JSON.parse(result.content[0].text);
  const texts = rows.map((r) => r.text);
  assert.equal(texts[0], "Comprar pan");
  assert.equal(texts.at(-1), "Compartido");
  assert.ok(!texts.includes("Ajeno"));
  assert.ok(!texts.includes("Hecho"));
  assert.equal(rows.at(-1).shared, true);
  assert.equal(rows.at(-1).mine, false);
  assert.equal(rows[0].shared, false);
  assert.equal(rows[0].mine, true);
});

test("list_reminders filters by status and limit", async () => {
  const completed = JSON.parse((await list({ status: "completed" }))
    .content[0].text);
  assert.deepEqual(completed.map((r) => r.text), ["Hecho"]);
  const all = JSON.parse((await list({ status: "all", limit: 2 }))
    .content[0].text);
  assert.equal(all.length, 2);
  assert.equal((await list({ status: "nope" })).isError, true);
  assert.equal((await list({ limit: 0 })).isError, true);
});

test("concurrent creations get distinct orders", async () => {
  await Promise.all([1, 2, 3, 4].map((n) => call({ text: `p${n}` }, n)));
  const docs = await db.collection(`users/${UID}/reminders`)
    .where("completed", "==", false).get();
  const orders = docs.docs.map((d) => d.get("order")).sort();
  assert.deepEqual(orders, [0, 1, 2, 3, 4]);
});

test("delete_reminder removes that reminder and nothing else", async () => {
  const own = db.collection(`users/${UID}/reminders`);
  await own.doc("trash").set({
    text: "Borrame", description: "con detalle", dueDate: "2027-05-01",
    dueTime: null, completed: false, order: 50, date: at(1),
    contributors: [UID, "other-user"],
  });
  const row = JSON.parse((await list({ limit: 100 })).content[0].text)
    .find((r) => r.id === "trash");
  assert.equal(row.mine, true);
  assert.equal(row.shared, true, "someone else sees it, so the model can warn");

  const before = (await own.get()).size;
  const deleted = await tool("delete_reminder", { id: "trash" });
  assert.notEqual(deleted.isError, true);
  // El contenido vuelve entero: es lo unico que permite deshacer un error.
  assert.match(deleted.content[0].text, /Borrame.*con detalle.*2027-05-01/);
  assert.equal((await own.doc("trash").get()).exists, false);
  assert.equal((await own.get()).size, before - 1);
  assert.equal((await tool("delete_reminder", { id: "trash" })).isError, true);

  assert.notEqual((await tool("delete_reminder", { id: "done" })).isError, true,
    "completed reminders can be deleted too");
});

test("delete_reminder never touches what the user does not own", async () => {
  const shared = await tool("delete_reminder", { id: "sh" });
  assert.equal(shared.isError, true);
  assert.match(shared.content[0].text, /belongs to someone else/);

  const stranger = await tool("delete_reminder", { id: "private" });
  assert.equal(stranger.isError, true);
  assert.deepEqual(stranger, await tool("delete_reminder", { id: "nope" }),
    "a stranger's reminder looks exactly like one that does not exist");

  for (const args of [{}, { id: "  " }, { id: 7 }, { id: "a/b/c" },
    { id: "../../other-user/reminders/private" }]) {
    assert.equal((await tool("delete_reminder", args)).isError, true);
  }

  // Mismo id en las dos cuentas: solo puede caer el propio.
  await db.doc(`users/${UID}/reminders/sh`).set({
    text: "Mio", completed: false, order: 60, contributors: [UID], date: at(1),
  });
  assert.notEqual((await tool("delete_reminder", { id: "sh" })).isError, true);
  assert.equal((await db.doc(`users/${UID}/reminders/sh`).get()).exists, false);
  const theirs = await db.collection("users/other-user/reminders").get();
  assert.deepEqual(theirs.docs.map((d) => d.id).sort(), ["private", "sh"]);
});

const MINE = `users/${UID}/noteslist`;
const THEIRS = "users/other-user/noteslist";

test("list_lists returns every list the app would show", async () => {
  assert.equal((await tool("list_lists")).content[0].text, "No lists.");
  const lists = {
    [`${MINE}/compra`]: { name: "Compra", contributors: [UID],
      creator: "mcp@example.com", date: at(1) },
    [`${MINE}/casa`]: { name: "Casa", contributors: [UID], isGroup: true,
      date: at(2) },
    [`${MINE}/pasos`]: { name: "Pasos", contributors: [UID, "other-user"],
      ordered: true, groupId: "casa", groupOwnerId: UID, date: at(3) },
    // Agrupada antes de que existiera `groupOwnerId`.
    [`${MINE}/antigua`]: { name: "Antigua", contributors: [UID],
      groupId: "casa", date: at(4) },
    [`${MINE}/archivada`]: { name: "Archivada", contributors: [UID],
      archivedBy: [UID], date: at(9) },
    // Compartida, dentro de un grupo que el usuario no ve, y archivada solo
    // por la otra persona.
    [`${THEIRS}/viaje`]: { name: "Viaje", contributors: ["other-user", UID],
      groupId: "suyo", groupOwnerId: "other-user", archivedBy: ["other-user"],
      creator: "other@example.com", date: at(5) },
    [`${THEIRS}/secreta`]: { name: "Secreta", contributors: ["other-user"],
      date: at(6) },
  };
  await Promise.all(Object.entries(lists)
    .map(([path, data]) => db.doc(path).set(data)));

  const text = (await tool("list_lists")).content[0].text;
  const rows = JSON.parse(text);
  assert.deepEqual(rows.map((r) => r.name),
    ["Viaje", "Antigua", "Pasos", "Casa", "Compra", "Archivada"]);
  const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
  assert.deepEqual(byName.Pasos, { id: "pasos", name: "Pasos", isGroup: false,
    group: "Casa", mine: true, shared: true, archived: false });
  assert.deepEqual(byName.Viaje, { id: "viaje", name: "Viaje", isGroup: false,
    group: null, mine: false, shared: true, archived: false });
  assert.equal(byName.Antigua.group, "Casa");
  assert.equal(byName.Casa.isGroup, true);
  assert.equal(byName.Compra.shared, false);
  assert.equal(byName.Archivada.archived, true);
  assert.doesNotMatch(text, /example\.com|other-user/,
    "no emails or uids of other people");

  // La otra cuenta, con su propio token, ve lo suyo y no lo de este usuario.
  await db.collection("mcpTokens").doc(hashMcpToken("sec_other"))
    .set({ uid: "other-user", revoked: false });
  const other = JSON.parse((await tool("list_lists", {}, "sec_other"))
    .content[0].text);
  assert.deepEqual(other.map((r) => r.name).sort(),
    ["Pasos", "Secreta", "Viaje"]);
  assert.equal(other.find((r) => r.name === "Pasos").group, null);
});

test("list_notes reads a list in the order the app shows it", async () => {
  const note = (path, title, data) => db.doc(`${path}/notes/${title}`).set({
    title, content: "", completed: false, order: 0, date: at(1),
    creator: "other@example.com", creatorId: "other-user", ...data,
  });
  await Promise.all([
    note(`${MINE}/compra`, "pan", { order: 0, date: at(20), completed: true,
      photoCount: 2 }),
    note(`${MINE}/compra`, "leche", { order: 1, date: at(10),
      content: "2 litros" }),
    note(`${MINE}/pasos`, "segundo", { order: 1, date: at(1) }),
    note(`${MINE}/pasos`, "primero", { order: 0, date: at(2) }),
    note(`${THEIRS}/viaje`, "maleta", { content: "x".repeat(4001) }),
    note(`${THEIRS}/secreta`, "regalo", {}),
  ]);
  const read = async (args) =>
    JSON.parse((await tool("list_notes", args)).content[0].text);

  // Sin orden manual, la mas antigua primero; y sin el correo del autor.
  assert.deepEqual(await read({ listId: "compra" }), {
    list: "Compra", ordered: false, total: 2, offset: 0, notes: [
      { title: "leche", content: "2 litros", completed: false, photoCount: 0 },
      { title: "pan", content: "", completed: true, photoCount: 2 },
    ],
  });
  const steps = await read({ listId: "pasos" });
  assert.equal(steps.ordered, true);
  assert.deepEqual(steps.notes.map((n) => n.title), ["primero", "segundo"]);

  const page = await read({ listId: "compra", limit: 1, offset: 1 });
  assert.equal(page.total, 2, "a page still says how many there are");
  assert.deepEqual(page.notes.map((n) => n.title), ["pan"]);

  const [long] = (await read({ listId: "viaje" })).notes;
  assert.equal(long.content.length, 4000);
  assert.equal(long.contentTruncated, true, "never cut silently");
  assert.equal((await read({ listId: "archivada" })).total, 0);
});

test("list_notes only opens lists the user can see", async () => {
  const group = await tool("list_notes", { listId: "casa" });
  assert.equal(group.isError, true);
  assert.match(group.content[0].text, /"Casa" is a group/);

  const stranger = await tool("list_notes", { listId: "secreta" });
  assert.equal(stranger.isError, true);
  assert.deepEqual(stranger, await tool("list_notes", { listId: "nope" }),
    "a stranger's list looks exactly like one that does not exist");

  for (const args of [{}, { listId: 3 }, { listId: "compra/notes/pan" },
    { listId: "../../other-user/noteslist/secreta" },
    { listId: "compra", limit: 101 }, { listId: "compra", offset: -1 }]) {
    assert.equal((await tool("list_notes", args)).isError, true);
  }

  // Al dejar de compartirla, el acceso se corta en la siguiente llamada.
  await db.doc(`${THEIRS}/viaje`).update({ contributors: ["other-user"] });
  assert.equal((await tool("list_notes", { listId: "viaje" })).isError, true);
});
