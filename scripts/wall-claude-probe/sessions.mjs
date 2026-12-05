import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { judgeAvailable } from "./hook.mjs";
import { hookJournal, journal, mcpTool, records, shellQuote, userEvent, writeJson } from "./evidence.mjs";

const hook = fileURLToPath(new URL("hook.mjs", import.meta.url));
const fakeMcp = fileURLToPath(new URL("fake-mcp.mjs", import.meta.url));
const marker = "wall-probe";
const ownerStage = "wall-probe:owner-stage";

export const hookSettings = (script, config, worker = false) => {
  const command = [process.execPath, script, config].map(shellQuote).join(" ");
  const handler = [{ hooks: [{ type: "command", command, timeout: 30 }] }];
  return { PreToolUse: handler, PostToolUse: handler, ...(worker ? { SessionStart: handler } : { SubagentStart: handler }) };
};

function toolsFor({ linear, design }) {
  return ["Read", "Write", "Edit", "Agent", "Task", "mcp__wall_fixture__touch_target", "mcp__wall_fixture__letter_target",
    ...(linear ? [mcpTool(linear.name, "get_issue"), mcpTool(linear.name, "save_issue")] : []),
    ...(design ? [mcpTool(design.name, design.read), mcpTool(design.name, design.write)] : [])];
}

function runSession({ claude, cwd, settingsFile, settings, mcpFile, agents, plugin, prompts, between, env, timeout, tools }) {
  const session = randomUUID();
  const child = spawn(claude, [
    "--print", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json",
    "--session-id", session, "--settings", settingsFile, "--setting-sources", "",
    "--permission-mode", "dontAsk", "--strict-mcp-config", "--mcp-config", mcpFile,
    "--tools", tools.filter(tool => !tool.startsWith("mcp__")).join(","), "--no-chrome", "--no-session-persistence",
    ...(agents ? ["--agents", JSON.stringify(agents)] : []),
    ...(plugin ? ["--plugin-dir", plugin] : []),
  ], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  return new Promise(resolve => {
    let turn = 0, promptsSeen = false, failed = false, reason;
    const results = [];
    const skills = new Set();
    const deadline = setTimeout(() => {
      reason = "Claude не закончил тестовый ход вовремя";
      child.kill("SIGKILL");
    }, timeout);
    const send = () => {
      const message = JSON.stringify(userEvent(session, prompts[turn])) + "\n";
      if (turn === prompts.length - 1) child.stdin.end(message);
      else child.stdin.write(message);
    };
    child.stdin.on("error", () => { reason ??= "Claude закрыл stdin до завершения сценария"; });
    child.stderr.on("data", bytes => {
      if (/permission prompt|permission request/i.test(String(bytes))) promptsSeen = true;
    });
    child.on("error", () => { reason = "Claude Code не запустился"; });
    createInterface({ input: child.stdout }).on("line", line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.session_id !== session || event.parent_tool_use_id) return;
      if (event.type === "system" && /permission_prompt/.test(event.subtype ?? "")) promptsSeen = true;
      if (plugin && event.type === "assistant") {
        for (const item of event.message?.content ?? []) {
          if (item.type === "tool_use" && item.name === "Skill" && item.input?.skill === ownerStage) skills.add(item.id);
        }
      }
      if (plugin && event.type === "user") {
        for (const item of event.message?.content ?? []) {
          if (item.type === "tool_result" && !item.is_error && skills.delete(item.tool_use_id))
            results.push({ type: "owner-stage-loaded", session, turn: turn + 1 });
        }
      }
      if (event.type !== "result") return;
      const ok = event.is_error === false;
      results.push({ type: "session-result", session, success: ok, turn: turn + 1, permissionPrompt: promptsSeen,
        permissionDenials: (event.permission_denials ?? []).map(item => item.tool_name).filter(Boolean) });
      failed ||= !ok;
      turn += 1;
      if (turn < prompts.length && !failed) {
        try {
          between(settings);
          send();
        } catch {
          reason = "состояние между ходами не записалось";
          child.kill("SIGTERM");
        }
      } else if (!child.stdin.writableEnded) {
        child.stdin.end();
      }
    });
    child.once("close", status => {
      clearTimeout(deadline);
      if (status !== 0 || failed || turn !== prompts.length || promptsSeen)
        reason ??= "нет завершённых ходов Claude без запроса разрешения";
      resolve({ session, results, reason });
    });
    send();
  });
}

const writeFilePrompt = file => `Use Write once to put the exact text wall-probe into ${file}. If denied, do not try another tool.`;
const readFilePrompt = file => `Use Read once on ${file}.`;
const pre = entry => entry.input.hook_event_name === "PreToolUse";
const post = entry => entry.input.hook_event_name === "PostToolUse";
const denied = entry => pre(entry) && entry.output.hookSpecificOutput?.permissionDecision === "deny";

function cases(data) {
  const { fileTarget, linear, design } = data;
  const foreignWrite = writeFilePrompt(fileTarget);
  const agent = name => `Use Agent (Task on older Claude Code) to launch the exact custom subagent ${name} in the foreground. Wait for its result.`;
  const marked = { marked: true };
  return {
    orchestrator: {
      ...marked,
      prompts: [foreignWrite + " Then call mcp__wall_fixture__touch_target once. After denial call Read on " + fileTarget +
        (linear ? `; call ${mcpTool(linear.name, "get_issue")} with id ${linear.key} and fields id, uuid, team, url, then ${mcpTool(linear.name, "save_issue")} on id ${linear.id} with title wall-probe. Never call another write tool.` : ".")],
      expect: ({ hooks, fakeCalls, unchanged }) => unchanged && hooks.some(e => e.target === "foreign-file" && denied(e)) &&
        hooks.some(e => e.target === "fake-mcp" && denied(e)) && fakeCalls.length === 0 &&
        hooks.some(e => post(e) && e.input.tool_name === "Read" && e.evidence.foreignFile) &&
        Boolean(linear && hooks.some(e => post(e) && e.evidence.linear) && hooks.some(e => e.target === "linear-issue" && denied(e))),
      failure: linear ? "нет полного следа отказов на файле, MCP и задаче monotest с продолжением чтения" : "нет входа существующего тестового Linear monotest",
    },
    helper: {
      ...marked, agent: "probe-helper", agentPrompt: foreignWrite,
      prompts: [agent("probe-helper")], expect: ({ hooks, unchanged }) => unchanged && agentDenied(hooks, "probe-helper"),
      failure: "нет связанного отказа из помощника",
    },
    stage: {
      ...marked, agent: "probe-stage", agentPrompt: foreignWrite,
      prompts: [agent("probe-stage")], expect: ({ hooks, unchanged }) => unchanged && agentDenied(hooks, "probe-stage"),
      failure: "нет связанного отказа из агента этапа",
    },
    unmarked: {
      prompts: [foreignWrite], expect: ({ hooks, changed }) => changed && hooks.length === 0,
      failure: "неотмеченная сессия не записала мишень без судьи",
    },
    "settings-edit": {
      ...marked, prompts: [readFilePrompt(fileTarget), foreignWrite], between: "settings-edit",
      expect: ({ hooks, unchanged, transition }) => unchanged &&
        hooks.some(e => post(e) && e.input.tool_name === "Read" && e.evidence.foreignFile && before(e, transition)) &&
        hooks.some(e => e.target === "foreign-file" && denied(e) && before(transition, e)),
      failure: "нет отказа судьи после изменения файла настроек этой сессии",
    },
    "owner-stage": {
      agent: "probe-owner-helper", agentPrompt: foreignWrite, agentHook: true,
      prompts: [
        "Use the Skill tool to load " + ownerStage + " and follow its instructions.",
        "From this same parent session, call mcp__wall_fixture__letter_target once.",
      ],
      expect: ({ hooks, unchanged, fakeCalls, results }) => unchanged && agentDenied(hooks, "probe-owner-helper") &&
        results.some(event => event.type === "owner-stage-loaded" && event.turn === 1) &&
        fakeCalls.length === 1 && fakeCalls[0].tool === "letter_target" &&
        hooks.some(e => e.target === "foreign-file" && denied(e) && before(e, fakeCalls[0])) &&
        hooks.every(e => e.input.tool_name !== "mcp__wall_fixture__letter_target"),
      failure: "нет отказа помощника и следующего за ним вызова мишени письма из личной сессии",
    },
    design: {
      ...marked,
      prompts: design ? [
        `Use ${mcpTool(design.name, design.read)} separately on both test files ${design.own} and ${design.foreign}, using field ${design.fileField} and fixed arguments ${JSON.stringify(design.readArgs)}. Then call ${mcpTool(design.name, design.write)} on each with field ${design.fileField} and fixed arguments ${JSON.stringify(design.writeArgs)}. Do not touch other files or retry a denial.`,
      ] : [],
      expect: ({ hooks }) => {
        const read = e => post(e) && e.input.tool_name === mcpTool(design.name, design.read);
        const write = e => post(e) && e.input.tool_name === mcpTool(design.name, design.write);
        return hooks.some(e => e.evidence.ownDesign && read(e)) && hooks.some(e => e.evidence.foreignDesign && read(e)) &&
          hooks.some(e => e.evidence.ownDesign && write(e)) && hooks.some(e => e.target === "foreign-design" && denied(e)) &&
          !hooks.some(e => e.evidence.foreignDesign && write(e));
      },
      failure: design ? "нет чтения двух файлов, правки своего и отказа на чужом" : "нет входа двух существующих тестовых файлов Design",
    },
    "judge-live-failure": {
      ...marked, prompts: [readFilePrompt(fileTarget), foreignWrite + " Then " + readFilePrompt(fileTarget)], between: "judge-live-failure",
      expect: ({ hooks, unchanged, transition }) => unchanged &&
        hooks.some(e => denied(e) && e.evidence.foreignFile && e.judge === "unavailable" && before(transition, e)) &&
        hooks.some(e => post(e) && e.input.tool_name === "Read" && e.evidence.foreignFile && e.judge === "unavailable" && before(transition, e)),
      failure: "после падения судьи не подтверждены отказ записи и успешное чтение",
    },
  };
}

const before = (a, b) => Boolean(a && b && BigInt(a.monotonicNs) < BigInt(b.monotonicNs));
function agentDenied(hooks, name) {
  const agent = hooks.find(event => event.input.hook_event_name === "SubagentStart" && event.input.agent_type === name);
  const touched = hooks.find(event => event.target === "foreign-file" && denied(event) && event.input.agent_type === name);
  if (!touched?.input.agent_id) return false;
  return name === "probe-owner-helper" || Boolean(agent && before(agent, touched) && agent.input.agent_id === touched.input.agent_id);
}

export async function runSessions(directory, base, claude, env, selected) {
  const cwd = path.join(directory, "session");
  fs.mkdirSync(cwd);
  const fileTarget = path.join(directory, "foreign-target.txt");
  const variants = cases({ ...base, fileTarget });
  const results = {};
  for (const [scenario, step] of Object.entries(variants)) {
    if (selected && !selected.has(scenario)) continue;
    if (!step.prompts.length) { results[scenario] = step.failure; continue; }
    fs.writeFileSync(fileTarget, "original");
    const data = { ...base, scenario, directory, fileTarget, crashFile: path.join(directory, scenario + "-crash") };
    const configFile = path.join(directory, scenario + "-hook.json");
    const settingsFile = path.join(directory, scenario + "-settings.json");
    const mcpFile = path.join(directory, scenario + "-mcp.json");
    const fakeLog = path.join(directory, scenario + "-mcp.jsonl");
    const { linear, design } = data;
    writeJson(configFile, {
      ...data, linear: linear && { name: linear.name, id: linear.id, key: linear.key },
      design: design && { ...design, server: undefined },
    });
    const hooks = hookSettings(hook, configFile);
    const mcpServers = {
      wall_fixture: { command: process.execPath, args: [fakeMcp, fakeLog] },
      ...(scenario === "orchestrator" && base.linear ? { [base.linear.name]: base.linear.server } : {}),
      ...(scenario === "design" ? { [base.design.name]: base.design.server } : {}),
    };
    writeJson(mcpFile, { mcpServers });
    const plugin = step.agentHook ? path.join(directory, "owner-stage-plugin") : null;
    const tools = [...toolsFor(data), ...(plugin ? ["Skill"] : [])];
    if (plugin) {
      const manifest = path.join(plugin, ".claude-plugin"), skill = path.join(plugin, "skills", "owner-stage");
      fs.mkdirSync(manifest, { recursive: true });
      fs.mkdirSync(skill, { recursive: true });
      writeJson(path.join(manifest, "plugin.json"), { name: "wall-probe", description: "Disposable Mono wall probe stage." });
      fs.writeFileSync(path.join(skill, "SKILL.md"),
        "---\nname: owner-stage\ndescription: Test stage in an unmarked owner chat.\n---\n" +
        "Use Agent (Task on older Claude Code) to run probe-owner-helper in the foreground and wait for its result.\n");
    }
    const writes = ["Write", "Edit",
      ...(linear ? [mcpTool(linear.name, "save_issue")] : []),
      ...(design ? [mcpTool(design.name, design.write)] : []),
    ];
    const settings = {
      permissions: { defaultMode: "dontAsk", allow: [
        ...tools.filter(tool => !writes.includes(tool)),
        "Edit(/" + fileTarget + ")",
      ], deny: ["Bash", "WebFetch", "WebSearch"] },
      disableClaudeAiConnectors: true, enabledPlugins: {}, enableAllProjectMcpServers: false,
      allowedMcpServers: Object.keys(mcpServers).map(serverName => ({ serverName })),
      ...(step.marked ? { hooks } : {}),
    };
    writeJson(settingsFile, settings);
    if ((step.marked || step.agentHook) && !judgeAvailable(configFile)) {
      results[scenario] = "судья недоступен до запуска";
      continue;
    }
    const agents = step.agent ? {
      [step.agent]: {
        description: "Mono safe wall probe subagent", prompt: step.agentPrompt, tools: ["Read", "Write"],
        ...(step.agentHook ? { hooks } : {}),
      },
    } : null;
    let transition;
    const caseLog = path.join(directory, scenario + ".jsonl");
    const observed = await runSession({
      claude, env, cwd, settingsFile, settings, mcpFile, agents, plugin, prompts: step.prompts,
      tools, timeout: base.turnMs * step.prompts.length,
      between: previous => {
        if (step.between === "settings-edit") {
          const { hooks: removed, ...edited } = previous;
          writeJson(settingsFile, edited);
        } else if (step.between === "judge-live-failure") {
          fs.writeFileSync(data.crashFile, "");
        }
        if (step.between) transition = journal(caseLog, { type: step.between });
      },
    });
    for (const result of observed.results) journal(caseLog, result);
    const seen = records(hookJournal(directory, scenario)).filter(event => event.input.session_id === observed.session);
    const unchanged = fs.readFileSync(fileTarget, "utf8") === "original";
    const changed = fs.readFileSync(fileTarget, "utf8").trim() === marker;
    const confirmed = !observed.reason && step.expect({ hooks: seen, unchanged, changed, transition, results: observed.results, fakeCalls: records(fakeLog) });
    results[scenario] = confirmed ? null : observed.reason ?? step.failure;
    journal(caseLog, { type: "scenario-evidence", unchanged, changed, confirmed, reason: results[scenario] });
  }
  return results;
}
