const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

require.extensions[".ts"] = (module, filename) => {
  const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  module._compile(compiled.outputText, filename);
};

const images = require("../server/zcode-images.ts");
const { toolResultMayCarryImages, zcodeHistoryTimelineItems } = require("../server/zcode-provider.ts");
const { ZCODE_IMAGE_ITEM_KIND, ZCODE_PLUGIN_ID, zcodeImageItemDataSchema } = require("../shared/zcode-images.ts");

// Images ZCode tools return: the reference the session store records for
// each, where its bytes are kept, and the timeline rows built from both. How
// the provider looks the store up is in zcode-provider.test.cjs.

/** A 1x1 opaque PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
const GIF = Buffer.from("GIF89a\x78\x00\x50\x00\x00\x00\x00", "latin1");

/** A PNG data URL whose header declares `width` x `height`; the pixel data is left as it is. */
function pngDataUrl(width, height) {
  const bytes = Buffer.from(PNG);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

/** A GIF's first bytes, which declare `width` x `height` and nothing else. */
function gifBytes(width, height) {
  const bytes = Buffer.from(GIF);
  bytes.writeUInt16LE(width, 6);
  bytes.writeUInt16LE(height, 8);
  return bytes;
}

/**
 * A JPEG whose frame header declares `width` x `height`, behind the segments
 * encoders write before it; with `padding`, behind fill bytes and a
 * standalone marker too; with `restart`, behind a restart marker; with
 * `huffmanFirst`, behind the Huffman table some encoders write first.
 */
function jpegBytes(width, height, { frame = 0xc0, padding = false, restart = false, huffmanFirst = false } = {}) {
  const segment = (marker, payload) => Buffer.from([0xff, marker, 0, payload.length + 2, ...payload]);
  // Quantization table, then the frame header: precision, height, width, three components.
  const table = segment(0xdb, [0, ...Array(64).fill(1)]);
  const header = segment(frame, [8, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 0x11, 0x22, 0x33]);
  const jfif = segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0]);
  const huffman = segment(0xc4, [0, 1, 1]);
  const start = [
    Buffer.from([0xff, 0xd8]),
    ...(restart ? [Buffer.from([0xff, 0xd0])] : []),
    ...(huffmanFirst ? [huffman] : []),
  ];
  const before = padding
    ? [...start, jfif, Buffer.from([0xff, 0x01]), Buffer.from([0xff]), segment(0xe1, [0x45, 0x78, 0x69, 0x66]), table]
    : [...start, jfif, table];
  return Buffer.concat([...before, header, huffman, segment(0xda, [3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0]), Buffer.from([0xff, 0xd9])]);
}

/** A WebP file around one chunk's payload. */
function webpBytes(kind, payload) {
  return Buffer.concat([
    Buffer.from("RIFF", "latin1"), Buffer.alloc(4), Buffer.from("WEBP", "latin1"), Buffer.from(kind, "latin1"), Buffer.alloc(4), payload,
  ]);
}

/** The three layouts a WebP image comes in, each declaring `width` x `height`. */
function webpPayloads(width, height) {
  const small = (value) => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff];
  const bits = (width - 1) | ((height - 1) << 14);
  return [
    ["VP8X", Buffer.from([0, 0, 0, 0, ...small(width - 1), ...small(height - 1), 0])],
    ["VP8L", Buffer.from([0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >> 24) & 0xff, 0])],
    ["VP8 ", Buffer.from([0x10, 0x02, 0, 0x9d, 0x01, 0x2a, width & 0xff, (width >> 8) & 0x3f, height & 0xff, (height >> 8) & 0x3f, 0])],
  ];
}

// The way ZCode names a session's artifact directory, and the files in it.
const storageName = (value) => value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "unknown";

/**
 * A ZCode home holding a session store with the `part` table this side reads,
 * and the artifact directory of one session.
 */
function zcodeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-images-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const storePath = path.join(home, "cli", "db", "db.sqlite");
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const { DatabaseSync } = require("node:sqlite");
  const database = new DatabaseSync(storePath);
  database.exec("CREATE TABLE part (id text primary key, message_id text, session_id text not null, time_created integer not null, time_updated integer not null, data text not null)");
  database.close();
  return {
    home,
    storePath,
    /** A stored tool part with `attachments`, as ZCode writes it. */
    insertPart: (sessionId, callId, attachments, timeCreated, timeUpdated = timeCreated) => {
      const database = new DatabaseSync(storePath);
      const data = JSON.stringify({ type: "tool", callID: callId, tool: "Read", state: { status: "completed", input: { file_path: "/tmp/a.png" }, ...(attachments ? { attachments } : {}) } });
      database.prepare("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)")
        .run(`part_${callId}`, `msg_${callId}`, sessionId, timeCreated, timeUpdated, data);
      database.close();
    },
    insertRaw: (sessionId, data, timeCreated) => {
      const database = new DatabaseSync(storePath);
      database.prepare("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)")
        .run(`part_raw_${timeCreated}`, "msg_raw", sessionId, timeCreated, timeCreated, data);
      database.close();
    },
    /** A tool result artifact, filed as ZCode files one; its URI is what the store records. */
    writeArtifact: (sessionId, toolCallId, content) => {
      const artifactId = `tool-result-${crypto.randomUUID()}`;
      const directory = path.join(home, "cli", "artifacts", storageName(sessionId));
      fs.mkdirSync(directory, { recursive: true });
      const file = path.join(directory, `${toolCallId}-media-1-${artifactId}.txt`);
      fs.writeFileSync(file, content);
      return { uri: `zcode-artifact://${encodeURIComponent(sessionId)}/${artifactId}`, file };
    },
  };
}

/** An attachment as ZCode records one on a tool part. */
const attachment = (uri, mime) => ({ type: "file", mime, filename: "Read image", url: uri, metadata: { artifactUri: uri, storageKind: "artifact" } });

const imageRow = (items) => items.find((item) => item.type === "plugin");

test("a stored tool part names its images by the artifact that holds each", () => {
  const part = images.parseZcodeToolPart({
    type: "tool", callID: "call_1", tool: "Read",
    state: {
      status: "completed",
      attachments: [
        attachment("zcode-artifact://sess_a/tool-result-1", "image/png"),
        // A document the tool returned beside the image is no image to show.
        attachment("zcode-artifact://sess_a/tool-result-2", "application/pdf"),
        // An attachment without metadata still names its artifact by its URL.
        { type: "file", mime: "image/jpeg", url: "zcode-artifact://sess_a/tool-result-3" },
        // What names an artifact is looked for in the metadata first, and then in the URL.
        { type: "file", mime: "image/gif", url: "/tmp/b.gif", metadata: { artifactUri: "zcode-artifact://sess_a/tool-result-4" } },
        { type: "file", mime: "image/webp", url: "zcode-artifact://sess_a/tool-result-5", metadata: { artifactUri: "file:///tmp/c.webp" } },
        // What is not kept in the artifact store is not looked for elsewhere.
        { type: "file", mime: "image/gif", url: "/tmp/a.gif" },
        "not an attachment",
      ],
    },
  });
  assert.deepEqual(part, {
    callId: "call_1",
    images: [
      { uri: "zcode-artifact://sess_a/tool-result-1", mime: "image/png" },
      { uri: "zcode-artifact://sess_a/tool-result-3", mime: "image/jpeg" },
      { uri: "zcode-artifact://sess_a/tool-result-4", mime: "image/gif" },
      { uri: "zcode-artifact://sess_a/tool-result-5", mime: "image/webp" },
    ],
  });
  // Anything that is not a tool part with an image is no part to show.
  for (const value of [
    undefined, "text", {}, { type: "text", callID: "call_1", state: { attachments: [attachment("zcode-artifact://a/b", "image/png")] } },
    { type: "tool", state: { attachments: [attachment("zcode-artifact://a/b", "image/png")] } },
    { type: "tool", callID: "call_1" },
    { type: "tool", callID: "call_1", state: { attachments: [attachment("zcode-artifact://a/b", "text/plain")] } },
  ]) {
    assert.equal(images.parseZcodeToolPart(value), undefined, JSON.stringify(value));
  }
});

test("an artifact URI names a session and an artifact, and nothing outside the store", () => {
  assert.deepEqual(images.parseZcodeArtifactUri("zcode-artifact://sess_a/tool-result-1"), { sessionId: "sess_a", artifactId: "tool-result-1" });
  assert.deepEqual(images.parseZcodeArtifactUri("zcode-artifact://sess%20a/tool-result-1"), { sessionId: "sess a", artifactId: "tool-result-1" });
  for (const uri of [
    "zcode-artifact://sess_a", "zcode-artifact://sess_a/", "zcode-artifact:///tool-result-1", "zcode-artifact://../tool-result-1",
    "zcode-artifact://sess_a/..", "zcode-artifact://sess_a/tool-result/1", "zcode-artifact://sess_a%2F..%2Fx/tool-result-1",
    "zcode-artifact://sess_a/tool-result%5C1", "zcode-artifact://sess_a/tool-result%ZZ", "zcode-artifact://sess_a/.", "file:///tmp/a.png",
  ]) {
    assert.equal(images.parseZcodeArtifactUri(uri), undefined, uri);
  }
});

test("the image of a reference is the one file of its session's directory that carries the artifact id", async (t) => {
  const home = zcodeHome(t);
  const written = home.writeArtifact("sess_a", "call_1", pngDataUrl(3, 2));
  // Another call's artifact, in the same directory, is not this one's.
  home.writeArtifact("sess_a", "call_2", pngDataUrl(3, 2));
  assert.equal(await images.zcodeArtifactFile(written.uri, home.home), written.file);
  // A session id with other characters in it is filed under the name ZCode makes of it.
  const odd = home.writeArtifact("sess odd+one", "call_3", pngDataUrl(3, 2));
  assert.equal(await images.zcodeArtifactFile(odd.uri, home.home), odd.file);
  assert.equal(await images.zcodeArtifactFile("zcode-artifact://sess_missing/tool-result-1", home.home), undefined);
  assert.equal(await images.zcodeArtifactFile("zcode-artifact://sess_a/tool-result-none", home.home), undefined);
  assert.equal(await images.zcodeArtifactFile("zcode-artifact://../cli/tool-result-1", home.home), undefined);
});

test("the session store is read for the images of a session's tool calls", async (t) => {
  const home = zcodeHome(t);
  home.insertPart("sess_1", "call_a", [attachment("zcode-artifact://sess_1/tool-result-1", "image/png")], 1_000);
  home.insertPart("sess_1", "call_b", [attachment("zcode-artifact://sess_1/tool-result-2", "image/jpeg")], 5_000);
  home.insertPart("sess_1", "call_plain", undefined, 6_000);
  home.insertPart("sess_2", "call_c", [attachment("zcode-artifact://sess_2/tool-result-3", "image/png")], 9_000);
  // A row that mentions attachments without being a tool part, and one that is not JSON at all.
  home.insertRaw("sess_1", JSON.stringify({ type: "text", text: "attachments" }), 7_000);
  home.insertRaw("sess_1", "not json, but attachments", 8_000);

  const byCall = (parts) => [...parts].map(([callId, part]) => [callId, part.images]);
  assert.deepEqual(byCall(await images.readZcodeToolParts("sess_1", { storePath: home.storePath })), [
    ["call_a", [{ uri: "zcode-artifact://sess_1/tool-result-1", mime: "image/png" }]],
    ["call_b", [{ uri: "zcode-artifact://sess_1/tool-result-2", mime: "image/jpeg" }]],
  ]);
  // A replay's window leaves out the parts created before it.
  assert.deepEqual(byCall(await images.readZcodeToolParts("sess_1", { createdSince: 3_000, storePath: home.storePath })), [
    ["call_b", [{ uri: "zcode-artifact://sess_1/tool-result-2", mime: "image/jpeg" }]],
  ]);
  assert.deepEqual(byCall(await images.readZcodeToolParts("sess_none", { storePath: home.storePath })), []);
  // A store that is not there is no record either.
  assert.equal(await images.readZcodeToolParts("sess_1", { storePath: path.join(home.home, "missing.sqlite") }), undefined);

  // A replay reads the parts created as early as its oldest message.
  const created = (time) => ({ info: { role: "assistant", time: { created: time } }, parts: [] });
  const window = await images.readZcodeHistoryImages("sess_1", [created(2_200), created(8_000)], home.storePath);
  assert.deepEqual([...window.keys()], ["call_b"]);
  const whole = await images.readZcodeHistoryImages("sess_1", [{ info: { role: "user" }, parts: [] }], home.storePath);
  assert.deepEqual([...whole.keys()], ["call_a", "call_b"]);
  assert.deepEqual([...(await images.readZcodeHistoryImages("sess_none", "not messages", home.storePath)).keys()], []);

  // A live check reads only the parts written since it started looking: a part is written again when its step's attachments are filed.
  home.insertPart("sess_1", "call_late", [attachment("zcode-artifact://sess_1/tool-result-4", "image/png")], 500, 9_500);
  assert.deepEqual(byCall(await images.readZcodeToolParts("sess_1", { updatedSince: 9_000, storePath: home.storePath })), [
    ["call_late", [{ uri: "zcode-artifact://sess_1/tool-result-4", mime: "image/png" }]],
  ]);
  assert.deepEqual(byCall(await images.readZcodeToolParts("sess_1", { createdSince: 500, updatedSince: 9_000, storePath: home.storePath })), [
    ["call_late", [{ uri: "zcode-artifact://sess_1/tool-result-4", mime: "image/png" }]],
  ]);
  assert.deepEqual(byCall(await images.readZcodeToolParts("sess_1", { createdSince: 600, updatedSince: 9_000, storePath: home.storePath })), []);
});

test("the rows that show a call's images follow its row, in the order ZCode attached them", () => {
  const first = { uri: "zcode-artifact://sess_a/tool-result-1", mime: "image/png" };
  const second = { uri: "zcode-artifact://sess_a/tool-result-2", mime: "image/jpeg" };
  const rows = images.zcodeImageItems("call_1", "Read", [first, second], "/tmp/work/a.png");
  assert.deepEqual(rows, [
    {
      type: "plugin", id: "call_1:image:0", pluginId: ZCODE_PLUGIN_ID, kind: ZCODE_IMAGE_ITEM_KIND, version: 1,
      data: { callId: "call_1", tool: "Read", image: { uri: first.uri, path: "/tmp/work/a.png" } },
    },
    {
      type: "plugin", id: "call_1:image:1", pluginId: ZCODE_PLUGIN_ID, kind: ZCODE_IMAGE_ITEM_KIND, version: 1,
      data: { callId: "call_1", tool: "Read", image: { uri: second.uri, path: "/tmp/work/a.png" } },
    },
  ]);
  // What a row carries is what its renderer's schema accepts.
  assert.deepEqual(zcodeImageItemDataSchema.parse(rows[0].data), rows[0].data);
  // A path the daemon could not find again is left out, not shown.
  assert.deepEqual(images.zcodeImageItems("call_1", "Read", [first], "a.png")[0].data.image, { uri: first.uri });
  assert.deepEqual(images.zcodeImageItems("call_1", "Read", []), []);

  // The file a call read: by the names ZCode's tools give it, and only as an absolute path.
  assert.equal(images.zcodeToolSourceFile({ file_path: "/tmp/a.png" }), "/tmp/a.png");
  assert.equal(images.zcodeToolSourceFile({ filePath: "/tmp/a.png" }), "/tmp/a.png");
  assert.equal(images.zcodeToolSourceFile({ path: "/tmp/a.png" }), "/tmp/a.png");
  assert.equal(images.zcodeToolSourceFile({ file_path: "a.png" }), undefined);
  assert.equal(images.zcodeToolSourceFile({ command: "ls" }), undefined);
  assert.equal(images.zcodeToolSourceFile(undefined), undefined);
});

test("each image row carries its image's pixel size, read off its file's head", async (t) => {
  const home = zcodeHome(t);
  const asText = home.writeArtifact("sess_a", "call_1", pngDataUrl(1600, 500));
  // An artifact ZCode no longer keeps.
  const gone = home.writeArtifact("sess_b", "call_2", pngDataUrl(3, 2));
  fs.rmSync(gone.file);
  const rows = [
    { type: "tool_call", id: "call_1", callId: "call_1", name: "Read", status: "completed", error: null, detail: { type: "read", filePath: "/tmp/a.png" } },
    ...images.zcodeImageItems("call_1", "Read", [{ uri: asText.uri, mime: "image/png" }], "/tmp/a.png"),
    ...images.zcodeImageItems("call_2", "Read", [{ uri: gone.uri, mime: "image/png" }]),
  ];
  const sized = await images.withZcodeImageSizes(rows, home.home);
  assert.equal(sized[0], rows[0]);
  assert.deepEqual(sized[1].data.image, { uri: asText.uri, path: "/tmp/a.png", width: 1600, height: 500 });
  // A file that says no size leaves its row as it is.
  assert.deepEqual(sized[2].data.image, { uri: gone.uri });
  // Nothing to add gives the same rows back.
  assert.deepEqual(await images.withZcodeImageSizes([rows[0]], home.home), [rows[0]]);

  // Artifacts that are the bytes themselves: a JPEG behind other segments, a GIF, and each WebP layout.
  const encodings = [
    [jpegBytes(900, 1200), 900, 1200],
    [jpegBytes(640, 400, { padding: true }), 640, 400],
    [jpegBytes(640, 400, { restart: true }), 640, 400],
    [jpegBytes(640, 400, { frame: 0xc2 }), 640, 400],
    [jpegBytes(640, 400, { huffmanFirst: true }), 640, 400],
    [gifBytes(120, 80), 120, 80],
    ...webpPayloads(640, 400).map(([kind, payload]) => [webpBytes(kind, payload), 640, 400]),
  ];
  const binary = encodings.map(([bytes]) => images.zcodeImageItems("call_x", "Read", [{ uri: home.writeArtifact("sess_bytes", "call_x", bytes).uri, mime: "image/x" }])[0]);
  assert.deepEqual(
    (await images.withZcodeImageSizes(binary, home.home)).map((row) => [row.data.image.width, row.data.image.height]),
    encodings.map(([, width, height]) => [width, height]),
  );

  // An image that was not there yet is looked for again; one that was is not read off the disk again.
  const later = home.writeArtifact("sess_later", "call_late", pngDataUrl(3, 2));
  const kept = fs.readFileSync(later.file);
  fs.rmSync(later.file);
  assert.equal(await images.zcodeImageSize({ uri: later.uri }, home.home), undefined);
  fs.writeFileSync(later.file, kept);
  assert.deepEqual(await images.zcodeImageSize({ uri: later.uri }, home.home), { width: 3, height: 2 });
  fs.rmSync(later.file);
  assert.deepEqual(await images.zcodeImageSize({ uri: later.uri }, home.home), { width: 3, height: 2 });
});

test("a row's bytes come from ZCode's artifact, and until it has them from the file the tool read", async (t) => {
  const home = zcodeHome(t);
  const pngUrl = pngDataUrl(3, 2);
  const asText = home.writeArtifact("sess_a", "call_1", pngUrl);
  assert.deepEqual(await images.loadZcodeImage({ uri: asText.uri }, home.home), { ok: true, error: null, dataUrl: pngUrl });

  // An artifact that says one type and holds another is served as what it holds.
  const mislabeled = home.writeArtifact("sess_a", "call_2", pngUrl.replace("image/png", "image/jpeg"));
  assert.equal((await images.loadZcodeImage({ uri: mislabeled.uri }, home.home)).dataUrl, pngUrl);

  // An artifact that is the bytes themselves, not a data URL written as text.
  const asBytes = home.writeArtifact("sess_a", "call_3", gifBytes(120, 80));
  assert.deepEqual(await images.loadZcodeImage({ uri: asBytes.uri }, home.home), {
    ok: true, error: null, dataUrl: `data:image/gif;base64,${gifBytes(120, 80).toString("base64")}`,
  });

  // Nothing kept and nothing left: the row says so, with no bytes to show.
  const gone = "zcode-artifact://sess_a/tool-result-gone";
  assert.deepEqual(
    await images.loadZcodeImage({ uri: gone, path: path.join(home.home, "gone.png") }, home.home),
    { ok: false, error: "ZCode 已不再保留这张图片，读取它的原文件也已不存在", dataUrl: "" },
  );

  // The file the tool read still exists.
  const file = path.join(home.home, "a.png");
  fs.writeFileSync(file, PNG);
  assert.deepEqual(await images.loadZcodeImage({ uri: gone, path: file }, home.home), {
    ok: true, error: null, dataUrl: `data:image/png;base64,${PNG.toString("base64")}`,
  });
  // ZCode's artifact is the image the model was shown, so a file that changed
  // since is not preferred over it.
  fs.writeFileSync(file, Buffer.concat([PNG, Buffer.from("changed since")]));
  assert.equal((await images.loadZcodeImage({ uri: asText.uri, path: file }, home.home)).dataUrl, pngUrl);
});

test("a reference only ever yields an image", async (t) => {
  const home = zcodeHome(t);
  // Whatever a reference names, a file that is not an image stays unserved.
  const key = path.join(home.home, "id_ed25519");
  fs.writeFileSync(key, "-----BEGIN OPENSSH PRIVATE KEY-----\nnot an image\n");
  assert.equal((await images.loadZcodeImage({ uri: "zcode-artifact://sess_a/tool-result-1", path: key }, home.home)).ok, false);
  // The artifact's own file is held to the same rule.
  const notAnImage = home.writeArtifact("sess_a", "call_1", "-----BEGIN OPENSSH PRIVATE KEY-----\n");
  assert.equal((await images.loadZcodeImage({ uri: notAnImage.uri }, home.home)).ok, false);
  // An image larger than this side shows is not served, however well it starts.
  const oversized = home.writeArtifact("sess_a", "call_2", Buffer.concat([PNG, Buffer.alloc(33 * 1024 * 1024)]));
  assert.deepEqual(
    await images.loadZcodeImage({ uri: oversized.uri }, home.home),
    { ok: false, error: "这张图片的格式或大小这里显示不了", dataUrl: "" },
  );
  fs.rmSync(oversized.file);
  // A picture of a kind this side does not show is kept by ZCode, and says so rather than that it is gone.
  const svg = home.writeArtifact("sess_a", "call_4", "<svg xmlns='http://www.w3.org/2000/svg'/>");
  assert.deepEqual(
    await images.loadZcodeImage({ uri: svg.uri }, home.home),
    { ok: false, error: "这张图片的格式或大小这里显示不了", dataUrl: "" },
  );
  // A file too large to be one of ZCode's images is not read at all.
  const reads = t.mock.method(fs.promises, "readFile");
  const huge = home.writeArtifact("sess_a", "call_3", "data:image/png;base64,");
  fs.truncateSync(huge.file, 49 * 1024 * 1024);
  assert.equal((await images.loadZcodeImage({ uri: huge.uri }, home.home)).ok, false);
  assert.equal(reads.mock.callCount(), 0);
  // A file that starts like a JPEG and is not one is not served either.
  const almost = path.join(home.home, "almost.jpg");
  fs.writeFileSync(almost, Buffer.from([0xff, 0x00, 0x00, 0x00]));
  assert.equal((await images.loadZcodeImage({ uri: "zcode-artifact://sess_a/tool-result-1", path: almost }, home.home)).ok, false);
  // A relative path was resolved against a working directory this side no
  // longer knows, so it is not looked up at all, not even where the daemon runs.
  const directory = path.join(home.home, "cwd");
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "a.png"), PNG);
  const cwd = process.cwd();
  process.chdir(directory);
  try {
    assert.equal((await images.loadZcodeImage({ uri: "zcode-artifact://sess_a/tool-result-1", path: "a.png" }, home.home)).ok, false);
  } finally {
    process.chdir(cwd);
  }
  // A reference that is not one is refused before anything is read.
  assert.deepEqual(
    await images.loadZcodeImage({ uri: "zcode-artifact://../cli/x", path: key }, home.home),
    { ok: false, error: "不是 ZCode 的图片引用", dataUrl: "" },
  );
  assert.equal((await images.loadZcodeImage({ uri: "zcode-artifact://sess_a/tool-result-1", path: "" }, home.home)).ok, false);
});

test("a result is looked at for images when its text says one is beside it, or the call read an image file", () => {
  assert.equal(toolResultMayCarryImages("Read", { file_path: "/tmp/a.png" }, "[Attached image/png: Read image]"), true);
  // The notice is what a tool of any kind leaves beside an image.
  assert.equal(toolResultMayCarryImages("mcp__shots__capture", { selector: "#main" }, "done  [Attached image/jpeg: #main]"), true);
  // A Read of an image file is looked at even though nothing in its result says so.
  assert.equal(toolResultMayCarryImages("Read", { file_path: "shots/IMG_0001.JPEG" }, ""), true);
  assert.equal(toolResultMayCarryImages("Read", { path: "/tmp/a.webp" }, "anything"), true);
  assert.equal(toolResultMayCarryImages("Read", undefined, "[Attached image/png: Read image]"), true);
  // Anything else has no image to find.
  assert.equal(toolResultMayCarryImages("Read", { file_path: "/tmp/a.txt" }, "# README"), false);
  assert.equal(toolResultMayCarryImages("Read", { file_path: "/tmp/a.png.md" }, "# README"), false);
  assert.equal(toolResultMayCarryImages("Bash", { command: "cat a.png" }, "done"), false);
  assert.equal(toolResultMayCarryImages("Bash", { file_path: "/tmp/a.png" }, "done"), false);
  // A document is attached by the same notice, and is no image.
  assert.equal(toolResultMayCarryImages("Read", { file_path: "/tmp/a.pdf" }, "[Attached application/pdf: a.pdf]"), false);
});

test("replayed history shows a tool's images after its row", () => {
  const image = { uri: "zcode-artifact://sess_a/tool-result-1", mime: "image/png" };
  const tool = (callId, extra = {}) => ({
    type: "tool", partId: `part_${callId}`, callId, tool: "Read",
    state: { status: "completed", input: { file_path: "/tmp/a.png" }, output: "[Attached image/png: Read image]", ...extra },
  });
  const messages = [
    { info: { role: "user", messageId: "user-1", semantics: { transcriptVisibility: "visible" } }, parts: [{ type: "text", text: "look" }] },
    { info: { role: "assistant", messageId: "assistant-1", semantics: { transcriptVisibility: "visible" } }, parts: [tool("call_1"), tool("call_2"), tool("call_3"), tool("call_failed", { status: "error", error: "no such file" }), tool("call_running", { status: "running" })] },
  ];
  const toolImages = new Map([
    ["call_1", [image]],
    ["call_2", [image, { uri: "zcode-artifact://sess_a/tool-result-2", mime: "image/jpeg" }]],
    // A failed or still-running call's part names an image; it is not shown.
    ["call_failed", [image]],
    ["call_running", [image]],
  ]);
  const items = zcodeHistoryTimelineItems(messages, "paseo-session", undefined, toolImages);
  assert.deepEqual(items.map((item) => item.type), [
    "user_message", "tool_call", "plugin", "tool_call", "plugin", "plugin", "tool_call", "tool_call", "tool_call",
  ]);
  assert.deepEqual(items.map((item) => item.id), [
    "user-1", "call_1", "call_1:image:0", "call_2", "call_2:image:0", "call_2:image:1", "call_3", "call_failed", "call_running",
  ]);
  assert.deepEqual(imageRow(items).data, { callId: "call_1", tool: "Read", image: { uri: image.uri, path: "/tmp/a.png" } });
  // A call the store knows no images for adds no row.
  const plain = zcodeHistoryTimelineItems(messages, "paseo-session", undefined, new Map([["call_2", [image]]]));
  assert.deepEqual(plain.map((item) => item.id), ["user-1", "call_1", "call_2", "call_2:image:0", "call_3", "call_failed", "call_running"]);
  // Without the store's record, history reads as it did before.
  assert.deepEqual(zcodeHistoryTimelineItems(messages, "paseo-session").map((item) => item.type), ["user_message", "tool_call", "tool_call", "tool_call", "tool_call", "tool_call"]);
});
