// node qa-user.mjs <omo.exe> <home> <expected version>
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const [exe, H, want] = process.argv.slice(2);
const agent = join(H, ".omo", "agent"), proj = join(H, "proj"), tmp = join(H, "AppData", "Local", "Temp");
const out = (s) => console.log("USR " + s);
for (const d of [agent, proj, tmp]) mkdirSync(d, { recursive: true });
const cmd = 'echo "SHELLPATH=$BASH VERSION=$BASH_VERSION"; echo a b c | wc -w';
let answer = "", sawOld = false, model = "", login = "";
const srv = createServer((q, r) => {
  let raw = "";
  q.on("data", (c) => (raw += c));
  q.on("end", () => {
    if (!q.url.endsWith("/chat/completions")) { r.setHeader("content-type", "application/json"); return r.end(JSON.stringify({ object: "list", data: [{ id: "fake-1", object: "model" }, { id: "fake-2", object: "model" }] })); }
    const b = JSON.parse(raw), last = b.messages.at(-1), names = (b.tools ?? []).map((t) => t.function?.name);
    model = b.model;
    login = q.headers.authorization ?? "";
    if (JSON.stringify(b.messages).includes("OLD-SESSION-MARK")) sawOld = true;
    const send = (delta, finish) => r.write("data: " + JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: b.model, choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n");
    r.setHeader("content-type", "text/event-stream");
    if (last.role === "user" && JSON.stringify(last.content).includes("RUN-IT")) {
      const n = names.includes("bash") ? "bash" : "eval", a = n === "bash" ? { command: cmd } : { language: "js", summary: "t", code: "print((await tool.bash({ command: " + JSON.stringify(cmd) + " })).text)" };
      send({ role: "assistant", tool_calls: [{ index: 0, id: "call_" + Date.now(), type: "function", function: { name: n, arguments: JSON.stringify(a) } }] }, null);
      send({}, "tool_calls");
    } else { if (last.role === "tool") answer = JSON.stringify(last.content); send({ role: "assistant", content: "done" }, null); send({}, "stop"); }
    r.end("data: [DONE]\n\n");
  });
});
await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
const files = { models: join(agent, "models.json"), auth: join(agent, "auth.json"), settings: join(agent, "settings.json") };
writeFileSync(files.models, JSON.stringify({ providers: { fake: { baseUrl: "http://127.0.0.1:" + srv.address().port + "/v1", api: "openai-completions", models: [{ id: "fake-1", name: "fake-1" }, { id: "fake-2", name: "fake-2" }] } } }));
writeFileSync(files.auth, JSON.stringify({ fake: { type: "api_key", key: "login-mark" } }));
writeFileSync(files.settings, JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-2", defaultThinkingLevel: "off" }));
const root = process.env.SystemRoot;
const kept = ["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "USERNAME"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]);
const env = { ...Object.fromEntries(kept), PATH: root + "\\System32;" + root, HOME: H, USERPROFILE: H, APPDATA: join(H, "AppData", "Roaming"), LOCALAPPDATA: join(H, "AppData", "Local"), TEMP: tmp, TMP: tmp, OMO_DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1" };
const run = (args, s = 200) => new Promise((ok) => { const c = spawn(exe, args, { cwd: proj, env, stdio: ["ignore", "pipe", "pipe"] }); let o = ""; c.stdout.on("data", (d) => (o += d)); c.stderr.on("data", (d) => (o += d)); const t = setTimeout(() => c.kill(), s * 1000); c.on("exit", (rc) => { clearTimeout(t); setTimeout(() => ok({ rc, o: o.trim() }), 300); }); });
const version = async () => (await run(["--version"])).o.split("\n").at(-1);
const sessions = () => (existsSync(join(agent, "sessions")) ? readdirSync(join(agent, "sessions"), { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl")) : []);
const holds = () => sessions().filter((f) => readFileSync(join(agent, "sessions", f), "utf8").includes("OLD-SESSION-MARK")).length;
const authHash = () => createHash("sha256").update(readFileSync(files.auth)).digest("hex");
const bin = () => readdirSync(dirname(exe)).join(" ; ");
const talk = async (args) => { answer = ""; model = ""; login = ""; sawOld = false; const r = await run(args); return { rc: r.rc, ran: /VERSION=5\./.test(answer), own: /native[\\\/]+shell[\\\/]+win32-/i.test(answer), text: (answer || r.o.slice(-400)).slice(0, 400) }; };
const v1 = await version();
out("before: " + v1);
const a = await talk(["-p", "OLD-SESSION-MARK RUN-IT please"]);
out("before: start rc " + a.rc + ", tool ran " + a.ran + " | " + a.text);
const made = holds(), auth1 = authHash();
out("before: session made " + made + ", model " + model + ", login used " + login.includes("login-mark"));
const u1 = await run(["update"], 600);
out("update 1 rc " + u1.rc + " says: " + u1.o);
out("folder after update 1: " + bin());
const v2 = await version();
out("after: " + v2);
const b = await talk(["--continue", "-p", "RUN-IT please"]);
const set = JSON.parse(readFileSync(files.settings, "utf8")).defaultModel;
out("after: start rc " + b.rc + ", tool ran " + b.ran + ", bundled " + b.own + " | " + b.text);
out("after: login file same " + (auth1 === authHash()) + ", login used " + login.includes("login-mark") + ", setting " + set + ", model " + model + ", old session reached the model " + sawOld);
const u2 = await run(["update"], 600);
out("update 2 rc " + u2.rc + " says: " + u2.o);
out("folder at the end: " + bin());
const known = u1.rc === 1 && /^omo update: install_failed: EFAULT: [^\n]*omo\.exe\.old-[0-9a-f-]+'$/.test(u1.o);
const c = [
  ["1 update 1 clean, or only the known EFAULT on omo.exe.old-*", u1.rc === 0 || known],
  ["2 " + want + " installed and runs", v2.includes("omo " + want + " ") && b.rc === 0],
  ["3 login and settings kept, old session resumed", made === 1 && login.includes("login-mark") && set === "fake-2" && model === "fake-2" && sawOld],
  ["4 a tool executes", b.ran && b.own],
  ["5 second update without error", u2.rc === 0 && !/error|EFAULT/i.test(u2.o)],
];
for (const [n, ok] of c) out("CONDITION " + n + ": " + (ok ? "YES" : "NO"));
const good = v1.includes("omo 5.1.184 ") && c.every(([, ok]) => ok);
out("RESULT " + (good ? (known ? "PASS WITH KNOWN MESSAGE" : "PASS") : "NOT PASSED"));
process.exit(good ? 0 : 1);
